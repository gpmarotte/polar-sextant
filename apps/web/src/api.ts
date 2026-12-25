import type {
  DbConnectionInfo,
  DbColumnsResponse,
  DbConnectionInput,
  DbObjectInfo,
  DbObjectsResponse,
  DbTablesResponse,
  ExportFormat,
  FileInfo,
  Flow,
  ParameterValues,
  Project,
  ProjectCreateInput,
  ProjectUpdateInput,
  RunResponse,
  SavedFlow,
  SavedFlowInput,
  UploadedFile,
} from "@polar-sextant/flow";
import { DEFAULT_PREVIEW_ROWS } from "@polar-sextant/flow";

const API_HINT = "Is the API server running? Start it with `npm run dev:api`.";

function projectBase(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}`;
}

/** Uploads a data file to a project's vault and returns its preview. */
export async function uploadFile(projectId: string, file: File): Promise<UploadedFile> {
  const form = new FormData();
  form.append("file", file);

  let res: Response;
  try {
    res = await fetch(`${projectBase(projectId)}/files`, { method: "POST", body: form });
  } catch {
    throw new Error(`Could not reach the API server. ${API_HINT}`);
  }

  const body: unknown = await res.json().catch(() => null);

  if (!res.ok) {
    const message =
      body && typeof body === "object" && "error" in body && typeof body.error === "string"
        ? body.error
        : `Upload failed (${res.status}). ${API_HINT}`;
    throw new Error(message);
  }

  return body as UploadedFile;
}

export class RunError extends Error {
  constructor(
    message: string,
    public nodeId?: string,
  ) {
    super(message);
  }
}

/**
 * Execute a flow in a project's vault. With `nodeId`, previews that
 * node's frame instead of the flow output. Server validation/execution
 * errors carry the offending `nodeId`, surfaced here as `RunError.nodeId`.
 */
export async function runFlowRequest(
  projectId: string,
  flow: Flow,
  nodeId?: string,
  /** Rows per preview; 0 = no limit (server caps at MAX_PREVIEW_ROWS). */
  previewLimit = DEFAULT_PREVIEW_ROWS,
  /** Overrides for parameters declared with `input: true`. */
  parameters?: ParameterValues,
): Promise<RunResponse> {
  let res: Response;
  try {
    res = await fetch(`${projectBase(projectId)}/flows/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        flow,
        previewLimit,
        ...(nodeId ? { nodeId } : {}),
        ...(parameters && Object.keys(parameters).length > 0 ? { parameters } : {}),
      }),
    });
  } catch {
    throw new Error(`Could not reach the API server. ${API_HINT}`);
  }

  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const error =
      body && typeof body === "object" && "error" in body && typeof body.error === "string"
        ? body.error
        : `Run failed (${res.status}). ${API_HINT}`;
    const nodeIdValue =
      body && typeof body === "object" && "nodeId" in body && typeof body.nodeId === "string"
        ? body.nodeId
        : undefined;
    throw new RunError(error, nodeIdValue);
  }

  return body as RunResponse;
}

async function parseErrorBody(res: Response): Promise<{ error: string; nodeId?: string }> {
  const body: unknown = await res.json().catch(() => null);
  if (body && typeof body === "object" && "error" in body && typeof body.error === "string") {
    const record = body as Record<string, unknown>;
    return {
      error: body.error,
      ...(typeof record.nodeId === "string" ? { nodeId: record.nodeId } : {}),
    };
  }
  return { error: `Request failed (${res.status}). ${API_HINT}` };
}

/** List projects (a project owns its own vault and saved flows). */
export async function fetchProjects(): Promise<Project[]> {
  const res = await fetch("/api/projects").catch(() => null);
  if (!res?.ok) return [];
  const body: unknown = await res.json().catch(() => null);
  return Array.isArray(body) ? (body as Project[]) : [];
}

export async function fetchProject(id: string): Promise<Project> {
  const res = await fetch(`/api/projects/${encodeURIComponent(id)}`).catch(() => null);
  if (!res) throw new Error(`Could not reach the API server. ${API_HINT}`);
  if (!res.ok) throw new Error((await parseErrorBody(res)).error);
  return (await res.json()) as Project;
}

export async function createProjectRequest(input: ProjectCreateInput): Promise<Project> {
  let res: Response;
  try {
    res = await fetch("/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
  } catch {
    throw new Error(`Could not reach the API server. ${API_HINT}`);
  }
  if (!res.ok) throw new Error((await parseErrorBody(res)).error);
  return (await res.json()) as Project;
}

export async function updateProjectRequest(
  id: string,
  input: ProjectUpdateInput,
): Promise<Project> {
  let res: Response;
  try {
    res = await fetch(`/api/projects/${encodeURIComponent(id)}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
  } catch {
    throw new Error(`Could not reach the API server. ${API_HINT}`);
  }
  if (!res.ok) throw new Error((await parseErrorBody(res)).error);
  return (await res.json()) as Project;
}

export async function deleteProjectRequest(id: string): Promise<void> {
  const res = await fetch(`/api/projects/${encodeURIComponent(id)}`, {
    method: "DELETE",
  }).catch(() => null);
  if (!res) throw new Error(`Could not reach the API server. ${API_HINT}`);
  if (!res.ok) throw new Error((await parseErrorBody(res)).error);
}

/** List stored uploads for a project — e.g. source files after a restart. */
export async function fetchFiles(projectId: string): Promise<FileInfo[]> {
  const res = await fetch(`${projectBase(projectId)}/files`).catch(() => null);
  if (!res?.ok) return [];
  const body: unknown = await res.json().catch(() => null);
  return Array.isArray(body) ? (body as FileInfo[]) : [];
}

/** Download a stored upload's original bytes from a project's vault. */
export async function downloadFileRequest(
  projectId: string,
  fileId: string,
): Promise<{ blob: Blob; filename: string }> {
  const res = await fetch(
    `${projectBase(projectId)}/files/${encodeURIComponent(fileId)}/download`,
  ).catch(() => null);
  if (!res) throw new Error(`Could not reach the API server. ${API_HINT}`);
  if (!res.ok) {
    const { error } = await parseErrorBody(res);
    throw new Error(error);
  }
  const disposition = res.headers.get("content-disposition") ?? "";
  const encoded = /filename\*=UTF-8''([^;]+)/.exec(disposition)?.[1];
  const quoted = /filename="([^"]+)"/.exec(disposition)?.[1];
  let filename = "file";
  if (encoded) {
    try {
      filename = decodeURIComponent(encoded);
    } catch {
      filename = quoted ?? filename;
    }
  } else if (quoted) {
    filename = quoted;
  }
  return { blob: await res.blob(), filename };
}

/** Delete a stored upload from a project's vault. */
export async function deleteFileRequest(projectId: string, fileId: string): Promise<void> {
  const res = await fetch(
    `${projectBase(projectId)}/files/${encodeURIComponent(fileId)}`,
    { method: "DELETE" },
  ).catch(() => null);
  if (!res) throw new Error(`Could not reach the API server. ${API_HINT}`);
  if (!res.ok) {
    const { error } = await parseErrorBody(res);
    throw new Error(error);
  }
}

/** List database connections in a project's vault (passwords never included). */
export async function fetchConnections(projectId: string): Promise<DbConnectionInfo[]> {
  const res = await fetch(`${projectBase(projectId)}/connections`).catch(() => null);
  if (!res?.ok) return [];
  const body: unknown = await res.json().catch(() => null);
  return Array.isArray(body) ? (body as DbConnectionInfo[]) : [];
}

async function connectionRequest(
  path: string,
  method: string,
  input?: DbConnectionInput,
): Promise<DbConnectionInfo> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers: input ? { "content-type": "application/json" } : undefined,
      body: input ? JSON.stringify(input) : undefined,
    });
  } catch {
    throw new Error(`Could not reach the API server. ${API_HINT}`);
  }
  if (!res.ok) {
    const { error } = await parseErrorBody(res);
    throw new Error(error);
  }
  return (await res.json()) as DbConnectionInfo;
}

export function createConnectionRequest(
  projectId: string,
  input: DbConnectionInput,
): Promise<DbConnectionInfo> {
  return connectionRequest(`${projectBase(projectId)}/connections`, "POST", input);
}

export function updateConnectionRequest(
  projectId: string,
  id: string,
  input: DbConnectionInput,
): Promise<DbConnectionInfo> {
  return connectionRequest(
    `${projectBase(projectId)}/connections/${encodeURIComponent(id)}`,
    "PUT",
    input,
  );
}

export async function deleteConnectionRequest(
  projectId: string,
  id: string,
): Promise<void> {
  const res = await fetch(
    `${projectBase(projectId)}/connections/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  ).catch(() => null);
  if (!res) throw new Error(`Could not reach the API server. ${API_HINT}`);
  if (!res.ok) {
    const { error } = await parseErrorBody(res);
    throw new Error(error);
  }
}

/** Probe an unsaved connection form draft. */
export async function testConnectionRequest(
  projectId: string,
  input: DbConnectionInput,
): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`${projectBase(projectId)}/connections/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
  } catch {
    throw new Error(`Could not reach the API server. ${API_HINT}`);
  }
  if (!res.ok) {
    const { error } = await parseErrorBody(res);
    throw new Error(error);
  }
}

/** Probe a saved connection using its stored password. */
export async function testStoredConnectionRequest(
  projectId: string,
  id: string,
): Promise<void> {
  let res: Response;
  try {
    res = await fetch(
      `${projectBase(projectId)}/connections/${encodeURIComponent(id)}/test`,
      { method: "POST" },
    );
  } catch {
    throw new Error(`Could not reach the API server. ${API_HINT}`);
  }
  if (!res.ok) {
    const { error } = await parseErrorBody(res);
    throw new Error(error);
  }
}

/** List tables on a saved connection for the insert lookup. */
export async function fetchConnectionTables(
  projectId: string,
  id: string,
): Promise<string[]> {
  const res = await fetch(
    `${projectBase(projectId)}/connections/${encodeURIComponent(id)}/tables`,
  ).catch(() => null);
  if (!res) throw new Error(`Could not reach the API server. ${API_HINT}`);
  if (!res.ok) {
    const { error } = await parseErrorBody(res);
    throw new Error(error);
  }
  const body = (await res.json().catch(() => null)) as DbTablesResponse | null;
  return Array.isArray(body?.tables) ? body.tables : [];
}

/** List tables and views (with schema/type) on a saved connection for the Table/View picker. */
export async function fetchConnectionObjects(
  projectId: string,
  id: string,
): Promise<DbObjectInfo[]> {
  const res = await fetch(
    `${projectBase(projectId)}/connections/${encodeURIComponent(id)}/objects`,
  ).catch(() => null);
  if (!res) throw new Error(`Could not reach the API server. ${API_HINT}`);
  if (!res.ok) {
    const { error } = await parseErrorBody(res);
    throw new Error(error);
  }
  const body = (await res.json().catch(() => null)) as DbObjectsResponse | null;
  return Array.isArray(body?.objects) ? body.objects : [];
}

/** List a table's columns on a saved connection, for the insert column lookup. */
export async function fetchConnectionColumns(
  projectId: string,
  id: string,
  table: string,
): Promise<string[]> {
  const res = await fetch(
    `${projectBase(projectId)}/connections/${encodeURIComponent(id)}/tables/${encodeURIComponent(table)}/columns`,
  ).catch(() => null);
  if (!res) throw new Error(`Could not reach the API server. ${API_HINT}`);
  if (!res.ok) {
    const { error } = await parseErrorBody(res);
    throw new Error(error);
  }
  const body = (await res.json().catch(() => null)) as DbColumnsResponse | null;
  return Array.isArray(body?.columns) ? body.columns : [];
}

/** Export the full flow result from a project's vault as a downloadable blob. */
export async function exportFlowRequest(
  projectId: string,
  flow: Flow,
  format: ExportFormat,
  parameters?: ParameterValues,
): Promise<{ blob: Blob; filename: string }> {
  let res: Response;
  try {
    res = await fetch(`${projectBase(projectId)}/flows/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        flow,
        format,
        ...(parameters && Object.keys(parameters).length > 0 ? { parameters } : {}),
      }),
    });
  } catch {
    throw new Error(`Could not reach the API server. ${API_HINT}`);
  }
  if (!res.ok) {
    const { error, nodeId } = await parseErrorBody(res);
    throw new RunError(error, nodeId);
  }
  const disposition = res.headers.get("content-disposition") ?? "";
  const filename = /filename="([^"]+)"/.exec(disposition)?.[1] ?? `polar-sextant-result.${format}`;
  return { blob: await res.blob(), filename };
}

export async function saveFlowRequest(
  projectId: string,
  input: SavedFlowInput,
  existingId?: string,
): Promise<SavedFlow> {
  const base = `${projectBase(projectId)}/flows`;
  const res = await fetch(
    existingId ? `${base}/${encodeURIComponent(existingId)}` : base,
    {
      method: existingId ? "PUT" : "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    },
  ).catch(() => null);
  if (!res) throw new Error(`Could not reach the API server. ${API_HINT}`);
  if (!res.ok) throw new Error((await parseErrorBody(res)).error);
  return (await res.json()) as SavedFlow;
}

export async function listSavedFlows(projectId: string): Promise<
  Array<{ id: string; name: string; updatedAt: string }>
> {
  const res = await fetch(`${projectBase(projectId)}/flows`).catch(() => null);
  if (!res?.ok) return [];
  const body: unknown = await res.json().catch(() => null);
  return Array.isArray(body)
    ? (body as Array<{ id: string; name: string; updatedAt: string }>)
    : [];
}

export async function fetchSavedFlow(projectId: string, id: string): Promise<SavedFlow> {
  const res = await fetch(
    `${projectBase(projectId)}/flows/${encodeURIComponent(id)}`,
  ).catch(() => null);
  if (!res) throw new Error(`Could not reach the API server. ${API_HINT}`);
  if (!res.ok) throw new Error((await parseErrorBody(res)).error);
  return (await res.json()) as SavedFlow;
}

export async function deleteSavedFlow(projectId: string, id: string): Promise<void> {
  const res = await fetch(
    `${projectBase(projectId)}/flows/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  ).catch(() => null);
  if (!res) throw new Error(`Could not reach the API server. ${API_HINT}`);
  if (!res.ok) throw new Error((await parseErrorBody(res)).error);
}

/** `GET /api/health` via the Vite proxy — true when the API is reachable. */
export async function checkApiHealth(): Promise<boolean> {
  try {
    const res = await fetch("/api/health");
    if (!res.ok) return false;
    const body: unknown = await res.json().catch(() => null);
    return Boolean(body && typeof body === "object" && "ok" in body && body.ok === true);
  } catch {
    return false;
  }
}
