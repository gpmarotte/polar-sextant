import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Pool, Client, types } from "pg";
import sql from "mssql";
import type { DbConnectionInfo, DbConnectionInput, DbObjectInfo } from "@polar-sextant/flow";
import { HttpError } from "./errors.js";
import type { DbDtype, DbFieldInfo } from "./frames.js";
import { projectConnectionsDir, projectDir } from "./projects.js";

// int8 (OID 20) arrives as a string by default; parse to BigInt so Polars
// sees exact Int64/UInt64 values instead of text.
types.setTypeParser(20, (value: string) => BigInt(value));

/** Full stored Postgres record (includes the password — never sent to clients). */
export interface PostgresRecord {
  id: string;
  name: string;
  kind: "postgres";
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  ssl: boolean;
}

/** Full stored SQL Server record (includes the password — never sent to clients). */
export interface SqlServerRecord {
  id: string;
  name: string;
  kind: "sqlserver";
  server: string;
  database: string;
  user: string;
  password: string;
  encrypt: boolean;
  trustServerCertificate: boolean;
}

export type DbConnectionRecord = PostgresRecord | SqlServerRecord;

/**
 * Project database connection vault: JSON files under
 * `<data>/projects/<projectId>/connections/<id>.json` plus an in-memory
 * registry loaded once per project. The data dir is resolved per call so
 * tests can stub `POLAR_SEXTANT_DATA_DIR`. Passwords are stored on disk in
 * plaintext — acceptable for a local desktop app, but worth knowing: `data/`
 * is sensitive and must not be shared.
 */
const registries = new Map<string, Map<string, DbConnectionRecord>>();
const loading = new Map<string, Promise<Map<string, DbConnectionRecord>>>();

type PoolEntry =
  | { kind: "postgres"; pool: Pool }
  | { kind: "sqlserver"; pool: sql.ConnectionPool };

const pools = new Map<string, PoolEntry>();

function registryKey(projectId: string): string {
  return projectDir(projectId);
}

function poolKey(projectId: string, connectionId: string): string {
  return `${registryKey(projectId)}::${connectionId}`;
}

function assertValidId(id: string): void {
  if (!/^[A-Za-z0-9-]+$/.test(id)) {
    throw new HttpError(404, `Unknown connection: ${id}`);
  }
}

export function toPublicConnection(record: DbConnectionRecord): DbConnectionInfo {
  if (record.kind === "sqlserver") {
    return {
      id: record.id,
      name: record.name,
      kind: "sqlserver",
      server: record.server,
      database: record.database,
      user: record.user,
      encrypt: record.encrypt,
      trustServerCertificate: record.trustServerCertificate,
      hasPassword: record.password.length > 0,
    };
  }
  return {
    id: record.id,
    name: record.name,
    kind: "postgres",
    host: record.host,
    port: record.port,
    database: record.database,
    user: record.user,
    ssl: record.ssl,
    hasPassword: record.password.length > 0,
  };
}

async function loadProjectConnections(
  projectId: string,
): Promise<Map<string, DbConnectionRecord>> {
  const registry = new Map<string, DbConnectionRecord>();
  const dir = projectConnectionsDir(projectId);
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return registry;
  }
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    try {
      const raw = JSON.parse(
        await readFile(join(dir, entry), "utf8"),
      ) as Partial<DbConnectionRecord> & { id?: string };
      if (raw && typeof raw.id === "string") {
        // Records written before the multi-DB vault had no `kind`; those are Postgres.
        registry.set(raw.id, { ...raw, kind: raw.kind ?? "postgres" } as DbConnectionRecord);
      }
    } catch {
      // Skip corrupt/unreadable records.
    }
  }
  return registry;
}

/** Load a project's connection vault from disk once per process, then reuse it. */
export async function ensureProjectConnections(
  projectId: string,
): Promise<Map<string, DbConnectionRecord>> {
  const key = registryKey(projectId);
  const existing = registries.get(key);
  if (existing) return existing;
  const inFlight = loading.get(key);
  if (inFlight) return inFlight;
  const promise = loadProjectConnections(projectId).then(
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

/** End this project's pools and drop its registry cache (used on project delete). */
export function forgetProjectConnections(projectId: string): void {
  const key = registryKey(projectId);
  const prefix = `${key}::`;
  for (const [id, entry] of [...pools.entries()]) {
    if (!id.startsWith(prefix)) continue;
    pools.delete(id);
    if (entry.kind === "sqlserver") {
      void entry.pool.close().catch(() => undefined);
    } else {
      void entry.pool.end().catch(() => undefined);
    }
  }
  registries.delete(key);
  loading.delete(key);
}

export async function listConnections(projectId: string): Promise<DbConnectionInfo[]> {
  const registry = await ensureProjectConnections(projectId);
  return [...registry.values()]
    .map(toPublicConnection)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Internal lookup (includes password) for the engine/server resolvers. */
export function getConnection(
  projectId: string,
  id: string,
): DbConnectionRecord | undefined {
  return registries.get(registryKey(projectId))?.get(id);
}

export function connectionExists(projectId: string, id: string): boolean {
  return registries.get(registryKey(projectId))?.has(id) ?? false;
}

async function writeRecord(projectId: string, record: DbConnectionRecord): Promise<void> {
  const dir = projectConnectionsDir(projectId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${record.id}.json`), JSON.stringify(record, null, 2));
}

function endPool(projectId: string, id: string): void {
  const key = poolKey(projectId, id);
  const entry = pools.get(key);
  if (!entry) return;
  pools.delete(key);
  if (entry.kind === "sqlserver") {
    void entry.pool.close().catch(() => undefined);
  } else {
    void entry.pool.end().catch(() => undefined);
  }
}

function postgresPoolFor(projectId: string, record: PostgresRecord): Pool {
  const key = poolKey(projectId, record.id);
  const entry = pools.get(key);
  if (entry?.kind === "postgres") return entry.pool;
  const pool = new Pool({
    host: record.host,
    port: record.port,
    database: record.database,
    user: record.user,
    password: record.password,
    ssl: record.ssl ? { rejectUnauthorized: false } : undefined,
    max: 4,
  });
  // Idle-client errors must not crash the server process.
  pool.on("error", () => undefined);
  pools.set(key, { kind: "postgres", pool });
  return pool;
}

function sqlServerPoolFor(projectId: string, record: SqlServerRecord): sql.ConnectionPool {
  const key = poolKey(projectId, record.id);
  const entry = pools.get(key);
  if (entry?.kind === "sqlserver") return entry.pool;
  const pool = new sql.ConnectionPool({
    server: record.server,
    database: record.database,
    user: record.user,
    password: record.password,
    options: {
      encrypt: record.encrypt,
      trustServerCertificate: record.trustServerCertificate,
    },
    pool: { min: 0, max: 4 },
  });
  pool.on("error", () => undefined);
  pools.set(key, { kind: "sqlserver", pool });
  return pool;
}

function toRecord(id: string, input: DbConnectionInput, fallbackPassword: string): DbConnectionRecord {
  const password = input.password ? input.password : fallbackPassword;
  if (input.kind === "sqlserver") {
    return {
      id,
      name: input.name,
      kind: "sqlserver",
      server: input.server,
      database: input.database,
      user: input.user,
      password,
      encrypt: input.encrypt,
      trustServerCertificate: input.trustServerCertificate,
    };
  }
  return {
    id,
    name: input.name,
    kind: "postgres",
    host: input.host,
    port: input.port,
    database: input.database,
    user: input.user,
    password,
    ssl: input.ssl,
  };
}

export async function createConnection(
  projectId: string,
  input: DbConnectionInput,
): Promise<DbConnectionInfo> {
  const registry = await ensureProjectConnections(projectId);
  const record = toRecord(randomUUID(), input, "");
  await writeRecord(projectId, record);
  registry.set(record.id, record);
  return toPublicConnection(record);
}

export async function updateConnection(
  projectId: string,
  id: string,
  input: DbConnectionInput,
): Promise<DbConnectionInfo> {
  assertValidId(id);
  const registry = await ensureProjectConnections(projectId);
  const existing = registry.get(id);
  if (!existing) throw new HttpError(404, `Unknown connection: ${id}`);
  const record = toRecord(id, input, existing.password);
  await writeRecord(projectId, record);
  registry.set(id, record);
  endPool(projectId, id);
  return toPublicConnection(record);
}

export async function deleteConnection(projectId: string, id: string): Promise<void> {
  assertValidId(id);
  const registry = await ensureProjectConnections(projectId);
  if (!registry.has(id)) throw new HttpError(404, `Unknown connection: ${id}`);
  await unlink(join(projectConnectionsDir(projectId), `${id}.json`)).catch(() => undefined);
  registry.delete(id);
  endPool(projectId, id);
}

/** Probe a (possibly unsaved) configuration with `SELECT 1`. */
export async function testConnection(input: DbConnectionInput): Promise<void> {
  if (input.kind === "sqlserver") {
    await probeSqlServer({
      server: input.server,
      database: input.database,
      user: input.user,
      password: input.password ?? "",
      encrypt: input.encrypt,
      trustServerCertificate: input.trustServerCertificate,
    });
    return;
  }
  await probePostgres({
    host: input.host,
    port: input.port,
    database: input.database,
    user: input.user,
    password: input.password ?? "",
    ssl: input.ssl ? { rejectUnauthorized: false } : undefined,
  });
}

/** Probe a saved connection (uses the stored password). */
export async function testStoredConnection(projectId: string, id: string): Promise<void> {
  assertValidId(id);
  const registry = await ensureProjectConnections(projectId);
  const record = registry.get(id);
  if (!record) throw new HttpError(404, `Unknown connection: ${id}`);
  if (record.kind === "sqlserver") {
    await probeSqlServer({
      server: record.server,
      database: record.database,
      user: record.user,
      password: record.password,
      encrypt: record.encrypt,
      trustServerCertificate: record.trustServerCertificate,
    });
    return;
  }
  await probePostgres({
    host: record.host,
    port: record.port,
    database: record.database,
    user: record.user,
    password: record.password,
    ssl: record.ssl ? { rejectUnauthorized: false } : undefined,
  });
}

async function probePostgres(config: ConstructorParameters<typeof Client>[0]): Promise<void> {
  const client = new Client(config);
  try {
    await client.connect();
    await client.query("SELECT 1");
  } catch (err) {
    const detail = err instanceof Error ? err.message.split("\n")[0].slice(0, 300) : String(err);
    throw new HttpError(400, `Connection failed: ${detail}`);
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function probeSqlServer(config: {
  server: string;
  database: string;
  user: string;
  password: string;
  encrypt: boolean;
  trustServerCertificate: boolean;
}): Promise<void> {
  const pool = new sql.ConnectionPool({
    server: config.server,
    database: config.database,
    user: config.user,
    password: config.password,
    connectionTimeout: 5000,
    requestTimeout: 5000,
    options: {
      encrypt: config.encrypt,
      trustServerCertificate: config.trustServerCertificate,
    },
  });
  try {
    await pool.connect();
    await pool.request().query("SELECT 1");
  } catch (err) {
    const detail = err instanceof Error ? err.message.split("\n")[0].slice(0, 300) : String(err);
    throw new HttpError(400, `Connection failed: ${detail}`);
  } finally {
    await pool.close().catch(() => undefined);
  }
}

export interface DbQueryResult {
  rows: Record<string, unknown>[];
  fields: DbFieldInfo[];
}

/** Run a vault source node's query through the connection's driver. */
export async function fetchRows(
  projectId: string,
  connectionId: string,
  query: string,
): Promise<DbQueryResult> {
  const registry = await ensureProjectConnections(projectId);
  const record = registry.get(connectionId);
  if (!record) throw new Error(`Unknown connection "${connectionId}".`);
  return record.kind === "sqlserver"
    ? fetchSqlServerRows(projectId, record, query)
    : fetchPostgresRows(projectId, record, query);
}

// --- Postgres driver -------------------------------------------------------

function pgDtype(oid: number): DbDtype {
  switch (oid) {
    case 16: // bool
      return "bool";
    case 20: // int8
    case 21: // int2
    case 23: // int4
      return "int64";
    case 700: // float4
    case 701: // float8
      return "float64";
    case 1114: // timestamp
    case 1184: // timestamptz
      return "datetime";
    default:
      return "string";
  }
}

async function fetchPostgresRows(
  projectId: string,
  record: PostgresRecord,
  query: string,
): Promise<DbQueryResult> {
  const result = await postgresPoolFor(projectId, record).query({ text: query });
  if (Array.isArray(result)) {
    throw new Error("Query must be a single statement.");
  }
  const fields: DbFieldInfo[] = result.fields.map((f) => ({
    name: f.name,
    dtype: pgDtype(f.dataTypeID),
  }));
  // date (OID 1082) arrives as a Date at midnight; normalize to "YYYY-MM-DD".
  const dateFields = new Set(
    result.fields.filter((f) => f.dataTypeID === 1082).map((f) => f.name),
  );
  const rows =
    dateFields.size > 0
      ? result.rows.map((row) => {
          const copy = { ...row } as Record<string, unknown>;
          for (const name of dateFields) {
            const value = copy[name];
            if (value instanceof Date) copy[name] = value.toISOString().slice(0, 10);
          }
          return copy;
        })
      : (result.rows as Record<string, unknown>[]);
  return { rows, fields };
}

// --- SQL Server driver -----------------------------------------------------

const MSSQL_INT = new Set(["Int", "SmallInt", "TinyInt", "BigInt"]);
const MSSQL_FLOAT = new Set(["Float", "Real"]);
const MSSQL_DATETIME = new Set(["DateTime", "DateTime2", "SmallDateTime"]);
const MSSQL_MONEY = new Set(["Money", "SmallMoney", "Decimal", "Numeric"]);

function mssqlTypeName(type: (() => unknown) | { type?: unknown }): string {
  const fn = typeof type === "function" ? type : type?.type;
  return typeof fn === "function" ? fn.name || "" : "";
}

function mssqlDtype(type: (() => unknown) | { type?: unknown }): DbDtype {
  const name = mssqlTypeName(type);
  if (name === "Bit") return "bool";
  if (MSSQL_INT.has(name)) return "int64";
  if (MSSQL_FLOAT.has(name)) return "float64";
  if (MSSQL_DATETIME.has(name)) return "datetime";
  return "string";
}

async function fetchSqlServerRows(
  projectId: string,
  record: SqlServerRecord,
  query: string,
): Promise<DbQueryResult> {
  const pool = sqlServerPoolFor(projectId, record);
  const result = await pool.request().query(query);
  if (Array.isArray(result.recordsets) && result.recordsets.length > 1) {
    throw new Error("Query must be a single statement.");
  }
  const recordset = result.recordset as unknown[] & {
    columns?: Record<string, { type: (() => unknown) | { type?: unknown } }>;
  };
  const columns = recordset.columns ?? {};
  const names = Object.keys(columns);
  const fields: DbFieldInfo[] = names.map((name) => ({
    name,
    dtype: mssqlDtype(columns[name].type),
  }));
  const moneyFields = new Set(
    names.filter((name) => MSSQL_MONEY.has(mssqlTypeName(columns[name].type))),
  );
  const bigintFields = new Set(
    names.filter((name) => mssqlTypeName(columns[name].type) === "BigInt"),
  );
  const dateFields = new Set(
    names.filter((name) => mssqlTypeName(columns[name].type) === "Date"),
  );
  const rows = (recordset as unknown[]).map((row) => {
    const r = row as Record<string, unknown>;
    const copy: Record<string, unknown> = { ...r };
    for (const name of names) {
      const value = copy[name];
      if (value === null || value === undefined) continue;
      if (bigintFields.has(name) && typeof value === "string") {
        copy[name] = BigInt(value);
      } else if (moneyFields.has(name) && typeof value === "number") {
        copy[name] = String(value);
      } else if (dateFields.has(name) && value instanceof Date) {
        copy[name] = value.toISOString().slice(0, 10);
      } else if (typeof value === "string") {
        // leave strings as-is
      } else if (value instanceof Date && mssqlDtype(columns[name].type) === "string") {
        // time / datetimeoffset: keep a stable ISO string
        copy[name] = value.toISOString();
      }
    }
    return copy;
  });
  return { rows, fields };
}

// --- Insert (terminal sink writes) -------------------------------------------

/** Split + validate a `name` / `schema.name` table reference. */
function tableParts(table: string): string[] {
  const parts = table.split(".");
  if (
    parts.length < 1 ||
    parts.length > 2 ||
    parts.some((p) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(p))
  ) {
    throw new Error(`Invalid table name "${table}" (expected name or schema.name).`);
  }
  return parts;
}

export function quotePgIdent(part: string): string {
  return `"${part.replaceAll('"', '""')}"`;
}

export function quoteMssqlIdent(part: string): string {
  return `[${part.replaceAll("]", "]]")}]`;
}

/**
 * Build one chunk's parameterized INSERT text. Identifiers are quoted per
 * dialect; values are always bound parameters (`$1…` for Postgres, `@p0…`
 * for SQL Server), numbered from the first placeholder of this statement.
 */
export function buildInsertText(
  kind: "postgres" | "sqlserver",
  table: string,
  targets: string[],
  rowCount: number,
): string {
  if (targets.length === 0) throw new Error("Insert needs at least one target column.");
  if (rowCount < 1) throw new Error("Insert chunk needs at least one row.");
  const quote = kind === "sqlserver" ? quoteMssqlIdent : quotePgIdent;
  const qualified = tableParts(table).map(quote).join(".");
  const columns = targets.map(quote).join(", ");
  const tuples: string[] = [];
  for (let r = 0; r < rowCount; r++) {
    const placeholders: string[] = [];
    for (let c = 0; c < targets.length; c++) {
      placeholders.push(kind === "sqlserver" ? `@p${r * targets.length + c}` : `$${r * targets.length + c + 1}`);
    }
    tuples.push(`(${placeholders.join(", ")})`);
  }
  return `INSERT INTO ${qualified} (${columns}) VALUES ${tuples.join(", ")}`;
}

/**
 * Canonicalize a frame value for binding as a DB parameter: Dates become
 * ISO strings, bigints within the safe range become numbers (beyond it,
 * strings — the target column casts), binary becomes a Buffer, and any
 * other object becomes JSON text (mirrors the read-side type policy).
 */
export function normalizeInsertValue(value: unknown): unknown {
  if (value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "bigint") {
    return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : value.toString();
  }
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (value !== null && typeof value === "object") return JSON.stringify(value);
  return value;
}

function mssqlTypeOf(value: unknown): unknown {
  if (value === null || typeof value === "string") return sql.NVarChar;
  if (typeof value === "boolean") return sql.Bit;
  if (typeof value === "number") return Number.isInteger(value) ? sql.BigInt : sql.Float;
  if (Buffer.isBuffer(value)) return sql.VarBinary(sql.MAX);
  return sql.NVarChar;
}

const PG_MAX_PARAMS = 65535;
const MSSQL_MAX_PARAMS = 2000; // comfortably under tedious' 2100 parameter limit

/**
 * Append `rows` (keyed by target column) to `table` on a vault connection,
 * in a single transaction with chunked parameterized INSERTs. Rows are
 * projected/normalized by the caller + here; a failure rolls the whole
 * batch back. An empty batch is a no-op.
 */
export async function insertRows(
  projectId: string,
  connectionId: string,
  table: string,
  targets: string[],
  rows: Record<string, unknown>[],
): Promise<{ inserted: number }> {
  const registry = await ensureProjectConnections(projectId);
  const record = registry.get(connectionId);
  if (!record) throw new Error(`Unknown connection "${connectionId}".`);
  if (targets.length === 0) throw new Error("Insert needs at least one target column.");
  tableParts(table); // validate before touching a driver (also on empty batches)
  if (rows.length === 0) return { inserted: 0 };
  const values = rows.map((row) => targets.map((t) => normalizeInsertValue(row[t])));
  return record.kind === "sqlserver"
    ? insertSqlServerRows(projectId, record, table, targets, values)
    : insertPostgresRows(projectId, record, table, targets, values);
}

async function insertPostgresRows(
  projectId: string,
  record: PostgresRecord,
  table: string,
  targets: string[],
  values: unknown[][],
): Promise<{ inserted: number }> {
  const pool = postgresPoolFor(projectId, record);
  const client = await pool.connect();
  const chunkSize = Math.min(1000, Math.max(1, Math.floor(PG_MAX_PARAMS / targets.length)));
  try {
    await client.query("BEGIN");
    for (let i = 0; i < values.length; i += chunkSize) {
      const chunk = values.slice(i, i + chunkSize);
      await client.query({
        text: buildInsertText("postgres", table, targets, chunk.length),
        values: chunk.flat(),
      });
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  return { inserted: values.length };
}

async function insertSqlServerRows(
  projectId: string,
  record: SqlServerRecord,
  table: string,
  targets: string[],
  values: unknown[][],
): Promise<{ inserted: number }> {
  const pool = sqlServerPoolFor(projectId, record);
  await pool.connect();
  const chunkSize = Math.min(500, Math.max(1, Math.floor(MSSQL_MAX_PARAMS / targets.length)));
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    for (let i = 0; i < values.length; i += chunkSize) {
      const chunk = values.slice(i, i + chunkSize);
      const request = new sql.Request(tx);
      chunk.forEach((row, r) => {
        row.forEach((value, c) => {
          request.input(`p${r * targets.length + c}`, mssqlTypeOf(value) as never, value);
        });
      });
      await request.query(buildInsertText("sqlserver", table, targets, chunk.length));
    }
    await tx.commit();
  } catch (err) {
    await tx.rollback().catch(() => undefined);
    throw err;
  }
  return { inserted: values.length };
}

// --- Table listing (insert-node lookup) --------------------------------------

/**
 * Format catalog rows as `schema.table` refs, keeping only names the insert
 * IR accepts (`InsertTableSchema`) so every listed entry is selectable.
 */
export function toTableRefs(rows: Array<{ schema: string; table: string }>): string[] {
  const valid = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/;
  return rows.map((r) => `${r.schema}.${r.table}`).filter((name) => valid.test(name));
}

/** List user tables (schema-qualified) on a vault connection, for the insert lookup. */
export async function listTables(projectId: string, connectionId: string): Promise<string[]> {
  assertValidId(connectionId);
  const registry = await ensureProjectConnections(projectId);
  const record = registry.get(connectionId);
  if (!record) throw new HttpError(404, `Unknown connection: ${connectionId}`);
  try {
    return await (record.kind === "sqlserver"
      ? listSqlServerTables(projectId, record)
      : listPostgresTables(projectId, record));
  } catch (err) {
    const detail =
      err instanceof Error ? err.message.split("\n")[0].slice(0, 300) : String(err);
    throw new HttpError(502, `Failed to list tables: ${detail}`);
  }
}

async function listPostgresTables(projectId: string, record: PostgresRecord): Promise<string[]> {
  const result = await postgresPoolFor(projectId, record).query(
    `SELECT schemaname AS schema, tablename AS table
     FROM pg_tables
     WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
     ORDER BY 1, 2`,
  );
  return toTableRefs(result.rows as Array<{ schema: string; table: string }>);
}

async function listSqlServerTables(projectId: string, record: SqlServerRecord): Promise<string[]> {
  const pool = sqlServerPoolFor(projectId, record);
  const result = await pool
    .request()
    .query(
      `SELECT TABLE_SCHEMA AS schema, TABLE_NAME AS table
       FROM INFORMATION_SCHEMA.TABLES
       WHERE TABLE_TYPE = 'BASE TABLE'
       ORDER BY 1, 2`,
    );
  return toTableRefs(result.recordset as Array<{ schema: string; table: string }>);
}

const DB_OBJECT_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Keep only table/view catalog rows whose schema and name fit the flow IR. */
export function toDbObjects(
  rows: Array<{ schema: string; name: string; objectType: string }>,
): DbObjectInfo[] {
  return rows.flatMap((row) => {
    if (!DB_OBJECT_IDENTIFIER.test(row.schema) || !DB_OBJECT_IDENTIFIER.test(row.name)) {
      return [];
    }
    if (row.objectType !== "table" && row.objectType !== "view") return [];
    return [{ schema: row.schema, name: row.name, objectType: row.objectType }];
  });
}

/** List tables and views on a vault connection, for the Table/View picker. */
export async function listObjects(
  projectId: string,
  connectionId: string,
): Promise<DbObjectInfo[]> {
  assertValidId(connectionId);
  const registry = await ensureProjectConnections(projectId);
  const record = registry.get(connectionId);
  if (!record) throw new HttpError(404, `Unknown connection: ${connectionId}`);
  try {
    return await (record.kind === "sqlserver"
      ? listSqlServerObjects(projectId, record)
      : listPostgresObjects(projectId, record));
  } catch (err) {
    const detail =
      err instanceof Error ? err.message.split("\n")[0].slice(0, 300) : String(err);
    throw new HttpError(502, `Failed to list tables and views: ${detail}`);
  }
}

async function listPostgresObjects(
  projectId: string,
  record: PostgresRecord,
): Promise<DbObjectInfo[]> {
  const result = await postgresPoolFor(projectId, record).query(
    `SELECT table_schema AS schema, table_name AS name,
       CASE WHEN table_type = 'VIEW' THEN 'view' ELSE 'table' END AS "objectType"
     FROM information_schema.tables
     WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
       AND table_type IN ('BASE TABLE', 'VIEW')
     ORDER BY 1, 3, 2`,
  );
  return toDbObjects(
    result.rows as Array<{ schema: string; name: string; objectType: string }>,
  );
}

async function listSqlServerObjects(
  projectId: string,
  record: SqlServerRecord,
): Promise<DbObjectInfo[]> {
  const pool = sqlServerPoolFor(projectId, record);
  const result = await pool
    .request()
    .query(
      `SELECT TABLE_SCHEMA AS schema, TABLE_NAME AS name,
         CASE WHEN TABLE_TYPE = 'VIEW' THEN 'view' ELSE 'table' END AS [objectType]
       FROM INFORMATION_SCHEMA.TABLES
       WHERE TABLE_TYPE IN ('BASE TABLE', 'VIEW')
       ORDER BY 1, 3, 2`,
    );
  return toDbObjects(
    result.recordset as Array<{ schema: string; name: string; objectType: string }>,
  );
}

/** List a table's columns (definition order) on a vault connection, for the insert-node column lookup. */
export async function listColumns(
  projectId: string,
  connectionId: string,
  table: string,
): Promise<string[]> {
  assertValidId(connectionId);
  const registry = await ensureProjectConnections(projectId);
  const record = registry.get(connectionId);
  if (!record) throw new HttpError(404, `Unknown connection: ${connectionId}`);
  let parts: string[];
  try {
    parts = tableParts(table);
  } catch {
    throw new HttpError(400, `Invalid table name "${table}" (expected name or schema.name).`);
  }
  try {
    return await (record.kind === "sqlserver"
      ? listSqlServerColumns(projectId, record, parts)
      : listPostgresColumns(projectId, record, parts));
  } catch (err) {
    const detail =
      err instanceof Error ? err.message.split("\n")[0].slice(0, 300) : String(err);
    throw new HttpError(502, `Failed to list columns: ${detail}`);
  }
}

async function listPostgresColumns(
  projectId: string,
  record: PostgresRecord,
  parts: string[],
): Promise<string[]> {
  // to_regclass resolves the (optionally schema-qualified) name through the
  // search_path, exactly like a query against the table would.
  const result = await postgresPoolFor(projectId, record).query(
    `SELECT a.attname AS column
     FROM pg_attribute a
     WHERE a.attrelid = to_regclass($1)
       AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY a.attnum`,
    [parts.join(".")],
  );
  return (result.rows as Array<{ column: string }>).map((r) => r.column);
}

async function listSqlServerColumns(
  projectId: string,
  record: SqlServerRecord,
  parts: string[],
): Promise<string[]> {
  const [schema, table] = parts.length === 2 ? parts : [undefined, parts[0]];
  const request = sqlServerPoolFor(projectId, record).request();
  request.input("table", sql.NVarChar, table);
  request.input("schema", sql.NVarChar, schema ?? null);
  const result = await request.query(
    `SELECT TABLE_SCHEMA AS schema, COLUMN_NAME AS column
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_NAME = @table AND (@schema IS NULL OR TABLE_SCHEMA = @schema)
     ORDER BY TABLE_SCHEMA, ORDINAL_POSITION`,
  );
  const rows = result.recordset as Array<{ schema: string; column: string }>;
  if (schema || rows.length === 0) return rows.map((r) => r.column);
  const firstSchema = rows[0].schema;
  return rows.filter((r) => r.schema === firstSchema).map((r) => r.column);
}

// --- Arbitrary SQL execution (executeSql node) --------------------------------

/**
 * Run an arbitrary SQL command through the connection's driver (the
 * `executeSql` node). Unlike `fetchRows`, any statement(s) the driver
 * accepts are passed through unchanged; returns the driver-reported
 * affected-row count when available.
 */
export async function executeSql(
  projectId: string,
  connectionId: string,
  sql: string,
): Promise<{ rowsAffected?: number }> {
  const registry = await ensureProjectConnections(projectId);
  const record = registry.get(connectionId);
  if (!record) throw new Error(`Unknown connection "${connectionId}".`);
  return record.kind === "sqlserver"
    ? executeSqlServerSql(projectId, record, sql)
    : executePostgresSql(projectId, record, sql);
}

async function executePostgresSql(
  projectId: string,
  record: PostgresRecord,
  sql: string,
): Promise<{ rowsAffected?: number }> {
  const client = await postgresPoolFor(projectId, record).connect();
  try {
    const result = await client.query({ text: sql });
    const results = Array.isArray(result) ? result : [result];
    let total: number | undefined;
    for (const r of results) {
      if (typeof r.rowCount === "number") total = (total ?? 0) + r.rowCount;
    }
    return total === undefined ? {} : { rowsAffected: total };
  } finally {
    client.release();
  }
}

async function executeSqlServerSql(
  projectId: string,
  record: SqlServerRecord,
  sql: string,
): Promise<{ rowsAffected?: number }> {
  const result = await sqlServerPoolFor(projectId, record).request().query(sql);
  const affected = result.rowsAffected ?? [];
  return affected.length > 0
    ? { rowsAffected: affected.reduce((acc, n) => acc + n, 0) }
    : {};
}
