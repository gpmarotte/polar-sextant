import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SavedFlow, SavedFlowInput } from "@polar-sextant/flow";
import { HttpError } from "./errors.js";

/**
 * JSON-file persistence for saved flows (`<data>/flows/<id>.json`).
 * The data directory is resolved per call so tests can stub
 * `POLAR_SEXTANT_DATA_DIR` to a temp folder.
 */
function flowsDir(): string {
  const base =
    process.env.POLAR_SEXTANT_DATA_DIR ??
    fileURLToPath(new URL("../../data", import.meta.url));
  return join(base, "flows");
}

function assertValidId(id: string): void {
  if (!/^[A-Za-z0-9-]+$/.test(id)) {
    throw new HttpError(404, `Unknown saved flow: ${id}`);
  }
}

async function writeRecord(record: SavedFlow): Promise<void> {
  const dir = flowsDir();
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${record.id}.json`), JSON.stringify(record, null, 2));
}

async function readRecord(id: string): Promise<SavedFlow> {
  assertValidId(id);
  try {
    const text = await readFile(join(flowsDir(), `${id}.json`), "utf8");
    return JSON.parse(text) as SavedFlow;
  } catch {
    throw new HttpError(404, `Unknown saved flow: ${id}`);
  }
}

export async function saveFlowRecord(input: SavedFlowInput): Promise<SavedFlow> {
  const record: SavedFlow = {
    id: randomUUID(),
    name: input.name,
    updatedAt: new Date().toISOString(),
    flow: input.flow,
    ...(input.positions ? { positions: input.positions } : {}),
  };
  await writeRecord(record);
  return record;
}

export interface SavedFlowSummary {
  id: string;
  name: string;
  updatedAt: string;
}

export async function listFlowRecords(): Promise<SavedFlowSummary[]> {
  let entries: string[];
  try {
    entries = await readdir(flowsDir());
  } catch {
    return [];
  }
  const summaries: SavedFlowSummary[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    try {
      const record = JSON.parse(
        await readFile(join(flowsDir(), entry), "utf8"),
      ) as SavedFlow;
      summaries.push({ id: record.id, name: record.name, updatedAt: record.updatedAt });
    } catch {
      // Skip corrupt/unreadable records.
    }
  }
  summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return summaries;
}

export async function getFlowRecord(id: string): Promise<SavedFlow> {
  return readRecord(id);
}

export async function updateFlowRecord(
  id: string,
  input: SavedFlowInput,
): Promise<SavedFlow> {
  await readRecord(id); // 404 if missing
  const record: SavedFlow = {
    id,
    name: input.name,
    updatedAt: new Date().toISOString(),
    flow: input.flow,
    ...(input.positions ? { positions: input.positions } : {}),
  };
  await writeRecord(record);
  return record;
}

export async function deleteFlowRecord(id: string): Promise<void> {
  assertValidId(id);
  try {
    await unlink(join(flowsDir(), `${id}.json`));
  } catch {
    throw new HttpError(404, `Unknown saved flow: ${id}`);
  }
}
