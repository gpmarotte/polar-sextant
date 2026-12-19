import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type {
  Flow,
  FlowNode,
  FlowParameter,
  RunFlowBinding,
} from "@polar-sextant/flow";
import { generatePythonCode, generateTypeScriptCode } from "@polar-sextant/flow";
import { buildApp } from "../src/server.js";
import { collectFlowFrame, runFlow } from "../src/flow/engine.js";
import type { FlowSources, ResolvedFile } from "../src/flow/engine.js";
import { FlowError } from "../src/flow/errors.js";
import { validateFlow } from "../src/flow/validate.js";

const ORDERS_CSV = `order_id,customer_id,category,price,quantity
1,10,fruit,1.5,2
2,11,veg,2.0,1
3,10,fruit,3.0,5
4,12,dairy,4.0,1
`;

let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "polar-sextant-run-flow-"));
  await writeFile(join(dir, "orders.csv"), ORDERS_CSV);
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const src = (id: string, fileId = "orders"): FlowNode => ({
  id,
  type: "source",
  data: { fileId },
});
const out = (id = "out"): FlowNode => ({ id, type: "output", data: {} });
const paramFilter = (id: string, column: string, name: string): FlowNode => ({
  id,
  type: "filter",
  data: {
    conditions: [
      { column, op: "gt", value: { kind: "param", name } },
    ],
  },
});
const runFlowNode = (
  id: string,
  flowId: string,
  bindings: Record<string, RunFlowBinding>,
): FlowNode => ({
  id,
  type: "runFlow",
  data: { flowId, bindings },
});
const flowOf = (
  nodes: FlowNode[],
  edges: Flow["edges"],
  parameters?: FlowParameter[],
): Flow => ({
  version: 1,
  ...(parameters ? { parameters } : {}),
  nodes,
  edges,
});
const numParam = (name: string, defaultValue: number, input = true): FlowParameter => ({
  name,
  type: "number",
  defaultValue,
  ...(input ? { input: true } : {}),
});

interface SourcesOptions {
  files?: Map<string, ResolvedFile>;
  flows?: Record<string, Flow> | Map<string, Flow>;
  connectionIds?: string[];
  fetchRows?: FlowSources["fetchRows"];
  insertRows?: FlowSources["insertRows"];
  executeSql?: FlowSources["executeSql"];
}

function makeSources(options: SourcesOptions = {}): FlowSources {
  const files =
    options.files ??
    new Map<string, ResolvedFile>([
      ["orders", { path: join(dir, "orders.csv"), format: "csv" }],
    ]);
  const flowMap =
    options.flows instanceof Map
      ? options.flows
      : new Map(Object.entries(options.flows ?? {}));
  const connections = new Set(options.connectionIds ?? ["pg1"]);
  return {
    resolveFile: (fileId) => {
      const found = files.get(fileId);
      if (!found) throw new FlowError(400, `Unknown source file "${fileId}".`);
      return found;
    },
    fetchRows:
      options.fetchRows ??
      (async () => ({
        rows: [
          { order_id: 1, category: "fruit" },
          { order_id: 2, category: "veg" },
        ],
        fields: [
          { name: "order_id", dtype: "int64" },
          { name: "category", dtype: "string" },
        ],
      })),
    insertRows:
      options.insertRows ??
      (async (_connectionId, _table, _targets, rows) => ({ inserted: rows.length })),
    executeSql: options.executeSql ?? (async () => ({ rowsAffected: 2 })),
    fileExists: (fileId) => files.has(fileId),
    connectionExists: (id) => connections.has(id),
    getFlow:
      options.flows === undefined
        ? undefined
        : (flowId) => flowMap.get(flowId),
  };
}

const CALLEE_ID = "filter-callee";
const calleeFlow: Flow = flowOf(
  [src("cs"), paramFilter("cf", "price", "minPrice"), out("cout")],
  [
    { source: "cs", target: "cf" },
    { source: "cf", target: "cout" },
  ],
  [numParam("minPrice", 2.5), numParam("internal", 1, false)],
);

function callerFlow(
  bindings: Record<string, RunFlowBinding>,
  parameters?: FlowParameter[],
  calleeId = CALLEE_ID,
  callNodeId = "rf",
): Flow {
  return flowOf(
    [runFlowNode(callNodeId, calleeId, bindings), out("out")],
    [{ source: callNodeId, target: "out" }],
    parameters,
  );
}

describe("runFlow validation", () => {
  it("rejects a missing referenced flow with the caller nodeId", () => {
    const caller = callerFlow({ minPrice: { kind: "literal", value: 2.5 } });
    expect(() => validateFlow(caller, makeSources())).toThrowError(
      expect.objectContaining({ status: 400, nodeId: "rf" }),
    );
  });

  it("detects direct and indirect cross-flow cycles", () => {
    const self: Flow = flowOf(
      [runFlowNode("callSelf", "self", {}), out()],
      [{ source: "callSelf", target: "out" }],
    );
    expect(() =>
      validateFlow(self, makeSources({ flows: { self } })),
    ).toThrowError(expect.objectContaining({ status: 400, nodeId: "callSelf" }));
    expect(() =>
      validateFlow(self, makeSources({ flows: { self } })),
    ).toThrowError(/cycle/);

    const flowA: Flow = flowOf(
      [runFlowNode("callB", "B", {}), out()],
      [{ source: "callB", target: "out" }],
    );
    const flowB: Flow = flowOf(
      [runFlowNode("callA", "A", {}), out()],
      [{ source: "callA", target: "out" }],
    );
    expect(() =>
      validateFlow(flowA, makeSources({ flows: { A: flowA, B: flowB } })),
    ).toThrowError(expect.objectContaining({ status: 400, nodeId: "callB" }));
  });

  it("rejects missing, unknown, and non-input bindings", () => {
    const sources = makeSources({ flows: { [CALLEE_ID]: calleeFlow } });
    expect(() => validateFlow(callerFlow({}), sources)).toThrowError(
      expect.objectContaining({ status: 400, nodeId: "rf" }),
    );
    expect(() => validateFlow(callerFlow({}), sources)).toThrowError(
      /missing a binding for input parameter "\$minPrice"/,
    );

    expect(() =>
      validateFlow(
        callerFlow({
          minPrice: { kind: "literal", value: 2.5 },
          nope: { kind: "literal", value: 1 },
        }),
        sources,
      ),
    ).toThrowError(/binds unknown parameter "\$nope"/);

    expect(() =>
      validateFlow(
        callerFlow({
          minPrice: { kind: "literal", value: 2.5 },
          internal: { kind: "literal", value: 1 },
        }),
        sources,
      ),
    ).toThrowError(/not declared as an input parameter/);
  });

  it("rejects literal type mismatches", () => {
    const sources = makeSources({ flows: { [CALLEE_ID]: calleeFlow } });
    expect(() =>
      validateFlow(callerFlow({ minPrice: { kind: "literal", value: "cheap" } }), sources),
    ).toThrowError(
      expect.objectContaining({ status: 400, nodeId: "rf" }),
    );
    expect(() =>
      validateFlow(callerFlow({ minPrice: { kind: "literal", value: "cheap" } }), sources),
    ).toThrowError(/must match parameter type "number"/);
  });

  it("rejects caller parameter references that are missing or of the wrong type", () => {
    const sources = makeSources({ flows: { [CALLEE_ID]: calleeFlow } });
    expect(() =>
      validateFlow(
        callerFlow({ minPrice: { kind: "param", name: "missing" } }),
        sources,
      ),
    ).toThrowError(/references unknown parameter "\$missing"/);

    expect(() =>
      validateFlow(
        callerFlow(
          { minPrice: { kind: "param", name: "threshold" } },
          [{ name: "threshold", type: "string", defaultValue: "x" }],
        ),
        sources,
      ),
    ).toThrowError(/references parameter "\$threshold" of type "string", expected "number"/);
  });

  it("accepts a callee without an output node and resolves its last table node", () => {
    const noOutput = flowOf([src("cs")], [], [numParam("minPrice", 2.5)]);
    const caller = callerFlow(
      { minPrice: { kind: "literal", value: 2.5 } },
      undefined,
      "no-output",
    );
    const validated = validateFlow(
      caller,
      makeSources({ flows: { "no-output": noOutput } }),
    );
    const callee = validated.runFlowCallees.get("rf");
    expect(callee?.outputId).toBeUndefined();
    expect(callee?.resultNodeId).toBe("cs");
  });

  it("rejects a callee with no table result", () => {
    const tableless = flowOf(
      [
        {
          id: "exec",
          type: "executeSql",
          data: { connectionId: "pg1", sql: "UPDATE orders SET price = price" },
        },
      ],
      [],
    );
    const caller = callerFlow({}, undefined, "tableless");
    expect(() =>
      validateFlow(caller, makeSources({ flows: { tableless } })),
    ).toThrowError(expect.objectContaining({ status: 400, nodeId: "rf" }));
    expect(() =>
      validateFlow(caller, makeSources({ flows: { tableless } })),
    ).toThrowError(/has no table result/);
  });

  it("wraps callee validation errors with the caller Run Flow nodeId", () => {
    const badCallee = flowOf(
      [src("cs"), paramFilter("badFilter", "price", "nobody"), out("cout")],
      [
        { source: "cs", target: "badFilter" },
        { source: "badFilter", target: "cout" },
      ],
    );
    const caller = callerFlow({}, undefined, "bad");
    let error: unknown;
    try {
      validateFlow(caller, makeSources({ flows: { bad: badCallee } }));
    } catch (err) {
      error = err;
    }
    expect(error).toMatchObject({ status: 400, nodeId: "rf" });
    const message = (error as Error).message;
    expect(message).toContain('Run Flow node "rf" failed:');
    expect(message).toContain('unknown parameter "$nobody"');
  });

  it("wraps deeply nested callee validation errors to the root Run Flow nodeId", () => {
    const badCallee = flowOf(
      [src("cs"), paramFilter("badFilter", "price", "nobody"), out("cout")],
      [
        { source: "cs", target: "badFilter" },
        { source: "badFilter", target: "cout" },
      ],
    );
    const middle = flowOf(
      [runFlowNode("callBad", "bad", {}), out("midOut")],
      [{ source: "callBad", target: "midOut" }],
    );
    const root = callerFlow({}, undefined, "middle");
    const error = (() => {
      try {
        validateFlow(root, makeSources({ flows: { middle, bad: badCallee } }));
      } catch (err) {
        return err;
      }
      return undefined;
    })();
    expect(error).toMatchObject({ status: 400, nodeId: "rf" });
  });

  it("records validated callees with effective literal and caller-parameter values", () => {
    const sources = makeSources({ flows: { [CALLEE_ID]: calleeFlow } });

    const literalCaller = callerFlow({ minPrice: { kind: "literal", value: 2.5 } });
    const literal = validateFlow(literalCaller, sources);
    expect(literal.runFlowCallees.get("rf")?.outputId).toBe("cout");
    expect(literal.runFlowCallees.get("rf")?.parameters.get("minPrice")?.defaultValue).toBe(
      2.5,
    );

    const paramCaller = callerFlow(
      { minPrice: { kind: "param", name: "threshold" } },
      [numParam("threshold", 2.5)],
    );
    const overridden = validateFlow(paramCaller, sources, { threshold: 3.5 });
    expect(
      overridden.runFlowCallees.get("rf")?.parameters.get("minPrice")?.defaultValue,
    ).toBe(3.5);
  });
});

describe("runFlow engine execution", () => {
  it("executes a callee with literal bindings", async () => {
    const caller = callerFlow({ minPrice: { kind: "literal", value: 2.5 } });
    const result = await runFlow(
      caller,
      makeSources({ flows: { [CALLEE_ID]: calleeFlow } }),
    );
    expect(result.previewedNodeId).toBe("out");
    expect(result.preview.rows.map((row) => row["order_id"])).toEqual([3, 4]);
    expect(result.schema.map((column) => column.name)).toEqual([
      "order_id",
      "customer_id",
      "category",
      "price",
      "quantity",
    ]);
  });

  it("executes an output-less callee using its last table node", async () => {
    const outputless = flowOf(
      [src("cs"), paramFilter("cf", "price", "minPrice")],
      [{ source: "cs", target: "cf" }],
      [numParam("minPrice", 2.5)],
    );
    const caller = callerFlow(
      { minPrice: { kind: "literal", value: 2.5 } },
      undefined,
      "outputless",
    );
    const result = await runFlow(
      caller,
      makeSources({ flows: { outputless } }),
    );
    expect(result.preview.rows.map((row) => row["order_id"])).toEqual([3, 4]);
  });

  it("binds a caller parameter and propagates runtime input overrides", async () => {
    const caller = callerFlow(
      { minPrice: { kind: "param", name: "threshold" } },
      [numParam("threshold", 2.5)],
    );
    const sources = makeSources({ flows: { [CALLEE_ID]: calleeFlow } });

    const defaults = await runFlow(caller, sources);
    expect(defaults.preview.rows.map((row) => row["order_id"])).toEqual([3, 4]);

    const overridden = await runFlow(caller, sources, {
      parameters: { threshold: 3.5 },
    });
    expect(overridden.preview.rows.map((row) => row["order_id"])).toEqual([4]);
  });

  it("nests callee scopes transitively and exposes only root schemas/signals", async () => {
    const inner = flowOf(
      [src("innerSrc"), paramFilter("innerF", "price", "floor"), out("innerOut")],
      [
        { source: "innerSrc", target: "innerF" },
        { source: "innerF", target: "innerOut" },
      ],
      [numParam("floor", 2.5)],
    );
    const middle = flowOf(
      [
        runFlowNode("callInner", "inner-floor", {
          floor: { kind: "param", name: "minPrice" },
        }),
        out("midOut"),
      ],
      [{ source: "callInner", target: "midOut" }],
      [numParam("minPrice", 2.5)],
    );
    const root = callerFlow(
      { minPrice: { kind: "param", name: "threshold" } },
      [numParam("threshold", 2.5)],
      "middle-floor",
      "callMiddle",
    );
    const sources = makeSources({
      flows: { "inner-floor": inner, "middle-floor": middle },
    });

    const defaults = await runFlow(root, sources);
    expect(defaults.preview.rows.map((row) => row["order_id"])).toEqual([3, 4]);
    expect(Object.keys(defaults.nodeSchemas)).toEqual(["callMiddle"]);
    expect(defaults.nodeSchemas["callMiddle"]).toBeDefined();
    expect(defaults.nodeSchemas["callInner"]).toBeUndefined();
    expect(defaults.nodeSchemas["innerF"]).toBeUndefined();
    expect(Object.keys(defaults.signals).sort()).toEqual(["callMiddle", "out"]);
    expect(defaults.signals["callMiddle"]).toBe(true);
    expect(defaults.signals["callInner"]).toBeUndefined();
    expect(defaults.signals["innerF"]).toBeUndefined();

    const overridden = await runFlow(root, sources, {
      parameters: { threshold: 3.5 },
    });
    expect(overridden.preview.rows.map((row) => row["order_id"])).toEqual([4]);
  });

  it("wraps nested execution failures to the outermost root Run Flow nodeId (422)", async () => {
    const bad = flowOf(
      [
        src("badSrc"),
        {
          id: "badFilter",
          type: "filter",
          data: {
            conditions: [
              {
                column: "no_such_column",
                op: "eq",
                value: { kind: "literal", value: 1 },
              },
            ],
          },
        },
        out("badOut"),
      ],
      [
        { source: "badSrc", target: "badFilter" },
        { source: "badFilter", target: "badOut" },
      ],
    );
    const middle = flowOf(
      [runFlowNode("callInner", "bad-inner", {}), out("midOut")],
      [{ source: "callInner", target: "midOut" }],
    );
    const root = callerFlow({}, undefined, "bad-middle", "callMiddle");
    let error: unknown;
    try {
      await runFlow(
        root,
        makeSources({ flows: { "bad-middle": middle, "bad-inner": bad } }),
      );
    } catch (err) {
      error = err;
    }
    expect(error).toMatchObject({ status: 422, nodeId: "callMiddle" });
    expect((error as Error).message).toContain('Run Flow node "callMiddle" failed:');
    expect((error as Error).message).toContain('Run Flow node "callInner" failed:');
  });

  it("executes nested insert/executeSql side effects on an active full run, never on preview/export", async () => {
    const writer = flowOf(
      [
        {
          id: "db",
          type: "dbQuery",
          data: { connectionId: "pg1", query: "SELECT order_id, category FROM orders" },
        },
        { id: "innerIns", type: "insert", data: { connectionId: "pg1", table: "public.log" } },
        {
          id: "innerExec",
          type: "executeSql",
          data: { connectionId: "pg1", sql: "DELETE FROM logs" },
        },
        out("wout"),
      ],
      [
        { source: "db", target: "innerIns" },
        { source: "db", target: "wout" },
        { source: "innerIns", target: "wout", sourceHandle: "voidOut", targetHandle: "voidIn" },
        { source: "innerExec", target: "wout", sourceHandle: "voidOut", targetHandle: "voidIn" },
      ],
    );
    const root = callerFlow({}, undefined, "writer");

    const insertCalls: Array<{
      connectionId: string;
      table: string;
      targets: string[];
      rows: Record<string, unknown>[];
    }> = [];
    const executed: string[] = [];
    const sources = makeSources({
      flows: { writer },
      insertRows: async (connectionId, table, targets, rows) => {
        insertCalls.push({ connectionId, table, targets, rows });
        return { inserted: rows.length };
      },
      executeSql: async (_connectionId, sql) => {
        executed.push(sql);
        return { rowsAffected: 1 };
      },
    });

    const result = await runFlow(root, sources);
    expect(result.preview.rows.map((row) => row["order_id"])).toEqual([1, 2]);
    expect(insertCalls).toHaveLength(1);
    expect(insertCalls[0]?.table).toBe("public.log");
    expect(insertCalls[0]?.rows).toHaveLength(2);
    expect(executed).toEqual(["DELETE FROM logs"]);
    expect(result.inserts).toEqual({
      innerIns: { table: "public.log", rows: 2 },
    });
    expect(result.executes).toEqual({ innerExec: { rowsAffected: 1 } });

    insertCalls.length = 0;
    executed.length = 0;
    const preview = await runFlow(root, sources, { nodeId: "out" });
    expect(preview.inserts).toBeUndefined();
    expect(preview.executes).toBeUndefined();
    expect(insertCalls).toHaveLength(0);
    expect(executed).toHaveLength(0);

    insertCalls.length = 0;
    executed.length = 0;
    const df = await collectFlowFrame(root, sources);
    expect(df.height).toBe(2);
    expect(insertCalls).toHaveLength(0);
    expect(executed).toHaveLength(0);
  });

  it("skips nested side effects when the enclosing Run Flow dependency is inactive", async () => {
    const writer = flowOf(
      [
        {
          id: "db",
          type: "dbQuery",
          data: { connectionId: "pg1", query: "SELECT order_id, category FROM orders" },
        },
        { id: "innerIns", type: "insert", data: { connectionId: "pg1", table: "public.log" } },
        {
          id: "innerExec",
          type: "executeSql",
          data: { connectionId: "pg1", sql: "DELETE FROM logs" },
        },
        out("wout"),
      ],
      [
        { source: "db", target: "innerIns" },
        { source: "db", target: "wout" },
        { source: "innerIns", target: "wout", sourceHandle: "voidOut", targetHandle: "voidIn" },
        { source: "innerExec", target: "wout", sourceHandle: "voidOut", targetHandle: "voidIn" },
      ],
    );
    const gated = flowOf(
      [
        src("gateSrc", "orders"),
        { id: "gateNot", type: "not", data: {} },
        runFlowNode("rf", "writer", {}),
        out("out"),
      ],
      [
        { source: "gateSrc", target: "gateNot", sourceHandle: "voidOut", targetHandle: "voidIn" },
        { source: "gateNot", target: "rf", sourceHandle: "voidOut", targetHandle: "voidIn" },
        { source: "rf", target: "out" },
      ],
    );

    const insertCalls: unknown[] = [];
    const executed: string[] = [];
    const result = await runFlow(
      gated,
      makeSources({
        flows: { writer },
        insertRows: async (_connectionId, _table, _targets, rows) => {
          insertCalls.push(rows);
          return { inserted: rows.length };
        },
        executeSql: async (_connectionId, sql) => {
          executed.push(sql);
          return { rowsAffected: 1 };
        },
      }),
    );
    expect(result.signals["rf"]).toBe(false);
    expect(result.inserts).toBeUndefined();
    expect(result.executes).toBeUndefined();
    expect(insertCalls).toHaveLength(0);
    expect(executed).toHaveLength(0);
  });

  it("attributes nested side-effect failures to the outermost root Run Flow nodeId", async () => {
    const writer = flowOf(
      [
        {
          id: "db",
          type: "dbQuery",
          data: { connectionId: "pg1", query: "SELECT order_id, category FROM orders" },
        },
        { id: "innerIns", type: "insert", data: { connectionId: "pg1", table: "public.log" } },
        out("wout"),
      ],
      [
        { source: "db", target: "innerIns" },
        { source: "db", target: "wout" },
        { source: "innerIns", target: "wout", sourceHandle: "voidOut", targetHandle: "voidIn" },
      ],
    );
    const root = callerFlow({}, undefined, "writer");
    let error: unknown;
    try {
      await runFlow(
        root,
        makeSources({
          flows: { writer },
          insertRows: async () => {
            throw new Error("duplicate key value");
          },
        }),
      );
    } catch (err) {
      error = err;
    }
    expect(error).toMatchObject({ status: 422, nodeId: "rf" });
    expect((error as Error).message).toContain('Run Flow node "rf" failed:');
    expect((error as Error).message).toContain('Insert node "innerIns" failed:');
  });
});

const codegenSources = new Map([
  ["orders", { fileName: "orders.csv", format: "csv" as const }],
  ["orders-jsonl", { fileName: "orders.jsonl", format: "ndjson" as const }],
  [
    "pg1",
    { fileName: "PG", connectionName: "PG", connectionKind: "postgres" as const },
  ],
]);

describe("runFlow code generation", () => {
  it("emits a callee result for an output-less callee using its last table node", () => {
    const outputless = flowOf(
      [src("cs"), paramFilter("cf", "price", "minPrice")],
      [{ source: "cs", target: "cf" }],
      [numParam("minPrice", 2.5)],
    );
    const caller = callerFlow(
      { minPrice: { kind: "literal", value: 3 } },
      undefined,
      "outputless",
    );
    const defs = new Map([["outputless", outputless]]);

    const ts = generateTypeScriptCode(caller, codegenSources, undefined, defs);
    expect(ts).toContain("async function runFlow_outputless(");
    expect(ts).toContain("  return cf;");

    const py = generatePythonCode(caller, codegenSources, undefined, defs);
    expect(py).toContain("def run_flow_outputless(");
    expect(py).toContain("    return cf");
  });

  it("emits transitive closure functions in dependency order with subflow defaults and caller overrides separate", () => {
    const inner = flowOf(
      [src("innerSrc"), paramFilter("innerF", "price", "floor"), out("innerOut")],
      [
        { source: "innerSrc", target: "innerF" },
        { source: "innerF", target: "innerOut" },
      ],
      [numParam("floor", 2.5)],
    );
    const middle = flowOf(
      [
        runFlowNode("invokeInner", "inner-flow", {
          floor: { kind: "param", name: "minPrice" },
        }),
        out("midOut"),
      ],
      [{ source: "invokeInner", target: "midOut" }],
      [numParam("minPrice", 2.5)],
    );
    const outer = flowOf(
      [
        runFlowNode("invokeMiddle", "middle", {
          minPrice: { kind: "param", name: "threshold" },
        }),
        out("outerOut"),
      ],
      [{ source: "invokeMiddle", target: "outerOut" }],
      [numParam("threshold", 2.5)],
    );

    const ts = generateTypeScriptCode(outer, codegenSources, { threshold: 9 }, {
      "inner-flow": inner,
      middle,
    });
    const innerIdx = ts.indexOf("async function runFlow_inner_flow(");
    const middleIdx = ts.indexOf("async function runFlow_middle(");
    const rootIdx = ts.indexOf("async function polarSextantFlow(");
    expect(innerIdx).toBeGreaterThanOrEqual(0);
    expect(middleIdx).toBeGreaterThan(innerIdx);
    expect(rootIdx).toBeGreaterThan(middleIdx);
    expect(ts).toContain(
      "async function runFlow_inner_flow(OVERRIDES: Record<string, any> = {}) {",
    );
    expect(ts).toContain('  const PARAMS = { "floor": 2.5, ...OVERRIDES };');
    expect(ts).toContain(
      "async function runFlow_middle(OVERRIDES: Record<string, any> = {}) {",
    );
    expect(ts).toContain('  const PARAMS = { "minPrice": 2.5, ...OVERRIDES };');
    expect(ts).toContain(
      "const invokeInner = await runFlow_inner_flow({ floor: PARAMS.minPrice });",
    );
    expect(ts).toContain(
      "const invokeMiddle = await runFlow_middle({ minPrice: PARAMS.threshold });",
    );
    expect(ts).toContain('"threshold": 9,');
    expect(ts).not.toContain('"floor": 9');
    expect(ts).not.toContain('"minPrice": 9');
    expect(ts).toContain("async function polarSextantFlow(PARAMS: Record<string, any>) {");

    const py = generatePythonCode(outer, codegenSources, { threshold: 9 }, {
      "inner-flow": inner,
      middle,
    });
    const pyInnerIdx = py.indexOf("def run_flow_inner_flow(");
    const pyMiddleIdx = py.indexOf("def run_flow_middle(");
    const pyRootIdx = py.indexOf("def polar_sextant_flow(");
    expect(pyInnerIdx).toBeGreaterThanOrEqual(0);
    expect(pyMiddleIdx).toBeGreaterThan(pyInnerIdx);
    expect(pyRootIdx).toBeGreaterThan(pyMiddleIdx);
    expect(py).toContain("def run_flow_inner_flow(OVERRIDES=None):");
    expect(py).toContain('    PARAMS = { "floor": 2.5, **(OVERRIDES or {}) }');
    expect(py).toContain(
      '    invokeInner = run_flow_inner_flow({ "floor": PARAMS["minPrice"] })',
    );
    expect(py).toContain(
      '    invokeMiddle = run_flow_middle({ "minPrice": PARAMS["threshold"] })',
    );
    expect(py).toContain('    "threshold": 9,');
    expect(py).not.toContain('"floor": 9');
    expect(py).not.toContain('"minPrice": 9');
    expect(py).toContain("def polar_sextant_flow(PARAMS):");
  });

  it("orders bindings by callee parameter declaration order; emits literal and empty calls", () => {
    const callee = flowOf(
      [src("s"), out("cout")],
      [{ source: "s", target: "cout" }],
      [
        { name: "zeta", type: "number", defaultValue: 1, input: true },
        { name: "alpha", type: "string", defaultValue: "a", input: true },
      ],
    );
    const empty = flowOf(
      [src("s"), out("cout")],
      [{ source: "s", target: "cout" }],
    );
    const caller = flowOf(
      [
        runFlowNode("callOrdered", "ordered", {
          alpha: { kind: "literal", value: "x" },
          zeta: { kind: "literal", value: 2 },
          extra: { kind: "literal", value: true },
        }),
        runFlowNode("callEmpty", "empty", {}),
        out("out"),
      ],
      [
        { source: "callOrdered", target: "out" },
        { source: "callEmpty", target: "out" },
      ],
    );
    const defs = new Map([
      ["ordered", callee],
      ["empty", empty],
    ]);
    const ts = generateTypeScriptCode(caller, codegenSources, undefined, defs);
    expect(ts).toContain(
      'const callOrdered = await runFlow_ordered({ zeta: 2, alpha: "x", extra: true });',
    );
    expect(ts).toContain("const callEmpty = await runFlow_empty({});");
    expect(ts).toContain("async function runFlow_empty(OVERRIDES: Record<string, any> = {}) {");

    const py = generatePythonCode(caller, codegenSources, undefined, defs);
    expect(py).toContain(
      '    callOrdered = run_flow_ordered({ "zeta": 2, "alpha": "x", "extra": True })',
    );
    expect(py).toContain("    callEmpty = run_flow_empty({})");
  });

  it("keeps one definition when a callee is referenced by multiple runFlow nodes", () => {
    const empty = flowOf(
      [src("s"), out("cout")],
      [{ source: "s", target: "cout" }],
    );
    const caller = flowOf(
      [
        runFlowNode("first", "empty-callee", {}),
        runFlowNode("second", "empty-callee", {}),
        { id: "u", type: "union", data: {} },
        out("out"),
      ],
      [
        { source: "first", target: "u" },
        { source: "second", target: "u", targetHandle: "right" },
        { source: "u", target: "out" },
      ],
    );
    const defs = new Map([["empty-callee", empty]]);
    const ts = generateTypeScriptCode(caller, codegenSources, undefined, defs);
    expect((ts.match(/async function runFlow_empty_callee\(/g) ?? []).length).toBe(1);
    expect((ts.match(/await runFlow_empty_callee\(\{\}\)/g) ?? []).length).toBe(2);

    const py = generatePythonCode(caller, codegenSources, undefined, defs);
    expect((py.match(/def run_flow_empty_callee\(/g) ?? []).length).toBe(1);
    expect((py.match(/= run_flow_empty_callee\(\{\}\)/g) ?? []).length).toBe(2);
  });

  it("disambiguates sanitized subflow function name collisions", () => {
    const firstCallee = flowOf(
      [src("s"), out("cout")],
      [{ source: "s", target: "cout" }],
    );
    const secondCallee = flowOf(
      [src("s"), out("cout")],
      [{ source: "s", target: "cout" }],
    );
    const caller = flowOf(
      [
        runFlowNode("first", "a-b", {}),
        runFlowNode("second", "a_b", {}),
        { id: "u", type: "union", data: {} },
        out("out"),
      ],
      [
        { source: "first", target: "u" },
        { source: "second", target: "u", targetHandle: "right" },
        { source: "u", target: "out" },
      ],
    );
    const defs = new Map([
      ["a-b", firstCallee],
      ["a_b", secondCallee],
    ]);
    const ts = generateTypeScriptCode(caller, codegenSources, undefined, defs);
    expect(ts).toContain("async function runFlow_a_b(");
    expect(ts).toContain("async function runFlow_a_b_2(");
    expect(ts).toContain("const first = await runFlow_a_b({});");
    expect(ts).toContain("const second = await runFlow_a_b_2({});");

    const py = generatePythonCode(caller, codegenSources, undefined, defs);
    expect(py).toContain("def run_flow_a_b(");
    expect(py).toContain("def run_flow_a_b_2(");
    expect(py).toContain("    first = run_flow_a_b({})");
    expect(py).toContain("    second = run_flow_a_b_2({})");
  });

  it("aggregates setup flags/imports/helpers once across the closure and emits one preamble", () => {
    const sharedCallee = flowOf(
      [
        src("s", "orders-jsonl"),
        {
          id: "db",
          type: "dbQuery",
          data: {
            connectionId: "pg1",
            query: "SELECT order_id FROM orders WHERE price > {{floor}}",
          },
        },
        { id: "u", type: "union", data: {} },
        out("cout"),
      ],
      [
        { source: "s", target: "u" },
        { source: "db", target: "u", targetHandle: "right" },
        { source: "u", target: "cout" },
      ],
      [numParam("floor", 1)],
    );
    const root = flowOf(
      [
        runFlowNode("invoke", "shared-callee", {
          floor: { kind: "param", name: "threshold" },
        }),
        {
          id: "exec",
          type: "executeSql",
          data: { connectionId: "pg1", sql: "DELETE FROM t WHERE x = {{threshold}}" },
        },
        out("out"),
      ],
      [
        { source: "invoke", target: "out" },
        { source: "exec", target: "out", sourceHandle: "voidOut", targetHandle: "voidIn" },
      ],
      [numParam("threshold", 3)],
    );
    const defs = new Map([["shared-callee", sharedCallee]]);
    const ts = generateTypeScriptCode(root, codegenSources, undefined, defs);
    expect(ts.split("// Generated by Polar Sextant from the flow graph.").length - 1).toBe(1);
    expect(ts.split('import pl from "nodejs-polars";').length - 1).toBe(1);
    expect(ts.split('import { readFile } from "node:fs/promises";').length - 1).toBe(1);
    expect(ts.split('import { Client } from "pg";').length - 1).toBe(1);
    expect(ts.split("function polarSextantRenderSql(").length - 1).toBe(1);
    expect(ts.split("const pgClient = new Client(").length - 1).toBe(1);
    expect(ts).toContain('"floor": 1');
    expect(ts).toContain('"threshold": 3');

    const py = generatePythonCode(root, codegenSources, undefined, defs);
    expect(py.split("# Generated by Polar Sextant from the flow graph.").length - 1).toBe(1);
    expect(py.split("import os").length - 1).toBe(1);
    expect(py.split("import re").length - 1).toBe(1);
    expect(py.split("def _render_sql(").length - 1).toBe(1);
    expect(py).toContain('    PARAMS = { "floor": 1, **(OVERRIDES or {}) }');
    expect(py).toContain('    "threshold": 3,');
  });

  it("rejects missing flow definitions and cyclic references in both generators", () => {
    const missingCaller = callerFlow({}, undefined, "missing");
    expect(() => generateTypeScriptCode(missingCaller, codegenSources)).toThrowError(
      /unknown flow "missing"/,
    );
    expect(() => generatePythonCode(missingCaller, codegenSources)).toThrowError(
      /unknown flow "missing"/,
    );
    expect(() =>
      generateTypeScriptCode(missingCaller, codegenSources, undefined, new Map()),
    ).toThrowError(/unknown flow "missing"/);

    const flowA: Flow = flowOf(
      [runFlowNode("callB", "B", {}), out()],
      [{ source: "callB", target: "out" }],
    );
    const flowB: Flow = flowOf(
      [runFlowNode("callA", "A", {}), out()],
      [{ source: "callA", target: "out" }],
    );
    const defs = new Map([
      ["A", flowA],
      ["B", flowB],
    ]);
    expect(() => generateTypeScriptCode(flowA, codegenSources, undefined, defs)).toThrowError(
      /cyclic flow reference/,
    );
    expect(() => generatePythonCode(flowA, codegenSources, undefined, defs)).toThrowError(
      /cyclic flow reference/,
    );

    const self: Flow = flowOf(
      [runFlowNode("callSelf", "self", {}), out()],
      [{ source: "callSelf", target: "out" }],
    );
    expect(() =>
      generateTypeScriptCode(self, codegenSources, undefined, { self }),
    ).toThrowError(/cyclic flow reference/);
  });
});

describe("saved-flow run/export API integration", () => {
  let app: FastifyInstance;
  let base: string;
  let projectPath: string;
  let apiDir: string;

  beforeAll(async () => {
    apiDir = await mkdtemp(join(tmpdir(), "polar-sextant-run-flow-api-"));
    vi.stubEnv("POLAR_SEXTANT_DATA_DIR", apiDir);
    app = await buildApp();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    if (address === null || typeof address === "string") throw new Error("No ephemeral port");
    base = `http://127.0.0.1:${address.port}`;
    const projectRes = await fetch(`${base}/api/projects`, { method: "POST" });
    const project = (await projectRes.json()) as { id: string };
    projectPath = `${base}/api/projects/${project.id}`;
  });

  afterAll(async () => {
    await app.close();
    vi.unstubAllEnvs();
    await rm(apiDir, { recursive: true, force: true });
  });

  async function uploadCsv(csv: string): Promise<string> {
    const form = new FormData();
    form.append("file", new Blob([csv], { type: "text/csv" }), "orders.csv");
    const res = await fetch(`${projectPath}/files`, { method: "POST", body: form });
    expect(res.status).toBe(201);
    return ((await res.json()) as { fileId: string }).fileId;
  }

  async function saveFlow(name: string, flow: Flow): Promise<string> {
    const res = await fetch(`${projectPath}/flows`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, flow }),
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  function calleeForFile(fileId: string): Flow {
    return flowOf(
      [src("cs", fileId), paramFilter("cf", "price", "minPrice"), out("cout")],
      [
        { source: "cs", target: "cf" },
        { source: "cf", target: "cout" },
      ],
      [numParam("minPrice", 2.5)],
    );
  }

  it("runs a saved subflow with literal and caller-param bindings plus runtime overrides", async () => {
    const fileId = await uploadCsv(ORDERS_CSV);
    const calleeId = await saveFlow("Callee filter", calleeForFile(fileId));

    const literalCaller = callerFlow(
      { minPrice: { kind: "literal", value: 2.5 } },
      undefined,
      calleeId,
    );
    const literalRes = await fetch(`${projectPath}/flows/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ flow: literalCaller }),
    });
    expect(literalRes.status).toBe(200);
    const literalBody = (await literalRes.json()) as {
      preview: { rows: Array<Record<string, unknown>> };
      nodeSchemas: Record<string, unknown>;
      signals: Record<string, boolean>;
    };
    expect(literalBody.preview.rows.map((row) => row["order_id"])).toEqual([3, 4]);
    expect(literalBody.nodeSchemas["rf"]).toBeDefined();
    expect(literalBody.nodeSchemas["cf"]).toBeUndefined();
    expect(literalBody.signals["rf"]).toBe(true);
    expect(literalBody.signals["cf"]).toBeUndefined();

    const paramCaller = callerFlow(
      { minPrice: { kind: "param", name: "threshold" } },
      [numParam("threshold", 2.5)],
      calleeId,
    );
    const defaultRes = await fetch(`${projectPath}/flows/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ flow: paramCaller }),
    });
    expect(defaultRes.status).toBe(200);
    const defaultBody = (await defaultRes.json()) as {
      preview: { rows: Array<Record<string, unknown>> };
    };
    expect(defaultBody.preview.rows.map((row) => row["order_id"])).toEqual([3, 4]);

    const overrideRes = await fetch(`${projectPath}/flows/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ flow: paramCaller, parameters: { threshold: 3.5 } }),
    });
    expect(overrideRes.status).toBe(200);
    const overrideBody = (await overrideRes.json()) as {
      preview: { rows: Array<Record<string, unknown>> };
    };
    expect(overrideBody.preview.rows.map((row) => row["order_id"])).toEqual([4]);
  });

  it("exports a caller flow through its saved subflow", async () => {
    const fileId = await uploadCsv(ORDERS_CSV);
    const calleeId = await saveFlow("Export callee", calleeForFile(fileId));
    const caller = callerFlow(
      { minPrice: { kind: "literal", value: 2.5 } },
      undefined,
      calleeId,
    );
    const res = await fetch(`${projectPath}/flows/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ flow: caller, format: "csv" }),
    });
    expect(res.status).toBe(200);
    const lines = (await res.text()).trim().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines.map((line) => line.split(",")[0])).toEqual(["order_id", "3", "4"]);
  });

  it("fails run and export with 400 + caller nodeId after the callee flow is deleted", async () => {
    const fileId = await uploadCsv(ORDERS_CSV);
    const calleeId = await saveFlow("Deleted callee", calleeForFile(fileId));
    const caller = callerFlow(
      { minPrice: { kind: "literal", value: 2.5 } },
      undefined,
      calleeId,
    );
    const del = await fetch(`${projectPath}/flows/${calleeId}`, { method: "DELETE" });
    expect(del.status).toBe(204);

    const runRes = await fetch(`${projectPath}/flows/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ flow: caller }),
    });
    expect(runRes.status).toBe(400);
    const runBody = (await runRes.json()) as { error: string; nodeId?: string };
    expect(runBody.nodeId).toBe("rf");
    expect(runBody.error).toContain("unknown saved flow");

    const exportRes = await fetch(`${projectPath}/flows/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ flow: caller, format: "csv" }),
    });
    expect(exportRes.status).toBe(400);
    const exportBody = (await exportRes.json()) as { error: string; nodeId?: string };
    expect(exportBody.nodeId).toBe("rf");
  });

  it("runs a saved callee without an output node and returns its last table node", async () => {
    const fileId = await uploadCsv(ORDERS_CSV);
    const calleeId = await saveFlow(
      "No output callee",
      flowOf(
        [src("cs", fileId), paramFilter("cf", "price", "minPrice")],
        [{ source: "cs", target: "cf" }],
        [numParam("minPrice", 2.5)],
      ),
    );
    const caller = callerFlow(
      { minPrice: { kind: "literal", value: 2.5 } },
      undefined,
      calleeId,
    );
    const res = await fetch(`${projectPath}/flows/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ flow: caller }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      preview: { rows: Array<Record<string, unknown>> };
    };
    expect(body.preview.rows.map((row) => row["order_id"])).toEqual([3, 4]);
  });
});
