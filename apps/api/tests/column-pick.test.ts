import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Flow, FlowNode } from "@polar-sextant/flow";
import {
  ColumnPickDataSchema,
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
  dir = await mkdtemp(join(tmpdir(), "polar-sextant-column-pick-"));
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
const flowOf = (cp: FlowNode): Flow => ({
  version: 1,
  nodes: [src, cp, out],
  edges: [
    { source: "s", target: cp.id },
    { source: cp.id, target: "out" },
  ],
});

const cp = (columns: string[]): FlowNode => ({
  id: "cp",
  type: "columnPick",
  data: { columns },
});

const sourcesMap = new Map([["orders-id", { fileName: "orders.csv", format: "csv" as const }]]);

describe("columnPick schema", () => {
  it("allows empty picked columns", () => {
    expect(ColumnPickDataSchema.safeParse({ columns: [] }).success).toBe(true);
    expect(ColumnPickDataSchema.safeParse({ columns: ["price", "order_id"] }).success).toBe(true);
    expect(FlowNodeSchema.safeParse(cp(["order_id"])).success).toBe(true);
    expect(() => validateFlow(flowOf(cp([])), sources)).not.toThrow();
  });

  it("round-trips through FlowSchema", () => {
    const parsed = FlowSchema.parse(flowOf(cp(["category", "order_id"])));
    const node = parsed.nodes.find((n) => n.type === "columnPick");
    expect(node?.data).toEqual({ columns: ["category", "order_id"] });
  });
});

describe("columnPick execution", () => {
  it("keeps only the picked columns in the picked order", async () => {
    const result = await runFlow(flowOf(cp(["category", "order_id"])), sources);
    expect(result.schema).toEqual([
      { name: "category", dtype: "String" },
      { name: "order_id", dtype: "Int64" },
    ]);
    expect(result.preview.rows).toEqual([
      { category: "fruit", order_id: 1 },
      { category: "veg", order_id: 2 },
      { category: "fruit", order_id: 3 },
      { category: "dairy", order_id: 4 },
    ]);
    expect(result.totalRows).toBe(4);
  });

  it("returns an empty dataframe when no columns are picked", async () => {
    const result = await runFlow(flowOf(cp([])), sources);
    expect(result.schema).toEqual([]);
    expect(result.preview.rows).toEqual([]);
    expect(result.totalRows).toBe(0);
  });

  it("rejects duplicate picked columns during validation", () => {
    expect(() => validateFlow(flowOf(cp(["order_id", "order_id"])), sources)).toThrowError(
      expect.objectContaining({ status: 400, nodeId: "cp" }),
    );
  });

  it("attributes an unknown picked column to the node", async () => {
    await expect(runFlow(flowOf(cp(["missing"])), sources)).rejects.toMatchObject({
      nodeId: "cp",
    });
  });
});

describe("columnPick codegen", () => {
  const flow = flowOf(cp(["price", "category"]));

  it("emits explicit column selection in TypeScript", () => {
    const ts = generateTypeScriptCode(flow, sourcesMap);
    expect(ts).toContain('const cp = s.select([pl.col("price"), pl.col("category")]);');
  });

  it("emits explicit column selection in Python", () => {
    const py = generatePythonCode(flow, sourcesMap);
    expect(py).toContain('cp = s.select([pl.col("price"), pl.col("category")])');
  });

  it("emits an empty selection when no columns are picked", () => {
    const empty = flowOf(cp([]));
    expect(generateTypeScriptCode(empty, sourcesMap)).toContain("const cp = s.select([]);");
    expect(generatePythonCode(empty, sourcesMap)).toContain("cp = s.select([])");
  });
});
