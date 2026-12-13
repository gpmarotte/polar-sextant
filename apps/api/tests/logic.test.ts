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

let dir: string;
let sources: FlowSources;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "polar-sextant-logic-"));
  const ordersPath = join(dir, "orders.csv");
  await writeFile(ordersPath, ORDERS_CSV);
  const files = new Map<string, { path: string; format: "csv" }>([
    ["orders", { path: ordersPath, format: "csv" }],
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

const src = (id: string): FlowNode => ({ id, type: "source", data: { fileId: "orders" } });
const out = (id = "out"): FlowNode => ({ id, type: "output", data: {} });
const logic = (id: string, kind: "and" | "or" | "xor" | "not"): FlowNode => ({
  id,
  type: kind,
  data: {},
});
const filt = (id: string, column: string): FlowNode => ({
  id,
  type: "filter",
  data: { conditions: [{ column, op: "gt", value: { kind: "literal", value: 0 } }] },
});
const flowOf = (nodes: FlowNode[], edges: Flow["edges"]): Flow => ({ version: 1, nodes, edges });
const dataEdge = (source: string, target: string) => ({ source, target });
const voidEdge = (source: string, target: string) => ({
  source,
  target,
  sourceHandle: "voidOut",
  targetHandle: "voidIn",
});

describe("logic validation", () => {
  it("rejects an And with no dependency inputs", () => {
    const flow = flowOf(
      [src("s"), logic("a1", "and"), out()],
      [dataEdge("s", "out"), voidEdge("a1", "out")],
    );
    expect(() => validateFlow(flow, sources)).toThrowError(
      expect.objectContaining({ status: 400, nodeId: "a1" }),
    );
  });

  it("rejects a Not with two dependency inputs", () => {
    const flow = flowOf(
      [src("s"), src("s2"), logic("n1", "not"), out()],
      [
        dataEdge("s", "out"),
        voidEdge("s", "n1"),
        voidEdge("s2", "n1"),
        voidEdge("n1", "out"),
      ],
    );
    expect(() => validateFlow(flow, sources)).toThrowError(
      expect.objectContaining({ status: 400, nodeId: "n1" }),
    );
  });

  it("accepts a Not with exactly one input", () => {
    const flow = flowOf(
      [src("s"), logic("n1", "not"), out()],
      [dataEdge("s", "out"), voidEdge("s", "n1"), voidEdge("n1", "out")],
    );
    expect(() => validateFlow(flow, sources)).not.toThrow();
  });
});

describe("dependency signals", () => {
  it("passes true through healthy branches and And", async () => {
    const flow = flowOf(
      [src("s"), filt("f1", "price"), logic("a1", "and"), out()],
      [
        dataEdge("s", "out"),
        dataEdge("s", "f1"),
        voidEdge("f1", "a1"),
        voidEdge("a1", "out"),
      ],
    );
    const result = await runFlow(flow, sources);
    expect(result.preview.rows).toHaveLength(4);
    expect(result.signals).toMatchObject({ s: true, f1: true, a1: true, out: true });
  });

  it("turns a failing void-only branch inactive instead of aborting", async () => {
    const flow = flowOf(
      [
        src("s"),
        filt("fBad", "nope"),
        filt("f1", "price"),
        logic("a1", "and"),
        logic("n1", "not"),
        out(),
      ],
      [
        dataEdge("s", "out"),
        dataEdge("s", "fBad"),
        dataEdge("s", "f1"),
        voidEdge("fBad", "a1"),
        voidEdge("f1", "a1"),
        voidEdge("a1", "n1"),
        voidEdge("n1", "out"),
      ],
    );
    const result = await runFlow(flow, sources);
    expect(result.preview.rows).toHaveLength(4);
    expect(result.signals.fBad).toBe(false);
    expect(result.signals.f1).toBe(true);
    expect(result.signals.a1).toBe(false);
    expect(result.signals.n1).toBe(true);
  });

  it("Or is active when any branch is active", async () => {
    const flow = flowOf(
      [src("s"), filt("fBad", "nope"), filt("f1", "price"), logic("o1", "or"), out()],
      [
        dataEdge("s", "out"),
        dataEdge("s", "fBad"),
        dataEdge("s", "f1"),
        voidEdge("fBad", "o1"),
        voidEdge("f1", "o1"),
        voidEdge("o1", "out"),
      ],
    );
    const result = await runFlow(flow, sources);
    expect(result.signals.o1).toBe(true);
  });

  it("Xor is inactive when both inputs are active", async () => {
    const flow = flowOf(
      [src("s"), filt("f1", "price"), filt("f2", "quantity"), logic("x1", "xor"), out()],
      [
        dataEdge("s", "out"),
        dataEdge("s", "f1"),
        dataEdge("s", "f2"),
        voidEdge("f1", "x1"),
        voidEdge("f2", "x1"),
        voidEdge("x1", "out"),
      ],
    );
    const result = await runFlow(flow, sources);
    expect(result.signals.x1).toBe(false);
  });

  it("still aborts when a data-path node fails", async () => {
    const flow = flowOf(
      [src("s"), filt("fBad", "nope"), logic("n1", "not"), out()],
      [
        dataEdge("s", "fBad"),
        dataEdge("fBad", "out"),
        voidEdge("s", "n1"),
        voidEdge("n1", "out"),
      ],
    );
    await expect(runFlow(flow, sources)).rejects.toMatchObject({
      status: 422,
      nodeId: "fBad",
    });
  });

  it("previews a logic node as an empty frame with signals", async () => {
    const flow = flowOf(
      [src("s"), filt("f1", "price"), logic("a1", "and"), out()],
      [
        dataEdge("s", "out"),
        dataEdge("s", "f1"),
        voidEdge("f1", "a1"),
        voidEdge("a1", "out"),
      ],
    );
    const result = await runFlow(flow, sources, { nodeId: "a1" });
    expect(result.preview.rows).toEqual([]);
    expect(result.signals.a1).toBe(true);
  });
});

describe("inactive dependency propagation", () => {
  // Inactive dependencies do not abort the run: the dependent node still
  // builds its frame but emits `false`. In full-run mode it contributes
  // no rows downstream; its per-node preview still shows its frame.
  it("suppresses an inactive data-path node's output at run time, not in preview", async () => {
    const flow = flowOf(
      [src("s"), filt("f1", "price"), logic("n1", "not"), filt("f2", "quantity"), out()],
      [
        dataEdge("s", "f1"),
        dataEdge("s", "f2"),
        dataEdge("f2", "out"),
        voidEdge("f1", "n1"),
        voidEdge("n1", "f2"),
      ],
    );
    const result = await runFlow(flow, sources);
    expect(result.preview.rows).toHaveLength(0);
    expect(result.signals.n1).toBe(false);
    expect(result.signals.f2).toBe(false);

    const previewed = await runFlow(flow, sources, { nodeId: "f2" });
    expect(previewed.preview.rows).toHaveLength(4);
    expect(previewed.signals.f2).toBe(false);
  });

  it("output with an inactive dependency still previews its data, emitting false", async () => {
    const flow = flowOf(
      [src("s"), filt("f1", "price"), logic("n1", "not"), out()],
      [
        dataEdge("s", "out"),
        dataEdge("s", "f1"),
        voidEdge("f1", "n1"),
        voidEdge("n1", "out"),
      ],
    );
    const result = await runFlow(flow, sources);
    expect(result.preview.rows).toHaveLength(4);
    expect(result.signals.n1).toBe(false);
    expect(result.signals.out).toBe(false);
  });

  it("propagates false through a void-only dependent without aborting", async () => {
    const flow = flowOf(
      [
        src("s"),
        filt("fBad", "nope"),
        filt("f1", "price"),
        logic("a1", "and"),
        out(),
      ],
      [
        dataEdge("s", "out"),
        dataEdge("s", "fBad"),
        dataEdge("s", "f1"),
        voidEdge("fBad", "f1"),
        voidEdge("f1", "a1"),
        voidEdge("a1", "out"),
      ],
    );
    const result = await runFlow(flow, sources);
    expect(result.preview.rows).toHaveLength(4);
    expect(result.signals.fBad).toBe(false);
    expect(result.signals.f1).toBe(false);
    expect(result.signals.a1).toBe(false);
  });

  it("does not error when a logic gate turns the signal active again", async () => {
    // Covered implicitly by the signal tests (And/Not fold false without
    // erroring); here the re-activated signal feeds a normal node fine.
    const flow = flowOf(
      [
        src("s"),
        filt("fBad", "nope"),
        filt("f2", "quantity"),
        logic("n1", "not"),
        out(),
      ],
      [
        dataEdge("s", "fBad"),
        dataEdge("s", "f2"),
        dataEdge("f2", "out"),
        voidEdge("fBad", "n1"),
        voidEdge("n1", "f2"),
      ],
    );
    const result = await runFlow(flow, sources);
    expect(result.signals.n1).toBe(true);
    expect(result.signals.f2).toBe(true);
  });
});

describe("dependency links do not satisfy data inputs", () => {
  it("rejects a filter wired only by dependency (preview and run)", async () => {
    const flow = flowOf(
      [src("s"), filt("f1", "price"), out()],
      [voidEdge("s", "f1"), dataEdge("f1", "out")],
    );
    const expected = {
      status: 400,
      nodeId: "f1",
      message: expect.stringContaining('input "main", found 0'),
    };
    expect(() => validateFlow(flow, sources)).toThrowError(expect.objectContaining(expected));
    await expect(runFlow(flow, sources, { nodeId: "f1" })).rejects.toMatchObject(
      expected,
    );
    await expect(runFlow(flow, sources)).rejects.toMatchObject(expected);
  });

  it("rejects a join whose second data input is only dependency-wired", () => {
    const join: FlowNode = {
      id: "j",
      type: "join",
      data: { on: ["customer_id"], how: "left" },
    };
    const flow = flowOf(
      [src("s"), join, out()],
      [dataEdge("s", "j"), voidEdge("s", "j"), dataEdge("j", "out")],
    );
    expect(() => validateFlow(flow, sources)).toThrowError(
      expect.objectContaining({
        status: 400,
        nodeId: "j",
        message: expect.stringContaining('input "right", found 0'),
      }),
    );
  });

  it("rejects an output wired only by dependency", () => {
    const flow = flowOf([src("s"), out()], [voidEdge("s", "out")]);
    expect(() => validateFlow(flow, sources)).toThrowError(
      expect.objectContaining({
        status: 400,
        nodeId: "out",
        message: expect.stringContaining('input "main", found 0'),
      }),
    );
  });
});

describe("logic codegen", () => {
  const flow: Flow = {
    version: 1,
    nodes: [
      { id: "s1", type: "source", data: { fileId: "orders" } },
      {
        id: "f1",
        type: "filter",
        data: { conditions: [{ column: "price", op: "gt", value: { kind: "literal", value: 0 } }] },
      },
      {
        id: "f2",
        type: "filter",
        data: { conditions: [{ column: "quantity", op: "gt", value: { kind: "literal", value: 0 } }] },
      },
      { id: "a1", type: "and", data: {} },
      { id: "x1", type: "xor", data: {} },
      { id: "n1", type: "not", data: {} },
      { id: "out", type: "output", data: {} },
    ],
    edges: [
      { source: "s1", target: "f1" },
      { source: "s1", target: "f2" },
      { source: "s1", target: "out" },
      { source: "f1", target: "a1", sourceHandle: "voidOut", targetHandle: "voidIn" },
      { source: "f2", target: "a1", sourceHandle: "voidOut", targetHandle: "voidIn" },
      { source: "a1", target: "x1", sourceHandle: "voidOut", targetHandle: "voidIn" },
      { source: "f1", target: "x1", sourceHandle: "voidOut", targetHandle: "voidIn" },
      { source: "x1", target: "n1", sourceHandle: "voidOut", targetHandle: "voidIn" },
      { source: "n1", target: "out", sourceHandle: "voidOut", targetHandle: "voidIn" },
    ],
  };

  it("emits _active boolean assignments (TS)", () => {
    const ts = generateTypeScriptCode(flow);
    expect(ts).toContain("const s1_active = true;");
    expect(ts).toContain("const a1_active = f1_active && f2_active;");
    expect(ts).toContain("const x1_active = ((false !== a1_active) !== f1_active);");
    expect(ts).toContain("const n1_active = !(x1_active);");
  });

  it("emits _active boolean assignments (Python)", () => {
    const py = generatePythonCode(flow);
    expect(py).toContain("s1_active = True");
    expect(py).toContain("a1_active = f1_active and f2_active");
    expect(py).toContain("x1_active = ((False != a1_active) != f1_active)");
    expect(py).toContain("n1_active = not (x1_active)");
  });
});
