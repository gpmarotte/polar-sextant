import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Flow, FlowNode } from "@polar-sextant/flow";
import { generatePythonCode, generateTypeScriptCode } from "@polar-sextant/flow";
import { runFlow } from "../src/flow/engine.js";
import type { FlowSources } from "../src/flow/engine.js";
import { FlowError } from "../src/flow/errors.js";
import { validateFlow } from "../src/flow/validate.js";

const SALES_CSV = `region,quarter,product,revenue,units
east,Q1,apples,10,100
east,Q2,apples,20,200
west,Q1,apples,30,300
west,Q2,apples,40,400
east,Q1,pears,5,50
east,Q1,apples,1,10
`;

const SORT_CSV = `g,k,v
a,z,1
a,m,2
`;

const ORDERS_CSV = `order_id,category,price,quantity
1,fruit,1.5,2
2,veg,2.0,1
`;

let dir: string;
let sources: FlowSources;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "polar-sextant-pivot-test-"));
  const files = new Map<string, { path: string; format: "csv" }>();
  for (const [name, content] of [
    ["sales", SALES_CSV],
    ["sort", SORT_CSV],
    ["orders", ORDERS_CSV],
  ] as const) {
    const path = join(dir, `${name}.csv`);
    await writeFile(path, content);
    files.set(name, { path, format: "csv" });
  }
  sources = {
    resolveFile: (fileId) => {
      const found = files.get(fileId);
      if (!found) throw new FlowError(400, `Unknown source file "${fileId}".`);
      return found;
    },
    fetchRows: async () => {
      throw new Error("Database is not available in this test harness.");
    },
    insertRows: async () => ({ inserted: 0 }),
    executeSql: async () => ({}),
    fileExists: (fileId) => files.has(fileId),
    connectionExists: () => false,
  };
});

afterAll(async () => {
  const { rm } = await import("node:fs/promises");
  await rm(dir, { recursive: true, force: true });
});

const src = (id: string, fileId: string): FlowNode => ({ id, type: "source", data: { fileId } });
const out = (id = "out"): FlowNode => ({ id, type: "output", data: {} });
const edgesOf = (...pairs: Array<[string, string]>): Flow["edges"] =>
  pairs.map(([source, target]) => ({ source, target }));

const pivotFlow = (data: Record<string, unknown>, fileId = "sales"): Flow => ({
  version: 1,
  nodes: [
    src("s", fileId),
    { id: "p", type: "pivot", data } as Flow["nodes"][number],
    out(),
  ],
  edges: edgesOf(["s", "p"], ["p", "out"]),
});

const unpivotFlow = (data: Record<string, unknown>, fileId = "orders"): Flow => ({
  version: 1,
  nodes: [
    src("s", fileId),
    { id: "u", type: "unpivot", data } as Flow["nodes"][number],
    out(),
  ],
  edges: edgesOf(["s", "u"], ["u", "out"]),
});

describe("pivot node", () => {
  it("pivots values by `on` columns per index (first aggregation)", async () => {
    const flow = pivotFlow({
      index: ["region", "product"],
      on: ["quarter"],
      values: ["revenue"],
      aggregateFn: "first",
      maintainOrder: false,
      sortColumns: false,
    });
    const result = await runFlow(flow, sources);
    expect(result.schema.map((c) => c.name)).toEqual(["region", "product", "Q1", "Q2"]);
    const rows = result.preview.rows
      .map((r) => `${r["region"]}/${r["product"]}:${r["Q1"]}/${r["Q2"]}`)
      .sort();
    expect(rows).toEqual(["east/apples:10/20", "east/pears:5/null", "west/apples:30/40"]);
  });

  it("aggregates duplicate combinations with sum", async () => {
    const flow = pivotFlow({
      index: ["region", "product"],
      on: ["quarter"],
      values: ["revenue"],
      aggregateFn: "sum",
      maintainOrder: false,
      sortColumns: false,
    });
    const result = await runFlow(flow, sources);
    const east = result.preview.rows.find(
      (r) => r["region"] === "east" && r["product"] === "apples",
    );
    expect(east?.["Q1"]).toBe(11);
  });

  it("names columns value_onvalue for multiple value columns", async () => {
    const flow = pivotFlow({
      index: ["region"],
      on: ["quarter"],
      values: ["revenue", "units"],
      aggregateFn: "sum",
      maintainOrder: false,
      sortColumns: false,
    });
    const result = await runFlow(flow, sources);
    expect(result.schema.map((c) => c.name)).toEqual([
      "region",
      "revenue_Q1",
      "revenue_Q2",
      "units_Q1",
      "units_Q2",
    ]);
  });

  it("supports an empty index (one row per `on` combination)", async () => {
    const flow = pivotFlow({
      index: [],
      on: ["quarter"],
      values: ["revenue"],
      aggregateFn: "sum",
      maintainOrder: false,
      sortColumns: false,
    });
    const result = await runFlow(flow, sources);
    expect(result.preview.rows).toEqual([{ Q1: 46, Q2: 60 }]);
  });

  it("sorts new columns only when sortColumns is set", async () => {
    const base = {
      index: ["g"],
      on: ["k"],
      values: ["v"],
      aggregateFn: "first",
      maintainOrder: false,
    };
    const unsorted = await runFlow(pivotFlow({ ...base, sortColumns: false }, "sort"), sources);
    expect(unsorted.schema.map((c) => c.name)).toEqual(["g", "z", "m"]);
    const sorted = await runFlow(pivotFlow({ ...base, sortColumns: true }, "sort"), sources);
    expect(sorted.schema.map((c) => c.name)).toEqual(["g", "m", "z"]);
  });

  it("rejects overlapping index/on/values lists at validation", () => {
    const flow = pivotFlow({
      index: ["region"],
      on: ["quarter"],
      values: ["region"],
      aggregateFn: "first",
      maintainOrder: false,
      sortColumns: false,
    });
    expect(() => validateFlow(flow, sources)).toThrowError(
      expect.objectContaining({ status: 400, nodeId: "p" }),
    );
    expect(() => validateFlow(flow, sources)).toThrow(/both "index" and "values"/);
  });
});

describe("unpivot node", () => {
  it("melts value columns to long rows with custom names", async () => {
    const flow = unpivotFlow({
      index: ["order_id", "category"],
      values: ["price", "quantity"],
      variableName: "metric",
      valueName: "amount",
    });
    const result = await runFlow(flow, sources);
    expect(result.schema.map((c) => c.name)).toEqual([
      "order_id",
      "category",
      "metric",
      "amount",
    ]);
    const keys = result.preview.rows
      .map((r) => `${r["order_id"]}:${r["metric"]}=${r["amount"]}`)
      .sort();
    expect(keys).toEqual([
      "1:price=1.5",
      "1:quantity=2",
      "2:price=2",
      "2:quantity=1",
    ]);
  });

  it("melts every non-index column when values is empty", async () => {
    const flow = unpivotFlow({
      index: ["order_id"],
      values: [],
      variableName: "variable",
      valueName: "value",
    });
    const result = await runFlow(flow, sources);
    const variables = [...new Set(result.preview.rows.map((r) => r["variable"]))].sort();
    expect(variables).toEqual(["category", "price", "quantity"]);
    expect(result.preview.rows).toHaveLength(6);
  });

  it("supports an empty index (only variable/value columns)", async () => {
    const flow = unpivotFlow({
      index: [],
      values: ["price"],
      variableName: "variable",
      valueName: "value",
    });
    const result = await runFlow(flow, sources);
    expect(result.preview.rows).toEqual([
      { variable: "price", value: 1.5 },
      { variable: "price", value: 2 },
    ]);
  });

  it("rejects name collisions at validation", () => {
    const flow = unpivotFlow({
      index: ["order_id"],
      values: ["price"],
      variableName: "order_id",
      valueName: "value",
    });
    expect(() => validateFlow(flow, sources)).toThrowError(
      expect.objectContaining({ status: 400, nodeId: "u" }),
    );
  });
});

describe("pivot/unpivot codegen", () => {
  const flow: Flow = {
    version: 1,
    nodes: [
      { id: "s", type: "source", data: { fileId: "sales-id" } },
      {
        id: "p",
        type: "pivot",
        data: {
          index: ["region"],
          on: ["quarter"],
          values: ["revenue"],
          aggregateFn: "sum",
          maintainOrder: false,
          sortColumns: true,
        },
      },
      {
        id: "u",
        type: "unpivot",
        data: { index: ["region"], values: [], variableName: "metric", valueName: "amount" },
      },
      out(),
    ],
    edges: edgesOf(["s", "p"], ["p", "u"], ["u", "out"]),
  };
  const codegenSources = new Map([
    ["sales-id", { fileName: "sales.csv", format: "csv" as const }],
  ]);

  it("emits collect-then-pivot and runtime-resolved unpivot in TypeScript", () => {
    const ts = generateTypeScriptCode(flow, codegenSources);
    expect(ts).toContain(
      '(await s.collect()).pivot(["revenue"], { index: ["region"], on: ["quarter"], aggregateFunc: "sum", maintainOrder: false, sortColumns: true, separator: "_" }).lazy()',
    );
    expect(ts).toContain("const u_input = await p.collect();");
    expect(ts).toContain('u_input.columns.filter((c) => !["region"].includes(c))');
    expect(ts).toContain('u_input.unpivot(["region"], u_values, { variableName: "metric", valueName: "amount" })');
  });

  it("emits native pivot/unpivot in Python", () => {
    const py = generatePythonCode(flow, codegenSources);
    expect(py).toContain(
      'p = s.pivot(values=["revenue"], index=["region"], on=["quarter"], aggregate_fn="sum", maintain_order=False, sort_columns=True, separator="_")',
    );
    expect(py).toContain('u_values = [c for c in p.columns if c not in ["region"]]');
    expect(py).toContain(
      'u = p.unpivot(on=u_values, index=["region"], variable_name="metric", value_name="amount")',
    );
  });

  it("emits lazy unpivot directly when values are explicit", () => {
    const explicit: Flow = {
      version: 1,
      nodes: [
        { id: "s", type: "source", data: { fileId: "sales-id" } },
        {
          id: "u",
          type: "unpivot",
          data: { index: ["region"], values: ["revenue"], variableName: "variable", valueName: "value" },
        },
        out(),
      ],
      edges: edgesOf(["s", "u"], ["u", "out"]),
    };
    expect(generateTypeScriptCode(explicit, codegenSources)).toContain(
      's.unpivot(["region"], ["revenue"], { variableName: "variable", valueName: "value" })',
    );
    expect(generatePythonCode(explicit, codegenSources)).toContain(
      'u = s.unpivot(on=["revenue"], index=["region"], variable_name="variable", value_name="value")',
    );
  });
});
