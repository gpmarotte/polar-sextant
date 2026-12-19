import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Flow, FlowNode } from "@polar-sextant/flow";
import {
  FlowFileSchema,
  FlowSchema,
  NODE_DESCRIPTION_MAX_LENGTH,
  generatePythonCode,
  generateTypeScriptCode,
} from "@polar-sextant/flow";
import { runFlow } from "../src/flow/engine.js";
import type { FlowSources } from "../src/flow/engine.js";

const ORDERS_CSV = `id,score
1,10
2,20
`;

let dir: string;
let sources: FlowSources;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "polar-sextant-description-"));
  const ordersPath = join(dir, "orders.csv");
  await writeFile(ordersPath, ORDERS_CSV);
  sources = {
    resolveFile: () => ({ path: ordersPath, format: "csv" }),
    fetchRows: async () => {
      throw new Error("Database is not available in this test harness.");
    },
    insertRows: async () => {
      throw new Error("Database is not available in this test harness.");
    },
    executeSql: async () => ({}),
    fileExists: () => true,
    connectionExists: () => false,
  };
});

afterAll(async () => {
  const { rm } = await import("node:fs/promises");
  await rm(dir, { recursive: true, force: true });
});

const src = (
  id = "s",
  description?: string,
): FlowNode => ({
  id,
  type: "source",
  ...(description ? { description } : {}),
  data: { fileId: "orders" },
});
const out = (id = "out"): FlowNode => ({ id, type: "output", data: {} });

describe("node description schema", () => {
  it("trims and preserves descriptions on any node type", () => {
    const parsed = FlowSchema.parse({
      version: 1,
      nodes: [
        src("s", "  Read orders  "),
        { id: "lim", type: "limit", description: "Keep one row", data: { n: 1 } },
        out(),
      ],
      edges: [
        { source: "s", target: "lim" },
        { source: "lim", target: "out" },
      ],
    });
    expect(parsed.nodes[0]!.description).toBe("Read orders");
    expect(parsed.nodes[1]!.description).toBe("Keep one row");
    expect(parsed.nodes[2]!.description).toBeUndefined();
  });

  it("rejects descriptions longer than the limit", () => {
    const parsed = FlowSchema.safeParse({
      version: 1,
      nodes: [
        src("s", "x".repeat(NODE_DESCRIPTION_MAX_LENGTH + 1)),
        out(),
      ],
      edges: [{ source: "s", target: "out" }],
    });
    expect(parsed.success).toBe(false);
  });

  it("round-trips through exported flow files", () => {
    const parsed = FlowFileSchema.parse({
      format: "polar-sextant-flow",
      version: 1,
      name: "Annotated",
      flow: {
        version: 1,
        nodes: [src("s", "Read orders"), out()],
        edges: [{ source: "s", target: "out" }],
      },
    });
    expect(parsed.flow.nodes[0]!.description).toBe("Read orders");
  });
});

describe("node descriptions in runs", () => {
  it("does not affect execution", async () => {
    const flow: Flow = {
      version: 1,
      nodes: [
        src("s", "Read orders"),
        { id: "lim", type: "limit", description: "Keep one row", data: { n: 1 } },
        out(),
      ],
      edges: [
        { source: "s", target: "lim" },
        { source: "lim", target: "out" },
      ],
    };
    const result = await runFlow(flow, sources);
    expect(result.preview.rows).toHaveLength(1);
  });

  it("travels with referenced saved flows", async () => {
    const callee: Flow = {
      version: 1,
      nodes: [
        src("cs", "Callee read"),
        { id: "clim", type: "limit", description: "Callee limit", data: { n: 1 } },
        out("cout"),
      ],
      edges: [
        { source: "cs", target: "clim" },
        { source: "clim", target: "cout" },
      ],
    };
    const caller: Flow = {
      version: 1,
      nodes: [
        {
          id: "call",
          type: "runFlow",
          data: { flowId: "callee", bindings: {} },
        },
        out(),
      ],
      edges: [{ source: "call", target: "out" }],
    };
    const withCallee: FlowSources = {
      ...sources,
      getFlow: (flowId) => (flowId === "callee" ? callee : undefined),
    };
    const result = await runFlow(caller, withCallee);
    expect(result.preview.rows).toHaveLength(1);
  });

  it("includes the description in execution errors", async () => {
    const flow: Flow = {
      version: 1,
      nodes: [
        src(),
        {
          id: "f",
          type: "filter",
          description: "Only completed orders",
          data: {
            conditions: [
              { column: "missing", op: "eq", value: { kind: "literal", value: 1 } },
            ],
          },
        },
        out(),
      ],
      edges: [
        { source: "s", target: "f" },
        { source: "f", target: "out" },
      ],
    };
    const expectedMessage = 'Node "f" (filter — "Only completed orders") failed:';
    await expect(runFlow(flow, sources)).rejects.toMatchObject({
      status: 422,
      nodeId: "f",
      message: expect.stringContaining(expectedMessage),
    });
    await expect(runFlow(flow, sources, { nodeId: "f" })).rejects.toMatchObject({
      status: 422,
      nodeId: "f",
      message: expect.stringContaining(expectedMessage),
    });
  });
});

describe("node descriptions in codegen", () => {
  const annotated: Flow = {
    version: 1,
    nodes: [
      src("s", "Read orders"),
      {
        id: "lim",
        type: "limit",
        description: "  Keep   one\nrow  ",
        data: { n: 1 },
      },
      { id: "out", type: "output", description: "   ", data: {} },
    ],
    edges: [
      { source: "s", target: "lim" },
      { source: "lim", target: "out" },
    ],
  };

  it("emits single-line description comments (TypeScript)", () => {
    const ts = generateTypeScriptCode(annotated);
    expect(ts).toContain("  // s (source)\n  // description: Read orders");
    expect(ts).toContain("  // lim (limit)\n  // description: Keep one row");
    expect(ts.match(/\/\/ description:/g)).toHaveLength(2);
  });

  it("emits single-line description comments (Python)", () => {
    const py = generatePythonCode(annotated);
    expect(py).toContain("    # s (source)\n    # description: Read orders");
    expect(py).toContain("    # lim (limit)\n    # description: Keep one row");
    expect(py.match(/# description:/g)).toHaveLength(2);
  });

  it("emits descriptions from referenced saved flows", () => {
    const callee: Flow = {
      version: 1,
      nodes: [src("cs", "Callee read"), out("cout")],
      edges: [{ source: "cs", target: "cout" }],
    };
    const caller: Flow = {
      version: 1,
      nodes: [
        {
          id: "call",
          type: "runFlow",
          data: { flowId: "callee", bindings: {} },
        },
        out(),
      ],
      edges: [{ source: "call", target: "out" }],
    };
    expect(
      generateTypeScriptCode(caller, undefined, undefined, { callee }),
    ).toContain("// description: Callee read");
    expect(generatePythonCode(caller, undefined, undefined, { callee })).toContain(
      "# description: Callee read",
    );
  });
});
