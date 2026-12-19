import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { Flow, FlowNode } from "@polar-sextant/flow";
import { collectFlowFrame, runFlow } from "../src/flow/engine.js";
import type { FlowSources } from "../src/flow/engine.js";
import { FlowError } from "../src/flow/errors.js";
import { validateFlow } from "../src/flow/validate.js";
import {
  buildInsertText,
  createConnection,
  deleteConnection,
  listColumns,
  listTables,
  normalizeInsertValue,
  quoteMssqlIdent,
  quotePgIdent,
  toTableRefs,
} from "../src/connections.js";

interface InsertCall {
  connectionId: string;
  table: string;
  targets: string[];
  rows: Record<string, unknown>[];
}

let insertCalls: InsertCall[];
let insertError: Error | null;

const stubSources = (overrides: Partial<FlowSources> = {}): FlowSources => ({
  resolveFile: () => {
    throw new FlowError(400, "no files in this test");
  },
  fetchRows: async () => ({
    rows: [
      { order_id: 1, category: "fruit" },
      { order_id: 2, category: "veg" },
    ],
    fields: [
      { name: "order_id", dtype: "int64" as const },
      { name: "category", dtype: "string" as const },
    ],
  }),
  insertRows: async (connectionId, table, targets, rows) => {
    if (insertError) throw insertError;
    insertCalls.push({ connectionId, table, targets, rows });
    return { inserted: rows.length };
  },
  executeSql: async () => {
    throw new Error("not used in insert tests");
  },
  fileExists: () => false,
  connectionExists: (id) => id === "pg1",
  ...overrides,
});

beforeEach(() => {
  insertCalls = [];
  insertError = null;
});

const db = (id = "db"): FlowNode => ({
  id,
  type: "dbQuery",
  data: { connectionId: "pg1", query: "SELECT order_id, category FROM orders" },
});
const ins = (
  id = "ins",
  data: Partial<Extract<FlowNode, { type: "insert" }>["data"]> = {},
): FlowNode => ({
  id,
  type: "insert",
  data: { connectionId: "pg1", table: "public.orders", ...data },
});
const out = (id = "out"): FlowNode => ({ id, type: "output", data: {} });
const flowOf = (nodes: FlowNode[], edges: Flow["edges"]): Flow => ({ version: 1, nodes, edges });

/** db feeds both the insert (main) and the output (main); insert gates output via void. */
const sinkFlow = (
  insertData: Partial<Extract<FlowNode, { type: "insert" }>["data"]> = {},
  extraNodes: FlowNode[] = [],
  extraEdges: Flow["edges"] = [],
): Flow =>
  flowOf(
    [db(), ins("ins", insertData), out(), ...extraNodes],
    [
      { source: "db", target: "ins" },
      { source: "db", target: "out" },
      { source: "ins", target: "out", sourceHandle: "voidOut", targetHandle: "voidIn" },
      ...extraEdges,
    ],
  );

describe("insert node execution", () => {
  it("full run inserts identity-mapped rows once and surfaces the count", async () => {
    const result = await runFlow(sinkFlow(), stubSources());
    expect(insertCalls).toHaveLength(1);
    expect(insertCalls[0]).toEqual({
      connectionId: "pg1",
      table: "public.orders",
      targets: ["order_id", "category"],
      rows: [
        { order_id: 1, category: "fruit" },
        { order_id: 2, category: "veg" },
      ],
    });
    expect(result.inserts).toEqual({ ins: { table: "public.orders", rows: 2 } });
    expect(result.preview.rows).toHaveLength(2);
    expect(result.nodeSchemas["ins"]?.map((c) => c.name)).toEqual(["order_id", "category"]);
  });

  it("honors an explicit source→target column mapping (subset + rename)", async () => {
    const result = await runFlow(
      sinkFlow({ table: "orders", columns: [{ source: "order_id", target: "id" }] }),
      stubSources(),
    );
    expect(insertCalls).toHaveLength(1);
    expect(insertCalls[0]?.targets).toEqual(["id"]);
    expect(insertCalls[0]?.rows).toEqual([{ id: 1 }, { id: 2 }]);
    expect(result.inserts).toEqual({ ins: { table: "orders", rows: 2 } });
  });

  it("per-node preview shows would-be rows but writes nothing", async () => {
    const result = await runFlow(sinkFlow(), stubSources(), { nodeId: "ins" });
    expect(insertCalls).toHaveLength(0);
    expect(result.inserts).toBeUndefined();
    expect(result.preview.rows).toEqual([
      { order_id: 1, category: "fruit" },
      { order_id: 2, category: "veg" },
    ]);
  });

  it("per-node preview applies the column mapping (rename + mapping order), writes nothing", async () => {
    const result = await runFlow(
      sinkFlow({
        columns: [
          { source: "category", target: "cat" },
          { source: "order_id", target: "id" },
        ],
      }),
      stubSources(),
      { nodeId: "ins" },
    );
    expect(insertCalls).toHaveLength(0);
    expect(result.inserts).toBeUndefined();
    expect(result.preview.rows).toEqual([
      { cat: "fruit", id: 1 },
      { cat: "veg", id: 2 },
    ]);
    expect(result.preview.schema.map((c) => c.name)).toEqual(["cat", "id"]);
    expect(result.nodeSchemas["ins"]?.map((c) => c.name)).toEqual(["cat", "id"]);
  });

  it("per-node preview drops unmapped columns (subset mapping)", async () => {
    const result = await runFlow(
      sinkFlow({ columns: [{ source: "order_id", target: "id" }] }),
      stubSources(),
      { nodeId: "ins" },
    );
    expect(insertCalls).toHaveLength(0);
    expect(result.preview.rows).toEqual([{ id: 1 }, { id: 2 }]);
    expect(result.preview.schema.map((c) => c.name)).toEqual(["id"]);
  });

  it("per-node preview mapping an absent source fails 422 for the insert, writes nothing", async () => {
    await expect(
      runFlow(sinkFlow({ columns: [{ source: "nope", target: "x" }] }), stubSources(), {
        nodeId: "ins",
      }),
    ).rejects.toMatchObject({ status: 422, nodeId: "ins" });
    expect(insertCalls).toHaveLength(0);
  });

  it("no-output full run previews the mapped frame and still writes the mapped rows", async () => {
    const flow = flowOf(
      [db(), ins("ins", { columns: [{ source: "order_id", target: "id" }] })],
      [{ source: "db", target: "ins" }],
    );
    const result = await runFlow(flow, stubSources());
    expect(result.previewedNodeId).toBe("ins");
    expect(result.preview.rows).toEqual([{ id: 1 }, { id: 2 }]);
    expect(insertCalls).toHaveLength(1);
    expect(insertCalls[0]?.targets).toEqual(["id"]);
    expect(insertCalls[0]?.rows).toEqual([{ id: 1 }, { id: 2 }]);
  });

  it("without an output node, a full run still executes the insert", async () => {
    const flow = flowOf(
      [db(), ins()],
      [{ source: "db", target: "ins" }],
    );
    const result = await runFlow(flow, stubSources());
    expect(result.previewedNodeId).toBe("ins");
    expect(insertCalls).toHaveLength(1);
    expect(result.inserts).toEqual({ ins: { table: "public.orders", rows: 2 } });
    expect(result.preview.rows).toHaveLength(2);
  });

  it("with an output node, a full run still executes an insert branch not wired to the output", async () => {
    const flow = flowOf(
      [db(), ins(), out()],
      [
        { source: "db", target: "ins" },
        { source: "db", target: "out" },
      ],
    );
    const result = await runFlow(flow, stubSources());
    expect(result.previewedNodeId).toBe("out");
    expect(result.preview.rows).toHaveLength(2);
    expect(insertCalls).toHaveLength(1);
    expect(result.inserts).toEqual({ ins: { table: "public.orders", rows: 2 } });
  });

  it("explicitly previewing the output node writes nothing", async () => {
    const result = await runFlow(sinkFlow(), stubSources(), { nodeId: "out" });
    expect(insertCalls).toHaveLength(0);
    expect(result.inserts).toBeUndefined();
    expect(result.preview.rows).toHaveLength(2);
  });

  it("download export collects the frame but writes nothing", async () => {
    const df = await collectFlowFrame(sinkFlow(), stubSources());
    expect(df.height).toBe(2);
    expect(insertCalls).toHaveLength(0);
  });

  it("download export targeting the insert collects the mapped frame but writes nothing", async () => {
    const flow = flowOf(
      [db(), ins("ins", { columns: [{ source: "order_id", target: "id" }] })],
      [{ source: "db", target: "ins" }],
    );
    const df = await collectFlowFrame(flow, stubSources());
    expect(df.columns).toEqual(["id"]);
    expect(df.toRecords()).toEqual([{ id: 1 }, { id: 2 }]);
    expect(insertCalls).toHaveLength(0);
  });

  it("inactive void dependency skips the write (signal false, run still succeeds)", async () => {
    const flow = sinkFlow({}, [{ id: "gate", type: "not", data: {} }], [
      { source: "db", target: "gate", sourceHandle: "voidOut", targetHandle: "voidIn" },
      { source: "gate", target: "ins", sourceHandle: "voidOut", targetHandle: "voidIn" },
    ]);
    const result = await runFlow(flow, stubSources());
    expect(insertCalls).toHaveLength(0);
    expect(result.inserts).toBeUndefined();
    expect(result.signals["ins"]).toBe(false);
    expect(result.preview.rows).toHaveLength(2);
  });

  it("empty input frame is a no-op (no driver call)", async () => {
    const sources = stubSources({
      fetchRows: async () => ({
        rows: [],
        fields: [
          { name: "order_id", dtype: "int64" as const },
          { name: "category", dtype: "string" as const },
        ],
      }),
    });
    const result = await runFlow(sinkFlow(), sources);
    expect(insertCalls).toHaveLength(0);
    expect(result.inserts).toBeUndefined();
  });

  it("driver failure surfaces as 422 attributed to the insert node", async () => {
    insertError = new Error("duplicate key value");
    await expect(runFlow(sinkFlow(), stubSources())).rejects.toMatchObject({
      status: 422,
      nodeId: "ins",
    });
    await expect(runFlow(sinkFlow(), stubSources())).rejects.toThrow(/duplicate key/);
  });

  it("mapping a column absent from the input frame fails 422 without writing", async () => {
    await expect(
      runFlow(sinkFlow({ columns: [{ source: "nope", target: "x" }] }), stubSources()),
    ).rejects.toMatchObject({ status: 422, nodeId: "ins" });
    expect(insertCalls).toHaveLength(0);
  });
});

describe("insert node validation", () => {
  it("rejects an unknown connection with the insert nodeId", () => {
    const flow = sinkFlow({ connectionId: "nope" });
    expect(() => validateFlow(flow, stubSources())).toThrowError(
      expect.objectContaining({ status: 400, nodeId: "ins" }),
    );
  });

  it("rejects duplicate target columns", () => {
    const flow = sinkFlow({
      columns: [
        { source: "order_id", target: "x" },
        { source: "category", target: "x" },
      ],
    });
    expect(() => validateFlow(flow, stubSources())).toThrowError(/repeats target column/);
  });

  it("requires exactly one main input", () => {
    const flow = flowOf(
      [db(), ins(), out()],
      [
        { source: "db", target: "out" },
        { source: "ins", target: "out", sourceHandle: "voidOut", targetHandle: "voidIn" },
      ],
    );
    expect(() => validateFlow(flow, stubSources())).toThrowError(/input "main"/);
  });

  it("insert has no default output port — void edges must name voidOut", () => {
    const flow = flowOf(
      [db(), ins(), out()],
      [
        { source: "db", target: "ins" },
        { source: "db", target: "out" },
        { source: "ins", target: "out", targetHandle: "voidIn" },
      ],
    );
    expect(() => validateFlow(flow, stubSources())).toThrowError(/sourceHandle/);
  });
});

describe("insert SQL builders", () => {
  it("builds a quoted, parameterized Postgres INSERT", () => {
    expect(buildInsertText("postgres", "public.orders", ["id", "name"], 2)).toBe(
      'INSERT INTO "public"."orders" ("id", "name") VALUES ($1, $2), ($3, $4)',
    );
  });

  it("builds a bracket-quoted, parameterized SQL Server INSERT", () => {
    expect(buildInsertText("sqlserver", "dbo.orders", ["id", "name"], 2)).toBe(
      "INSERT INTO [dbo].[orders] ([id], [name]) VALUES (@p0, @p1), (@p2, @p3)",
    );
  });

  it("escapes identifier quotes per dialect", () => {
    expect(quotePgIdent('a"b')).toBe('"a""b"');
    expect(quoteMssqlIdent("a]b")).toBe("[a]]b]");
    expect(buildInsertText("postgres", "orders", ['weird"name'], 1)).toBe(
      'INSERT INTO "orders" ("weird""name") VALUES ($1)',
    );
  });

  it("rejects non-identifier table names", () => {
    expect(() => buildInsertText("postgres", "orders; DROP TABLE x", ["id"], 1)).toThrow(
      /Invalid table name/,
    );
    expect(() => buildInsertText("sqlserver", "a.b.c", ["id"], 1)).toThrow(/Invalid table name/);
  });

  it("formats catalog rows as schema.table refs, filtering invalid names", () => {
    expect(
      toTableRefs([
        { schema: "public", table: "orders" },
        { schema: "dbo", table: "order_items" },
        { schema: "weird schema", table: "orders" },
        { schema: "public", table: "drop;table" },
      ]),
    ).toEqual(["public.orders", "dbo.order_items"]);
  });

  it("listTables rejects unknown/malformed connection ids with 404", async () => {
    const projectId = "test-project";
    await expect(listTables(projectId, "missing-conn")).rejects.toMatchObject({ status: 404 });
    await expect(listTables(projectId, "../bad")).rejects.toMatchObject({ status: 404 });
  });

  it("listColumns rejects unknown connections (404) and invalid table refs (400)", async () => {
    const projectId = "test-project";
    await expect(listColumns(projectId, "missing-conn", "public.orders")).rejects.toMatchObject({
      status: 404,
    });
    const dir = await mkdtemp(join(tmpdir(), "polar-sextant-cols-test-"));
    const prevEnv = process.env.POLAR_SEXTANT_DATA_DIR;
    process.env.POLAR_SEXTANT_DATA_DIR = dir;
    let connId: string | undefined;
    try {
      const conn = await createConnection(projectId, {
        kind: "postgres",
        name: "unreachable",
        host: "127.0.0.1",
        port: 59999,
        database: "postgres",
        user: "postgres",
        password: "",
        ssl: false,
      });
      connId = conn.id;
      await expect(
        listColumns(projectId, conn.id, "orders; DROP TABLE orders"),
      ).rejects.toMatchObject({
        status: 400,
      });
      await expect(listColumns(projectId, conn.id, "public.orders")).rejects.toMatchObject({
        status: 502,
      });
    } finally {
      if (connId) await deleteConnection(projectId, connId).catch(() => undefined);
      if (prevEnv === undefined) delete process.env.POLAR_SEXTANT_DATA_DIR;
      else process.env.POLAR_SEXTANT_DATA_DIR = prevEnv;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("normalizes values for binding", () => {
    expect(normalizeInsertValue(undefined)).toBeNull();
    expect(normalizeInsertValue(new Date("2026-01-02T03:04:05.000Z"))).toBe(
      "2026-01-02T03:04:05.000Z",
    );
    expect(normalizeInsertValue(10n)).toBe(10);
    expect(normalizeInsertValue(9007199254740993n)).toBe("9007199254740993");
    expect(normalizeInsertValue({ a: 1 })).toBe('{"a":1}');
    expect(Buffer.isBuffer(normalizeInsertValue(new Uint8Array([1, 2])))).toBe(true);
    expect(normalizeInsertValue("x")).toBe("x");
    expect(normalizeInsertValue(1.5)).toBe(1.5);
    expect(normalizeInsertValue(true)).toBe(true);
    expect(normalizeInsertValue(null)).toBeNull();
  });
});
