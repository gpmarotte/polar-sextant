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

let dir: string;
let sources: FlowSources;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "polar-sextant-ports-"));
  const ordersPath = join(dir, "orders.csv");
  const customersPath = join(dir, "customers.csv");
  await writeFile(ordersPath, ORDERS_CSV);
  await writeFile(customersPath, CUSTOMERS_CSV);
  const files = new Map<string, { path: string; format: "csv" }>([
    ["orders", { path: ordersPath, format: "csv" }],
    ["customers", { path: customersPath, format: "csv" }],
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
const flowOf = (nodes: FlowNode[], edges: Flow["edges"]): Flow => ({ version: 1, nodes, edges });

const splitNode: FlowNode = {
  id: "sp",
  type: "split",
  data: { conditions: [{ column: "category", op: "eq", value: { kind: "literal", value: "fruit" } }] },
};

describe("port validation", () => {
  it("rejects connecting a table output to a void input", () => {
    const filter: FlowNode = {
      id: "f",
      type: "filter",
      data: { conditions: [{ column: "price", op: "gt", value: { kind: "literal", value: 0 } }] },
    };
    const flow = flowOf(
      [src("s", "orders"), src("s2", "orders"), filter, out()],
      [
        { source: "s", target: "f", targetHandle: "main" },
        { source: "s", target: "f", targetHandle: "voidIn" },
        { source: "s2", target: "f", targetHandle: "voidIn", sourceHandle: "voidOut" },
        { source: "f", target: "out" },
      ],
    );
    // s.out (table) -> f.voidIn (void) mismatches and must be rejected
    // before the (valid) void->void edge is even considered.
    expect(() => validateFlow(flow, sources)).toThrowError(/port types must match/);
  });

  it("accepts void -> void dependency edges", () => {
    const filter: FlowNode = {
      id: "f",
      type: "filter",
      data: { conditions: [{ column: "price", op: "gt", value: { kind: "literal", value: 0 } }] },
    };
    const flow = flowOf(
      [src("s", "orders"), filter, out()],
      [
        { source: "s", target: "f" },
        { source: "s", target: "f", targetHandle: "voidIn", sourceHandle: "voidOut" },
        { source: "f", target: "out" },
      ],
    );
    expect(() => validateFlow(flow, sources)).not.toThrow();
  });

  it("rejects unknown source ports", () => {
    const flow = flowOf(
      [src("s", "orders"), out()],
      [{ source: "s", target: "out", sourceHandle: "bogus" }],
    );
    expect(() => validateFlow(flow, sources)).toThrowError(
      expect.objectContaining({ status: 400, nodeId: "s" }),
    );
  });

  it("rejects a union with only one input", () => {
    const flow = flowOf(
      [src("s", "orders"), { id: "u", type: "union", data: {} }, out()],
      [
        { source: "s", target: "u" },
        { source: "u", target: "out" },
      ],
    );
    expect(() => validateFlow(flow, sources)).toThrowError(
      expect.objectContaining({ status: 400, nodeId: "u" }),
    );
  });

  it("rejects void dependency cycles", () => {
    const a: FlowNode = {
      id: "a",
      type: "filter",
      data: { conditions: [{ column: "price", op: "gt", value: { kind: "literal", value: 0 } }] },
    };
    const b: FlowNode = {
      id: "b",
      type: "filter",
      data: { conditions: [{ column: "price", op: "gt", value: { kind: "literal", value: 0 } }] },
    };
    const flow = flowOf(
      [src("s", "orders"), a, b, out()],
      [
        { source: "s", target: "a" },
        { source: "a", target: "b" },
        { source: "b", target: "out" },
        { source: "a", target: "b", targetHandle: "voidIn", sourceHandle: "voidOut" },
        { source: "b", target: "a", targetHandle: "voidIn", sourceHandle: "voidOut" },
      ],
    );
    expect(() => validateFlow(flow, sources)).toThrowError(/cycle/);
  });
});

describe("split execution", () => {
  it("preview defaults to the matching branch", async () => {
    const flow = flowOf(
      [src("s", "orders"), splitNode, out()],
      [
        { source: "s", target: "sp" },
        { source: "sp", target: "out", sourceHandle: "matching" },
      ],
    );
    const result = await runFlow(flow, sources);
    expect(result.preview.rows.map((r) => r["order_id"])).toEqual([1, 3]);
  });

  it("routes the rest branch to the output", async () => {
    const flow = flowOf(
      [src("s", "orders"), splitNode, out()],
      [
        { source: "s", target: "sp" },
        { source: "sp", target: "out", sourceHandle: "rest" },
      ],
    );
    const result = await runFlow(flow, sources);
    expect(result.preview.rows.map((r) => r["order_id"])).toEqual([2, 4]);
  });
});

describe("union execution", () => {
  it("concatenates two same-schema inputs", async () => {
    const flow = flowOf(
      [src("s1", "orders"), src("s2", "orders"), { id: "u", type: "union", data: {} }, out()],
      [
        { source: "s1", target: "u" },
        { source: "s2", target: "u", targetHandle: "right" },
        { source: "u", target: "out" },
      ],
    );
    const result = await runFlow(flow, sources);
    expect(result.preview.rows).toHaveLength(8);
    expect(result.totalRows).toBe(8);
  });

  it("rejects schema mismatches at the union node", async () => {
    const flow = flowOf(
      [
        src("s1", "orders"),
        src("s2", "customers"),
        { id: "u", type: "union", data: {} },
        out(),
      ],
      [
        { source: "s1", target: "u" },
        { source: "s2", target: "u", targetHandle: "right" },
        { source: "u", target: "out" },
      ],
    );
    await expect(runFlow(flow, sources)).rejects.toMatchObject({
      status: 422,
      nodeId: "u",
    });
  });
});

describe("codegen for union/split/void", () => {
  const flow: Flow = {
    version: 1,
    nodes: [
      { id: "s1", type: "source", data: { fileId: "orders" } },
      { id: "s2", type: "source", data: { fileId: "orders" } },
      {
        id: "sp",
        type: "split",
        data: { conditions: [{ column: "category", op: "eq", value: { kind: "literal", value: "fruit" } }] },
      },
      { id: "u", type: "union", data: {} },
      { id: "out", type: "output", data: {} },
    ],
    edges: [
      { source: "s1", target: "sp" },
      { source: "s1", target: "u", targetHandle: "voidIn", sourceHandle: "voidOut" },
      { source: "sp", target: "u", sourceHandle: "matching" },
      { source: "s2", target: "u", targetHandle: "right" },
      { source: "u", target: "out" },
    ],
  };

  it("emits concat, split branches and dependency comments (TS)", () => {
    const ts = generateTypeScriptCode(flow);
    expect(ts).toContain("pl.concat([await sp.collect(), await s2.collect()]).lazy()");
    expect(ts).toContain('const sp = s1.filter(pl.col("category").eq(pl.lit("fruit")));');
    expect(ts).toContain("const sp_rest = s1.filter(");
    expect(ts).toContain(".not()");
    expect(ts).toContain("// depends on: s1");
  });

  it("emits concat, split branches and dependency comments (Python)", () => {
    const py = generatePythonCode(flow);
    expect(py).toContain("pl.concat([sp, s2])");
    expect(py).toContain('sp = s1.filter((pl.col("category") == "fruit"))');
    expect(py).toContain('sp_rest = s1.filter(~((pl.col("category") == "fruit")))');
    expect(py).toContain("# depends on: s1");
  });
});
