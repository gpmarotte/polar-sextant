import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type {
  Flow,
  FlowNode,
  FlowParameter,
  ForEachRowBinding,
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

const THRESHOLDS_CSV = `min_price,label
1.75,low
2.5,mid
3.25,high
5.0,none
`;

const NULLABLE_CSV = `min_price,note
1.75,a
,b
`;

const CATEGORIES_CSV = `category,min_price
fruit,1.75
veg,2.5
fruit,3.25
dairy,1.0
`;

const FLAGS_CSV = `flag,tag
true,keep
false,drop
`;

let dir: string;
const filePaths: Record<string, string> = {};

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "polar-sextant-for-each-row-"));
  const fixtures: Array<[string, string]> = [
    ["orders", ORDERS_CSV],
    ["thresholds", THRESHOLDS_CSV],
    ["nullable", NULLABLE_CSV],
    ["categories", CATEGORIES_CSV],
    ["flags", FLAGS_CSV],
  ];
  for (const [id, csv] of fixtures) {
    filePaths[id] = join(dir, `${id}.csv`);
    await writeFile(filePaths[id]!, csv);
  }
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
    conditions: [{ column, op: "gt", value: { kind: "param", name } }],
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
const forEachRowNode = (
  id: string,
  flowId: string,
  bindings: Record<string, ForEachRowBinding>,
): FlowNode => ({
  id,
  type: "forEachRow",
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
const stringParam = (
  name: string,
  defaultValue: string,
  input = true,
): FlowParameter => ({
  name,
  type: "string",
  defaultValue,
  ...(input ? { input: true } : {}),
});
const boolParam = (
  name: string,
  defaultValue: boolean,
  input = true,
): FlowParameter => ({
  name,
  type: "boolean",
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
    new Map<string, ResolvedFile>(
      Object.entries(filePaths).map(([id, path]) => [
        id,
        { path, format: "csv" as const },
      ]),
    );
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
        rows: [],
        fields: [],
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
const filterCallee = (parameters: FlowParameter[] = [numParam("minPrice", 2.5)]): Flow =>
  flowOf(
    [src("cs"), paramFilter("cf", "price", "minPrice"), out("cout")],
    [
      { source: "cs", target: "cf" },
      { source: "cf", target: "cout" },
    ],
    parameters,
  );

function callerFlow(
  bindings: Record<string, ForEachRowBinding>,
  options: {
    calleeId?: string;
    parameters?: FlowParameter[];
    inputNode?: FlowNode;
    inputFileId?: string;
  } = {},
): Flow {
  const inputNode = options.inputNode ?? src("tsrc", options.inputFileId ?? "thresholds");
  return flowOf(
    [inputNode, forEachRowNode("fr", options.calleeId ?? CALLEE_ID, bindings), out("out")],
    [
      { source: inputNode.id, target: "fr" },
      { source: "fr", target: "out" },
    ],
    options.parameters,
  );
}

describe("forEachRow validation", () => {
  it("rejects an unknown referenced flow with the caller nodeId", () => {
    const caller = callerFlow(
      { minPrice: { kind: "column", column: "min_price" } },
      { calleeId: "missing" },
    );
    expect(() => validateFlow(caller, makeSources())).toThrowError(
      expect.objectContaining({ status: 400, nodeId: "fr" }),
    );
    expect(() => validateFlow(caller, makeSources())).toThrowError(
      /For Each Row node "fr" references unknown saved flow "missing"/,
    );
  });

  it("detects direct and indirect cross-flow cycles", () => {
    const self: Flow = flowOf(
      [
        src("s"),
        forEachRowNode("callSelf", "self", {}),
        out(),
      ],
      [
        { source: "s", target: "callSelf" },
        { source: "callSelf", target: "out" },
      ],
    );
    expect(() =>
      validateFlow(self, makeSources({ flows: { self } })),
    ).toThrowError(expect.objectContaining({ status: 400, nodeId: "callSelf" }));
    expect(() =>
      validateFlow(self, makeSources({ flows: { self } })),
    ).toThrowError(/cycle/);

    const flowA: Flow = flowOf(
      [
        src("s"),
        forEachRowNode("callB", "B", {}),
        out("aout"),
      ],
      [
        { source: "s", target: "callB" },
        { source: "callB", target: "aout" },
      ],
    );
    const flowB: Flow = flowOf(
      [runFlowNode("callA", "A", {}), out("bout")],
      [{ source: "callA", target: "bout" }],
    );
    expect(() =>
      validateFlow(flowA, makeSources({ flows: { A: flowA, B: flowB } })),
    ).toThrowError(expect.objectContaining({ status: 400, nodeId: "callB" }));
    expect(() =>
      validateFlow(flowA, makeSources({ flows: { A: flowA, B: flowB } })),
    ).toThrowError(/cycle/);
  });

  it("rejects missing, unknown, and non-input bindings with For Each Row messages", () => {
    const sources = makeSources({
      flows: {
        [CALLEE_ID]: filterCallee([
          numParam("minPrice", 2.5),
          numParam("internal", 1, false),
        ]),
      },
    });
    expect(() => validateFlow(callerFlow({}), sources)).toThrowError(
      expect.objectContaining({ status: 400, nodeId: "fr" }),
    );
    expect(() => validateFlow(callerFlow({}), sources)).toThrowError(
      /For Each Row node "fr" is missing a binding for input parameter "\$minPrice"/,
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

  it("rejects literal and caller-parameter type mismatches", () => {
    const sources = makeSources({ flows: { [CALLEE_ID]: filterCallee() } });
    expect(() =>
      validateFlow(
        callerFlow({ minPrice: { kind: "literal", value: "cheap" } }),
        sources,
      ),
    ).toThrowError(expect.objectContaining({ status: 400, nodeId: "fr" }));
    expect(() =>
      validateFlow(
        callerFlow({ minPrice: { kind: "literal", value: "cheap" } }),
        sources,
      ),
    ).toThrowError(/must match parameter type "number"/);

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
          { parameters: [stringParam("threshold", "x")] },
        ),
        sources,
      ),
    ).toThrowError(/references parameter "\$threshold" of type "string", expected "number"/);
  });

  it("rejects column bindings for list parameters but accepts scalar parameter types", () => {
    const listCallee = flowOf(
      [src("cs"), out("cout")],
      [{ source: "cs", target: "cout" }],
      [
        {
          name: "tags",
          type: "string[]",
          defaultValue: ["a"],
          input: true,
        },
      ],
    );
    const listCaller = callerFlow(
      { tags: { kind: "column", column: "label" } },
      { calleeId: "list-callee" },
    );
    expect(() =>
      validateFlow(listCaller, makeSources({ flows: { "list-callee": listCallee } })),
    ).toThrowError(
      /For Each Row node "fr" binding for "\$tags" of flow "list-callee" cannot read list parameter type "string\[\]" from a row column/,
    );

    const scalarCallee = flowOf(
      [src("cs"), out("cout")],
      [{ source: "cs", target: "cout" }],
      [
        stringParam("category", "fruit"),
        boolParam("active", true),
        numParam("minPrice", 2.5),
      ],
    );
    const scalarCaller = callerFlow(
      {
        category: { kind: "column", column: "label" },
        active: { kind: "column", column: "flag" },
        minPrice: { kind: "column", column: "min_price" },
      },
      { calleeId: "scalar-callee" },
    );
    const validated = validateFlow(
      scalarCaller,
      makeSources({ flows: { "scalar-callee": scalarCallee } }),
    );
    expect(validated.forEachRowCallees.get("fr")?.outputId).toBe("cout");
  });

  it("accepts a callee without an output node and resolves its last table node", () => {
    const noOutput = flowOf([src("cs")], [], [numParam("minPrice", 2.5)]);
    const caller = callerFlow(
      { minPrice: { kind: "column", column: "min_price" } },
      { calleeId: "no-output" },
    );
    const validated = validateFlow(
      caller,
      makeSources({ flows: { "no-output": noOutput } }),
    );
    const callee = validated.forEachRowCallees.get("fr");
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
    const caller = callerFlow({}, { calleeId: "tableless" });
    expect(() =>
      validateFlow(caller, makeSources({ flows: { tableless } })),
    ).toThrowError(expect.objectContaining({ status: 400, nodeId: "fr" }));
    expect(() =>
      validateFlow(caller, makeSources({ flows: { tableless } })),
    ).toThrowError(/For Each Row node "fr" references flow "tableless", which has no table result/);
  });

  it("wraps callee validation errors with the For Each Row nodeId and label", () => {
    const badCallee = flowOf(
      [src("cs"), paramFilter("badFilter", "price", "nobody"), out("cout")],
      [
        { source: "cs", target: "badFilter" },
        { source: "badFilter", target: "cout" },
      ],
    );
    const caller = callerFlow({}, { calleeId: "bad" });
    let error: unknown;
    try {
      validateFlow(caller, makeSources({ flows: { bad: badCallee } }));
    } catch (err) {
      error = err;
    }
    expect(error).toMatchObject({ status: 400, nodeId: "fr" });
    const message = (error as Error).message;
    expect(message).toContain('For Each Row node "fr" failed:');
    expect(message).toContain('unknown parameter "$nobody"');
  });

  it("records validated callees with effective literal, caller-parameter, and column placeholder values", () => {
    const sources = makeSources({ flows: { [CALLEE_ID]: filterCallee() } });

    const literalCaller = callerFlow({ minPrice: { kind: "literal", value: 3.5 } });
    const literal = validateFlow(literalCaller, sources);
    expect(literal.forEachRowCallees.get("fr")?.parameters.get("minPrice")?.defaultValue).toBe(
      3.5,
    );

    const paramCaller = callerFlow(
      { minPrice: { kind: "param", name: "threshold" } },
      { parameters: [numParam("threshold", 2.5)] },
    );
    const overridden = validateFlow(paramCaller, sources, { threshold: 4.5 });
    expect(
      overridden.forEachRowCallees.get("fr")?.parameters.get("minPrice")?.defaultValue,
    ).toBe(4.5);

    const columnCaller = callerFlow({
      minPrice: { kind: "column", column: "min_price" },
    });
    const column = validateFlow(columnCaller, sources);
    expect(column.forEachRowCallees.get("fr")?.parameters.get("minPrice")?.defaultValue).toBe(
      2.5,
    );
  });
});

describe("forEachRow execution", () => {
  it("runs the callee once per input row and concatenates outputs in input-row order", async () => {
    const caller = callerFlow({
      minPrice: { kind: "column", column: "min_price" },
    });
    const result = await runFlow(
      caller,
      makeSources({ flows: { [CALLEE_ID]: filterCallee() } }),
    );
    expect(result.previewedNodeId).toBe("out");
    expect(result.preview.rows.map((row) => row["order_id"])).toEqual([
      2, 3, 4, 3, 4, 4,
    ]);
    expect(result.totalRows).toBe(6);
    expect(result.nodeSchemas["fr"]?.map((col) => col.name)).toEqual([
      "order_id",
      "customer_id",
      "category",
      "price",
      "quantity",
    ]);
    // Internal callee node ids are scoped out of the root response.
    expect(result.nodeSchemas["cf"]).toBeUndefined();
    expect(result.signals["fr"]).toBe(true);
    expect(result.signals["cf"]).toBeUndefined();
  });

  it("runs an output-less callee once per row using its last table node", async () => {
    const outputless = flowOf(
      [src("cs"), paramFilter("cf", "price", "minPrice")],
      [{ source: "cs", target: "cf" }],
      [numParam("minPrice", 2.5)],
    );
    const caller = callerFlow(
      { minPrice: { kind: "column", column: "min_price" } },
      { calleeId: "outputless" },
    );
    const result = await runFlow(
      caller,
      makeSources({ flows: { outputless } }),
    );
    expect(result.preview.rows.map((row) => row["order_id"])).toEqual([
      2, 3, 4, 3, 4, 4,
    ]);
  });

  it("supports literal and caller-parameter bindings and honors caller run-input overrides", async () => {
    const categoryCallee = flowOf(
      [
        src("cs"),
        {
          id: "cf",
          type: "filter",
          data: {
            conditions: [
              { column: "price", op: "gt", value: { kind: "param", name: "minPrice" } },
              { column: "category", op: "eq", value: { kind: "param", name: "category" } },
            ],
          },
        },
        out("cout"),
      ],
      [
        { source: "cs", target: "cf" },
        { source: "cf", target: "cout" },
      ],
      [numParam("minPrice", 2.5), stringParam("category", "fruit")],
    );
    const sources = makeSources({ flows: { "category-callee": categoryCallee } });

    const literalCaller = callerFlow(
      {
        minPrice: { kind: "column", column: "min_price" },
        category: { kind: "literal", value: "fruit" },
      },
      { calleeId: "category-callee" },
    );
    const literal = await runFlow(literalCaller, sources);
    expect(literal.preview.rows.map((row) => row["order_id"])).toEqual([3, 3]);

    const paramCaller = callerFlow(
      {
        minPrice: { kind: "column", column: "min_price" },
        category: { kind: "param", name: "wanted" },
      },
      {
        calleeId: "category-callee",
        parameters: [stringParam("wanted", "fruit")],
      },
    );
    const defaultRun = await runFlow(paramCaller, sources);
    expect(defaultRun.preview.rows.map((row) => row["order_id"])).toEqual([3, 3]);
    const overridden = await runFlow(paramCaller, sources, {
      parameters: { wanted: "veg" },
    });
    expect(overridden.preview.rows.map((row) => row["order_id"])).toEqual([2]);
  });

  it("binds string and number parameters from input row columns", async () => {
    const callee = flowOf(
      [
        src("cs"),
        {
          id: "cf",
          type: "filter",
          data: {
            conditions: [
              { column: "price", op: "gt", value: { kind: "param", name: "minPrice" } },
              { column: "category", op: "eq", value: { kind: "param", name: "category" } },
            ],
          },
        },
        out("cout"),
      ],
      [
        { source: "cs", target: "cf" },
        { source: "cf", target: "cout" },
      ],
      [numParam("minPrice", 2.5), stringParam("category", "fruit")],
    );
    const caller = callerFlow(
      {
        minPrice: { kind: "column", column: "min_price" },
        category: { kind: "column", column: "category" },
      },
      { calleeId: "category-callee", inputFileId: "categories" },
    );
    const result = await runFlow(
      caller,
      makeSources({ flows: { "category-callee": callee } }),
    );
    expect(result.preview.rows.map((row) => row["order_id"])).toEqual([3, 4]);
  });

  it("binds boolean parameters from input row columns", async () => {
    const callee = flowOf(
      [
        src("cs", "flags"),
        {
          id: "cf",
          type: "filter",
          data: {
            conditions: [
              { column: "flag", op: "eq", value: { kind: "param", name: "active" } },
            ],
          },
        },
        out("cout"),
      ],
      [
        { source: "cs", target: "cf" },
        { source: "cf", target: "cout" },
      ],
      [boolParam("active", true)],
    );
    const caller = callerFlow(
      { active: { kind: "column", column: "flag" } },
      { calleeId: "flag-callee", inputFileId: "flags" },
    );
    const result = await runFlow(
      caller,
      makeSources({ flows: { "flag-callee": callee } }),
    );
    expect(result.preview.rows.map((row) => row["tag"])).toEqual(["keep", "drop"]);
  });

  it("returns an empty frame with the callee output schema and no side effects for zero input rows", async () => {
    const insertRows = vi.fn(async () => ({ inserted: 1 }));
    const executeSql = vi.fn(async () => ({ rowsAffected: 1 }));
    const writer = flowOf(
      [
        src("ws", "orders"),
        paramFilter("wf", "price", "minPrice"),
        {
          id: "wins",
          type: "insert",
          data: { connectionId: "pg1", table: "public.log" },
        },
        {
          id: "wex",
          type: "executeSql",
          data: { connectionId: "pg1", sql: "DELETE FROM t" },
        },
        out("wout"),
      ],
      [
        { source: "ws", target: "wf" },
        { source: "wf", target: "wins" },
        { source: "wf", target: "wout" },
        { source: "wins", target: "wout", sourceHandle: "voidOut", targetHandle: "voidIn" },
        { source: "wex", target: "wout", sourceHandle: "voidOut", targetHandle: "voidIn" },
      ],
      [numParam("minPrice", 2.5)],
    );
    const emptyFilter: FlowNode = {
      id: "emptyIn",
      type: "filter",
      data: {
        conditions: [
          { column: "min_price", op: "gt", value: { kind: "literal", value: 100 } },
        ],
      },
    };
    const caller = flowOf(
      [
        src("tsrc", "thresholds"),
        emptyFilter,
        forEachRowNode("fr", "writer", {
          minPrice: { kind: "column", column: "min_price" },
        }),
        out("out"),
      ],
      [
        { source: "tsrc", target: "emptyIn" },
        { source: "emptyIn", target: "fr" },
        { source: "fr", target: "out" },
      ],
    );
    const result = await runFlow(
      caller,
      makeSources({
        flows: { writer },
        insertRows,
        executeSql,
      }),
    );
    expect(result.preview.rows).toEqual([]);
    expect(result.totalRows).toBe(0);
    expect(result.schema.map((col) => col.name)).toEqual([
      "order_id",
      "customer_id",
      "category",
      "price",
      "quantity",
    ]);
    expect(result.nodeSchemas["fr"]?.map((col) => col.name)).toEqual([
      "order_id",
      "customer_id",
      "category",
      "price",
      "quantity",
    ]);
    expect(result.inserts).toBeUndefined();
    expect(result.executes).toBeUndefined();
    expect(insertRows).not.toHaveBeenCalled();
    expect(executeSql).not.toHaveBeenCalled();
  });

  it("fails when a column binding is missing, has an incompatible dtype, or a row value is null", async () => {
    const sources = makeSources({ flows: { [CALLEE_ID]: filterCallee() } });

    const missingCaller = callerFlow({
      minPrice: { kind: "column", column: "nope" },
    });
    await expect(runFlow(missingCaller, sources)).rejects.toMatchObject({
      status: 422,
      nodeId: "fr",
    });
    await expect(runFlow(missingCaller, sources)).rejects.toThrowError(
      /For Each Row node "fr" failed: .*column "nope".*not present/,
    );

    const badTypeCaller = callerFlow({
      minPrice: { kind: "column", column: "label" },
    });
    await expect(runFlow(badTypeCaller, sources)).rejects.toMatchObject({
      status: 422,
      nodeId: "fr",
    });
    await expect(runFlow(badTypeCaller, sources)).rejects.toThrowError(
      /column "label" of dtype "String", which cannot supply parameter type "number"/,
    );

    const nullCaller = callerFlow(
      { minPrice: { kind: "column", column: "min_price" } },
      { inputFileId: "nullable" },
    );
    let nullError: unknown;
    try {
      await runFlow(nullCaller, sources);
    } catch (err) {
      nullError = err;
    }
    expect(nullError).toMatchObject({ status: 422, nodeId: "fr" });
    expect((nullError as Error).message).toContain(
      'For Each Row node "fr" failed on row 2:',
    );
    expect((nullError as Error).message).toContain(
      'binding for "$minPrice" from column "min_price" has null, expected parameter type "number".',
    );
  });

  it("wraps callee execution failures with the For Each Row nodeId and input row number", async () => {
    const badCallee = flowOf(
      [
        src("cs"),
        {
          id: "cf",
          type: "filter",
          data: {
            conditions: [
              { column: "no_such_column", op: "eq", value: { kind: "literal", value: 1 } },
            ],
          },
        },
        out("cout"),
      ],
      [
        { source: "cs", target: "cf" },
        { source: "cf", target: "cout" },
      ],
    );
    const caller = callerFlow({}, { calleeId: "bad-callee" });
    let error: unknown;
    try {
      await runFlow(caller, makeSources({ flows: { "bad-callee": badCallee } }));
    } catch (err) {
      error = err;
    }
    expect(error).toMatchObject({ status: 422, nodeId: "fr" });
    expect((error as Error).message).toContain(
      'For Each Row node "fr" failed on row 1:',
    );
  });

  it("runs nested Run Flow calls inside the callee for every input row", async () => {
    const inner = filterCallee();
    const middle = flowOf(
      [
        runFlowNode("invokeInner", "inner-callee", {
          minPrice: { kind: "param", name: "minPrice" },
        }),
        out("midout"),
      ],
      [{ source: "invokeInner", target: "midout" }],
      [numParam("minPrice", 2.5)],
    );
    const caller = callerFlow(
      { minPrice: { kind: "column", column: "min_price" } },
      { calleeId: "middle" },
    );
    const result = await runFlow(
      caller,
      makeSources({ flows: { "inner-callee": inner, middle } }),
    );
    expect(result.preview.rows.map((row) => row["order_id"])).toEqual([
      2, 3, 4, 3, 4, 4,
    ]);
  });

  it("stops running input rows once a per-node preview reaches its preview limit", async () => {
    const resolved: string[] = [];
    const base = makeSources({ flows: { [CALLEE_ID]: filterCallee() } });
    const sources: FlowSources = {
      ...base,
      resolveFile: (fileId, nodeId) => {
        resolved.push(fileId);
        return base.resolveFile(fileId, nodeId);
      },
    };
    const caller = callerFlow({
      minPrice: { kind: "column", column: "min_price" },
    });

    const nodePreview = await runFlow(caller, sources, {
      nodeId: "fr",
      previewLimit: 2,
    });
    expect(nodePreview.previewedNodeId).toBe("fr");
    expect(nodePreview.preview.rows.map((row) => row["order_id"])).toEqual([2, 3]);
    expect(nodePreview.truncated).toBe(true);
    expect(nodePreview.totalRows).toBeUndefined();
    expect(nodePreview.nodeSchemas["fr"]?.map((col) => col.name)).toEqual([
      "order_id",
      "customer_id",
      "category",
      "price",
      "quantity",
    ]);
    // Only the first input row's callee ran (its 3 output rows exceed the cap).
    expect(resolved.filter((id) => id === "orders")).toHaveLength(1);
    expect(resolved.filter((id) => id === "thresholds")).toHaveLength(1);

    // An output node directly passing the For Each Row frame through caps too.
    const outPreview = await runFlow(caller, base, {
      nodeId: "out",
      previewLimit: 1,
    });
    expect(outPreview.preview.rows.map((row) => row["order_id"])).toEqual([2]);
    expect(outPreview.truncated).toBe(true);
    expect(outPreview.totalRows).toBeUndefined();

    // A limit above the true row count processes every row and reports totals.
    const fullPreview = await runFlow(caller, base, {
      nodeId: "fr",
      previewLimit: 10,
    });
    expect(fullPreview.preview.rows).toHaveLength(6);
    expect(fullPreview.totalRows).toBe(6);
    expect(fullPreview.truncated).toBe(false);
  });

  it("reuses a row result when repeated overrides do not affect the callee", async () => {
    const resolved: string[] = [];
    const base = makeSources({
      flows: {
        "unused-callee": flowOf(
          [src("cs"), out("cout")],
          [{ source: "cs", target: "cout" }],
          [stringParam("ignored", "x")],
        ),
      },
    });
    const sources: FlowSources = {
      ...base,
      resolveFile: (fileId, nodeId) => {
        resolved.push(fileId);
        return base.resolveFile(fileId, nodeId);
      },
    };
    const caller = callerFlow(
      { ignored: { kind: "column", column: "label" } },
      { calleeId: "unused-callee" },
    );
    const result = await runFlow(caller, sources);
    expect(result.totalRows).toBe(16);
    expect(result.preview.rows).toHaveLength(16);
    // All four rows share the empty used-override key, so only one callee run
    // resolved its source.
    expect(resolved.filter((id) => id === "orders")).toHaveLength(1);
  });

  it("caches repeated used-override row results and still concatenates every row", async () => {
    const resolved: string[] = [];
    const categoryCallee = flowOf(
      [
        src("cs"),
        {
          id: "cf",
          type: "filter",
          data: {
            conditions: [
              {
                column: "category",
                op: "eq",
                value: { kind: "param", name: "category" },
              },
            ],
          },
        },
        out("cout"),
      ],
      [
        { source: "cs", target: "cf" },
        { source: "cf", target: "cout" },
      ],
      [stringParam("category", "fruit")],
    );
    const base = makeSources({ flows: { "category-callee": categoryCallee } });
    const sources: FlowSources = {
      ...base,
      resolveFile: (fileId, nodeId) => {
        resolved.push(fileId);
        return base.resolveFile(fileId, nodeId);
      },
    };
    const caller = callerFlow(
      { category: { kind: "column", column: "category" } },
      { calleeId: "category-callee", inputFileId: "categories" },
    );
    const result = await runFlow(caller, sources);
    expect(result.preview.rows.map((row) => row["order_id"])).toEqual([
      1, 3, 2, 1, 3, 4,
    ]);
    expect(result.totalRows).toBe(6);
    // Fruit rows reuse the first fruit result: only fruit, veg, dairy ran.
    expect(resolved.filter((id) => id === "orders")).toHaveLength(3);
  });

  it("does not reuse row results for side-effecting callees", async () => {
    const insertRows = vi.fn(async () => ({ inserted: 3 }));
    const writer = flowOf(
      [
        src("ws", "orders"),
        paramFilter("wf", "price", "minPrice"),
        {
          id: "wins",
          type: "insert",
          data: { connectionId: "pg1", table: "public.log" },
        },
        out("wout"),
      ],
      [
        { source: "ws", target: "wf" },
        { source: "wf", target: "wins" },
        { source: "wf", target: "wout" },
        { source: "wins", target: "wout", sourceHandle: "voidOut", targetHandle: "voidIn" },
      ],
      [numParam("minPrice", 1.75)],
    );
    const dupsCsv = join(dir, "dups.csv");
    await writeFile(dupsCsv, "min_price\n1.75\n1.75\n");
    const sources = makeSources({
      files: new Map([
        ["dups", { path: dupsCsv, format: "csv" as const }],
        ["orders", { path: filePaths["orders"]!, format: "csv" as const }],
      ]),
      flows: { writer },
      insertRows,
    });
    const caller = callerFlow(
      { minPrice: { kind: "column", column: "min_price" } },
      { calleeId: "writer", inputFileId: "dups" },
    );
    const result = await runFlow(caller, sources);
    expect(insertRows).toHaveBeenCalledTimes(2);
    expect(result.inserts?.["wins"]).toEqual({ table: "public.log", rows: 6 });
  });

  it("queues per-row sink side effects, aggregates their counts, and only runs them on full runs", async () => {
    const insertCalls: Array<{ table: string; rows: unknown[] }> = [];
    const insertRows: FlowSources["insertRows"] = async (_connectionId, table, _targets, rows) => {
      insertCalls.push({ table, rows });
      return { inserted: rows.length };
    };
    const executeSql = vi.fn(async () => ({ rowsAffected: 2 }));
    const writer = flowOf(
      [
        src("ws", "orders"),
        paramFilter("wf", "price", "minPrice"),
        {
          id: "wins",
          type: "insert",
          data: { connectionId: "pg1", table: "public.log" },
        },
        {
          id: "wex",
          type: "executeSql",
          data: { connectionId: "pg1", sql: "DELETE FROM t" },
        },
        out("wout"),
      ],
      [
        { source: "ws", target: "wf" },
        { source: "wf", target: "wins" },
        { source: "wf", target: "wout" },
        { source: "wins", target: "wout", sourceHandle: "voidOut", targetHandle: "voidIn" },
        { source: "wex", target: "wout", sourceHandle: "voidOut", targetHandle: "voidIn" },
      ],
      [numParam("minPrice", 2.5)],
    );
    const caller = callerFlow({
      minPrice: { kind: "column", column: "min_price" },
    }, { calleeId: "writer" });
    const sources = makeSources({
      flows: { writer },
      insertRows,
      executeSql,
    });

    const preview = await runFlow(caller, sources, { nodeId: "fr" });
    expect(preview.preview.rows.map((row) => row["order_id"])).toEqual([
      2, 3, 4, 3, 4, 4,
    ]);
    expect(preview.inserts).toBeUndefined();
    expect(preview.executes).toBeUndefined();
    expect(insertCalls).toHaveLength(0);
    expect(executeSql).not.toHaveBeenCalled();

    await collectFlowFrame(caller, sources);
    expect(insertCalls).toHaveLength(0);
    expect(executeSql).not.toHaveBeenCalled();

    const full = await runFlow(caller, sources);
    // Rows 1-3 produce non-empty insert frames (3, 2, and 1 rows); row 4 is empty.
    expect(insertCalls.map((call) => call.rows.length)).toEqual([3, 2, 1]);
    expect(insertCalls.every((call) => call.table === "public.log")).toBe(true);
    expect(full.inserts?.["wins"]).toEqual({ table: "public.log", rows: 6 });
    // executeSql runs once per row invocation, including the empty-output row.
    expect(executeSql).toHaveBeenCalledTimes(4);
    expect(full.executes?.["wex"]).toEqual({ rowsAffected: 8 });
  });

  it("attributes per-row side-effect failures to the For Each Row node", async () => {
    const writer = flowOf(
      [
        src("ws", "orders"),
        paramFilter("wf", "price", "minPrice"),
        {
          id: "wins",
          type: "insert",
          data: { connectionId: "pg1", table: "public.log" },
        },
        out("wout"),
      ],
      [
        { source: "ws", target: "wf" },
        { source: "wf", target: "wins" },
        { source: "wf", target: "wout" },
        { source: "wins", target: "wout", sourceHandle: "voidOut", targetHandle: "voidIn" },
      ],
      [numParam("minPrice", 2.5)],
    );
    const caller = callerFlow(
      { minPrice: { kind: "column", column: "min_price" } },
      { calleeId: "writer" },
    );
    let error: unknown;
    try {
      await runFlow(
        caller,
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
    expect(error).toMatchObject({ status: 422, nodeId: "fr" });
    expect((error as Error).message).toContain('For Each Row node "fr" failed:');
    expect((error as Error).message).toContain('Insert node "wins" failed:');
    expect((error as Error).message).toContain("duplicate key value");
  });
});

const codegenSources = new Map([
  ["orders", { fileName: "orders.csv", format: "csv" as const }],
  ["thresholds", { fileName: "thresholds.csv", format: "csv" as const }],
  ["pg1", { fileName: "PG", connectionName: "PG", connectionKind: "postgres" as const }],
]);

describe("forEachRow code generation", () => {
  it("emits a callee result for an output-less callee using its last table node", () => {
    const outputless = flowOf(
      [src("cs"), paramFilter("cf", "price", "minPrice")],
      [{ source: "cs", target: "cf" }],
      [numParam("minPrice", 2.5)],
    );
    const caller = callerFlow(
      { minPrice: { kind: "column", column: "min_price" } },
      { calleeId: "outputless" },
    );
    const defs = new Map([["outputless", outputless]]);

    const ts = generateTypeScriptCode(caller, codegenSources, undefined, defs);
    expect(ts).toContain("async function runFlow_outputless(");
    expect(ts).toContain("  return cf;");

    const py = generatePythonCode(caller, codegenSources, undefined, defs);
    expect(py).toContain("def run_flow_outputless(");
    expect(py).toContain("    return cf");
  });

  it("emits callee closure and a row loop with literal, caller-param, and column bindings in declaration order", () => {
    const callee = flowOf(
      [src("s"), out("cout")],
      [{ source: "s", target: "cout" }],
      [
        numParam("zeta", 1),
        stringParam("alpha", "a"),
        boolParam("flag", true),
      ],
    );
    const caller = flowOf(
      [
        src("tsrc", "thresholds"),
        forEachRowNode("fr", "ordered-callee", {
          alpha: { kind: "literal", value: "lit" },
          zeta: { kind: "column", column: "z" },
          flag: { kind: "param", name: "callerFlag" },
        }),
        out("out"),
      ],
      [
        { source: "tsrc", target: "fr" },
        { source: "fr", target: "out" },
      ],
      [boolParam("callerFlag", true)],
    );
    const defs = new Map([["ordered-callee", callee]]);

    const ts = generateTypeScriptCode(caller, codegenSources, { callerFlag: false }, defs);
    const tsCalleeIdx = ts.indexOf("async function runFlow_ordered_callee(");
    const tsRootIdx = ts.indexOf("async function polarSextantFlow(");
    expect(tsCalleeIdx).toBeGreaterThanOrEqual(0);
    expect(tsRootIdx).toBeGreaterThan(tsCalleeIdx);
    expect(ts).toContain('async function runFlow_ordered_callee(OVERRIDES: Record<string, any> = {}) {');
    expect(ts).toContain('  const PARAMS = { "zeta": 1, "alpha": "a", "flag": true, ...OVERRIDES };');
    expect(ts).toContain("const fr_input = await tsrc.collect();");
    expect(ts).toContain("const fr_rows = fr_input.toRecords();");
    expect(ts).toContain("const fr_results: any[] = [];");
    expect(ts).toContain("for (const fr_row of fr_rows) {");
    expect(ts).toContain(
      'const fr_row_result = await runFlow_ordered_callee({ zeta: fr_row["z"], alpha: "lit", flag: PARAMS.callerFlag });',
    );
    expect(ts).toContain("fr_results.push(await fr_row_result.collect());");
    expect(ts).toContain(
      "const fr = (fr_results.length > 0 ? pl.concat(fr_results) : pl.DataFrame({})).lazy();",
    );
    expect(ts).toContain('"callerFlag": false,');
    expect(ts).toContain("const fr_active = true;");

    const py = generatePythonCode(caller, codegenSources, { callerFlag: false }, defs);
    const pyCalleeIdx = py.indexOf("def run_flow_ordered_callee(");
    const pyRootIdx = py.indexOf("def polar_sextant_flow(");
    expect(pyCalleeIdx).toBeGreaterThanOrEqual(0);
    expect(pyRootIdx).toBeGreaterThan(pyCalleeIdx);
    expect(py).toContain("def run_flow_ordered_callee(OVERRIDES=None):");
    expect(py).toContain(
      '    PARAMS = { "zeta": 1, "alpha": "a", "flag": True, **(OVERRIDES or {}) }',
    );
    expect(py).toContain("fr_rows = tsrc.to_dicts()");
    expect(py).toContain("fr_results = []");
    expect(py).toContain("for fr_row in fr_rows:");
    expect(py).toContain(
      '    fr_row_result = run_flow_ordered_callee({ "zeta": fr_row["z"], "alpha": "lit", "flag": PARAMS["callerFlag"] })',
    );
    expect(py).toContain("    fr_results.append(fr_row_result)");
    expect(py).toContain("fr = pl.concat(fr_results) if fr_results else pl.DataFrame()");
    expect(py).toContain('    "callerFlag": False,');
  });

  it("shares one definition across runFlow and forEachRow references and aggregates setup flags", () => {
    const shared = flowOf(
      [
        src("s"),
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
    const caller = flowOf(
      [
        src("tsrc", "thresholds"),
        runFlowNode("once", "shared", {
          floor: { kind: "literal", value: 2 },
        }),
        forEachRowNode("fr", "shared", {
          floor: { kind: "column", column: "min_price" },
        }),
        { id: "u", type: "union", data: {} },
        out("out"),
      ],
      [
        { source: "once", target: "u" },
        { source: "fr", target: "u", targetHandle: "right" },
        { source: "u", target: "out" },
      ],
    );
    const defs = new Map([["shared", shared]]);

    const ts = generateTypeScriptCode(caller, codegenSources, undefined, defs);
    expect((ts.match(/async function runFlow_shared\(/g) ?? []).length).toBe(1);
    expect(ts.split('import { Client } from "pg";').length - 1).toBe(1);
    expect(ts.split("const pgClient = new Client(").length - 1).toBe(1);
    expect(ts.split("function polarSextantRenderSql(").length - 1).toBe(1);
    expect(ts).toContain("const once = await runFlow_shared({ floor: 2 });");
    expect(ts).toContain(
      'const fr_row_result = await runFlow_shared({ floor: fr_row["min_price"] });',
    );

    const py = generatePythonCode(caller, codegenSources, undefined, defs);
    expect((py.match(/def run_flow_shared\(/g) ?? []).length).toBe(1);
    expect(py.split("import os").length - 1).toBe(1);
    expect(py.split("def _render_sql(").length - 1).toBe(1);
    expect(py).toContain('    once = run_flow_shared({ "floor": 2 })');
    expect(py).toContain(
      '        fr_row_result = run_flow_shared({ "floor": fr_row["min_price"] })',
    );
  });

  it("rejects missing and cyclic flow definitions in both generators", () => {
    const missingCaller = callerFlow(
      { minPrice: { kind: "column", column: "min_price" } },
      { calleeId: "missing" },
    );
    expect(() => generateTypeScriptCode(missingCaller, codegenSources)).toThrowError(
      /unknown flow "missing"/,
    );
    expect(() => generatePythonCode(missingCaller, codegenSources)).toThrowError(
      /unknown flow "missing"/,
    );
    expect(() =>
      generateTypeScriptCode(missingCaller, codegenSources, undefined, new Map()),
    ).toThrowError(/For Each Row node "fr" references unknown flow "missing"/);

    const flowA: Flow = flowOf(
      [src("s"), forEachRowNode("fr", "B", {}), out()],
      [
        { source: "s", target: "fr" },
        { source: "fr", target: "out" },
      ],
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
  });
});

describe("saved-flow forEachRow API integration", () => {
  let app: FastifyInstance;
  let base: string;
  let projectPath: string;
  let apiDir: string;

  beforeAll(async () => {
    apiDir = await mkdtemp(join(tmpdir(), "polar-sextant-for-each-row-api-"));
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

  async function uploadCsv(csv: string, fileName: string): Promise<string> {
    const form = new FormData();
    form.append("file", new Blob([csv], { type: "text/csv" }), fileName);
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

  function callerForFile(inputFileId: string, calleeId: string): Flow {
    return flowOf(
      [
        src("tsrc", inputFileId),
        forEachRowNode("fr", calleeId, {
          minPrice: { kind: "column", column: "min_price" },
        }),
        out("out"),
      ],
      [
        { source: "tsrc", target: "fr" },
        { source: "fr", target: "out" },
      ],
    );
  }

  it("runs a saved subflow once per row through the API and exports the concatenated result", async () => {
    const ordersId = await uploadCsv(ORDERS_CSV, "orders.csv");
    const thresholdsId = await uploadCsv(THRESHOLDS_CSV, "thresholds.csv");
    const calleeId = await saveFlow("Row callee", calleeForFile(ordersId));
    const caller = callerForFile(thresholdsId, calleeId);

    const runRes = await fetch(`${projectPath}/flows/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ flow: caller }),
    });
    expect(runRes.status).toBe(200);
    const body = (await runRes.json()) as {
      preview: { rows: Array<Record<string, unknown>> };
      nodeSchemas: Record<string, unknown>;
      signals: Record<string, boolean>;
    };
    expect(body.preview.rows.map((row) => row["order_id"])).toEqual([
      2, 3, 4, 3, 4, 4,
    ]);
    expect(body.nodeSchemas["fr"]).toBeDefined();
    expect(body.nodeSchemas["cf"]).toBeUndefined();
    expect(body.signals["fr"]).toBe(true);

    const previewNodeRes = await fetch(`${projectPath}/flows/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ flow: caller, nodeId: "fr" }),
    });
    expect(previewNodeRes.status).toBe(200);
    const previewNodeBody = (await previewNodeRes.json()) as {
      previewedNodeId: string;
      preview: { rows: Array<Record<string, unknown>> };
    };
    expect(previewNodeBody.previewedNodeId).toBe("fr");
    expect(previewNodeBody.preview.rows.map((row) => row["order_id"])).toEqual([
      2, 3, 4, 3, 4, 4,
    ]);

    const exportRes = await fetch(`${projectPath}/flows/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ flow: caller, format: "csv" }),
    });
    expect(exportRes.status).toBe(200);
    const lines = (await exportRes.text()).trim().split("\n");
    expect(lines.map((line) => line.split(",")[0])).toEqual([
      "order_id",
      "2",
      "3",
      "4",
      "3",
      "4",
      "4",
    ]);
  });

  it("runs a saved callee with a caller parameter binding and run-input override", async () => {
    const ordersId = await uploadCsv(ORDERS_CSV, "orders.csv");
    const thresholdsId = await uploadCsv(THRESHOLDS_CSV, "thresholds.csv");
    const callee = flowOf(
      [
        src("cs", ordersId),
        {
          id: "cf",
          type: "filter",
          data: {
            conditions: [
              { column: "price", op: "gt", value: { kind: "param", name: "minPrice" } },
              { column: "category", op: "eq", value: { kind: "param", name: "category" } },
            ],
          },
        },
        out("cout"),
      ],
      [
        { source: "cs", target: "cf" },
        { source: "cf", target: "cout" },
      ],
      [numParam("minPrice", 2.5), stringParam("category", "fruit")],
    );
    const calleeId = await saveFlow("Category row callee", callee);
    const caller = flowOf(
      [
        src("tsrc", thresholdsId),
        forEachRowNode("fr", calleeId, {
          minPrice: { kind: "column", column: "min_price" },
          category: { kind: "param", name: "wanted" },
        }),
        out("out"),
      ],
      [
        { source: "tsrc", target: "fr" },
        { source: "fr", target: "out" },
      ],
      [stringParam("wanted", "fruit")],
    );
    const res = await fetch(`${projectPath}/flows/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ flow: caller, parameters: { wanted: "veg" } }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      preview: { rows: Array<Record<string, unknown>> };
    };
    expect(body.preview.rows.map((row) => row["order_id"])).toEqual([2]);
  });

  it("fails run and export with 400 + caller nodeId after the callee flow is deleted", async () => {
    const ordersId = await uploadCsv(ORDERS_CSV, "orders.csv");
    const thresholdsId = await uploadCsv(THRESHOLDS_CSV, "thresholds.csv");
    const calleeId = await saveFlow("Deleted row callee", calleeForFile(ordersId));
    const caller = callerForFile(thresholdsId, calleeId);
    const del = await fetch(`${projectPath}/flows/${calleeId}`, { method: "DELETE" });
    expect(del.status).toBe(204);

    const runRes = await fetch(`${projectPath}/flows/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ flow: caller }),
    });
    expect(runRes.status).toBe(400);
    const runBody = (await runRes.json()) as { error: string; nodeId?: string };
    expect(runBody.nodeId).toBe("fr");
    expect(runBody.error).toContain("For Each Row node");
    expect(runBody.error).toContain("unknown saved flow");

    const exportRes = await fetch(`${projectPath}/flows/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ flow: caller, format: "csv" }),
    });
    expect(exportRes.status).toBe(400);
    const exportBody = (await exportRes.json()) as { error: string; nodeId?: string };
    expect(exportBody.nodeId).toBe("fr");
  });
});
