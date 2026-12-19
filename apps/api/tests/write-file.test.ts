import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type {
  ExportFormat,
  Flow,
  FlowNode,
  FlowParameter,
} from "@polar-sextant/flow";
import {
  WriteFileDataSchema,
  generatePythonCode,
  generateTypeScriptCode,
  sanitizeWriteFileName,
  writeFileNameWithExtension,
} from "@polar-sextant/flow";
import { buildApp } from "../src/server.js";
import { collectFlowFrame, runFlow } from "../src/flow/engine.js";
import type { FlowSources } from "../src/flow/engine.js";
import { FlowError } from "../src/flow/errors.js";
import { validateFlow } from "../src/flow/validate.js";

const ORDERS_CSV = `order_id,category,price
1,fruit,1.5
2,veg,2.0
3,fruit,3.0
`;

const FILES_CSV = `file_base
alpha
beta
`;

interface WriteCall {
  fileName: string;
  format: ExportFormat;
  buffer: Buffer;
}

let dir: string;
let ordersPath: string;
let filesPath: string;
let writeCalls: WriteCall[];
let writeError: Error | null;

const stubSources = (overrides: Partial<FlowSources> = {}): FlowSources => ({
  resolveFile: (fileId) => {
    if (fileId === "orders") return { path: ordersPath, format: "csv" };
    if (fileId === "files") return { path: filesPath, format: "csv" };
    throw new FlowError(400, `unknown file "${fileId}"`);
  },
  fetchRows: async () => {
    throw new Error("Database is not available in this test harness.");
  },
  insertRows: async () => {
    throw new Error("Database is not available in this test harness.");
  },
  executeSql: async () => ({}),
  writeFile: async (fileName, format, buffer) => {
    if (writeError) throw writeError;
    writeCalls.push({ fileName, format, buffer });
    return { fileId: `written-${writeCalls.length}`, fileName };
  },
  fileExists: (fileId) => fileId === "orders" || fileId === "files",
  connectionExists: () => false,
  ...overrides,
});

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "polar-sextant-write-file-"));
  ordersPath = join(dir, "orders.csv");
  filesPath = join(dir, "files.csv");
  await writeFile(ordersPath, ORDERS_CSV);
  await writeFile(filesPath, FILES_CSV);
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
  writeCalls = [];
  writeError = null;
});

const src = (id = "s", fileId = "orders"): FlowNode => ({
  id,
  type: "source",
  data: { fileId },
});
const wf = (
  id = "w",
  data: Partial<Extract<FlowNode, { type: "writeFile" }>["data"]> = {},
): FlowNode => ({
  id,
  type: "writeFile",
  data: { name: { kind: "literal", value: "out" }, format: "csv", ...data },
});
const out = (id = "out"): FlowNode => ({ id, type: "output", data: {} });
const flowOf = (nodes: FlowNode[], edges: Flow["edges"]): Flow => ({
  version: 1,
  nodes,
  edges,
});

/** source feeds both writeFile (main) and output; writeFile gates output via void. */
const sinkFlow = (
  writeData: Partial<Extract<FlowNode, { type: "writeFile" }>["data"]> = {},
  extraNodes: FlowNode[] = [],
  extraEdges: Flow["edges"] = [],
  parameters?: FlowParameter[],
): Flow => ({
  version: 1,
  ...(parameters ? { parameters } : {}),
  nodes: [src(), wf("w", writeData), out(), ...extraNodes],
  edges: [
    { source: "s", target: "w" },
    { source: "s", target: "out" },
    { source: "w", target: "out", sourceHandle: "voidOut", targetHandle: "voidIn" },
    ...extraEdges,
  ],
});

describe("writeFile schema and filename helpers", () => {
  it("defaults the format to csv and trims literal names", () => {
    const parsed = WriteFileDataSchema.parse({
      name: { kind: "literal", value: "  report  " },
    });
    expect(parsed).toEqual({ name: { kind: "literal", value: "report" }, format: "csv" });
  });

  it("rejects unsupported formats, blank literals, and overly long names", () => {
    expect(
      WriteFileDataSchema.safeParse({
        name: { kind: "literal", value: "report" },
        format: "xlsx",
      }).success,
    ).toBe(false);
    expect(
      WriteFileDataSchema.safeParse({ name: { kind: "literal", value: "   " } }).success,
    ).toBe(false);
    expect(
      WriteFileDataSchema.safeParse({ name: { kind: "literal", value: "x".repeat(201) } })
        .success,
    ).toBe(false);
    expect(
      WriteFileDataSchema.safeParse({ name: { kind: "param", name: "out_name" } }).success,
    ).toBe(true);
  });

  it("sanitizes path components, illegal characters, whitespace, and extensions", () => {
    expect(sanitizeWriteFileName("  a/b/report.csv  ")).toBe("report");
    expect(sanitizeWriteFileName("C:\\Users\\me\\Report (final).CSV")).toBe("Report (final)");
    expect(sanitizeWriteFileName("a/b/REPORT.JSON")).toBe("REPORT");
    expect(sanitizeWriteFileName('a<b>:c*d?e|f"g')).toBe("a_b__c_d_e_f_g");
    expect(sanitizeWriteFileName("a\u0001b")).toBe("a_b");
    expect(sanitizeWriteFileName(" ..hidden.. ")).toBe("hidden");
    expect(sanitizeWriteFileName("...")).toBe("");
    expect(sanitizeWriteFileName(".csv")).toBe("");
  });

  it("always applies the chosen extension", () => {
    expect(writeFileNameWithExtension("a/b/report.csv", "json")).toBe("report.json");
    expect(writeFileNameWithExtension("C:\\tmp\\REPORT.JSON", "ndjson")).toBe(
      "REPORT.ndjson",
    );
    expect(writeFileNameWithExtension("my file.xlsx", "parquet")).toBe(
      "my file.parquet",
    );
  });
});

describe("writeFile validation", () => {
  it("rejects a literal that sanitizes to empty with the writeFile nodeId", () => {
    expect(() => validateFlow(sinkFlow({ name: { kind: "literal", value: "..." } }), stubSources())).toThrowError(
      expect.objectContaining({ status: 400, nodeId: "w" }),
    );
  });

  it("rejects an unknown filename parameter", () => {
    expect(() =>
      validateFlow(
        sinkFlow({ name: { kind: "param", name: "missing_param" } }),
        stubSources(),
      ),
    ).toThrowError(expect.objectContaining({ status: 400, nodeId: "w" }));
  });

  it("rejects a non-string filename parameter", () => {
    const flow = sinkFlow(
      { name: { kind: "param", name: "count" } },
      [],
      [],
      [{ name: "count", type: "number", defaultValue: 3 }],
    );
    expect(() => validateFlow(flow, stubSources())).toThrowError(
      /must be a string parameter/,
    );
  });

  it("accepts a string filename parameter and valid literals", () => {
    const flow = sinkFlow(
      { name: { kind: "param", name: "out_name" } },
      [],
      [],
      [{ name: "out_name", type: "string", defaultValue: "report" }],
    );
    expect(() => validateFlow(flow, stubSources())).not.toThrow();
    expect(() =>
      validateFlow(sinkFlow({ name: { kind: "literal", value: "dir/report.csv" } }), stubSources()),
    ).not.toThrow();
  });

  it("has no default output port, so outgoing edges must name sourceHandle", () => {
    const flow = flowOf(
      [src(), wf(), out()],
      [
        { source: "s", target: "w" },
        { source: "s", target: "out" },
        { source: "w", target: "out", targetHandle: "voidIn" },
      ],
    );
    expect(() => validateFlow(flow, stubSources())).toThrowError(/sourceHandle/);
  });

  it("requires exactly one main input", () => {
    const flow = flowOf(
      [src(), wf(), out()],
      [
        { source: "s", target: "out" },
        { source: "w", target: "out", sourceHandle: "voidOut", targetHandle: "voidIn" },
      ],
    );
    expect(() => validateFlow(flow, stubSources())).toThrowError(/input "main"/);
  });
});

describe("writeFile execution", () => {
  it("writes CSV from a literal filename on a full run and reports the write", async () => {
    const result = await runFlow(sinkFlow({ name: { kind: "literal", value: "report.csv" } }), stubSources());
    expect(writeCalls).toHaveLength(1);
    expect(writeCalls[0]?.fileName).toBe("report.csv");
    expect(writeCalls[0]?.format).toBe("csv");
    const text = writeCalls[0]!.buffer.toString("utf8");
    expect(text).toContain("order_id,category,price");
    expect(text).toContain("fruit");
    expect(text.trim().split(/\r?\n/)).toHaveLength(4);
    expect(result.writes).toEqual({
      w: { fileId: "written-1", fileName: "report.csv", format: "csv" },
    });
    expect(result.previewedNodeId).toBe("out");
    expect(result.preview.rows).toHaveLength(3);
    expect(result.nodeSchemas["w"]?.map((c) => c.name)).toEqual([
      "order_id",
      "category",
      "price",
    ]);
  });

  const formatCases: Array<{
    format: ExportFormat;
    literal: string;
    expectedName: string;
    verify: (buffer: Buffer) => void;
  }> = [
    {
      format: "json",
      literal: "orders",
      expectedName: "orders.json",
      verify: (buffer) => {
        const rows = JSON.parse(buffer.toString("utf8")) as unknown[];
        expect(rows).toHaveLength(3);
        expect(rows[0]).toMatchObject({ order_id: 1, category: "fruit", price: 1.5 });
      },
    },
    {
      format: "ndjson",
      literal: "orders.csv",
      expectedName: "orders.ndjson",
      verify: (buffer) => {
        const lines = buffer
          .toString("utf8")
          .trim()
          .split(/\r?\n/)
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        expect(lines).toHaveLength(3);
        expect(lines[0]).toMatchObject({ order_id: 1, category: "fruit" });
      },
    },
    {
      format: "parquet",
      literal: "orders.xlsx",
      expectedName: "orders.parquet",
      verify: (buffer) => {
        expect(buffer.subarray(0, 4).toString("utf8")).toBe("PAR1");
        expect(buffer.subarray(-4).toString("utf8")).toBe("PAR1");
      },
    },
  ];

  for (const testCase of formatCases) {
    it(`serializes and writes ${testCase.format} (extension assigned from format)`, async () => {
      const result = await runFlow(
        sinkFlow({
          name: { kind: "literal", value: testCase.literal },
          format: testCase.format,
        }),
        stubSources(),
      );
      expect(writeCalls).toHaveLength(1);
      expect(writeCalls[0]?.fileName).toBe(testCase.expectedName);
      expect(writeCalls[0]?.format).toBe(testCase.format);
      testCase.verify(writeCalls[0]!.buffer);
      expect(result.writes).toEqual({
        w: {
          fileId: "written-1",
          fileName: testCase.expectedName,
          format: testCase.format,
        },
      });
    });
  }

  it("sanitizes literal filenames before writing", async () => {
    await runFlow(
      sinkFlow({
        name: { kind: "literal", value: "C:\\Users\\me\\folder\\Report (final).CSV" },
        format: "parquet",
      }),
      stubSources(),
    );
    expect(writeCalls[0]?.fileName).toBe("Report (final).parquet");
  });

  it("resolves a filename parameter's default value and sanitizes it", async () => {
    const parameters: FlowParameter[] = [
      {
        name: "out_name",
        type: "string",
        defaultValue: "dir/Default Report.csv",
        input: true,
      },
    ];
    await runFlow(
      sinkFlow(
        { name: { kind: "param", name: "out_name" }, format: "json" },
        [],
        [],
        parameters,
      ),
      stubSources(),
    );
    expect(writeCalls[0]?.fileName).toBe("Default Report.json");
    expect(writeCalls[0]?.format).toBe("json");
  });

  it("resolves a runtime override for a filename parameter", async () => {
    const parameters: FlowParameter[] = [
      { name: "out_name", type: "string", defaultValue: "default", input: true },
    ];
    await runFlow(
      sinkFlow(
        { name: { kind: "param", name: "out_name" }, format: "ndjson" },
        [],
        [],
        parameters,
      ),
      stubSources(),
      { parameters: { out_name: "../nested/override.csv" } },
    );
    expect(writeCalls[0]?.fileName).toBe("override.ndjson");
  });

  it("fails 422 attributed to the writeFile node when the resolved filename is empty", async () => {
    const parameters: FlowParameter[] = [
      { name: "out_name", type: "string", defaultValue: "valid", input: true },
    ];
    await expect(
      runFlow(
        sinkFlow(
          { name: { kind: "param", name: "out_name" } },
          [],
          [],
          parameters,
        ),
        stubSources(),
        { parameters: { out_name: "  ...  " } },
      ),
    ).rejects.toMatchObject({ status: 422, nodeId: "w" });
    expect(writeCalls).toHaveLength(0);
  });

  it("per-node preview shows the would-be frame but writes nothing", async () => {
    const result = await runFlow(sinkFlow(), stubSources(), { nodeId: "w" });
    expect(writeCalls).toHaveLength(0);
    expect(result.writes).toBeUndefined();
    expect(result.preview.rows).toHaveLength(3);
    expect(result.nodeSchemas["w"]?.map((c) => c.name)).toEqual([
      "order_id",
      "category",
      "price",
    ]);
  });

  it("explicitly previewing the output node writes nothing", async () => {
    const result = await runFlow(sinkFlow(), stubSources(), { nodeId: "out" });
    expect(writeCalls).toHaveLength(0);
    expect(result.writes).toBeUndefined();
    expect(result.preview.rows).toHaveLength(3);
  });

  it("download export collects the frame but writes nothing", async () => {
    const df = await collectFlowFrame(sinkFlow(), stubSources());
    expect(df.height).toBe(3);
    expect(writeCalls).toHaveLength(0);
  });

  it("a full run with no output node previews the input frame and still writes", async () => {
    const flow = flowOf([src(), wf("w", { name: { kind: "literal", value: "no-output" } })], [
      { source: "s", target: "w" },
    ]);
    const result = await runFlow(flow, stubSources());
    expect(result.previewedNodeId).toBe("w");
    expect(result.preview.rows).toHaveLength(3);
    expect(writeCalls).toHaveLength(1);
    expect(writeCalls[0]?.fileName).toBe("no-output.csv");
    expect(result.writes).toEqual({
      w: { fileId: "written-1", fileName: "no-output.csv", format: "csv" },
    });
  });

  it("writes on a full run even when not wired to the output node", async () => {
    const flow = flowOf(
      [src(), wf("w", { name: { kind: "literal", value: "side-branch" } }), out()],
      [
        { source: "s", target: "w" },
        { source: "s", target: "out" },
      ],
    );
    const result = await runFlow(flow, stubSources());
    expect(result.previewedNodeId).toBe("out");
    expect(result.preview.rows).toHaveLength(3);
    expect(writeCalls).toHaveLength(1);
    expect(writeCalls[0]?.fileName).toBe("side-branch.csv");
    expect(result.writes).toEqual({
      w: { fileId: "written-1", fileName: "side-branch.csv", format: "csv" },
    });
    expect(result.nodeSchemas["w"]?.map((c) => c.name)).toEqual([
      "order_id",
      "category",
      "price",
    ]);
  });

  it("inactive void dependency skips the write", async () => {
    const flow = sinkFlow(
      {},
      [{ id: "gate", type: "not", data: {} }],
      [
        { source: "s", target: "gate", sourceHandle: "voidOut", targetHandle: "voidIn" },
        { source: "gate", target: "w", sourceHandle: "voidOut", targetHandle: "voidIn" },
      ],
    );
    const result = await runFlow(flow, stubSources());
    expect(result.signals["gate"]).toBe(false);
    expect(result.signals["w"]).toBe(false);
    expect(writeCalls).toHaveLength(0);
    expect(result.writes).toBeUndefined();
    expect(result.preview.rows).toHaveLength(3);
  });

  it("inactive main input source signal skips the write", async () => {
    const flow = flowOf(
      [
        src(),
        { id: "gate", type: "not", data: {} },
        {
          id: "f",
          type: "filter",
          data: {
            conditions: [
              { column: "category", op: "eq", value: { kind: "literal", value: "fruit" } },
            ],
          },
        },
        wf(),
        out(),
      ],
      [
        { source: "s", target: "gate", sourceHandle: "voidOut", targetHandle: "voidIn" },
        { source: "s", target: "f" },
        { source: "gate", target: "f", sourceHandle: "voidOut", targetHandle: "voidIn" },
        { source: "f", target: "w" },
        { source: "s", target: "out" },
        { source: "w", target: "out", sourceHandle: "voidOut", targetHandle: "voidIn" },
      ],
    );
    const result = await runFlow(flow, stubSources());
    expect(result.signals["gate"]).toBe(false);
    expect(result.signals["f"]).toBe(false);
    expect(result.signals["w"]).toBe(true);
    expect(writeCalls).toHaveLength(0);
    expect(result.writes).toBeUndefined();
  });

  it("writes an active empty frame (unlike insert)", async () => {
    const flow = flowOf(
      [
        src(),
        {
          id: "f",
          type: "filter",
          data: {
            conditions: [
              { column: "category", op: "eq", value: { kind: "literal", value: "missing" } },
            ],
          },
        },
        wf("w", { name: { kind: "literal", value: "empty" } }),
        out(),
      ],
      [
        { source: "s", target: "f" },
        { source: "f", target: "w" },
        { source: "f", target: "out" },
        { source: "w", target: "out", sourceHandle: "voidOut", targetHandle: "voidIn" },
      ],
    );
    const result = await runFlow(flow, stubSources());
    expect(writeCalls).toHaveLength(1);
    expect(writeCalls[0]?.fileName).toBe("empty.csv");
    expect(result.writes?.["w"]?.fileName).toBe("empty.csv");
    expect(result.preview.rows).toHaveLength(0);
  });

  it("sink failure surfaces as 422 attributed to the writeFile node", async () => {
    writeError = new Error("disk full");
    await expect(runFlow(sinkFlow(), stubSources())).rejects.toMatchObject({
      status: 422,
      nodeId: "w",
    });
    await expect(runFlow(sinkFlow(), stubSources())).rejects.toThrow(
      /Write file node "w" failed: disk full/,
    );
    expect(writeCalls).toHaveLength(0);
  });

  it("fails 422 when the environment cannot write vault files", async () => {
    await expect(
      runFlow(sinkFlow(), stubSources({ writeFile: undefined })),
    ).rejects.toMatchObject({ status: 422, nodeId: "w" });
  });
});

describe("writeFile nested calls", () => {
  const callee: Flow = {
    version: 1,
    parameters: [
      { name: "out_name", type: "string", defaultValue: "default", input: true },
    ],
    nodes: [
      src("cs"),
      wf("cw", { name: { kind: "param", name: "out_name" }, format: "json" }),
      out("cout"),
    ],
    edges: [
      { source: "cs", target: "cw" },
      { source: "cs", target: "cout" },
      { source: "cw", target: "cout", sourceHandle: "voidOut", targetHandle: "voidIn" },
    ],
  };

  const callerSources = (): FlowSources =>
    stubSources({
      getFlow: (flowId) => (flowId === "saver" ? callee : undefined),
    });

  const runFlowCaller = (bindings: Record<string, unknown> = {
    out_name: { kind: "literal", value: "nested_report" },
  }, parameters?: FlowParameter[]): Flow => ({
    version: 1,
    ...(parameters ? { parameters } : {}),
    nodes: [
      {
        id: "call",
        type: "runFlow",
        data: {
          flowId: "saver",
          bindings: bindings as Extract<FlowNode, { type: "runFlow" }>["data"]["bindings"],
        },
      },
      out(),
    ],
    edges: [{ source: "call", target: "out" }],
  });

  it("executes a writeFile inside a Run Flow callee with resolved bindings", async () => {
    const result = await runFlow(runFlowCaller(), callerSources());
    expect(writeCalls).toHaveLength(1);
    expect(writeCalls[0]?.fileName).toBe("nested_report.json");
    expect(writeCalls[0]?.format).toBe("json");
    expect(result.writes).toEqual({
      cw: { fileId: "written-1", fileName: "nested_report.json", format: "json" },
    });
    expect(result.preview.rows).toHaveLength(3);
  });

  it("passes caller parameter overrides through a Run Flow binding", async () => {
    const flow = runFlowCaller(
      { out_name: { kind: "param", name: "outer" } },
      [{ name: "outer", type: "string", defaultValue: "from_outer", input: true }],
    );
    await runFlow(flow, callerSources(), { parameters: { outer: "overridden" } });
    expect(writeCalls[0]?.fileName).toBe("overridden.json");
  });

  it("attributes a nested Run Flow write failure to the caller", async () => {
    writeError = new Error("disk full");
    await expect(runFlow(runFlowCaller(), callerSources())).rejects.toMatchObject({
      status: 422,
      nodeId: "call",
    });
    await expect(runFlow(runFlowCaller(), callerSources())).rejects.toThrow(
      /Run Flow node "call" failed: Write file node "cw" failed: disk full/,
    );
  });

  it("writes once per For Each Row input using row-column filename bindings", async () => {
    const loopFlow: Flow = {
      version: 1,
      nodes: [
        src("rows", "files"),
        {
          id: "loop",
          type: "forEachRow",
          data: {
            flowId: "saver",
            bindings: { out_name: { kind: "column", column: "file_base" } },
          },
        },
      ],
      edges: [{ source: "rows", target: "loop" }],
    };
    const result = await runFlow(loopFlow, callerSources());
    expect(writeCalls.map((call) => call.fileName)).toEqual([
      "alpha.json",
      "beta.json",
    ]);
    expect(writeCalls.every((call) => call.format === "json")).toBe(true);
    expect(result.writes?.["cw"]?.fileName).toBe("beta.json");
    expect(result.previewedNodeId).toBe("loop");
    expect(result.preview.rows).toHaveLength(6);
  });

  it("discards callee write side effects when For Each Row has no input rows", async () => {
    const loopFlow: Flow = {
      version: 1,
      nodes: [
        src("rows", "files"),
        {
          id: "empty",
          type: "filter",
          data: {
            conditions: [
              { column: "file_base", op: "eq", value: { kind: "literal", value: "none" } },
            ],
          },
        },
        {
          id: "loop",
          type: "forEachRow",
          data: {
            flowId: "saver",
            bindings: { out_name: { kind: "column", column: "file_base" } },
          },
        },
      ],
      edges: [
        { source: "rows", target: "empty" },
        { source: "empty", target: "loop" },
      ],
    };
    const result = await runFlow(loopFlow, callerSources());
    expect(writeCalls).toHaveLength(0);
    expect(result.writes).toBeUndefined();
    expect(result.preview.rows).toHaveLength(0);
  });

  it("attributes a For Each Row write failure to the loop node", async () => {
    writeError = new Error("disk full");
    const loopFlow: Flow = {
      version: 1,
      nodes: [
        src("rows", "files"),
        {
          id: "loop",
          type: "forEachRow",
          data: {
            flowId: "saver",
            bindings: { out_name: { kind: "column", column: "file_base" } },
          },
        },
      ],
      edges: [{ source: "rows", target: "loop" }],
    };
    await expect(runFlow(loopFlow, callerSources())).rejects.toMatchObject({
      status: 422,
      nodeId: "loop",
    });
    await expect(runFlow(loopFlow, callerSources())).rejects.toThrow(
      /For Each Row node "loop" failed: Write file node "cw" failed: disk full/,
    );
  });
});

describe("writeFile code generation", () => {
  const codegenSources = new Map([
    ["orders-id", { fileName: "orders.csv", format: "csv" as const }],
    ["orders-ndjson", { fileName: "orders.ndjson", format: "ndjson" as const }],
  ]);
  const literalFlow = (
    data: Partial<Extract<FlowNode, { type: "writeFile" }>["data"]>,
    fileId = "orders-id",
  ): Flow => ({
    version: 1,
    nodes: [
      { id: "s", type: "source", data: { fileId } },
      wf("w", data),
      out(),
    ],
    edges: [
      { source: "s", target: "w" },
      { source: "s", target: "out" },
      { source: "w", target: "out", sourceHandle: "voidOut", targetHandle: "voidIn" },
    ],
  });

  it("emits a gated TypeScript write block for literal filenames", () => {
    const ts = generateTypeScriptCode(
      literalFlow({
        name: { kind: "literal", value: "../dir/Report.csv" },
        format: "csv",
      }),
      codegenSources,
    );
    expect(ts).toContain('import { writeFile } from "node:fs/promises";');
    expect(ts).toContain("const w_file = \"Report.csv\";");
    expect(ts).toContain("if (w_active && s_active) {");
    expect(ts).toContain("const w_df = await s.collect();");
    expect(ts).toContain("const w_buffer = w_df.writeCSV();");
    expect(ts).toContain("await writeFile(w_file, w_buffer);");
    expect(ts).not.toContain("polarSextantWriteFileName");
  });

  const tsFormatCases: Array<{ format: ExportFormat; serialize: string }> = [
    { format: "csv", serialize: "w_df.writeCSV()" },
    { format: "json", serialize: 'w_df.writeJSON({ format: "json" })' },
    { format: "ndjson", serialize: 'w_df.writeJSON({ format: "lines" })' },
    { format: "parquet", serialize: "w_df.writeParquet()" },
  ];

  for (const testCase of tsFormatCases) {
    it(`emits the TypeScript ${testCase.format} serializer and extension`, () => {
      const ts = generateTypeScriptCode(
        literalFlow({
          name: { kind: "literal", value: "Report" },
          format: testCase.format,
        }),
        codegenSources,
      );
      expect(ts).toContain(`const w_file = "Report.${testCase.format}";`);
      expect(ts).toContain(`const w_buffer = ${testCase.serialize};`);
    });
  }

  it("emits the TypeScript filename helper for parameterized names", () => {
    const flow = literalFlow({
      name: { kind: "param", name: "outName" },
      format: "ndjson",
    });
    flow.parameters = [
      { name: "outName", type: "string", defaultValue: "nested/data" },
    ];
    const ts = generateTypeScriptCode(flow, codegenSources);
    expect(ts).toContain("function polarSextantWriteFileName(value, format)");
    expect(ts).toContain('"outName": "nested/data"');
    expect(ts).toContain(
      'const w_file = polarSextantWriteFileName(PARAMS.outName, "ndjson");',
    );
    expect(ts).toContain('const w_buffer = w_df.writeJSON({ format: "lines" });');
  });

  it("combines readFile and writeFile imports when both are needed", () => {
    const ts = generateTypeScriptCode(
      literalFlow(
        { name: { kind: "literal", value: "report" }, format: "csv" },
        "orders-ndjson",
      ),
      codegenSources,
    );
    expect(ts).toContain('import { readFile, writeFile } from "node:fs/promises";');
  });

  it("does not reference the frameless sink as the TypeScript result node", () => {
    const flow = flowOf([src("s"), wf("w")], [{ source: "s", target: "w" }]);
    const ts = generateTypeScriptCode(flow, codegenSources);
    expect(ts).toContain("// write file (csv) into the Sources Vault");
    expect(ts).toContain("return s;");
    expect(ts).not.toMatch(/return w\b/);
  });

  it("emits a gated Python write block for literal filenames", () => {
    const py = generatePythonCode(
      literalFlow({
        name: { kind: "literal", value: "../dir/Report.csv" },
        format: "csv",
      }),
      codegenSources,
    );
    expect(py).toContain('w_file_name = "Report.csv"');
    expect(py).toContain("if w_active and s_active:");
    expect(py).toContain("s.write_csv(w_file_name)");
    expect(py).not.toContain("import re");
    expect(py).not.toContain("def _write_file_name");
  });

  const pyFormatCases: Array<{ format: ExportFormat; writer: string }> = [
    { format: "csv", writer: "write_csv" },
    { format: "json", writer: "write_json" },
    { format: "ndjson", writer: "write_ndjson" },
    { format: "parquet", writer: "write_parquet" },
  ];

  for (const testCase of pyFormatCases) {
    it(`emits the Python ${testCase.format} writer and extension`, () => {
      const py = generatePythonCode(
        literalFlow({
          name: { kind: "literal", value: "Report" },
          format: testCase.format,
        }),
        codegenSources,
      );
      expect(py).toContain(`w_file_name = "Report.${testCase.format}"`);
      expect(py).toContain(`s.${testCase.writer}(w_file_name)`);
    });
  }

  it("emits the Python filename helper and re import for parameterized names", () => {
    const flow = literalFlow({
      name: { kind: "param", name: "outName" },
      format: "parquet",
    });
    flow.parameters = [
      { name: "outName", type: "string", defaultValue: "nested/data" },
    ];
    const py = generatePythonCode(flow, codegenSources);
    expect(py).toContain("import re");
    expect(py.split("\nimport re\n").length - 1).toBe(1);
    expect(py).toContain("def _write_file_name(value, format):");
    expect(py).toContain('"outName": "nested/data"');
    expect(py).toContain(
      'w_file_name = _write_file_name(PARAMS["outName"], "parquet")',
    );
    expect(py).toContain("s.write_parquet(w_file_name)");
  });

  it("does not reference the frameless sink as the Python result node", () => {
    const flow = flowOf([src("s"), wf("w")], [{ source: "s", target: "w" }]);
    const py = generatePythonCode(flow, codegenSources);
    expect(py).toContain("# write file (csv) into the Sources Vault");
    expect(py).toContain("return s");
    expect(py).not.toMatch(/^\s*return w$/m);
  });
});

describe("writeFile Sources Vault API integration", () => {
  let app: FastifyInstance;
  let base: string;
  let projectPath: string;
  let dataDir: string;
  let previousDataDir: string | undefined;

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "polar-sextant-write-api-"));
    previousDataDir = process.env.POLAR_SEXTANT_DATA_DIR;
    process.env.POLAR_SEXTANT_DATA_DIR = dataDir;
    app = await buildApp();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    if (address === null || typeof address === "string") throw new Error("No ephemeral port");
    base = `http://127.0.0.1:${address.port}`;
    const projectRes = await fetch(`${base}/api/projects`, { method: "POST" });
    const project = (await projectRes.json()) as { id: string };
    projectPath = `${base}/api/projects/${project.id}`;
  });

  afterAll(async () => {
    await app.close();
    if (previousDataDir === undefined) delete process.env.POLAR_SEXTANT_DATA_DIR;
    else process.env.POLAR_SEXTANT_DATA_DIR = previousDataDir;
    await rm(dataDir, { recursive: true, force: true });
  });

  it("writes a vault file on a full run, lists it, downloads it, and skips preview writes", async () => {
    const form = new FormData();
    form.append("file", new Blob([ORDERS_CSV], { type: "text/csv" }), "orders.csv");
    const uploadRes = await fetch(`${projectPath}/files`, { method: "POST", body: form });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as { fileId: string };

    const flow: Flow = {
      version: 1,
      nodes: [
        { id: "s", type: "source", data: { fileId: uploaded.fileId } },
        {
          id: "w",
          type: "writeFile",
          data: { name: { kind: "literal", value: "saved_report" }, format: "json" },
        },
        { id: "out", type: "output", data: {} },
      ],
      edges: [
        { source: "s", target: "w" },
        { source: "s", target: "out" },
        { source: "w", target: "out", sourceHandle: "voidOut", targetHandle: "voidIn" },
      ],
    };

    const previewRes = await fetch(`${projectPath}/flows/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ flow, nodeId: "w" }),
    });
    expect(previewRes.status).toBe(200);
    const previewBody = (await previewRes.json()) as {
      writes?: unknown;
      preview: { rows: unknown[] };
    };
    expect(previewBody.writes).toBeUndefined();
    expect(previewBody.preview.rows).toHaveLength(3);
    const afterPreview = (await (
      await fetch(`${projectPath}/files`)
    ).json()) as Array<{ fileId: string }>;
    expect(afterPreview).toHaveLength(1);

    const runRes = await fetch(`${projectPath}/flows/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ flow }),
    });
    expect(runRes.status).toBe(200);
    const runBody = (await runRes.json()) as {
      writes?: Record<string, { fileId: string; fileName: string; format: string }>;
    };
    const written = runBody.writes?.["w"];
    expect(written).toMatchObject({ fileName: "saved_report.json", format: "json" });

    const files = (await (await fetch(`${projectPath}/files`)).json()) as Array<{
      fileId: string;
      fileName: string;
      format: string;
      schema: Array<{ name: string }>;
    }>;
    expect(files).toHaveLength(2);
    const saved = files.find((file) => file.fileId === written?.fileId);
    expect(saved).toMatchObject({
      fileName: "saved_report.json",
      format: "json",
    });
    expect(saved?.schema.map((column) => column.name)).toEqual([
      "order_id",
      "category",
      "price",
    ]);

    const downloadRes = await fetch(
      `${projectPath}/files/${encodeURIComponent(written!.fileId)}/download`,
    );
    expect(downloadRes.status).toBe(200);
    expect(downloadRes.headers.get("content-type")).toContain("application/json");
    const rows = JSON.parse(await downloadRes.text()) as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ order_id: 1, category: "fruit", price: 1.5 });
  });

  it("returns 422 with nodeId and writes no file when a runtime filename is empty", async () => {
    const filesBefore = (await (
      await fetch(`${projectPath}/files`)
    ).json()) as unknown[];
    const flow: Flow = {
      version: 1,
      parameters: [
        { name: "out_name", type: "string", defaultValue: "valid", input: true },
      ],
      nodes: [
        { id: "s", type: "source", data: { fileId: "unknown-is-not-reached" } },
        {
          id: "w",
          type: "writeFile",
          data: { name: { kind: "param", name: "out_name" }, format: "csv" },
        },
        { id: "out", type: "output", data: {} },
      ],
      edges: [
        { source: "s", target: "w" },
        { source: "s", target: "out" },
        { source: "w", target: "out", sourceHandle: "voidOut", targetHandle: "voidIn" },
      ],
    };
    // Reuse the uploaded file id from the first test via the vault listing.
    const existing = filesBefore as Array<{ fileId: string; fileName: string }>;
    const orders = existing.find((file) => file.fileName === "orders.csv");
    expect(orders).toBeTruthy();
    (flow.nodes[0]!.data as { fileId: string }).fileId = orders!.fileId;

    const runRes = await fetch(`${projectPath}/flows/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ flow, parameters: { out_name: "  ...  " } }),
    });
    expect(runRes.status).toBe(422);
    const body = (await runRes.json()) as { error: string; nodeId?: string };
    expect(body.nodeId).toBe("w");
    expect(body.error).toMatch(/resolved filename is empty/);

    const filesAfter = (await (
      await fetch(`${projectPath}/files`)
    ).json()) as unknown[];
    expect(filesAfter).toHaveLength(filesBefore.length);
  });
});
