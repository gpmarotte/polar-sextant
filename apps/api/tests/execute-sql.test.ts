import { beforeEach, describe, expect, it } from "vitest";
import type { Flow, FlowNode } from "@polar-sextant/flow";
import { collectFlowFrame, runFlow } from "../src/flow/engine.js";
import type { FlowSources } from "../src/flow/engine.js";
import { FlowError } from "../src/flow/errors.js";
import { validateFlow } from "../src/flow/validate.js";

let order: string[];
let executeError: Error | null;
let executeResult: { rowsAffected?: number };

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
  insertRows: async (_cid, _table, _targets, rows) => {
    order.push("insert");
    return { inserted: rows.length };
  },
  executeSql: async (_cid, sql) => {
    if (executeError) throw executeError;
    order.push(`execute:${sql}`);
    return executeResult;
  },
  fileExists: () => false,
  connectionExists: (id) => id === "pg1",
  ...overrides,
});

beforeEach(() => {
  order = [];
  executeError = null;
  executeResult = { rowsAffected: 3 };
});

const db = (id = "db"): FlowNode => ({
  id,
  type: "dbQuery",
  data: { connectionId: "pg1", query: "SELECT order_id, category FROM orders" },
});
const exec = (
  id = "exec",
  data: Partial<Extract<FlowNode, { type: "executeSql" }>["data"]> = {},
): FlowNode => ({
  id,
  type: "executeSql",
  data: { connectionId: "pg1", sql: "UPDATE orders SET category = category", ...data },
});
const ins = (id = "ins"): FlowNode => ({
  id,
  type: "insert",
  data: { connectionId: "pg1", table: "public.orders" },
});
const out = (id = "out"): FlowNode => ({ id, type: "output", data: {} });
const flowOf = (nodes: FlowNode[], edges: Flow["edges"]): Flow => ({ version: 1, nodes, edges });
const voidEdge = (source: string, target: string): Flow["edges"][number] => ({
  source,
  target,
  sourceHandle: "voidOut",
  targetHandle: "voidIn",
});

/** db feeds output.main; exec gates the run via void only (no incoming void either). */
const execFlow = (
  execData: Partial<Extract<FlowNode, { type: "executeSql" }>["data"]> = {},
  extraNodes: FlowNode[] = [],
  extraEdges: Flow["edges"] = [],
): Flow =>
  flowOf(
    [db(), exec("exec", execData), out(), ...extraNodes],
    [
      { source: "db", target: "out" },
      voidEdge("exec", "out"),
      ...extraEdges,
    ],
  );

describe("executeSql node execution", () => {
  it("full run executes the command once and surfaces rowsAffected", async () => {
    const result = await runFlow(execFlow(), stubSources());
    expect(order).toEqual(["execute:UPDATE orders SET category = category"]);
    expect(result.executes).toEqual({ exec: { rowsAffected: 3 } });
    expect(result.preview.rows).toHaveLength(2);
  });

  it("with an output node, a full run executes an executeSql branch not wired to the output", async () => {
    const flow = flowOf(
      [db(), exec(), out()],
      [{ source: "db", target: "out" }],
    );
    const result = await runFlow(flow, stubSources());
    expect(result.previewedNodeId).toBe("out");
    expect(order).toEqual(["execute:UPDATE orders SET category = category"]);
    expect(result.executes).toEqual({ exec: { rowsAffected: 3 } });
  });

  it("executeSql-only flow (no output, no data) still executes on a full run", async () => {
    const flow = flowOf([exec()], []);
    const result = await runFlow(flow, stubSources());
    expect(order).toEqual(["execute:UPDATE orders SET category = category"]);
    expect(result.previewedNodeId).toBe("exec");
    expect(result.preview.rows).toEqual([]);
    expect(result.executes).toEqual({ exec: { rowsAffected: 3 } });
  });

  it("explicitly previewing the output node executes nothing", async () => {
    const result = await runFlow(execFlow(), stubSources(), { nodeId: "out" });
    expect(order).toHaveLength(0);
    expect(result.executes).toBeUndefined();
  });

  it("surfaces an execution without a reported count as an empty record", async () => {
    executeResult = {};
    const result = await runFlow(execFlow(), stubSources());
    expect(result.executes).toEqual({ exec: {} });
  });

  it("previewing the executeSql node itself shows an empty frame and runs nothing", async () => {
    const result = await runFlow(execFlow(), stubSources(), { nodeId: "exec" });
    expect(order).toHaveLength(0);
    expect(result.executes).toBeUndefined();
    expect(result.preview.rows).toEqual([]);
    expect(result.preview.schema).toEqual([]);
  });

  it("previewing a downstream node does not execute the command", async () => {
    const flow = flowOf(
      [
        db(),
        exec(),
        { id: "f", type: "filter", data: { conditions: [{ column: "category", op: "eq", value: { kind: "literal", value: "fruit" } }] } },
        out(),
      ],
      [
        { source: "db", target: "f" },
        { source: "f", target: "out" },
        voidEdge("exec", "f"),
      ],
    );
    const result = await runFlow(flow, stubSources(), { nodeId: "f" });
    expect(order).toHaveLength(0);
    expect(result.preview.rows).toEqual([{ order_id: 1, category: "fruit" }]);
  });

  it("download export never executes the command", async () => {
    const df = await collectFlowFrame(execFlow(), stubSources());
    expect(df.height).toBe(2);
    expect(order).toHaveLength(0);
  });

  it("exporting an empty flow rejects instead of collecting", async () => {
    await expect(collectFlowFrame(flowOf([], []), stubSources())).rejects.toThrowError(/empty/);
    expect(order).toHaveLength(0);
  });

  it("inactive void dependency skips execution", async () => {
    const flow = execFlow(
      {},
      [{ id: "gate", type: "not", data: {} }],
      [voidEdge("db", "gate"), voidEdge("gate", "exec")],
    );
    const result = await runFlow(flow, stubSources());
    expect(order).toHaveLength(0);
    expect(result.executes).toBeUndefined();
    expect(result.signals["exec"]).toBe(false);
  });

  it("command failure surfaces as 422 attributed to the node", async () => {
    executeError = new Error('relation "nope" does not exist');
    await expect(runFlow(execFlow(), stubSources())).rejects.toMatchObject({
      status: 422,
      nodeId: "exec",
    });
  });

  it("executes before a downstream insert in topological order", async () => {
    const flow = flowOf(
      [db(), exec("exec", { sql: "CREATE TABLE IF NOT EXISTS orders (order_id int, category text)" }), ins(), out()],
      [
        { source: "db", target: "ins" },
        { source: "db", target: "out" },
        voidEdge("exec", "ins"),
        voidEdge("ins", "out"),
      ],
    );
    const result = await runFlow(flow, stubSources());
    expect(order).toEqual([
      "execute:CREATE TABLE IF NOT EXISTS orders (order_id int, category text)",
      "insert",
    ]);
    expect(result.inserts).toEqual({ ins: { table: "public.orders", rows: 2 } });
  });

  it("a failing command stops later inserts", async () => {
    executeError = new Error("boom");
    const flow = flowOf(
      [db(), exec(), ins(), out()],
      [
        { source: "db", target: "ins" },
        { source: "db", target: "out" },
        voidEdge("exec", "ins"),
        voidEdge("ins", "out"),
      ],
    );
    await expect(runFlow(flow, stubSources())).rejects.toMatchObject({
      status: 422,
      nodeId: "exec",
    });
    expect(order).not.toContain("insert");
  });
});

describe("executeSql node validation", () => {
  it("rejects an unknown connection with the nodeId", () => {
    expect(() => validateFlow(execFlow({ connectionId: "nope" }), stubSources())).toThrowError(
      expect.objectContaining({ status: 400, nodeId: "exec" }),
    );
  });

  it("needs no data wiring — void-only connection to output validates", () => {
    expect(() => validateFlow(execFlow(), stubSources())).not.toThrow();
  });

  it("edges from executeSql must name the voidOut port", () => {
    const flow = flowOf(
      [db(), exec(), out()],
      [
        { source: "db", target: "out" },
        { source: "exec", target: "out", targetHandle: "voidIn" },
      ],
    );
    expect(() => validateFlow(flow, stubSources())).toThrowError(/sourceHandle/);
  });
});
