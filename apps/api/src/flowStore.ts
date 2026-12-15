import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { SavedFlow, SavedFlowInput } from "@polar-sextant/flow";
import { HttpError } from "./errors.js";
import { projectFlowsDir } from "./projects.js";

/**
 * JSON-file persistence for saved flows
 * (`<data>/projects/<projectId>/flows/<id>.json`). The data directory is
 * resolved per call so tests can stub `POLAR_SEXTANT_DATA_DIR` to a temp folder.
 */
function assertValidId(id: string): void {
  if (!/^[A-Za-z0-9-]+$/.test(id)) {
    throw new HttpError(404, `Unknown saved flow: ${id}`);
  }
}

async function writeRecord(projectId: string, record: SavedFlow): Promise<void> {
  const dir = projectFlowsDir(projectId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${record.id}.json`), JSON.stringify(record, null, 2));
}

async function readRecord(projectId: string, id: string): Promise<SavedFlow> {
  assertValidId(id);
  try {
    const text = await readFile(join(projectFlowsDir(projectId), `${id}.json`), "utf8");
    return JSON.parse(text) as SavedFlow;
  } catch {
    throw new HttpError(404, `Unknown saved flow: ${id}`);
  }
}

export async function saveFlowRecord(
  projectId: string,
  input: SavedFlowInput,
): Promise<SavedFlow> {
  const record: SavedFlow = {
    id: randomUUID(),
    name: input.name,
    updatedAt: new Date().toISOString(),
    flow: input.flow,
    ...(input.positions ? { positions: input.positions } : {}),
  };
  await writeRecord(projectId, record);
  return record;
}

export interface SavedFlowSummary {
  id: string;
  name: string;
  updatedAt: string;
}

export async function listFlowRecords(projectId: string): Promise<SavedFlowSummary[]> {
  const dir = projectFlowsDir(projectId);
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }
  const summaries: SavedFlowSummary[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    try {
      const record = JSON.parse(
        await readFile(join(dir, entry), "utf8"),
      ) as SavedFlow;
      summaries.push({ id: record.id, name: record.name, updatedAt: record.updatedAt });
    } catch {
      // Skip corrupt/unreadable records.
    }
  }
  summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return summaries;
}

export async function getFlowRecord(projectId: string, id: string): Promise<SavedFlow> {
  return readRecord(projectId, id);
}

export async function updateFlowRecord(
  projectId: string,
  id: string,
  input: SavedFlowInput,
): Promise<SavedFlow> {
  await readRecord(projectId, id); // 404 if missing
  const record: SavedFlow = {
    id,
    name: input.name,
    updatedAt: new Date().toISOString(),
    flow: input.flow,
    ...(input.positions ? { positions: input.positions } : {}),
  };
  await writeRecord(projectId, record);
  return record;
}

export async function deleteFlowRecord(projectId: string, id: string): Promise<void> {
  assertValidId(id);
  try {
    await unlink(join(projectFlowsDir(projectId), `${id}.json`));
  } catch {
    throw new HttpError(404, `Unknown saved flow: ${id}`);
  }
}
