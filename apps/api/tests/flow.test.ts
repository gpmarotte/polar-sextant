import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FilterCondition, Flow, FlowNode } from "@polar-sextant/flow";
import {
  FilterConditionSchema,
  implicitFlowResultNodeId,
  primaryTableOutputPort,
} from "@polar-sextant/flow";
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

const CUSTOMERS_CSV = `customer_id,name
10,Alice
11,Bob
12,Carol
`;

const CUSTOMER_KEYS_CSV = `cid,name
10,Alice
11,Bob
12,Carol
`;

let dir: string;
let sources: FlowSources;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "polar-sextant-test-"));
  const ordersPath = join(dir, "orders.csv");
  const customersPath = join(dir, "customers.csv");
  const customerKeysPath = join(dir, "customer_keys.csv");
  await writeFile(ordersPath, ORDERS_CSV);
  await writeFile(customersPath, CUSTOMERS_CSV);
  await writeFile(customerKeysPath, CUSTOMER_KEYS_CSV);

  const files = new Map<string, { path: string; format: "csv" }>([
    ["orders", { path: ordersPath, format: "csv" }],
    ["customers", { path: customersPath, format: "csv" }],
    ["customer_keys", { path: customerKeysPath, format: "csv" }],
  ]);
  sources = {
    resolveFile: (fileId) => {
      const found = files.get(fileId);
      if (!found) throw new FlowError(400, `Unknown source file "${fileId}".`);
      return found;
    },
    fetchRows: async () => {
      throw new Error("Database is not available in this test harness.");
    },
    insertRows: async () => {
      throw new Error("Database is not available in this test harness.");
    },
    executeSql: async () => {
      throw new Error("Database is not available in this test harness.");
    },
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
const edges = (...pairs: Array<[string, string]>): Flow["edges"] =>
  pairs.map(([source, target]) => ({ source, target }));
const flowOf = (nodes: FlowNode[], flowEdges: Flow["edges"]): Flow => ({
  version: 1,
  nodes,
  edges: flowEdges,
});

describe("FilterConditionSchema string ops", () => {
  it("requires a value for string ops and accepts them with one", () => {
    for (const op of ["contains", "notContains", "startsWith", "endsWith"] as const) {
      expect(FilterConditionSchema.safeParse({ column: "category", op }).success).toBe(false);
      expect(FilterConditionSchema.safeParse({ column: "category", op, value: "ru" }).success).toBe(true);
    }
  });
});

describe("flow result target helpers", () => {
  it("returns each kind's primary table output port", () => {
    expect(primaryTableOutputPort("filter")?.id).toBe("out");
    expect(primaryTableOutputPort("runFlow")?.id).toBe("out");
    expect(primaryTableOutputPort("split")?.id).toBe("matching");
    expect(primaryTableOutputPort("insert")).toBeUndefined();
    expect(primaryTableOutputPort("writeFile")).toBeUndefined();
    expect(primaryTableOutputPort("executeSql")).toBeUndefined();
    expect(primaryTableOutputPort("if")).toBeUndefined();
    expect(primaryTableOutputPort("not")).toBeUndefined();
    expect(primaryTableOutputPort("output")).toBeUndefined();
  });

  it("ignores trailing sinks and logic nodes when picking the implicit result", () => {
    const nodes: FlowNode[] = [
      src("s", "orders"),
      {
        id: "f",
        type: "filter",
        data: {
          conditions: [
            { column: "category", op: "eq", value: { kind: "literal", value: "fruit" } },
          ],
        },
      },
      {
        id: "w",
        type: "writeFile",
        data: { name: { kind: "literal", value: "report" }, format: "csv" },
      },
      { id: "n", type: "not", data: {} },
    ];
    expect(implicitFlowResultNodeId(nodes, ["s", "f", "w", "n"])).toBe("f");
    expect(
      implicitFlowResultNodeId(
        [{ id: "exec", type: "executeSql" }],
        ["exec"],
      ),
    ).toBeUndefined();
  });
});

describe("validateFlow", () => {
  it("rejects duplicate node ids", () => {
    const flow = flowOf([src("s", "orders"), src("s", "orders"), out()], edges(["s", "out"]));
    expect(() => validateFlow(flow, sources)).toThrowError(
      expect.objectContaining({ status: 400, nodeId: "s" }),
    );
  });

  it("rejects a cycle", () => {
    const f1: FlowNode = { id: "f1", type: "filter", data: { conditions: [{ column: "x", op: "gt", value: { kind: "literal", value: 1 } }] } };
    const f2: FlowNode = { id: "f2", type: "filter", data: { conditions: [{ column: "x", op: "gt", value: { kind: "literal", value: 1 } }] } };
    const flow = flowOf(
      [src("s", "orders"), f1, f2, out()],
      edges(["s", "f1"], ["f1", "f2"], ["f2", "f1"], ["f2", "out"]),
    );
    // f1 arity (2 inputs) fires before cycle detection in this shape; use a pure 2-cycle instead
    const pure = flowOf(
      [src("s", "orders"), f1, f2, out()],
      edges(["f1", "f2"], ["f2", "f1"], ["f2", "out"]),
    );
    expect(() => validateFlow(pure, sources)).toThrowError(/cycle/);
    expect(() => validateFlow(flow, sources)).toThrow();
  });

  it("rejects a join with only one input", () => {
    const join: FlowNode = {
      id: "j",
      type: "join",
      data: { on: ["customer_id"], how: "left" },
    };
    const flow = flowOf([src("s", "orders"), join, out()], edges(["s", "j"], ["j", "out"]));
    expect(() => validateFlow(flow, sources)).toThrowError(
      expect.objectContaining({ status: 400, nodeId: "j" }),
    );
  });

  it("rejects a join with mismatched leftOn/rightOn lengths", () => {
    const join: FlowNode = {
      id: "j",
      type: "join",
      data: { on: [], leftOn: ["customer_id"], rightOn: ["cid", "name"], how: "left" },
    };
    const flow = flowOf(
      [src("o", "orders"), src("c", "customer_keys"), join, out()],
      [
        { source: "o", target: "j" },
        { source: "c", target: "j", targetHandle: "right" },
        { source: "j", target: "out" },
      ],
    );
    expect(() => validateFlow(flow, sources)).toThrowError(
      expect.objectContaining({ status: 400, nodeId: "j" }),
    );
  });

  it("rejects duplicate join keys across on and leftOn/rightOn", () => {
    const join: FlowNode = {
      id: "j",
      type: "join",
      data: {
        on: ["customer_id"],
        leftOn: ["customer_id"],
        rightOn: ["cid"],
        how: "left",
      },
    };
    const flow = flowOf(
      [src("o", "orders"), src("c", "customer_keys"), join, out()],
      [
        { source: "o", target: "j" },
        { source: "c", target: "j", targetHandle: "right" },
        { source: "j", target: "out" },
      ],
    );
    expect(() => validateFlow(flow, sources)).toThrowError(/repeats main-side join key/);
  });

  it("rejects unknown source files", () => {
    const flow = flowOf([src("s", "missing"), out()], edges(["s", "out"]));
    expect(() => validateFlow(flow, sources)).toThrowError(
      expect.objectContaining({ status: 400, nodeId: "s" }),
    );
  });

  it("rejects nodes not connected to the output", () => {
    const f1: FlowNode = { id: "f1", type: "filter", data: { conditions: [{ column: "x", op: "gt", value: { kind: "literal", value: 1 } }] } };
    const f2: FlowNode = { id: "f2", type: "filter", data: { conditions: [{ column: "x", op: "gt", value: { kind: "literal", value: 1 } }] } };
    const flow = flowOf(
      [src("s", "orders"), f1, f2, out()],
      edges(["s", "f1"], ["s", "f2"], ["f2", "out"]),
    );
    expect(() => validateFlow(flow, sources)).toThrowError(
      expect.objectContaining({ status: 400, nodeId: "f1" }),
    );
  });

  it("accepts a side-effect sink branch not connected to the output", () => {
    const f1: FlowNode = { id: "f1", type: "filter", data: { conditions: [{ column: "x", op: "gt", value: { kind: "literal", value: 1 } }] } };
    const writeFile: FlowNode = {
      id: "w",
      type: "writeFile",
      data: { name: { kind: "literal", value: "report" }, format: "csv" },
    };
    const flow = flowOf(
      [src("s", "orders"), f1, writeFile, out()],
      edges(["s", "f1"], ["f1", "w"], ["s", "out"]),
    );
    expect(() => validateFlow(flow, sources)).not.toThrow();
  });

  it("accepts a flow with no output node", () => {
    const flow = flowOf([src("s", "orders")], []);
    expect(() => validateFlow(flow, sources)).not.toThrow();
    const validated = validateFlow(flow, sources);
    expect(validated.outputId).toBeUndefined();
    expect(validated.resultNodeId).toBe("s");
  });

  it("accepts multiple output nodes (first declared is the run target)", () => {
    const flow = flowOf(
      [src("s", "orders"), out("out1"), out("out2")],
      edges(["s", "out1"], ["s", "out2"]),
    );
    const validated = validateFlow(flow, sources);
    expect(validated.outputId).toBe("out1");
    expect(validated.resultNodeId).toBe("out1");
  });

  it("allows disconnected nodes when the flow has no output", () => {
    const f1: FlowNode = { id: "f1", type: "filter", data: { conditions: [{ column: "x", op: "gt", value: { kind: "literal", value: 1 } }] } };
    const flow = flowOf([src("s", "orders"), f1], edges(["s", "f1"]));
    expect(() => validateFlow(flow, sources)).not.toThrow();
  });
});

describe("runFlow", () => {
  it("runs filter → select(rename) → sort → limit", async () => {
    const flow = flowOf(
      [
        src("s", "orders"),
        {
          id: "f",
          type: "filter",
          data: {
            conditions: [
              { column: "category", op: "eq", value: { kind: "literal", value: "fruit" } },
              { column: "quantity", op: "gt", value: { kind: "literal", value: 1 } },
            ],
          },
        },
        {
          id: "sel",
          type: "select",
          data: { columns: [{ name: "order_id" }, { name: "price", alias: "cost" }] },
        },
        { id: "sort", type: "sort", data: { by: [{ column: "cost", descending: true }] } },
        { id: "lim", type: "limit", data: { n: 1 } },
        out(),
      ],
      edges(["s", "f"], ["f", "sel"], ["sel", "sort"], ["sort", "lim"], ["lim", "out"]),
    );

    const result = await runFlow(flow, sources);
    expect(result.previewedNodeId).toBe("out");
    expect(result.preview.rows).toEqual([{ order_id: 3, cost: 3 }]);
    expect(result.schema).toEqual([
      { name: "order_id", dtype: "Int64" },
      { name: "cost", dtype: "Float64" },
    ]);
    expect(result.nodeSchemas["f"]).toEqual(
      expect.arrayContaining([{ name: "category", dtype: "String" }]),
    );
    expect(result.totalRows).toBe(1);
    expect(result.truncated).toBe(false);
  });

  it("runs string filter ops with literal (non-regex) semantics", async () => {
    const runIds = async (op: FilterCondition["op"], value: string) => {
      const flow = flowOf(
        [
          src("s", "orders"),
          {
            id: "f",
            type: "filter",
            data: { conditions: [{ column: "category", op, value: { kind: "literal", value } }] },
          },
          out(),
        ],
        edges(["s", "f"], ["f", "out"]),
      );
      const result = await runFlow(flow, sources);
      return result.preview.rows.map((r) => r["order_id"]);
    };

    expect(await runIds("contains", "ru")).toEqual([1, 3]);
    expect(await runIds("notContains", "ru")).toEqual([2, 4]);
    expect(await runIds("startsWith", "fr")).toEqual([1, 3]);
    expect(await runIds("endsWith", "ry")).toEqual([4]);
    // Literal, not regex: ".*" appears in no category.
    expect(await runIds("contains", ".*")).toEqual([]);
  });

  it("without an output node, a full run previews the last data node", async () => {
    const flow = flowOf(
      [
        src("s", "orders"),
        {
          id: "f",
          type: "filter",
          data: { conditions: [{ column: "category", op: "eq", value: { kind: "literal", value: "fruit" } }] },
        },
      ],
      edges(["s", "f"]),
    );
    const result = await runFlow(flow, sources);
    expect(result.previewedNodeId).toBe("f");
    expect(result.preview.rows.length).toBeGreaterThan(0);
    expect(result.preview.rows.every((r) => r["category"] === "fruit")).toBe(true);
  });

  it("with multiple outputs, a full run previews the first declared output", async () => {
    const fruit: FlowNode = {
      id: "fruit",
      type: "filter",
      data: { conditions: [{ column: "category", op: "eq", value: { kind: "literal", value: "fruit" } }] },
    };
    const veg: FlowNode = {
      id: "veg",
      type: "filter",
      data: { conditions: [{ column: "category", op: "eq", value: { kind: "literal", value: "veg" } }] },
    };
    const flow = flowOf(
      [src("s", "orders"), fruit, veg, out("out1"), out("out2")],
      edges(["s", "fruit"], ["s", "veg"], ["fruit", "out1"], ["veg", "out2"]),
    );
    const result = await runFlow(flow, sources);
    expect(result.previewedNodeId).toBe("out1");
    expect(result.preview.rows.every((r) => r["category"] === "fruit")).toBe(true);
  });

  it("rejects running an empty flow", async () => {
    await expect(runFlow(flowOf([], []), sources)).rejects.toThrowError(/empty/);
  });

  it("previews an intermediate node on demand", async () => {
    const flow = flowOf(
      [
        src("s", "orders"),
        {
          id: "f",
          type: "filter",
          data: { conditions: [{ column: "category", op: "eq", value: { kind: "literal", value: "fruit" } }] },
        },
        { id: "lim", type: "limit", data: { n: 1 } },
        out(),
      ],
      edges(["s", "f"], ["f", "lim"], ["lim", "out"]),
    );

    const result = await runFlow(flow, sources, { nodeId: "f" });
    expect(result.previewedNodeId).toBe("f");
    expect(result.preview.rows).toHaveLength(2);
    expect(result.totalRows).toBe(2);
    expect(Object.keys(result.nodeSchemas).sort()).toEqual(["f", "s"]);
  });

  it("runs groupBy with sum and count(*)", async () => {
    const flow = flowOf(
      [
        src("s", "orders"),
        {
          id: "g",
          type: "groupBy",
          data: {
            keys: ["category"],
            aggregations: [
              { column: "price", fn: "sum", alias: "total" },
              { fn: "count", alias: "n" },
            ],
          },
        },
        { id: "sort", type: "sort", data: { by: [{ column: "category", descending: false }] } },
        out(),
      ],
      edges(["s", "g"], ["g", "sort"], ["sort", "out"]),
    );

    const result = await runFlow(flow, sources);
    expect(result.preview.rows).toEqual([
      { category: "dairy", total: 4, n: 1 },
      { category: "fruit", total: 4.5, n: 2 },
      { category: "veg", total: 2, n: 1 },
    ]);
  });

  it("runs a left join of two sources", async () => {
    const flow = flowOf(
      [
        src("orders", "orders"),
        src("customers", "customers"),
        { id: "j", type: "join", data: { on: ["customer_id"], how: "left" } },
        {
          id: "sel",
          type: "select",
          data: { columns: [{ name: "order_id" }, { name: "name" }] },
        },
        { id: "sort", type: "sort", data: { by: [{ column: "order_id", descending: false }] } },
        out(),
      ],
      [
        { source: "orders", target: "j" },
        { source: "customers", target: "j", targetHandle: "right" },
        ...edges(["j", "sel"], ["sel", "sort"], ["sort", "out"]),
      ],
    );

    const result = await runFlow(flow, sources);
    expect(result.preview.rows).toEqual([
      { order_id: 1, name: "Alice" },
      { order_id: 2, name: "Bob" },
      { order_id: 3, name: "Alice" },
      { order_id: 4, name: "Carol" },
    ]);
  });

  it("runs a left join on differently named columns", async () => {
    const flow = flowOf(
      [
        src("orders", "orders"),
        src("customerKeys", "customer_keys"),
        {
          id: "j",
          type: "join",
          data: {
            on: [],
            leftOn: ["customer_id"],
            rightOn: ["cid"],
            how: "left",
          },
        },
        {
          id: "sel",
          type: "select",
          data: {
            columns: [
              { name: "order_id" },
              { name: "customer_id" },
              { name: "cid" },
              { name: "name" },
            ],
          },
        },
        { id: "sort", type: "sort", data: { by: [{ column: "order_id", descending: false }] } },
        out(),
      ],
      [
        { source: "orders", target: "j" },
        { source: "customerKeys", target: "j", targetHandle: "right" },
        ...edges(["j", "sel"], ["sel", "sort"], ["sort", "out"]),
      ],
    );

    const result = await runFlow(flow, sources);
    expect(result.preview.rows).toEqual([
      { order_id: 1, customer_id: 10, cid: 10, name: "Alice" },
      { order_id: 2, customer_id: 11, cid: 11, name: "Bob" },
      { order_id: 3, customer_id: 10, cid: 10, name: "Alice" },
      { order_id: 4, customer_id: 12, cid: 12, name: "Carol" },
    ]);
  });

  it("runs a right join on differently named columns (frames and keys swapped)", async () => {
    const flow = flowOf(
      [
        src("orders", "orders"),
        src("customerKeys", "customer_keys"),
        {
          id: "j",
          type: "join",
          data: {
            on: [],
            leftOn: ["customer_id"],
            rightOn: ["cid"],
            how: "right",
          },
        },
        {
          id: "sel",
          type: "select",
          data: {
            columns: [
              { name: "cid" },
              { name: "customer_id" },
              { name: "order_id" },
            ],
          },
        },
        { id: "sort", type: "sort", data: { by: [{ column: "order_id", descending: false }] } },
        out(),
      ],
      [
        { source: "orders", target: "j" },
        { source: "customerKeys", target: "j", targetHandle: "right" },
        ...edges(["j", "sel"], ["sel", "sort"], ["sort", "out"]),
      ],
    );

    const result = await runFlow(flow, sources);
    expect(result.preview.rows).toEqual([
      { cid: 10, customer_id: 10, order_id: 1 },
      { cid: 11, customer_id: 11, order_id: 2 },
      { cid: 10, customer_id: 10, order_id: 3 },
      { cid: 12, customer_id: 12, order_id: 4 },
    ]);
  });

  it("coalesces same-name keys in a paired join (no temp column leaks)", async () => {
    const flow = flowOf(
      [
        src("orders", "orders"),
        src("customers", "customers"),
        {
          id: "j",
          type: "join",
          data: {
            on: [],
            leftOn: ["customer_id"],
            rightOn: ["customer_id"],
            how: "left",
          },
        },
        {
          id: "sel",
          type: "select",
          data: { columns: [{ name: "customer_id" }, { name: "name" }] },
        },
        { id: "sort", type: "sort", data: { by: [{ column: "customer_id", descending: false }] } },
        out(),
      ],
      [
        { source: "orders", target: "j" },
        { source: "customers", target: "j", targetHandle: "right" },
        ...edges(["j", "sel"], ["sel", "sort"], ["sort", "out"]),
      ],
    );

    const result = await runFlow(flow, sources);
    expect(result.preview.rows).toEqual([
      { customer_id: 10, name: "Alice" },
      { customer_id: 10, name: "Alice" },
      { customer_id: 11, name: "Bob" },
      { customer_id: 12, name: "Carol" },
    ]);
  });

  it("attributes execution failures to the failing node", async () => {
    const flow = flowOf(
      [
        src("s", "orders"),
        {
          id: "f",
          type: "filter",
          data: { conditions: [{ column: "nope", op: "eq", value: { kind: "literal", value: 1 } }] },
        },
        out(),
      ],
      edges(["s", "f"], ["f", "out"]),
    );

    await expect(runFlow(flow, sources)).rejects.toMatchObject({
      status: 422,
      nodeId: "f",
    });
  });
});

describe("withColumn", () => {
  it("derives columns via binary expressions", async () => {
    const flow = flowOf(
      [
        src("s", "orders"),
        {
          id: "wc",
          type: "withColumn",
          data: {
            columns: [
              {
                alias: "line_total",
                expr: {
                  kind: "binary",
                  op: "mul",
                  left: { kind: "column", column: "price" },
                  right: { kind: "column", column: "quantity" },
                },
              },
              {
                alias: "summary",
                expr: { kind: "literal", value: "x" },
              },
            ],
          },
        },
        { id: "sort", type: "sort", data: { by: [{ column: "order_id", descending: false }] } },
        out(),
      ],
      edges(["s", "wc"], ["wc", "sort"], ["sort", "out"]),
    );

    const result = await runFlow(flow, sources);
    expect(result.preview.rows.map((r) => r["line_total"])).toEqual([3, 2, 15, 4]);
    expect(result.preview.rows.map((r) => r["summary"])).toEqual(["x", "x", "x", "x"]);
  });

  it("casts columns to another dtype", async () => {
    const flow = flowOf(
      [
        src("s", "orders"),
        {
          id: "wc",
          type: "withColumn",
          data: {
            columns: [
              { alias: "price_int", expr: { kind: "cast", column: "price", dtype: "Int64" } },
            ],
          },
        },
        { id: "sort", type: "sort", data: { by: [{ column: "order_id", descending: false }] } },
        out(),
      ],
      edges(["s", "wc"], ["wc", "sort"], ["sort", "out"]),
    );

    const result = await runFlow(flow, sources);
    expect(result.preview.rows.map((r) => r["price_int"])).toEqual([1, 2, 3, 4]);
    expect(result.schema).toEqual(
      expect.arrayContaining([{ name: "price_int", dtype: "Int64" }]),
    );
  });

  it("rejects duplicate derived aliases", () => {
    const flow = flowOf(
      [
        src("s", "orders"),
        {
          id: "wc",
          type: "withColumn",
          data: {
            columns: [
              { alias: "dup", expr: { kind: "literal", value: 1 } },
              { alias: "dup", expr: { kind: "literal", value: 2 } },
            ],
          },
        },
        out(),
      ],
      edges(["s", "wc"], ["wc", "out"]),
    );
    expect(() => validateFlow(flow, sources)).toThrowError(
      expect.objectContaining({ status: 400, nodeId: "wc" }),
    );
  });
});
