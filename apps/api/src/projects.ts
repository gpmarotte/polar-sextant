import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  Project,
  ProjectCreateInput,
  ProjectUpdateInput,
} from "@polar-sextant/flow";
import { HttpError } from "./errors.js";

/**
 * Project persistence: each project is a self-contained folder under
 * `<data>/projects/<id>/`:
 *
 *   project.json          metadata (name, saved flag, timestamps)
 *   files.json            upload manifest preserving original filenames
 *   uploads/<fileId>.<ext>
 *   connections/<connectionId>.json
 *   flows/<flowId>.json
 *
 * The data directory is resolved per call so tests can stub
 * `POLAR_SEXTANT_DATA_DIR` to a temp folder.
 */
export function dataRoot(): string {
  return (
    process.env.POLAR_SEXTANT_DATA_DIR ??
    fileURLToPath(new URL("../../../data", import.meta.url))
  );
}

export function projectsRoot(): string {
  return join(dataRoot(), "projects");
}

function assertValidProjectId(id: string): void {
  if (!/^[A-Za-z0-9-]+$/.test(id)) {
    throw new HttpError(404, `Unknown project: ${id}`);
  }
}

export function projectDir(projectId: string): string {
  assertValidProjectId(projectId);
  return join(projectsRoot(), projectId);
}

export function projectUploadsDir(projectId: string): string {
  return join(projectDir(projectId), "uploads");
}

export function projectConnectionsDir(projectId: string): string {
  return join(projectDir(projectId), "connections");
}

export function projectFlowsDir(projectId: string): string {
  return join(projectDir(projectId), "flows");
}

export function projectFilesManifestPath(projectId: string): string {
  return join(projectDir(projectId), "files.json");
}

function projectRecordPath(projectId: string): string {
  return join(projectDir(projectId), "project.json");
}

async function ensureProjectDirs(projectId: string): Promise<void> {
  const dir = projectDir(projectId);
  await Promise.all([
    mkdir(join(dir, "uploads"), { recursive: true }),
    mkdir(join(dir, "connections"), { recursive: true }),
    mkdir(join(dir, "flows"), { recursive: true }),
  ]);
}

async function writeProjectRecord(project: Project): Promise<void> {
  await ensureProjectDirs(project.id);
  await writeFile(projectRecordPath(project.id), JSON.stringify(project, null, 2));
}

export async function getProjectRecord(projectId: string): Promise<Project> {
  assertValidProjectId(projectId);
  try {
    const raw = JSON.parse(
      await readFile(projectRecordPath(projectId), "utf8"),
    ) as Partial<Project>;
    if (!raw || typeof raw.id !== "string" || typeof raw.name !== "string") {
      throw new Error("Invalid project record");
    }
    return {
      id: raw.id,
      name: raw.name,
      saved: raw.saved === true,
      createdAt: typeof raw.createdAt === "string" ? raw.createdAt : new Date(0).toISOString(),
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date(0).toISOString(),
    };
  } catch {
    throw new HttpError(404, `Unknown project: ${projectId}`);
  }
}

export async function listProjectRecords(): Promise<Project[]> {
  let entries: string[];
  try {
    const items = await readdir(projectsRoot(), { withFileTypes: true });
    entries = items.filter((item) => item.isDirectory()).map((item) => item.name);
  } catch {
    return [];
  }
  const projects: Project[] = [];
  for (const entry of entries) {
    try {
      projects.push(await getProjectRecord(entry));
    } catch {
      // Skip corrupt/unreadable project folders.
    }
  }
  projects.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return projects;
}

export async function createProjectRecord(input: ProjectCreateInput): Promise<Project> {
  const now = new Date().toISOString();
  const name = input.name?.trim() ?? "";
  const project: Project = {
    id: randomUUID(),
    name: name || "Untitled project",
    saved: name.length > 0,
    createdAt: now,
    updatedAt: now,
  };
  await writeProjectRecord(project);
  return project;
}

/** Return an existing auto-persisted draft project, or create a fresh one. */
export async function ensureDraftProject(): Promise<Project> {
  const projects = await listProjectRecords();
  const existing = projects.find((project) => !project.saved);
  if (existing) return existing;
  return createProjectRecord({});
}

export async function saveProjectRecord(
  projectId: string,
  input: ProjectUpdateInput,
): Promise<Project> {
  const existing = await getProjectRecord(projectId);
  const updated: Project = {
    ...existing,
    name: input.name.trim(),
    saved: true,
    updatedAt: new Date().toISOString(),
  };
  await writeProjectRecord(updated);
  return updated;
}

export async function deleteProjectRecord(projectId: string): Promise<void> {
  await getProjectRecord(projectId); // 404 if missing
  await rm(projectDir(projectId), { recursive: true, force: true });
}
