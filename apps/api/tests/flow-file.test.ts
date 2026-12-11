import { describe, expect, it } from "vitest";
import { FlowFileSchema, FlowSchema } from "@polar-sextant/flow";

const validFlow = {
  version: 1,
  nodes: [
    { id: "s", type: "source", data: { fileId: "f1" } },
    {
      id: "wc",
      type: "withColumn",
      data: {
        columns: [
          {
            alias: "total",
            expr: {
              kind: "binary",
              op: "add",
              left: { kind: "column", column: "a" },
              right: { kind: "literal", value: 1 },
            },
          },
        ],
      },
    },
    { id: "out", type: "output", data: {} },
  ],
  edges: [
    { source: "s", target: "wc" },
    { source: "wc", target: "out" },
  ],
};

describe("FlowSchema withColumn", () => {
  it("accepts a binary expression", () => {
    expect(FlowSchema.safeParse(validFlow).success).toBe(true);
  });

  it("rejects unsupported cast dtypes", () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const bad = JSON.parse(JSON.stringify(validFlow)) as any;
    bad.nodes[1].data.columns[0].expr = {
      kind: "cast",
      column: "a",
      dtype: "Int128",
    };
    expect(FlowSchema.safeParse(bad).success).toBe(false);
  });
});

describe("FlowFileSchema", () => {
  it("accepts a wrapped exported flow", () => {
    const parsed = FlowFileSchema.safeParse({
      format: "polar-sextant-flow",
      version: 1,
      name: "My flow",
      flow: validFlow,
      positions: { s: { x: 1, y: 2 } },
      sources: [{ fileId: "f1", fileName: "orders.csv" }],
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects an unknown format tag", () => {
    const parsed = FlowFileSchema.safeParse({
      format: "something-else",
      version: 1,
      name: "X",
      flow: validFlow,
    });
    expect(parsed.success).toBe(false);
  });
});
