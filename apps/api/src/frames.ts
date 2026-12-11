import { readFile } from "node:fs/promises";
import pl from "nodejs-polars";
import type {
  ColumnSchema,
  ExportFormat,
  FileFormat,
  PreviewPayload,
} from "@polar-sextant/flow";
import { MAX_PREVIEW_ROWS } from "@polar-sextant/flow";

export type Frame = ReturnType<typeof pl.readCSV>;

export const DEFAULT_PREVIEW_LIMIT = 1000;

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
  }
}

export interface PgFieldInfo {
  name: string;
  dataTypeID: number;
}

/**
 * Build a Polars frame from Postgres query results, column-wise from the
 * driver-reported fields so the schema is correct even for zero rows
 * (and when leading values are null). Type policy (v1): integers →
 * Int64 (int8 arrives as BigInt via the pg type parser), floats →
 * Float64, timestamps → Datetime(ms); everything else (text, numeric,
 * date, uuid, json) stays String — precision-safe for numeric, and
 * castable downstream with a `cast` expression. Duplicate result column
 * names collapse (Polars frames cannot hold duplicates anyway).
 */
export function frameFromPgRows(rows: Record<string, unknown>[], fields: PgFieldInfo[]): Frame {
  const columns: Record<string, unknown> = {};
  for (const field of fields) {
    const values = rows.map((row) => {
      const value = row[field.name];
      if (value === null || value === undefined) return null;
      if (field.dataTypeID === 1082 && value instanceof Date) {
        return value.toISOString().slice(0, 10);
      }
      if (typeof value === "object" && !(value instanceof Date) && !(value instanceof Uint8Array)) {
        return JSON.stringify(value);
      }
      return value;
    });
    columns[field.name] = pgSeries(field.name, values, field.dataTypeID);
  }
  return pl.DataFrame(columns) as Frame;
}

function pgSeries(name: string, values: unknown[], oid: number): unknown {
  // Explicit dtypes only for empty/all-null columns (schema must still be
  // right); with values present, let the binding infer — passing Int64
  // explicitly alongside BigInt values silently yields nulls in
  // nodejs-polars 0.26.2, while inference preserves them exactly.
  const allNull = values.every((v) => v === null);
  if (!allNull) return pl.Series(name, values);
  switch (oid) {
    case 16: // bool
      return pl.Series(name, values, pl.Bool);
    case 20: // int8
    case 21: // int2
    case 23: // int4
      return pl.Series(name, values, pl.Int64);
    case 700: // float4
    case 701: // float8
      return pl.Series(name, values, pl.Float64);
    case 1114: // timestamp
    case 1184: // timestamptz
      return pl.Series(name, values, pl.Datetime("ms"));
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
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_PREVIEW_LIMIT;
  return Math.min(Math.floor(n), MAX_PREVIEW_ROWS);
}
