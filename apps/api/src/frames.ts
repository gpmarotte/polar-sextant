import { readFile } from "node:fs/promises";
import ExcelJS from "exceljs";
import pl from "nodejs-polars";
import type {
  ColumnSchema,
  ExcelReadOptions,
  ExportFormat,
  FileFormat,
  PreviewPayload,
} from "@polar-sextant/flow";
import { DEFAULT_PREVIEW_ROWS, MAX_PREVIEW_ROWS } from "@polar-sextant/flow";

export type Frame = ReturnType<typeof pl.readCSV>;

export const DEFAULT_PREVIEW_LIMIT = DEFAULT_PREVIEW_ROWS;

export async function readFrame(path: string, format: FileFormat): Promise<Frame> {
  switch (format) {
    case "csv":
      return pl.readCSV(path);
    case "parquet":
      return pl.readParquet(path);
    case "json":
      return pl.readJSON(path, { format: "json" });
    case "ndjson": {
      // nodejs-polars 0.26.2's native binding lacks readJsonLines (the
      // `format: "lines"` path throws "method is not a function"), so parse
      // NDJSON lines in JS and hand plain records to readRecords.
      const text = await readFile(path, "utf8");
      const records: Record<string, unknown>[] = [];
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          throw new Error(`Invalid JSON on line ${i + 1}`);
        }
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          throw new Error(`Line ${i + 1} is not a JSON object`);
        }
        records.push(parsed as Record<string, unknown>);
      }
      if (records.length === 0) throw new Error("No NDJSON records found");
      return pl.readRecords(records);
    }
    case "xlsx":
      // nodejs-polars 0.26.2 has no Excel reader; parse via ExcelJS and
      // bridge rows into readRecords (same pattern as NDJSON above).
      return (await readExcelWorkbook(path)).frame;
  }
}

/** Flatten an ExcelJS cell value to a plain scalar (formula/hyperlink/rich-text aware). */
function flattenExcelCell(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value;
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>;
    if ("result" in rec) return flattenExcelCell(rec.result); // formula cell
    if (Array.isArray(rec.richText)) {
      return rec.richText
        .map((part) => String((part as { text?: unknown })?.text ?? ""))
        .join("");
    }
    if (typeof rec.text === "string") return rec.text; // hyperlink cell
    if ("error" in rec) return null; // error cell (#DIV/0!, …)
    return String(value);
  }
  return value;
}

function isEmptyExcelCell(value: unknown): boolean {
  return value === null || value === undefined || value === "";
}

export interface ExcelWorkbookRead {
  frame: Frame;
  sheets: string[];
}

/**
 * Read one worksheet of an `.xlsx` workbook into a frame, applying the
 * `excelSource` options (skip rows → drop empty rows/cols → header naming
 * → row limit). Also returns every worksheet name for pickers.
 */
export async function readExcelWorkbook(
  path: string,
  options: ExcelReadOptions = {},
): Promise<ExcelWorkbookRead> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(path);
  const sheets = workbook.worksheets.map((ws) => ws.name);
  const worksheet = options.sheet
    ? workbook.getWorksheet(options.sheet)
    : workbook.worksheets[0];
  if (!worksheet) {
    throw new Error(
      options.sheet
        ? `Worksheet "${options.sheet}" not found. Available sheets: ${sheets.join(", ") || "(none)"}`
        : "Workbook has no worksheets",
    );
  }

  // Flatten every row (1-indexed sparse values), padded to a common width.
  const rawRows: unknown[][] = [];
  worksheet.eachRow({ includeEmpty: true }, (row) => {
    const values = row.values as unknown[];
    rawRows.push(values.slice(1).map((v) => flattenExcelCell(v)));
  });
  const width = rawRows.reduce((max, r) => Math.max(max, r.length), 0);
  let rows = rawRows.map((r) =>
    Array.from({ length: width }, (_, i) => (i < r.length ? (r[i] ?? null) : null)),
  );

  const skipRows = options.skipRows ?? 0;
  if (skipRows > 0) rows = rows.slice(skipRows);

  const dropEmptyRows = options.dropEmptyRows ?? true;
  if (dropEmptyRows) {
    rows = rows.filter((r) => r.some((c) => !isEmptyExcelCell(c)));
  }

  let keepCols = Array.from({ length: width }, (_, i) => i);
  const dropEmptyCols = options.dropEmptyCols ?? true;
  if (dropEmptyCols) {
    keepCols = keepCols.filter((i) => rows.some((r) => !isEmptyExcelCell(r[i])));
  }
  rows = rows.map((r) => keepCols.map((i) => r[i] ?? null));

  const hasHeader = options.hasHeader ?? true;
  let names: string[];
  let dataRows: unknown[][];
  if (hasHeader) {
    const headerRow = rows[0] ?? [];
    const seen = new Map<string, number>();
    names = keepCols.map((_, i) => {
      const cell = headerRow[i];
      const base =
        cell === null || cell === undefined || String(cell) === ""
          ? `column_${i}`
          : String(cell);
      const count = (seen.get(base) ?? 0) + 1;
      seen.set(base, count);
      return count === 1 ? base : `${base}_${count}`;
    });
    dataRows = rows.slice(1);
  } else {
    names = keepCols.map((_, i) => `column_${i}`);
    dataRows = rows;
  }
  if (options.nRows !== undefined) dataRows = dataRows.slice(0, options.nRows);

  if (names.length === 0 || (dataRows.length === 0 && !hasHeader)) {
    throw new Error(`No data found in worksheet "${worksheet.name}"`);
  }

  const records = dataRows.map((row) =>
    Object.fromEntries(names.map((name, i) => [name, row[i] ?? null])),
  );
  const frame =
    records.length > 0
      ? pl.readRecords(records)
      : pl.DataFrame(Object.fromEntries(names.map((n) => [n, pl.Series(n, [])])));
  return { frame: frame as Frame, sheets };
}

/** Read one worksheet of an `.xlsx` workbook (see `readExcelWorkbook`). */
export async function readExcelFrame(
  path: string,
  options: ExcelReadOptions = {},
): Promise<Frame> {
  return (await readExcelWorkbook(path, options)).frame;
}

/** Neutral type hint for a database column, mapped by each driver. */
export type DbDtype = "bool" | "int64" | "float64" | "datetime" | "string";

export interface DbFieldInfo {
  name: string;
  dtype: DbDtype;
}

/**
 * Build a Polars frame from database query results, column-wise from the
 * driver-reported fields so the schema is correct even for zero rows
 * (and when leading values are null). Drivers hand us canonical values
 * (null, boolean, number, bigint, string, Date) and a per-column dtype
 * hint. Type policy (v1): integers → Int64 (64-bit ints arrive as
 * BigInt), floats → Float64, timestamps → Datetime(ms); everything else
 * (text, numeric, date, uuid, json) stays String — precision-safe for
 * numeric, and castable downstream with a `cast` expression. Duplicate
 * result column names collapse (Polars frames cannot hold duplicates
 * anyway).
 */
export function frameFromRows(rows: Record<string, unknown>[], fields: DbFieldInfo[]): Frame {
  const columns: Record<string, unknown> = {};
  for (const field of fields) {
    const values = rows.map((row) => {
      const value = row[field.name];
      if (value === null || value === undefined) return null;
      if (typeof value === "object" && !(value instanceof Date) && !(value instanceof Uint8Array)) {
        return JSON.stringify(value);
      }
      return value;
    });
    columns[field.name] = dbSeries(field.name, values, field.dtype);
  }
  return pl.DataFrame(columns) as Frame;
}

function dbSeries(name: string, values: unknown[], dtype: DbDtype): unknown {
  // Explicit dtypes only for empty/all-null columns (schema must still be
  // right); with values present, let the binding infer — passing Int64
  // explicitly alongside BigInt values silently yields nulls in
  // nodejs-polars 0.26.2, while inference preserves them exactly.
  const allNull = values.every((v) => v === null);
  if (!allNull) return pl.Series(name, values);
  switch (dtype) {
    case "bool":
      return pl.Series(name, values, pl.Bool);
    case "int64":
      return pl.Series(name, values, pl.Int64);
    case "float64":
      return pl.Series(name, values, pl.Float64);
    case "datetime":
      return pl.Series(name, values, pl.Datetime("ms"));
    case "string":
    default:
      return pl.Series(name, values, pl.String);
  }
}

/** `DataType(Float64)` → `Float64` (complex types keep their parameters). */
export function cleanDtype(dtype: unknown): string {
  const raw = String(dtype);
  const match = raw.match(/\((.+)\)$/);
  return match ? match[1] : raw;
}

export function frameSchema(df: Frame): ColumnSchema[] {
  return df.columns.map((name, i) => ({
    name,
    dtype: cleanDtype(df.dtypes[i]),
  }));
}

export function sanitizeValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "bigint") {
    return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : value.toString();
  }
  if (value instanceof Uint8Array) return `Uint8Array(${value.byteLength} bytes)`;
  if (Array.isArray(value)) return value.map(sanitizeValue);
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, sanitizeValue(v)]),
    );
  }
  return value;
}

export function previewFromRecords(
  schema: ColumnSchema[],
  records: Record<string, unknown>[],
  totalRows?: number,
): PreviewPayload {
  return {
    schema,
    rows: records.map((row) =>
      Object.fromEntries(Object.entries(row).map(([k, v]) => [k, sanitizeValue(v)])),
    ),
   ...(totalRows !== undefined ? { totalRows } : {}),
  };
}

/** Bounded preview of an already-materialized frame. */
export function previewFromFrame(df: Frame, limit: number): PreviewPayload {
  return previewFromRecords(
    frameSchema(df),
    df.head(limit).toRecords() as Record<string, unknown>[],
    df.height,
  );
}

/** Serialize a full frame for download export. */
export function serializeFrame(df: Frame, format: ExportFormat): Buffer {
  switch (format) {
    case "csv":
      return df.writeCSV();
    case "json":
      return df.writeJSON({ format: "json" });
    case "ndjson":
      return df.writeJSON({ format: "lines" });
    case "parquet":
      return df.writeParquet();
  }
}

export function clampPreviewLimit(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_PREVIEW_LIMIT;
  // 0 (or an empty string, which Number() also maps to 0) means "no limit":
  // return everything up to the hard cap. Absent/invalid values fall back to
  // the default above (Number(undefined) is NaN).
  if (n === 0) return MAX_PREVIEW_ROWS;
  return Math.min(Math.floor(n), MAX_PREVIEW_ROWS);
}
