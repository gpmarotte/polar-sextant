import type {
  DbConnectionInfo,
  DbColumnsResponse,
  DbConnectionInput,
  DbTablesResponse,
  ExportFormat,
  FileInfo,
  Flow,
  RunResponse,
  SavedFlow,
  SavedFlowInput,
  UploadedFile,
} from "@polar-sextant/flow";
import { DEFAULT_PREVIEW_ROWS } from "@polar-sextant/flow";

const API_HINT = "Is the API server running? Start it with `npm run dev:api`.";

/** Uploads a data file to the API (`POST /api/files`) and returns its preview. */
export async function uploadFile(file: File): Promise<UploadedFile> {
  const form = new FormData();
  form.append("file", file);

  let res: Response;
  try {
    res = await fetch("/api/files", { method: "POST", body: form });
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
 * Execute a flow (`POST /api/flows/run`). With `nodeId`, previews that
 * node's frame instead of the flow output. Server validation/execution
 * errors carry the offending `nodeId`, surfaced here as `RunError.nodeId`.
 */
export async function runFlowRequest(
  flow: Flow,
  nodeId?: string,
  /** Rows per preview; 0 = no limit (server caps at MAX_PREVIEW_ROWS). */
  previewLimit = DEFAULT_PREVIEW_ROWS,
): Promise<RunResponse> {
  let res: Response;
  try {
    res = await fetch("/api/flows/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ flow, previewLimit, ...(nodeId ? { nodeId } : {}) }),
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

/** List stored uploads (`GET /api/files`) — e.g. source files after a restart. */
export async function fetchFiles(): Promise<FileInfo[]> {
  const res = await fetch("/api/files").catch(() => null);
  if (!res?.ok) return [];
  const body: unknown = await res.json().catch(() => null);
  return Array.isArray(body) ? (body as FileInfo[]) : [];
}

/** Delete a stored upload (`DELETE /api/files/:id`). */
export async function deleteFileRequest(fileId: string): Promise<void> {
  const res = await fetch(`/api/files/${fileId}`, { method: "DELETE" }).catch(() => null);
  if (!res) throw new Error(`Could not reach the API server. ${API_HINT}`);
  if (!res.ok) {
    const { error } = await parseErrorBody(res);
    throw new Error(error);
  }
}

/** List vault database connections (`GET /api/connections`, passwords never included). */
export async function fetchConnections(): Promise<DbConnectionInfo[]> {
  const res = await fetch("/api/connections").catch(() => null);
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

export function createConnectionRequest(input: DbConnectionInput): Promise<DbConnectionInfo> {
  return connectionRequest("/api/connections", "POST", input);
}

export function updateConnectionRequest(
  id: string,
  input: DbConnectionInput,
): Promise<DbConnectionInfo> {
  return connectionRequest(`/api/connections/${id}`, "PUT", input);
}

export async function deleteConnectionRequest(id: string): Promise<void> {
  const res = await fetch(`/api/connections/${id}`, { method: "DELETE" }).catch(() => null);
  if (!res) throw new Error(`Could not reach the API server. ${API_HINT}`);
  if (!res.ok) {
    const { error } = await parseErrorBody(res);
    throw new Error(error);
  }
}

/** Probe an unsaved form draft (`POST /api/connections/test`). */
export async function testConnectionRequest(input: DbConnectionInput): Promise<void> {
  let res: Response;
  try {
    res = await fetch("/api/connections/test", {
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

/** Probe a saved connection (`POST /api/connections/:id/test`, stored password). */
export async function testStoredConnectionRequest(id: string): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`/api/connections/${id}/test`, { method: "POST" });
  } catch {
    throw new Error(`Could not reach the API server. ${API_HINT}`);
  }
  if (!res.ok) {
    const { error } = await parseErrorBody(res);
    throw new Error(error);
  }
}

/** List tables on a saved connection (`GET /api/connections/:id/tables`) for the insert lookup. */
export async function fetchConnectionTables(id: string): Promise<string[]> {
  const res = await fetch(`/api/connections/${id}/tables`).catch(() => null);
  if (!res) throw new Error(`Could not reach the API server. ${API_HINT}`);
  if (!res.ok) {
    const { error } = await parseErrorBody(res);
    throw new Error(error);
  }
  const body = (await res.json().catch(() => null)) as DbTablesResponse | null;
  return Array.isArray(body?.tables) ? body.tables : [];
}

/** List a table's columns on a saved connection, for the insert column lookup. */
export async function fetchConnectionColumns(id: string, table: string): Promise<string[]> {
  const res = await fetch(
    `/api/connections/${id}/tables/${encodeURIComponent(table)}/columns`,
  ).catch(() => null);
  if (!res) throw new Error(`Could not reach the API server. ${API_HINT}`);
  if (!res.ok) {
    const { error } = await parseErrorBody(res);
    throw new Error(error);
  }
  const body = (await res.json().catch(() => null)) as DbColumnsResponse | null;
  return Array.isArray(body?.columns) ? body.columns : [];
}

/** Export the full flow result (`POST /api/flows/export`) as a downloadable blob. */
export async function exportFlowRequest(
  flow: Flow,
  format: ExportFormat,
): Promise<{ blob: Blob; filename: string }> {
  let res: Response;
  try {
    res = await fetch("/api/flows/export", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ flow, format }),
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
  input: SavedFlowInput,
  existingId?: string,
): Promise<SavedFlow> {
  const res = await fetch(existingId ? `/api/flows/${existingId}` : "/api/flows", {
    method: existingId ? "PUT" : "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  }).catch(() => null);
  if (!res) throw new Error(`Could not reach the API server. ${API_HINT}`);
  if (!res.ok) throw new Error((await parseErrorBody(res)).error);
  return (await res.json()) as SavedFlow;
}

export async function listSavedFlows(): Promise<
  Array<{ id: string; name: string; updatedAt: string }>
> {
  const res = await fetch("/api/flows").catch(() => null);
  if (!res?.ok) return [];
  const body: unknown = await res.json().catch(() => null);
  return Array.isArray(body)
    ? (body as Array<{ id: string; name: string; updatedAt: string }>)
    : [];
}

export async function fetchSavedFlow(id: string): Promise<SavedFlow> {
  const res = await fetch(`/api/flows/${id}`).catch(() => null);
  if (!res) throw new Error(`Could not reach the API server. ${API_HINT}`);
  if (!res.ok) throw new Error((await parseErrorBody(res)).error);
  return (await res.json()) as SavedFlow;
}

export async function deleteSavedFlow(id: string): Promise<void> {
  const res = await fetch(`/api/flows/${id}`, { method: "DELETE" }).catch(() => null);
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
