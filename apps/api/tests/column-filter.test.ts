import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ColumnFilterCondition, Flow, FlowNode } from "@polar-sextant/flow";
import {
  ColumnFilterConditionSchema,
  ColumnFilterDataSchema,
  FlowNodeSchema,
  FlowSchema,
  generatePythonCode,
  generateTypeScriptCode,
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

let dir: string;
let sources: FlowSources;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "polar-sextant-column-filter-"));
  const ordersPath = join(dir, "orders.csv");
  await writeFile(ordersPath, ORDERS_CSV);
  const files = new Map([["orders", { path: ordersPath, format: "csv" as const }]]);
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

const src: FlowNode = { id: "s", type: "source", data: { fileId: "orders" } };
const out: FlowNode = { id: "out", type: "output", data: {} };
const flowOf = (
  cf: FlowNode,
  options?: { parameters?: Flow["parameters"] },
): Flow => ({
  version: 1,
  ...(options?.parameters ? { parameters: options.parameters } : {}),
  nodes: [src, cf, out],
  edges: [
    { source: "s", target: cf.id },
    { source: cf.id, target: "out" },
  ],
});

const cf = (data: {
  mode?: "keep" | "drop";
  conditions: ColumnFilterCondition[];
}): FlowNode =>
  ({
    id: "cf",
    type: "columnFilter",
    data,
  }) as FlowNode;

describe("columnFilter schema", () => {
  it("defaults mode to keep and requires at least one rule", () => {
    const parsed = ColumnFilterDataSchema.parse({
      conditions: [{ op: "contains", value: "id" }],
    });
    expect(parsed.mode).toBe("keep");
    expect(parsed.conditions[0]).toEqual({
      op: "contains",
      value: { kind: "literal", value: "id" },
    });
    expect(() => ColumnFilterDataSchema.parse({ conditions: [] })).toThrow();
  });

  it("only accepts string literal or parameter values", () => {
    expect(
      ColumnFilterConditionSchema.safeParse({
        op: "startsWith",
        value: { kind: "literal", value: "order" },
      }).success,
    ).toBe(true);
    expect(
      ColumnFilterConditionSchema.safeParse({
        op: "startsWith",
        value: { kind: "literal", value: 42 },
      }).success,
    ).toBe(false);
    expect(
      ColumnFilterConditionSchema.safeParse({
        op: "contains",
        value: { kind: "param", name: "prefix" },
      }).success,
    ).toBe(true);
    expect(
      FlowNodeSchema.safeParse({
        ...cf({ conditions: [{ op: "contains", value: { kind: "literal", value: "id" } }] }),
      }).success,
    ).toBe(true);
  });
});

describe("columnFilter execution", () => {
  it("keeps matching columns in original order with AND rules", async () => {
    const flow = flowOf(
      cf({
        conditions: [
          { op: "startsWith", value: { kind: "literal", value: "order" } },
          { op: "contains", value: { kind: "literal", value: "_id" } },
        ],
      }),
    );
    const result = await runFlow(flow, sources);
    expect(result.schema).toEqual([{ name: "order_id", dtype: "Int64" }]);
    expect(result.preview.rows).toEqual([
      { order_id: 1 },
      { order_id: 2 },
      { order_id: 3 },
      { order_id: 4 },
    ]);
  });

  it("drops matching columns while preserving the remaining order", async () => {
    const flow = flowOf(
      cf({
        mode: "drop",
        conditions: [{ op: "contains", value: { kind: "literal", value: "_id" } }],
      }),
    );
    const result = await runFlow(flow, sources);
    expect(result.schema.map((column) => column.name)).toEqual([
      "category",
      "price",
      "quantity",
    ]);
    expect(result.preview.rows[0]).toEqual({ category: "fruit", price: 1.5, quantity: 2 });
  });

  it("passes a zero-column frame through when keep matches nothing", async () => {
    const flow = flowOf(
      cf({
        conditions: [{ op: "contains", value: { kind: "literal", value: "missing" } }],
      }),
    );
    const result = await runFlow(flow, sources);
    expect(result.schema).toEqual([]);
    expect(result.preview.rows).toEqual([]);
  });

  it("passes all columns through when drop matches nothing", async () => {
    const flow = flowOf(
      cf({
        mode: "drop",
        conditions: [{ op: "contains", value: { kind: "literal", value: "missing" } }],
      }),
    );
    const result = await runFlow(flow, sources);
    expect(result.schema.map((column) => column.name)).toEqual([
      "order_id",
      "customer_id",
      "category",
      "price",
      "quantity",
    ]);
    expect(result.totalRows).toBe(4);
  });

  it("resolves string parameters in name rules", async () => {
    const flow = flowOf(
      cf({
        conditions: [{ op: "startsWith", value: { kind: "param", name: "prefix" } }],
      }),
      {
        parameters: [{ name: "prefix", type: "string", defaultValue: "cust" }],
      },
    );
    const result = await runFlow(flow, sources);
    expect(result.schema).toEqual([{ name: "customer_id", dtype: "Int64" }]);
  });
});

describe("columnFilter validation", () => {
  it("rejects unknown and non-string parameters", () => {
    const unknown = flowOf(
      cf({
        conditions: [{ op: "contains", value: { kind: "param", name: "missing" } }],
      }),
    );
    expect(() => validateFlow(unknown, sources)).toThrowError(
      expect.objectContaining({ status: 400, nodeId: "cf" }),
    );

    const wrongType = flowOf(
      cf({
        conditions: [{ op: "contains", value: { kind: "param", name: "minPrice" } }],
      }),
      { parameters: [{ name: "minPrice", type: "number", defaultValue: 1 }] },
    );
    expect(() => validateFlow(wrongType, sources)).toThrowError(/string parameter/);
  });

  it("round-trips through FlowSchema", () => {
    const parsed = FlowSchema.parse(
      flowOf(
        cf({
          mode: "drop",
          conditions: [{ op: "endsWith", value: { kind: "literal", value: "_id" } }],
        }),
      ),
    );
    const node = parsed.nodes.find((n) => n.type === "columnFilter");
    expect(node?.data).toMatchObject({
      mode: "drop",
      conditions: [{ op: "endsWith", value: { kind: "literal", value: "_id" } }],
    });
  });
});

describe("columnFilter codegen", () => {
  const flow = flowOf(
    cf({
      mode: "drop",
      conditions: [{ op: "startsWith", value: { kind: "param", name: "prefix" } }],
    }),
    { parameters: [{ name: "prefix", type: "string", defaultValue: "order" }] },
  );

  it("emits TypeScript schema inspection and column selection", () => {
    const ts = generateTypeScriptCode(flow);
    expect(ts).toContain("const cf_all = (await s.limit(0).collect()).columns;");
    expect(ts).toContain(
      'const cf_cols = cf_all.filter((c) => c.startsWith(String(PARAMS.prefix)));',
    );
    expect(ts).toContain(
      "const cf = s.select(cf_all.filter((c) => !cf_cols.includes(c)).map((c) => pl.col(c)));",
    );
    expect(ts).toContain('"prefix": "order",');
  });

  it("emits Python column selection with PARAMS", () => {
    const py = generatePythonCode(flow);
    expect(py).toContain("cf_all = s.columns");
    expect(py).toContain(
      'cf_cols = [c for c in cf_all if c.startswith(PARAMS["prefix"])]',
    );
    expect(py).toContain(
      "cf = s.select([c for c in cf_all if c not in cf_cols])",
    );
    expect(py).toContain('"prefix": "order"');
  });
});
