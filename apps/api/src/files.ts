import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, extname, join } from "node:path";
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
import {
  projectDir,
  projectFilesManifestPath,
  projectUploadsDir,
} from "./projects.js";

export { HttpError } from "./errors.js";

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

interface FileManifestEntry {
  fileName: string;
  format: FileFormat;
}

type FileManifest = Record<string, FileManifestEntry>;

/** In-memory per-project registries (keyed by resolved project dir). */
const registries = new Map<string, Map<string, StoredFile>>();
const loading = new Map<string, Promise<Map<string, StoredFile>>>();

async function readManifest(projectId: string): Promise<FileManifest> {
  try {
    const raw = JSON.parse(
      await readFile(projectFilesManifestPath(projectId), "utf8"),
    ) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const manifest: FileManifest = {};
    for (const [fileId, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const entry = value as Partial<FileManifestEntry>;
      if (typeof entry.fileName === "string" && typeof entry.format === "string") {
        manifest[fileId] = { fileName: entry.fileName, format: entry.format };
      }
    }
    return manifest;
  } catch {
    return {};
  }
}

async function writeManifest(projectId: string, manifest: FileManifest): Promise<void> {
  await writeFile(projectFilesManifestPath(projectId), JSON.stringify(manifest, null, 2));
}

async function loadProjectFiles(projectId: string): Promise<Map<string, StoredFile>> {
  const registry = new Map<string, StoredFile>();
  const dir = projectUploadsDir(projectId);
  const manifest = await readManifest(projectId);
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return registry;
  }
  for (const entry of entries) {
    // Skip hidden files (the manifest itself lives outside this folder).
    if (entry.startsWith(".")) continue;
    const ext = extname(entry).toLowerCase();
    const format = detectFormat(entry);
    if (!format) continue;
    const fileId = basename(entry, ext);
    if (registry.has(fileId)) continue;
    const path = join(dir, entry);
    try {
      const { df, sheets } =
        format === "xlsx"
          ? await readExcelWorkbook(path).then((r) => ({ df: r.frame, sheets: r.sheets }))
          : { df: await readFrame(path, format), sheets: undefined };
      registry.set(fileId, {
        fileId,
        fileName: manifest[fileId]?.fileName ?? entry,
        format,
        path,
        schema: frameSchema(df),
        shape: { rows: df.height, columns: df.width },
        ...(sheets ? { sheets } : {}),
      });
    } catch {
      // Corrupt/partial file from an interrupted upload — skip it.
    }
  }
  return registry;
}

/** Load a project's uploads from disk once per process, then reuse the registry. */
export async function ensureProjectFiles(projectId: string): Promise<Map<string, StoredFile>> {
  const key = projectDir(projectId);
  const existing = registries.get(key);
  if (existing) return existing;
  const inFlight = loading.get(key);
  if (inFlight) return inFlight;
  const promise = loadProjectFiles(projectId).then(
    (registry) => {
      registries.set(key, registry);
      loading.delete(key);
      return registry;
    },
    (err) => {
      loading.delete(key);
      throw err;
    },
  );
  loading.set(key, promise);
  return promise;
}

/** Drop cached file metadata for a deleted project. */
export function forgetProjectFiles(projectId: string): void {
  const key = projectDir(projectId);
  registries.delete(key);
  loading.delete(key);
}

export function detectFormat(fileName: string): FileFormat | null {
  return EXT_TO_FORMAT[extname(fileName).toLowerCase()] ?? null;
}

/** Registry lookup used by the flow engine to resolve `source` nodes (after ensureProjectFiles). */
export function getStoredFile(projectId: string, fileId: string): StoredFile | undefined {
  return registries.get(projectDir(projectId))?.get(fileId);
}

export async function listStoredFiles(projectId: string): Promise<FileInfo[]> {
  const registry = await ensureProjectFiles(projectId);
  return [...registry.values()].map((f) => ({
    fileId: f.fileId,
    fileName: f.fileName,
    format: f.format,
    schema: f.schema,
    shape: f.shape,
    ...(f.sheets ? { sheets: f.sheets } : {}),
  }));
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

export async function saveUpload(
  projectId: string,
  input: {
    originalName: string;
    buffer: Buffer;
    previewLimit?: number;
  },
): Promise<UploadedFile> {
  if (input.buffer.byteLength === 0) {
    throw new HttpError(422, "Uploaded file is empty.");
  }

  const format = detectFormat(input.originalName);
  if (!format) {
    throw new HttpError(
      415,
      `Unsupported file type "${extname(input.originalName) || "(no extension)"}". Supported: .csv, .json, .ndjson, .parquet, .xlsx.`,
    );
  }

  const registry = await ensureProjectFiles(projectId);
  const dir = projectUploadsDir(projectId);
  await mkdir(dir, { recursive: true });

  const fileId = randomUUID();
  const ext = extname(input.originalName).toLowerCase();
  const path = join(dir, `${fileId}${ext}`);
  await writeFile(path, input.buffer);

  try {
    const { df, sheets } =
      format === "xlsx"
        ? await readExcelWorkbook(path).then((r) => ({ df: r.frame, sheets: r.sheets }))
        : { df: await readFrame(path, format), sheets: undefined };
    const schema = frameSchema(df);
    const shape: FrameShape = { rows: df.height, columns: df.width };
    const stored: StoredFile = {
      fileId,
      fileName: input.originalName,
      format,
      path,
      schema,
      shape,
      ...(sheets ? { sheets } : {}),
    };
    registry.set(fileId, stored);

    const manifest = await readManifest(projectId);
    manifest[fileId] = { fileName: input.originalName, format };
    await writeManifest(projectId, manifest);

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

export async function deleteStoredFile(projectId: string, fileId: string): Promise<void> {
  const registry = await ensureProjectFiles(projectId);
  const stored = registry.get(fileId);
  if (!stored) throw new HttpError(404, `Unknown file: ${fileId}`);
  registry.delete(fileId);
  await unlink(stored.path).catch(() => undefined);
  const manifest = await readManifest(projectId);
  if (fileId in manifest) {
    delete manifest[fileId];
    await writeManifest(projectId, manifest);
  }
}

export async function getFileInfo(projectId: string, fileId: string) {
  const registry = await ensureProjectFiles(projectId);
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

/** Read a stored file's raw bytes plus display name/format for download. */
export async function readStoredFileDownload(
  projectId: string,
  fileId: string,
): Promise<{ fileName: string; format: FileFormat; buffer: Buffer }> {
  const registry = await ensureProjectFiles(projectId);
  const stored = registry.get(fileId);
  if (!stored) throw new HttpError(404, `Unknown file: ${fileId}`);
  const buffer = await readFile(stored.path).catch(() => null);
  if (!buffer) throw new HttpError(404, `Stored file is missing: ${fileId}`);
  return { fileName: stored.fileName, format: stored.format, buffer };
}

export async function getFilePreview(
  projectId: string,
  fileId: string,
  previewLimit?: unknown,
): Promise<PreviewPayload> {
  const registry = await ensureProjectFiles(projectId);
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
