import { describe, expect, it } from "vitest";
import {
  FlowFileSchema,
  FlowSchema,
  ForEachRowDataSchema,
  RunFlowDataSchema,
  forEachRowBindingParamNames,
  runFlowBindingParamNames,
} from "@polar-sextant/flow";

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

describe("runFlow schema and flow closures", () => {
  it("parses literal and caller-parameter bindings and defaults missing bindings", () => {
    const parsed = RunFlowDataSchema.parse({
      flowId: "callee",
      bindings: {
        minPrice: { kind: "literal", value: 2.5 },
        region: { kind: "param", name: "regionParam" },
      },
    });
    expect(parsed.bindings).toEqual({
      minPrice: { kind: "literal", value: 2.5 },
      region: { kind: "param", name: "regionParam" },
    });
    expect(RunFlowDataSchema.parse({ flowId: "callee" }).bindings).toEqual({});
  });

  it("rejects unknown binding kinds and invalid binding parameter names", () => {
    expect(
      RunFlowDataSchema.safeParse({
        flowId: "callee",
        bindings: { minPrice: { kind: "nope", value: 1 } },
      }).success,
    ).toBe(false);
    expect(
      RunFlowDataSchema.safeParse({
        flowId: "callee",
        bindings: { minPrice: { kind: "param", name: "bad name" } },
      }).success,
    ).toBe(false);
  });

  it("parses forEachRow literal, caller-parameter, and row-column bindings and defaults missing bindings", () => {
    const parsed = ForEachRowDataSchema.parse({
      flowId: "callee",
      bindings: {
        minPrice: { kind: "column", column: "threshold" },
        region: { kind: "param", name: "regionParam" },
        label: { kind: "literal", value: "x" },
      },
    });
    expect(parsed.bindings).toEqual({
      minPrice: { kind: "column", column: "threshold" },
      region: { kind: "param", name: "regionParam" },
      label: { kind: "literal", value: "x" },
    });
    expect(ForEachRowDataSchema.parse({ flowId: "callee" }).bindings).toEqual({});
    expect(
      ForEachRowDataSchema.safeParse({
        flowId: "callee",
        bindings: { minPrice: { kind: "column", column: "" } },
      }).success,
    ).toBe(false);
    expect(
      ForEachRowDataSchema.safeParse({
        flowId: "callee",
        bindings: { minPrice: { kind: "nope", value: 1 } },
      }).success,
    ).toBe(false);
  });

  it("lists unique caller parameter names referenced by forEachRow bindings", () => {
    expect(
      forEachRowBindingParamNames({
        a: { kind: "param", name: "region" },
        b: { kind: "column", column: "threshold" },
        c: { kind: "literal", value: 1 },
        d: { kind: "param", name: "region" },
        e: { kind: "param", name: "minPrice" },
      }),
    ).toEqual(["region", "minPrice"]);
    expect(forEachRowBindingParamNames(undefined)).toEqual([]);
  });

  it("accepts forEachRow nodes in FlowSchema and exports them in flow closures", () => {
    const callerFlow = {
      version: 1,
      nodes: [
        { id: "s", type: "source", data: { fileId: "f1" } },
        {
          id: "fr",
          type: "forEachRow",
          data: {
            flowId: "callee",
            bindings: { minPrice: { kind: "column", column: "threshold" } },
          },
        },
        { id: "out", type: "output", data: {} },
      ],
      edges: [
        { source: "s", target: "fr" },
        { source: "fr", target: "out" },
      ],
    };
    expect(FlowSchema.safeParse(callerFlow).success).toBe(true);
    expect(
      FlowFileSchema.safeParse({
        format: "polar-sextant-flow",
        version: 1,
        name: "Caller",
        flow: callerFlow,
        flows: [{ flowId: "callee", name: "Callee", flow: validFlow }],
      }).success,
    ).toBe(true);
    // A runFlow node must not accept a row-column binding.
    expect(
      FlowSchema.safeParse({
        version: 1,
        nodes: [
          {
            id: "rf",
            type: "runFlow",
            data: {
              flowId: "callee",
              bindings: { minPrice: { kind: "column", column: "threshold" } },
            },
          },
        ],
        edges: [],
      }).success,
    ).toBe(false);
  });

  it("lists unique caller parameter names referenced by bindings", () => {
    expect(
      runFlowBindingParamNames({
        a: { kind: "param", name: "region" },
        b: { kind: "literal", value: 1 },
        c: { kind: "param", name: "region" },
        d: { kind: "param", name: "minPrice" },
      }),
    ).toEqual(["region", "minPrice"]);
    expect(runFlowBindingParamNames(undefined)).toEqual([]);
  });

  it("accepts runFlow nodes in FlowSchema and referenced flow closures in FlowFileSchema", () => {
    const callerFlow = {
      version: 1,
      nodes: [
        {
          id: "rf",
          type: "runFlow",
          data: {
            flowId: "callee",
            bindings: { minPrice: { kind: "literal", value: 2 } },
          },
        },
        { id: "out", type: "output", data: {} },
      ],
      edges: [{ source: "rf", target: "out" }],
    };
    expect(FlowSchema.safeParse(callerFlow).success).toBe(true);
    expect(
      FlowFileSchema.safeParse({
        format: "polar-sextant-flow",
        version: 1,
        name: "Caller",
        flow: callerFlow,
        flows: [
          { flowId: "callee", name: "Callee", flow: validFlow },
          { flowId: "callee2", name: "Callee 2" },
        ],
      }).success,
    ).toBe(true);
    expect(
      FlowFileSchema.safeParse({
        format: "polar-sextant-flow",
        version: 1,
        name: "Caller",
        flow: callerFlow,
        flows: [{ name: "Missing flowId" }],
      }).success,
    ).toBe(false);
  });
});
