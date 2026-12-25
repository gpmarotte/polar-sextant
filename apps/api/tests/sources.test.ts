import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Flow, FlowNode } from "@polar-sextant/flow";
import { FlowSchema, generatePythonCode, generateTypeScriptCode } from "@polar-sextant/flow";
import {
  createConnection,
  deleteConnection,
  executeSql,
  fetchRows,
  getConnection,
  insertRows,
  listColumns,
  listTables,
  listConnections,
  testConnection,
  testStoredConnection,
  toDbObjects,
  updateConnection,
} from "../src/connections.js";
import { runFlow } from "../src/flow/engine.js";
import type { FlowSources } from "../src/flow/engine.js";
import { FlowError } from "../src/flow/errors.js";
import { validateFlow } from "../src/flow/validate.js";
import { frameFromRows, frameSchema } from "../src/frames.js";

const dbSource = (id: string, connectionId = "pg1"): FlowNode => ({
  id,
  type: "dbQuery",
  data: { connectionId, query: "SELECT order_id, category, price FROM orders" },
});
const out = (): FlowNode => ({ id: "out", type: "output", data: {} });
const flowOf = (nodes: FlowNode[], edges: Flow["edges"]): Flow => ({ version: 1, nodes, edges });

const stubSources = (overrides: Partial<FlowSources> = {}): FlowSources => ({
  resolveFile: (fileId) => {
    throw new FlowError(400, `Unknown source file "${fileId}".`);
  },
  fetchRows: async () => ({
    rows: [
      { order_id: 1, category: "fruit", price: 1.5 },
      { order_id: 2, category: "veg", price: 2.0 },
    ],
    fields: [
      { name: "order_id", dtype: "int64" },
      { name: "category", dtype: "string" },
      { name: "price", dtype: "float64" },
    ],
  }),
  insertRows: async (_connectionId, _table, _targets, rows) => ({ inserted: rows.length }),
  executeSql: async () => ({ rowsAffected: 0 }),
  fileExists: () => false,
  connectionExists: (id) => id === "pg1",
  ...overrides,
});

describe("dbQuery source validation", () => {
  it("rejects an unknown connectionId", () => {
    const flow = flowOf([dbSource("db", "nope"), out()], [{ source: "db", target: "out" }]);
    expect(() => validateFlow(flow, stubSources())).toThrowError(
      expect.objectContaining({ status: 400, nodeId: "db" }),
    );
  });

  it("accepts a known connectionId", () => {
    const flow = flowOf([dbSource("db"), out()], [{ source: "db", target: "out" }]);
    expect(() => validateFlow(flow, stubSources())).not.toThrow();
  });
});

describe("dbTable source validation and execution", () => {
  const tableSource = (
    id: string,
    overrides: Partial<FlowNode["data"]> = {},
    connectionId = "pg1",
  ): FlowNode => ({
    id,
    type: "dbTable",
    data: {
      connectionId,
      schema: "public",
      name: "orders",
      objectType: "table",
      ...(overrides as Record<string, unknown>),
    },
  });

  it("rejects an unknown connectionId", () => {
    const flow = flowOf(
      [tableSource("tbl", {}, "missing"), out()],
      [{ source: "tbl", target: "out" }],
    );
    expect(() => validateFlow(flow, stubSources())).toThrowError(
      expect.objectContaining({ status: 400, nodeId: "tbl" }),
    );
  });

  it("rejects incoming edges to a dbTable node", () => {
    const flow = flowOf(
      [
        { id: "src", type: "source", data: { fileId: "f" } },
        tableSource("tbl"),
        out(),
      ],
      [
        { source: "src", target: "tbl" },
        { source: "tbl", target: "out" },
      ],
    );
    expect(() => validateFlow(flow, stubSources())).toThrowError(/incoming edges/);
  });

  it("rejects non-identifier schema and object names at parse time", () => {
    const flow = flowOf(
      [tableSource("tbl", { schema: "public; DROP TABLE x" }), out()],
      [{ source: "tbl", target: "out" }],
    );
    expect(FlowSchema.safeParse(flow).success).toBe(false);
    expect(
      FlowSchema.safeParse(
        flowOf([tableSource("tbl", { name: "bad name" }), out()], [
          { source: "tbl", target: "out" },
        ]),
      ).success,
    ).toBe(false);
  });

  it("reads the full contents with a dialect-quoted SELECT *", async () => {
    const queries: Array<{ connectionId: string; sql: string }> = [];
    const sources = stubSources({
      fetchRows: async (connectionId, sql) => {
        queries.push({ connectionId, sql });
        return {
          rows: [{ order_id: 1, category: "fruit", price: 1.5 }],
          fields: [
            { name: "order_id", dtype: "int64" },
            { name: "category", dtype: "string" },
            { name: "price", dtype: "float64" },
          ],
        };
      },
    });
    const flow = flowOf(
      [tableSource("tbl", { schema: "sales", name: "orders_view", objectType: "view" }), out()],
      [{ source: "tbl", target: "out" }],
    );
    const result = await runFlow(flow, sources);
    expect(queries).toEqual([
      { connectionId: "pg1", sql: 'SELECT * FROM "sales"."orders_view"' },
    ]);
    expect(result.preview.rows).toEqual([{ order_id: 1, category: "fruit", price: 1.5 }]);
  });

  it("quotes identifiers with brackets on SQL Server connections", async () => {
    const queries: string[] = [];
    const sources = stubSources({
      connectionExists: (id) => id === "ms1",
      connectionKind: (id) => (id === "ms1" ? "sqlserver" : "postgres"),
      fetchRows: async (_connectionId, sql) => {
        queries.push(sql);
        return { rows: [], fields: [{ name: "id", dtype: "int64" }] };
      },
    });
    const flow = flowOf(
      [tableSource("tbl", { schema: "dbo", name: "Orders" }, "ms1"), out()],
      [{ source: "tbl", target: "out" }],
    );
    await runFlow(flow, sources);
    expect(queries).toEqual(["SELECT * FROM [dbo].[Orders]"]);
  });
});

describe("table/view catalog filtering", () => {
  it("keeps only valid table and view rows with plain identifiers", () => {
    expect(
      toDbObjects([
        { schema: "public", name: "orders", objectType: "table" },
        { schema: "analytics", name: "orders_view", objectType: "view" },
        { schema: "public", name: "has space", objectType: "table" },
        { schema: "bad-schema", name: "orders", objectType: "table" },
        { schema: "public", name: "seq", objectType: "sequence" },
      ]),
    ).toEqual([
      { schema: "public", name: "orders", objectType: "table" },
      { schema: "analytics", name: "orders_view", objectType: "view" },
    ]);
  });
});

describe("dbQuery source execution (stubbed fetcher)", () => {
  it("materializes query rows into a frame", async () => {
    const filter: FlowNode = {
      id: "f",
      type: "filter",
      data: { conditions: [{ column: "category", op: "eq", value: { kind: "literal", value: "fruit" } }] },
    };
    const flow = flowOf(
      [dbSource("db"), filter, out()],
      [
        { source: "db", target: "f" },
        { source: "f", target: "out" },
      ],
    );
    const result = await runFlow(flow, stubSources());
    expect(result.preview.rows).toEqual([{ order_id: 1, category: "fruit", price: 1.5 }]);
    expect(result.schema.map((c) => c.name)).toEqual(["order_id", "category", "price"]);
  });

  it("surfaces fetcher failures as node errors", async () => {
    const flow = flowOf([dbSource("db"), out()], [{ source: "db", target: "out" }]);
    const sources = stubSources({
      fetchRows: async () => {
        throw new Error("connection refused");
      },
    });
    await expect(runFlow(flow, sources)).rejects.toMatchObject({ status: 422, nodeId: "db" });
  });
});

describe("frameFromRows", () => {
  it("builds a correctly-typed empty frame from fields", () => {
    const frame = frameFromRows([], [
      { name: "id", dtype: "int64" },
      { name: "active", dtype: "bool" },
      { name: "price", dtype: "string" },
      { name: "day", dtype: "string" },
      { name: "label", dtype: "string" },
    ]);
    expect(frame.height).toBe(0);
    expect(frameSchema(frame)).toEqual([
      { name: "id", dtype: "Int64" },
      { name: "active", dtype: "Bool" },
      { name: "price", dtype: "String" },
      { name: "day", dtype: "String" },
      { name: "label", dtype: "String" },
    ]);
  });

  it("preserves int8 precision via BigInt", () => {
    const frame = frameFromRows([{ big: 9007199254740993n }], [{ name: "big", dtype: "int64" }]);
    const records = frame.toRecords() as Record<string, unknown>[];
    expect(String(records[0]?.["big"])).toBe("9007199254740993");
  });
});

describe("connection vault store", () => {
  const projectId = "test-project";
  let dir: string;
  const prevEnv = process.env.POLAR_SEXTANT_DATA_DIR;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "polar-sextant-connections-"));
    process.env.POLAR_SEXTANT_DATA_DIR = dir;
  });

  afterAll(async () => {
    if (prevEnv === undefined) delete process.env.POLAR_SEXTANT_DATA_DIR;
    else process.env.POLAR_SEXTANT_DATA_DIR = prevEnv;
    await rm(dir, { recursive: true, force: true });
  });

  const input = {
    kind: "postgres" as const,
    name: "Local analytics",
    host: "127.0.0.1",
    port: 5432,
    database: "analytics",
    user: "analyst",
    password: "s3cret",
    ssl: false,
  };

  it("creates, lists (without password), updates and deletes connections", async () => {
    const created = await createConnection(projectId, input);
    expect(created.name).toBe("Local analytics");
    expect(created.hasPassword).toBe(true);
    expect(created).not.toHaveProperty("password");
    expect(getConnection(projectId, created.id)?.password).toBe("s3cret");
    expect((await listConnections(projectId)).map((c) => c.id)).toContain(created.id);

    // Empty password on update keeps the stored one.
    const updated = await updateConnection(projectId, created.id, {
      ...input,
      name: "Renamed",
      password: "",
    });
    expect(updated.name).toBe("Renamed");
    expect(getConnection(projectId, created.id)?.password).toBe("s3cret");

    const rotated = await updateConnection(projectId, created.id, {
      ...input,
      password: "new-pass",
    });
    expect(rotated.hasPassword).toBe(true);
    expect(getConnection(projectId, created.id)?.password).toBe("new-pass");

    await deleteConnection(projectId, created.id);
    expect(getConnection(projectId, created.id)).toBeUndefined();
    expect((await listConnections(projectId)).map((c) => c.id)).not.toContain(created.id);
    await expect(deleteConnection(projectId, created.id)).rejects.toMatchObject({ status: 404 });
  });

  it("reports unreachable connections without hanging", async () => {
    await expect(
      testConnection({ ...input, port: 1, name: "Bad" }),
    ).rejects.toThrowError(/Connection failed/);
    await expect(testStoredConnection(projectId, "missing-id")).rejects.toMatchObject({
      status: 404,
    });
  });
});

describe("codegen for postgres sources", () => {
  const flow: Flow = {
    version: 1,
    nodes: [dbSource("db1"), out()],
    edges: [{ source: "db1", target: "out" }],
  };
  const sources = new Map([["pg1", { fileName: "Analytics DB", connectionName: "Analytics DB" }]]);

  it("emits a pg client snippet (TS)", () => {
    const ts = generateTypeScriptCode(flow, sources);
    expect(ts).toContain('import { Client } from "pg";');
    expect(ts).toContain("POLAR_SEXTANT_DATABASE_URL");
    expect(ts).toContain("SELECT order_id, category, price FROM orders");
    expect(ts).toContain("await pgClient.end();");
  });

  it("emits read_database_uri (Python)", () => {
    const py = generatePythonCode(flow, sources);
    expect(py).toContain("import os");
    expect(py).toContain("pl.read_database_uri");
    expect(py).toContain('os.environ["POLAR_SEXTANT_DATABASE_URL"]');
    expect(py).toContain("connectorx");
  });
});

describe("codegen for SQL Server sources", () => {
  const flow: Flow = {
    version: 1,
    nodes: [dbSource("db1", "mssql1"), out()],
    edges: [{ source: "db1", target: "out" }],
  };
  const sources = new Map([
    [
      "mssql1",
      { fileName: "Analytics", connectionName: "Analytics", connectionKind: "sqlserver" as const },
    ],
  ]);

  it("emits a mssql pool snippet (TS)", () => {
    const ts = generateTypeScriptCode(flow, sources);
    expect(ts).toContain('import sql from "mssql";');
    expect(ts).toContain("mssqlPool.request().query");
    expect(ts).toContain("POLAR_SEXTANT_MSSQL_SERVER");
    expect(ts).toContain("await mssqlPool.close();");
    expect(ts).not.toContain("pgClient");
  });

  it("emits read_database_uri with the mssql scheme (Python)", () => {
    const py = generatePythonCode(flow, sources);
    expect(py).toContain("pl.read_database_uri");
    expect(py).toContain("mssql://user:password@server:port/database");
  });
});

const pgUrl = process.env.POLAR_SEXTANT_TEST_PG_URL;

describe.skipIf(!pgUrl)("postgres integration (live)", () => {
  it("runs a flow against a real Postgres via the vault store", async () => {
    const { Pool } = await import("pg");
    const url = new URL(pgUrl!);
    const projectId = "pg-test-project";
    const dir = await mkdtemp(join(tmpdir(), "polar-sextant-pg-test-"));
    process.env.POLAR_SEXTANT_DATA_DIR = dir;
    const pool = new Pool({ connectionString: pgUrl });
    let connectionId: string | undefined;
    try {
      await pool.query("DROP TABLE IF EXISTS psx_orders");
      await pool.query(
        "CREATE TABLE psx_orders (order_id bigint PRIMARY KEY, category text, price numeric)",
      );
      await pool.query(
        "INSERT INTO psx_orders VALUES (1, 'fruit', 1.50), (2, 'veg', 2.00), (3, 'fruit', 3.25)",
      );
      const created = await createConnection(projectId, {
        kind: "postgres" as const,
        name: "Integration PG",
        host: url.hostname,
        port: Number(url.port || 5432),
        database: url.pathname.slice(1),
        user: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
        ssl: false,
      });
      connectionId = created.id;
      const sources: FlowSources = {
        resolveFile: () => {
          throw new FlowError(400, "no files in this test");
        },
        fetchRows: (id, query) => fetchRows(projectId, id, query),
        insertRows: (id, table, targets, rows) =>
          insertRows(projectId, id, table, targets, rows),
        executeSql: (id, sql) => executeSql(projectId, id, sql),
        fileExists: () => false,
        connectionExists: (id) => id === connectionId,
      };
      const flow = flowOf(
        [
          {
            id: "db",
            type: "dbQuery",
            data: {
              connectionId: created.id,
              query: "SELECT order_id, category, price FROM psx_orders ORDER BY order_id",
            },
          },
          out(),
        ],
        [{ source: "db", target: "out" }],
      );
      const result = await runFlow(flow, sources);
      expect(result.preview.rows).toEqual([
        { order_id: 1, category: "fruit", price: "1.50" },
        { order_id: 2, category: "veg", price: "2.00" },
        { order_id: 3, category: "fruit", price: "3.25" },
      ]);
      await testStoredConnection(projectId, created.id);
      expect(await listTables(projectId, created.id)).toContain("public.psx_orders");
      expect(await listColumns(projectId, created.id, "public.psx_orders")).toEqual([
        "order_id",
        "category",
        "price",
      ]);
      expect(await listColumns(projectId, created.id, "psx_orders")).toEqual([
        "order_id",
        "category",
        "price",
      ]);
      expect(await listColumns(projectId, created.id, "public.missing_table")).toEqual([]);
    } finally {
      if (connectionId) await deleteConnection(projectId, connectionId).catch(() => undefined);
      await pool.query("DROP TABLE IF EXISTS psx_orders").catch(() => undefined);
      await pool.end().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  });
});
