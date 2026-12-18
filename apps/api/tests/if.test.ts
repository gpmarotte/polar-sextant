import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Flow, FlowNode, FlowParameter } from "@polar-sextant/flow";
import { generatePythonCode, generateTypeScriptCode } from "@polar-sextant/flow";
import { runFlow } from "../src/flow/engine.js";
import type { FlowSources } from "../src/flow/engine.js";
import { FlowError } from "../src/flow/errors.js";
import { validateFlow } from "../src/flow/validate.js";

const ORDERS_CSV = `order_id,customer_id,category,price,quantity
1,10,fruit,1.5,2
2,11,veg,2.0,1
3,10,fruit,3.0,5
4,12,dairy,4.0,1
`;

const NULLS_CSV = `id,score
1,10
2,
3,20
`;

const ALL_NULL_CSV = `id,score
1,
2,
`;

let dir: string;
let sources: FlowSources;
let inserted: Array<{ connectionId: string; table: string; rows: Record<string, unknown>[] }>;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "polar-sextant-if-"));
  const ordersPath = join(dir, "orders.csv");
  const nullsPath = join(dir, "nulls.csv");
  const allNullPath = join(dir, "all-null.csv");
  await writeFile(ordersPath, ORDERS_CSV);
  await writeFile(nullsPath, NULLS_CSV);
  await writeFile(allNullPath, ALL_NULL_CSV);
  const files = new Map<string, { path: string; format: "csv" }>([
    ["orders", { path: ordersPath, format: "csv" }],
    ["nulls", { path: nullsPath, format: "csv" }],
    ["all-null", { path: allNullPath, format: "csv" }],
  ]);
  inserted = [];
  sources = {
    resolveFile: (fileId) => {
      const found = files.get(fileId);
      if (!found) throw new FlowError(400, `Unknown source file "${fileId}".`, fileId);
      return found;
    },
    fetchRows: async () => {
      throw new Error("Database is not available in this test harness.");
    },
    insertRows: async (connectionId, table, _targets, rows) => {
      inserted.push({ connectionId, table, rows });
      return { inserted: rows.length };
    },
    executeSql: async () => ({}),
    fileExists: (fileId) => files.has(fileId),
    connectionExists: (connectionId) => connectionId === "conn",
  };
});

afterAll(async () => {
  const { rm } = await import("node:fs/promises");
  await rm(dir, { recursive: true, force: true });
});

const src = (id: string, fileId = "orders"): FlowNode => ({
  id,
  type: "source",
  data: { fileId },
});
const out = (id = "out"): FlowNode => ({ id, type: "output", data: {} });
const filt = (
  id: string,
  column: string,
  op: "gt" | "eq" | "gte",
  value: string | number,
): FlowNode => ({
  id,
  type: "filter",
  data: { conditions: [{ column, op, value: { kind: "literal", value } }] },
});
const ifNode = (
  id: string,
  quantifier: "any" | "all" | "none",
  conditions: NonNullable<Extract<FlowNode, { type: "if" }>["data"]["conditions"]>,
): FlowNode => ({
  id,
  type: "if",
  data: { quantifier, conditions },
});
const condition = (
  column: string,
  op: "eq" | "gt",
  value: string | number,
): NonNullable<Extract<FlowNode, { type: "if" }>["data"]["conditions"]>[number] => ({
  column,
  op,
  value: { kind: "literal", value },
});
const flowOf = (nodes: FlowNode[], edges: Flow["edges"]): Flow => ({
  version: 1,
  nodes,
  edges,
});
const dataEdge = (source: string, target: string) => ({ source, target });
const voidEdge = (
  source: string,
  target: string,
  sourceHandle = "voidOut",
) => ({ source, target, sourceHandle, targetHandle: "voidIn" });
const ifEdge = (
  source: string,
  target: string,
  branch: "true" | "false",
) => ({ source, target, sourceHandle: branch, targetHandle: "voidIn" });

describe("if validation", () => {
  it("requires a main table input", () => {
    const flow = flowOf(
      [src("s"), ifNode("if1", "any", [condition("category", "eq", "fruit")]), out()],
      [
        voidEdge("s", "if1"),
        dataEdge("s", "out"),
        ifEdge("if1", "out", "true"),
      ],
    );
    expect(() => validateFlow(flow, sources)).toThrowError(
      expect.objectContaining({ status: 400, nodeId: "if1", message: expect.stringContaining('input "main", found 0') }),
    );
  });

  it("requires an explicit sourceHandle on outgoing edges", () => {
    const flow = flowOf(
      [src("s"), ifNode("if1", "any", [condition("category", "eq", "fruit")]), out()],
      [
        dataEdge("s", "if1"),
        dataEdge("s", "out"),
        dataEdge("if1", "out"),
      ],
    );
    expect(() => validateFlow(flow, sources)).toThrowError(
      expect.objectContaining({ status: 400, nodeId: "if1", message: expect.stringContaining("no default output port") }),
    );
  });

  it("rejects connecting a table output to a branch dependency input", () => {
    const flow = flowOf(
      [src("s"), ifNode("if1", "any", [condition("category", "eq", "fruit")]), out()],
      [
        dataEdge("s", "if1"),
        { source: "s", target: "if1", targetHandle: "voidIn" },
        dataEdge("s", "out"),
        ifEdge("if1", "out", "true"),
      ],
    );
    expect(() => validateFlow(flow, sources)).toThrowError(
      expect.objectContaining({ status: 400, nodeId: "if1", message: expect.stringContaining("port types must match") }),
    );
  });

  it("rejects a branch edge whose target port type mismatches", () => {
    const flow = flowOf(
      [src("s"), ifNode("if1", "any", [condition("category", "eq", "fruit")]), out()],
      [
        dataEdge("s", "if1"),
        { source: "if1", target: "out", sourceHandle: "true" },
      ],
    );
    expect(() => validateFlow(flow, sources)).toThrowError(/port types must match/);
  });

  it("rejects an unknown parameter referenced by an if condition", () => {
    const flow = flowOf(
      [
        src("s"),
        ifNode("if1", "any", [
          { column: "price", op: "gt", value: { kind: "param", name: "missing" } },
        ]),
        out(),
      ],
      [dataEdge("s", "if1"), ifEdge("if1", "out", "true")],
    );
    expect(() => validateFlow(flow, sources)).toThrowError(
      expect.objectContaining({ status: 400, nodeId: "if1", message: expect.stringContaining("unknown parameter") }),
    );
  });

  it("accepts a declared parameter and resolves its default at run time", async () => {
    const parameters: FlowParameter[] = [
      { name: "minPrice", type: "number", defaultValue: 2.5 },
    ];
    const flow: Flow = {
      ...flowOf(
        [src("s"), ifNode("if1", "any", [{ column: "price", op: "gt", value: { kind: "param", name: "minPrice" } }]), out()],
        [dataEdge("s", "if1"), dataEdge("s", "out"), ifEdge("if1", "out", "true")],
      ),
      parameters,
    };
    const result = await runFlow(flow, sources);
    expect(result.portSignals?.if1).toEqual({ true: true, false: false });
  });
});

describe("if evaluation", () => {
  const singleOutput = (
    ifNodeDef: FlowNode,
    fileId = "orders",
  ): Flow =>
    flowOf(
      [src("s", fileId), ifNodeDef, out()],
      [
        dataEdge("s", ifNodeDef.id),
        dataEdge("s", "out"),
        ifEdge(ifNodeDef.id, "out", "true"),
      ],
    );

  it("activates the true branch when any row matches", async () => {
    const result = await runFlow(
      singleOutput(ifNode("if1", "any", [condition("category", "eq", "fruit")])),
      sources,
    );
    expect(result.portSignals?.if1).toEqual({ true: true, false: false });
    expect(result.signals.if1).toBe(true);
  });

  it("activates the false branch when no row matches", async () => {
    const result = await runFlow(
      singleOutput(ifNode("if1", "any", [condition("category", "eq", "meat")])),
      sources,
    );
    expect(result.portSignals?.if1).toEqual({ true: false, false: true });
    expect(result.signals.if1).toBe(true);
  });

  it("all requires every row to match", async () => {
    const allMatch = await runFlow(
      singleOutput(ifNode("if1", "all", [condition("order_id", "gt", 0)])),
      sources,
    );
    expect(allMatch.portSignals?.if1).toEqual({ true: true, false: false });

    const someMiss = await runFlow(
      singleOutput(ifNode("if1", "all", [condition("price", "gt", 2)])),
      sources,
    );
    expect(someMiss.portSignals?.if1).toEqual({ true: false, false: true });
  });

  it("none activates true when no row matches", async () => {
    const noMatch = await runFlow(
      singleOutput(ifNode("if1", "none", [condition("category", "eq", "meat")])),
      sources,
    );
    expect(noMatch.portSignals?.if1).toEqual({ true: true, false: false });

    const someMatch = await runFlow(
      singleOutput(ifNode("if1", "none", [condition("category", "eq", "fruit")])),
      sources,
    );
    expect(someMatch.portSignals?.if1).toEqual({ true: false, false: true });
  });

  it("treats null predicate results as non-matches", async () => {
    const any = await runFlow(
      singleOutput(ifNode("if1", "any", [condition("score", "gt", 5)]), "nulls"),
      sources,
    );
    expect(any.portSignals?.if1).toEqual({ true: true, false: false });

    const all = await runFlow(
      singleOutput(ifNode("if1", "all", [condition("score", "gt", 5)]), "nulls"),
      sources,
    );
    expect(all.portSignals?.if1).toEqual({ true: false, false: true });

    const none = await runFlow(
      singleOutput(ifNode("if1", "none", [condition("score", "gt", 5)]), "nulls"),
      sources,
    );
    expect(none.portSignals?.if1).toEqual({ true: false, false: true });

    const allNull = await runFlow(
      singleOutput(ifNode("if1", "all", [condition("score", "eq", "x")]), "all-null"),
      sources,
    );
    expect(allNull.portSignals?.if1).toEqual({ true: false, false: true });

    const allNullNone = await runFlow(
      singleOutput(ifNode("if1", "none", [condition("score", "eq", "x")]), "all-null"),
      sources,
    );
    expect(allNullNone.portSignals?.if1).toEqual({ true: true, false: false });
  });

  it("reports evaluation errors attributed to the if node", async () => {
    const flow = singleOutput(
      ifNode("if1", "any", [condition("missing_col", "gt", 5)]),
    );
    await expect(runFlow(flow, sources)).rejects.toMatchObject({
      status: 422,
      nodeId: "if1",
    });
    await expect(runFlow(flow, sources, { nodeId: "if1" })).rejects.toMatchObject({
      status: 422,
      nodeId: "if1",
    });
  });

  it("applies empty-input semantics: any=false, all/none=true", async () => {
    const flowFor = (quantifier: "any" | "all" | "none") =>
      flowOf(
        [
          src("s"),
          filt("empty", "price", "gt", 1000),
          ifNode("if1", quantifier, [condition("price", "gt", 0)]),
          out(),
        ],
        [
          dataEdge("s", "empty"),
          dataEdge("empty", "if1"),
          dataEdge("s", "out"),
          ifEdge("if1", "out", "true"),
        ],
      );
    const run = (quantifier: "any" | "all" | "none") =>
      runFlow(flowFor(quantifier), sources).then((r) => r.portSignals?.if1);
    expect(await run("any")).toEqual({ true: false, false: true });
    expect(await run("all")).toEqual({ true: true, false: false });
    expect(await run("none")).toEqual({ true: true, false: false });
  });

  it("gates both branches on inactive incoming dependencies", async () => {
    const flow = flowOf(
      [
        src("s"),
        filt("f1", "price", "gt", 0),
        { id: "n1", type: "not", data: {} },
        ifNode("if1", "any", [condition("category", "eq", "fruit")]),
        out(),
      ],
      [
        dataEdge("s", "f1"),
        dataEdge("s", "if1"),
        dataEdge("s", "out"),
        voidEdge("f1", "n1"),
        voidEdge("n1", "if1"),
        ifEdge("if1", "out", "true"),
      ],
    );
    const result = await runFlow(flow, sources);
    expect(result.signals.if1).toBe(false);
    expect(result.portSignals?.if1).toEqual({ true: false, false: false });
  });

  it("gates both branches on the data input's own inactive signal", async () => {
    const flow = flowOf(
      [
        src("s"),
        filt("f1", "price", "gt", 0),
        { id: "n1", type: "not", data: {} },
        filt("fData", "price", "gt", 0),
        ifNode("if1", "any", [condition("category", "eq", "fruit")]),
        out(),
      ],
      [
        dataEdge("s", "f1"),
        dataEdge("s", "fData"),
        voidEdge("f1", "n1"),
        voidEdge("n1", "fData"),
        dataEdge("fData", "if1"),
        dataEdge("fData", "out"),
        ifEdge("if1", "out", "true"),
      ],
    );
    // Preview mode still has fData's frame; IF must not evaluate an inactive input.
    const preview = await runFlow(flow, sources, { nodeId: "if1" });
    expect(preview.signals.fData).toBe(false);
    expect(preview.signals.if1).toBe(false);
    expect(preview.portSignals?.if1).toEqual({ true: false, false: false });

    const full = await runFlow(flow, sources);
    expect(full.signals.if1).toBe(false);
    expect(full.portSignals?.if1).toEqual({ true: false, false: false });
  });

  it("suppresses downstream nodes on the inactive branch in full runs only", async () => {
    const flow = flowOf(
      [
        src("s"),
        ifNode("if1", "any", [condition("category", "eq", "meat")]),
        filt("fTrue", "price", "gt", 0),
        filt("fFalse", "price", "gt", 0),
        out(),
      ],
      [
        dataEdge("s", "if1"),
        dataEdge("s", "fTrue"),
        dataEdge("s", "fFalse"),
        ifEdge("if1", "fTrue", "true"),
        ifEdge("if1", "fFalse", "false"),
        dataEdge("fFalse", "out"),
        voidEdge("fTrue", "out"),
      ],
    );
    const result = await runFlow(flow, sources);
    expect(result.signals.fTrue).toBe(false);
    expect(result.signals.fFalse).toBe(true);
    expect(result.preview.rows).toHaveLength(4);

    const trueBranchPreview = await runFlow(flow, sources, { nodeId: "fTrue" });
    expect(trueBranchPreview.preview.rows).toHaveLength(4);
    expect(trueBranchPreview.signals.fTrue).toBe(false);
  });

  it("runs side effects only on the active branch", async () => {
    inserted = [];
    const flow = flowOf(
      [
        src("s"),
        ifNode("if1", "any", [condition("category", "eq", "fruit")]),
        {
          id: "insTrue",
          type: "insert",
          data: { connectionId: "conn", table: "t", columns: [{ source: "order_id", target: "id" }] },
        },
        {
          id: "insFalse",
          type: "insert",
          data: { connectionId: "conn", table: "t", columns: [{ source: "order_id", target: "id" }] },
        },
        out(),
      ],
      [
        dataEdge("s", "if1"),
        dataEdge("s", "insTrue"),
        dataEdge("s", "insFalse"),
        ifEdge("if1", "insTrue", "true"),
        ifEdge("if1", "insFalse", "false"),
        dataEdge("s", "out"),
        voidEdge("insTrue", "out"),
        voidEdge("insFalse", "out"),
      ],
    );
    const result = await runFlow(flow, sources);
    expect(result.inserts).toEqual({ insTrue: { table: "t", rows: 4 } });
    expect(inserted).toHaveLength(1);
    expect(result.signals.insFalse).toBe(false);
  });
});

describe("if codegen", () => {
  const conditions = [condition("category", "eq", "fruit")];
  const flow = flowOf(
    [
      src("s"),
      ifNode("if1", "none", conditions),
      filt("fTrue", "price", "gt", 0),
      filt("fFalse", "price", "gt", 0),
      out(),
    ],
    [
      dataEdge("s", "if1"),
      dataEdge("s", "fTrue"),
      dataEdge("s", "fFalse"),
      ifEdge("if1", "fTrue", "true"),
      ifEdge("if1", "fFalse", "false"),
      dataEdge("fTrue", "out"),
      voidEdge("fFalse", "out"),
    ],
  );

  it("emits the evaluation and branch signals (TS)", () => {
    const ts = generateTypeScriptCode(flow);
    expect(ts).toContain(
      `const if1_matched = ((await s.select((pl.col("category").eq(pl.lit("fruit"))).fillNull(false).any().alias("__if")).collect()).toRecords()[0]?.["__if"]) === true;`,
    );
    expect(ts).toContain("const if1_result = !if1_matched;");
    expect(ts).toContain("const if1_active = s_active;");
    expect(ts).toContain("const if1_true = if1_active && if1_result;");
    expect(ts).toContain("const if1_false = if1_active && !if1_result;");
    expect(ts).toContain("const fTrue_active = if1_true;");
    expect(ts).toContain("const fFalse_active = if1_false;");
  });

  it("emits the evaluation and branch signals (Python)", () => {
    const py = generatePythonCode(flow);
    expect(py).toContain(
      `if1_matched = bool(s.select(((pl.col("category") == "fruit")).fill_null(False).any().alias("__if")).to_series()[0])`,
    );
    expect(py).toContain("if1_result = not if1_matched");
    expect(py).toContain("if1_active = s_active");
    expect(py).toContain("if1_true = if1_active and if1_result");
    expect(py).toContain("if1_false = if1_active and not if1_result");
    expect(py).toContain("fTrue_active = if1_true");
    expect(py).toContain("fFalse_active = if1_false");
  });

  it("uses all() for the all quantifier", () => {
    const allFlow = flowOf(
      [src("s"), ifNode("if1", "all", conditions), out()],
      [dataEdge("s", "if1"), ifEdge("if1", "out", "true")],
    );
    expect(generateTypeScriptCode(allFlow)).toContain(".fillNull(false).all()");
    expect(generatePythonCode(allFlow)).toContain(".fill_null(False).all()");
  });
});
