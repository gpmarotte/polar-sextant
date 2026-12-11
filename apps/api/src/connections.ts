import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool, Client, types } from "pg";
import type { DbConnectionInfo, DbConnectionInput } from "@polar-sextant/flow";
import { HttpError } from "./errors.js";
import type { PgFieldInfo } from "./frames.js";

// int8 (OID 20) arrives as a string by default; parse to BigInt so Polars
// sees exact Int64/UInt64 values instead of text.
types.setTypeParser(20, (value: string) => BigInt(value));

/** Full stored record (includes the password — never sent to clients). */
export interface DbConnectionRecord {
  id: string;
  name: string;
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  ssl: boolean;
}

/**
 * Postgres connection vault: JSON files under `<data>/connections/<id>.json`
 * plus an in-memory registry rebuilt at startup (mirrors the upload
 * registry). The data dir is resolved per call so tests can stub
 * `POLAR_SEXTANT_DATA_DIR`. Passwords are stored on disk in plaintext —
 * acceptable for a local desktop app, but worth knowing: `data/` is
 * sensitive and must not be shared.
 */
function connectionsDir(): string {
  const base =
    process.env.POLAR_SEXTANT_DATA_DIR ??
    fileURLToPath(new URL("../../data", import.meta.url));
  return join(base, "connections");
}

const registry = new Map<string, DbConnectionRecord>();
const pools = new Map<string, Pool>();

function assertValidId(id: string): void {
  if (!/^[A-Za-z0-9-]+$/.test(id)) {
    throw new HttpError(404, `Unknown connection: ${id}`);
  }
}

export function toPublicConnection(record: DbConnectionRecord): DbConnectionInfo {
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

export async function initConnectionsDir(): Promise<void> {
  await mkdir(connectionsDir(), { recursive: true });
}

/** Rebuild the registry from `data/connections/*.json` left by previous runs. */
export async function rebuildConnections(): Promise<number> {
  let entries: string[];
  try {
    entries = await readdir(connectionsDir());
  } catch {
    return 0;
  }
  let restored = 0;
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    try {
      const record = JSON.parse(
        await readFile(join(connectionsDir(), entry), "utf8"),
      ) as DbConnectionRecord;
      if (record && typeof record.id === "string") {
        registry.set(record.id, record);
        restored++;
      }
    } catch {
      // Skip corrupt/unreadable records.
    }
  }
  return restored;
}

export function listConnections(): DbConnectionInfo[] {
  return [...registry.values()]
    .map(toPublicConnection)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Internal lookup (includes password) for the engine/server resolvers. */
export function getConnection(id: string): DbConnectionRecord | undefined {
  return registry.get(id);
}

export function connectionExists(id: string): boolean {
  return registry.has(id);
}

async function writeRecord(record: DbConnectionRecord): Promise<void> {
  const dir = connectionsDir();
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${record.id}.json`), JSON.stringify(record, null, 2));
}

function endPool(id: string): void {
  const pool = pools.get(id);
  if (pool) {
    pools.delete(id);
    void pool.end().catch(() => undefined);
  }
}

function poolFor(record: DbConnectionRecord): Pool {
  const existing = pools.get(record.id);
  if (existing) return existing;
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
  pools.set(record.id, pool);
  return pool;
}

function toRecord(id: string, input: DbConnectionInput, fallbackPassword: string): DbConnectionRecord {
  return {
    id,
    name: input.name,
    host: input.host,
    port: input.port,
    database: input.database,
    user: input.user,
    password: input.password ? input.password : fallbackPassword,
    ssl: input.ssl,
  };
}

export async function createConnection(input: DbConnectionInput): Promise<DbConnectionInfo> {
  const record = toRecord(randomUUID(), input, "");
  await writeRecord(record);
  registry.set(record.id, record);
  return toPublicConnection(record);
}

export async function updateConnection(
  id: string,
  input: DbConnectionInput,
): Promise<DbConnectionInfo> {
  assertValidId(id);
  const existing = registry.get(id);
  if (!existing) throw new HttpError(404, `Unknown connection: ${id}`);
  const record = toRecord(id, input, existing.password);
  await writeRecord(record);
  registry.set(id, record);
  endPool(id);
  return toPublicConnection(record);
}

export async function deleteConnection(id: string): Promise<void> {
  assertValidId(id);
  if (!registry.has(id)) throw new HttpError(404, `Unknown connection: ${id}`);
  await unlink(join(connectionsDir(), `${id}.json`)).catch(() => undefined);
  registry.delete(id);
  endPool(id);
}

function connectionConfig(input: DbConnectionInput, fallbackPassword: string) {
  return {
    host: input.host,
    port: input.port,
    database: input.database,
    user: input.user,
    password: input.password ? input.password : fallbackPassword,
    ssl: input.ssl ? { rejectUnauthorized: false } : undefined,
  };
}

async function probe(config: ConstructorParameters<typeof Client>[0]): Promise<void> {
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

/** Probe a (possibly unsaved) configuration with `SELECT 1`. */
export async function testConnection(input: DbConnectionInput): Promise<void> {
  await probe(connectionConfig(input, ""));
}

/** Probe a saved connection (uses the stored password). */
export async function testStoredConnection(id: string): Promise<void> {
  assertValidId(id);
  const record = registry.get(id);
  if (!record) throw new HttpError(404, `Unknown connection: ${id}`);
  await probe({
    host: record.host,
    port: record.port,
    database: record.database,
    user: record.user,
    password: record.password,
    ssl: record.ssl ? { rejectUnauthorized: false } : undefined,
  });
}

export interface PgQueryResult {
  rows: Record<string, unknown>[];
  fields: PgFieldInfo[];
}

/** Run a vault source node's query through the connection's pool. */
export async function fetchPostgresRows(
  connectionId: string,
  query: string,
): Promise<PgQueryResult> {
  const record = registry.get(connectionId);
  if (!record) throw new Error(`Unknown connection "${connectionId}".`);
  const result = await poolFor(record).query({ text: query });
  if (Array.isArray(result)) {
    throw new Error("Query must be a single statement.");
  }
  return {
    rows: result.rows as Record<string, unknown>[],
    fields: result.fields.map((f) => ({ name: f.name, dataTypeID: f.dataTypeID })),
  };
}
