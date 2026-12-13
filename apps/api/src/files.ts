import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ColumnSchema,
  FileFormat,
  FileInfo,
  FrameShape,
  PreviewPayload,
  UploadedFile,
} from "@polar-sextant/flow";
import { HttpError } from "./errors.js";
import {
  clampPreviewLimit,
  frameSchema,
  previewFromRecords,
  readExcelWorkbook,
  readFrame,
} from "./frames.js";

export { HttpError } from "./errors.js";

export const DATA_DIR =
  process.env.POLAR_SEXTANT_DATA_DIR ??
  fileURLToPath(new URL("../../../data", import.meta.url));

const dataDir = join(DATA_DIR, "uploads");

const EXT_TO_FORMAT: Record<string, FileFormat> = {
  ".csv": "csv",
  ".json": "json",
  ".ndjson": "ndjson",
  ".jsonl": "ndjson",
  ".parquet": "parquet",
  ".xlsx": "xlsx",
};

export interface StoredFile {
  fileId: string;
  fileName: string;
  format: FileFormat;
  path: string;
  schema: ColumnSchema[];
  shape: FrameShape;
  /** Worksheet names, for `.xlsx` files. */
  sheets?: string[];
}

/** In-memory registry for this process (MVP; files persist on disk). */
const registry = new Map<string, StoredFile>();

export async function initUploadDir(): Promise<void> {
  await mkdir(dataDir, { recursive: true });
}

export function detectFormat(fileName: string): FileFormat | null {
  return EXT_TO_FORMAT[extname(fileName).toLowerCase()] ?? null;
}

/** Registry lookup used by the flow engine to resolve `source` nodes. */
export function getStoredFile(fileId: string): StoredFile | undefined {
  return registry.get(fileId);
}

export function listStoredFiles(): FileInfo[] {
  return [...registry.values()].map((f) => ({
    fileId: f.fileId,
    fileName: f.fileName,
    format: f.format,
    schema: f.schema,
    shape: f.shape,
    ...(f.sheets ? { sheets: f.sheets } : {}),
  }));
}

/**
 * Rebuild the in-memory registry from files left on disk by previous runs
 * (stored as `<fileId>.<ext>`), so flows saved earlier stay runnable after
 * a server restart. Original file names are lost; the stored name is used.
 */
export async function rebuildRegistry(): Promise<number> {
  let entries: string[];
  try {
    entries = await readdir(dataDir);
  } catch {
    return 0;
  }
  let restored = 0;
  for (const entry of entries) {
    const ext = extname(entry).toLowerCase();
    const format = detectFormat(entry);
    if (!format) continue;
    const fileId = basename(entry, ext);
    if (registry.has(fileId)) continue;
    const path = join(dataDir, entry);
    try {
      const { df, sheets } =
        format === "xlsx"
          ? await readExcelWorkbook(path).then((r) => ({ df: r.frame, sheets: r.sheets }))
          : { df: await readFrame(path, format), sheets: undefined };
      registry.set(fileId, {
        fileId,
        fileName: entry,
        format,
        path,
        schema: frameSchema(df),
        shape: { rows: df.height, columns: df.width },
        ...(sheets ? { sheets } : {}),
      });
      restored++;
    } catch {
      // Corrupt/partial file from an interrupted upload — skip it.
    }
  }
  return restored;
}

function toUploadedFile(stored: StoredFile, preview: PreviewPayload): UploadedFile {
  return {
    fileId: stored.fileId,
    fileName: stored.fileName,
    format: stored.format,
    schema: stored.schema,
    shape: stored.shape,
    preview,
    ...(stored.sheets ? { sheets: stored.sheets } : {}),
  };
}

export async function saveUpload(input: {
  originalName: string;
  buffer: Buffer;
  previewLimit?: number;
}): Promise<UploadedFile> {
  const { originalName, buffer } = input;
  if (buffer.byteLength === 0) {
    throw new HttpError(422, "Uploaded file is empty.");
  }

  const format = detectFormat(originalName);
  if (!format) {
    throw new HttpError(
      415,
      `Unsupported file type "${extname(originalName) || "(no extension)"}". Supported: .csv, .json, .ndjson, .parquet, .xlsx.`,
    );
  }

  const fileId = randomUUID();
  const ext = extname(originalName).toLowerCase();
  const path = join(dataDir, `${fileId}${ext}`);
  await writeFile(path, buffer);

  try {
    const { df, sheets } =
      format === "xlsx"
        ? await readExcelWorkbook(path).then((r) => ({ df: r.frame, sheets: r.sheets }))
        : { df: await readFrame(path, format), sheets: undefined };
    const schema = frameSchema(df);
    const shape: FrameShape = { rows: df.height, columns: df.width };
    const stored: StoredFile = {
      fileId,
      fileName: originalName,
      format,
      path,
      schema,
      shape,
      ...(sheets ? { sheets } : {}),
    };
    registry.set(fileId, stored);

    const limit = clampPreviewLimit(input.previewLimit);
    const preview = previewFromRecords(
      schema,
      df.head(limit).toRecords() as Record<string, unknown>[],
      df.height,
    );
    return toUploadedFile(stored, preview);
  } catch (err) {
    await unlink(path).catch(() => undefined);
    const detail = err instanceof Error ? err.message.split("\n")[0].slice(0, 300) : String(err);
    throw new HttpError(422, `Could not parse file as ${format.toUpperCase()}: ${detail}`);
  }
}

export async function deleteStoredFile(fileId: string): Promise<void> {
  const stored = registry.get(fileId);
  if (!stored) throw new HttpError(404, `Unknown file: ${fileId}`);
  registry.delete(fileId);
  await unlink(stored.path).catch(() => undefined);
}

export async function getFileInfo(fileId: string) {
  const stored = registry.get(fileId);
  if (!stored) throw new HttpError(404, `Unknown file: ${fileId}`);
  const body = await readFile(stored.path).catch(() => null);
  if (!body) throw new HttpError(404, `Stored file is missing: ${fileId}`);
  return {
    fileId: stored.fileId,
    fileName: stored.fileName,
    format: stored.format,
    schema: stored.schema,
    shape: stored.shape,
    ...(stored.sheets ? { sheets: stored.sheets } : {}),
  };
}

export async function getFilePreview(
  fileId: string,
  previewLimit?: unknown,
): Promise<PreviewPayload> {
  const stored = registry.get(fileId);
  if (!stored) throw new HttpError(404, `Unknown file: ${fileId}`);
  const df = await readFrame(stored.path, stored.format);
  const limit = clampPreviewLimit(previewLimit);
  return previewFromRecords(
    stored.schema,
    df.head(limit).toRecords() as Record<string, unknown>[],
    df.height,
  );
}
