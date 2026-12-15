import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ExcelJS from "exceljs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Flow, FlowNode } from "@polar-sextant/flow";
import { generatePythonCode, generateTypeScriptCode } from "@polar-sextant/flow";
import { buildApp } from "../src/server.js";
import { runFlow } from "../src/flow/engine.js";
import type { FlowSources } from "../src/flow/engine.js";
import { validateFlow } from "../src/flow/validate.js";
import { frameSchema, readExcelFrame, readExcelWorkbook } from "../src/frames.js";

let dir: string;
let workbookPath: string;

const out = (id = "out"): FlowNode => ({ id, type: "output", data: {} });

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "polar-sextant-excel-test-"));
  workbookPath = join(dir, "orders.xlsx");

  const wb = new ExcelJS.Workbook();
  const orders = wb.addWorksheet("Orders");
  orders.addRow(["order_id", "category", "price", "placed", "active", "total", "link"]);
  orders.addRow([
    1,
    "fruit",
    1.5,
    new Date("2026-01-02T03:04:05.000Z"),
    true,
    { formula: "C2*2", result: 3 },
    { text: "site", hyperlink: "https://example.com" },
  ]);
  orders.addRow([2, "veg", 2, null, false, null, null]);
  orders.addRow([null, null, null]);

  const titled = wb.addWorksheet("Titled");
  titled.addRow(["Quarterly orders"]);
  titled.addRow([]);
  titled.addRow(["order_id", "category"]);
  titled.addRow([9, "dairy"]);
  titled.addRow([10, "veg"]);

  const noHeader = wb.addWorksheet("NoHeader");
  noHeader.addRow([1, null, "a"]);
  noHeader.addRow([2, null, "b"]);
  noHeader.addRow([null, null, null]);
  noHeader.addRow([3, null, "c"]);

  const dupes = wb.addWorksheet("Dupes");
  dupes.addRow(["id", "id", "", "id"]);
  dupes.addRow([1, 2, 3, 4]);

  await wb.xlsx.writeFile(workbookPath);
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("readExcelWorkbook", () => {
  it("lists sheets and reads the first sheet with typed cells flattened", async () => {
    const { frame, sheets } = await readExcelWorkbook(workbookPath);
    expect(sheets).toEqual(["Orders", "Titled", "NoHeader", "Dupes"]);

    const schema = frameSchema(frame);
    expect(schema.map((c) => c.name)).toEqual([
      "order_id",
      "category",
      "price",
      "placed",
      "active",
      "total",
      "link",
    ]);
    const records = frame.toRecords() as Array<Record<string, unknown>>;
    expect(records).toHaveLength(2); // trailing blank row dropped
    expect(records[0]).toMatchObject({
      order_id: 1,
      category: "fruit",
      price: 1.5,
      active: true,
      total: 3, // formula result, not the formula object
      link: "site", // hyperlink text
    });
    const placed = records[0]![ "placed" ];
    expect(placed instanceof Date ? placed.toISOString() : String(placed)).toContain(
      "2026-01-02",
    );
    expect(records[1]).toMatchObject({ order_id: 2, category: "veg", total: null });
  });

  it("selects a sheet by name and applies skipRows / nRows", async () => {
    const frame = await readExcelFrame(workbookPath, {
      sheet: "Titled",
      skipRows: 2,
      nRows: 1,
    });
    expect(frame.toRecords()).toEqual([{ order_id: 9, category: "dairy" }]);
  });

  it("generates column names without a header and drops empty rows/cols", async () => {
    const frame = await readExcelFrame(workbookPath, {
      sheet: "NoHeader",
      hasHeader: false,
    });
    expect(frameSchema(frame).map((c) => c.name)).toEqual(["column_0", "column_1"]);
    expect(frame.toRecords()).toEqual([
      { column_0: 1, column_1: "a" },
      { column_0: 2, column_1: "b" },
      { column_0: 3, column_1: "c" },
    ]);
  });

  it("keeps the empty middle column when dropEmptyCols is false", async () => {
    const frame = await readExcelFrame(workbookPath, {
      sheet: "NoHeader",
      hasHeader: false,
      dropEmptyCols: false,
    });
    expect(frameSchema(frame).map((c) => c.name)).toEqual([
      "column_0",
      "column_1",
      "column_2",
    ]);
  });

  it("dedupes header names and synthesizes names for empty headers", async () => {
    const frame = await readExcelFrame(workbookPath, { sheet: "Dupes" });
    expect(frameSchema(frame).map((c) => c.name)).toEqual([
      "id",
      "id_2",
      "column_2",
      "id_3",
    ]);
    expect(frame.toRecords()).toEqual([{ id: 1, id_2: 2, column_2: 3, id_3: 4 }]);
  });

  it("throws for an unknown worksheet, listing the available ones", async () => {
    await expect(readExcelFrame(workbookPath, { sheet: "Nope" })).rejects.toThrow(
      /Worksheet "Nope" not found.*Orders/,
    );
  });
});

describe("excelSource node", () => {
  const stubSources = (overrides: Partial<FlowSources> = {}): FlowSources => ({
    resolveFile: () => ({ path: workbookPath, format: "xlsx" }),
    fetchRows: async () => {
      throw new Error("Database is not available in this test harness.");
    },
    insertRows: async () => ({ inserted: 0 }),
    executeSql: async () => ({}),
    fileExists: () => true,
    connectionExists: () => false,
    ...overrides,
  });

  const excelFlow = (data: Record<string, unknown>): Flow => ({
    version: 1,
    nodes: [
      { id: "x", type: "excelSource", data } as Flow["nodes"][number],
      out(),
    ],
    edges: [{ source: "x", target: "out" }],
  });

  it("runs an excelSource flow end to end", async () => {
    const flow = excelFlow({
      fileId: "wb1",
      sheet: "Orders",
      hasHeader: true,
      skipRows: 0,
      dropEmptyRows: true,
      dropEmptyCols: true,
    });
    const result = await runFlow(flow, stubSources());
    expect(result.previewedNodeId).toBe("out");
    expect(result.preview.rows.map((r) => r["category"])).toEqual(["fruit", "veg"]);
    expect(result.schema.map((c) => c.name)).toContain("order_id");
  });

  it("rejects unknown files at validation with the node id", () => {
    const flow = excelFlow({ fileId: "missing" });
    expect(() =>
      validateFlow(flow, stubSources({ fileExists: () => false })),
    ).toThrowError(expect.objectContaining({ status: 400, nodeId: "x" }));
  });

  it("surfaces unreadable sheets as node errors", async () => {
    const flow = excelFlow({
      fileId: "wb1",
      sheet: "Nope",
      hasHeader: true,
      skipRows: 0,
      dropEmptyRows: true,
      dropEmptyCols: true,
    });
    await expect(runFlow(flow, stubSources())).rejects.toMatchObject({
      status: 422,
      nodeId: "x",
    });
  });
});

describe("excel codegen", () => {
  const flow: Flow = {
    version: 1,
    nodes: [
      {
        id: "x",
        type: "excelSource",
        data: {
          fileId: "wb1",
          sheet: "Orders",
          hasHeader: true,
          skipRows: 2,
          nRows: 5,
          dropEmptyRows: true,
          dropEmptyCols: false,
        },
      },
      out(),
    ],
    edges: [{ source: "x", target: "out" }],
  };
  const sources = new Map([
    ["wb1", { fileName: "orders.xlsx", format: "xlsx" as const }],
  ]);

  it("emits the ExcelJS bridge helper in TypeScript", () => {
    const ts = generateTypeScriptCode(flow, sources);
    expect(ts).toContain("async function polarSextantReadExcel(");
    expect(ts).toContain(
      'pl.readRecords(await polarSextantReadExcel("./orders.xlsx", {"sheet":"Orders","hasHeader":true,"skipRows":2,"nRows":5,"dropEmptyRows":true,"dropEmptyCols":false}))',
    );
  });

  it("emits native pl.read_excel in Python", () => {
    const py = generatePythonCode(flow, sources);
    expect(py).toContain(
      'x = pl.read_excel("./orders.xlsx", sheet_name="Orders", has_header=True, read_options={"skip_rows": 2, "n_rows": 5}, drop_empty_rows=True, drop_empty_cols=False)',
    );
  });

  it("routes generic source nodes at .xlsx files through the Excel readers", () => {
    const generic: Flow = {
      version: 1,
      nodes: [
        { id: "s", type: "source", data: { fileId: "wb1" } },
        out(),
      ],
      edges: [{ source: "s", target: "out" }],
    };
    expect(generateTypeScriptCode(generic, sources)).toContain(
      'pl.readRecords(await polarSextantReadExcel("./orders.xlsx", {}))',
    );
    expect(generatePythonCode(generic, sources)).toContain(
      's = pl.read_excel("./orders.xlsx")',
    );
  });
});

describe("POST /api/projects/:projectId/files (xlsx upload integration)", () => {
  let app: FastifyInstance;
  let projectPath: string;

  beforeAll(async () => {
    app = await buildApp();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    if (address === null || typeof address === "string") throw new Error("No ephemeral port");
    const base = `http://127.0.0.1:${address.port}`;
    const projectRes = await fetch(`${base}/api/projects/draft/ensure`, { method: "POST" });
    const project = (await projectRes.json()) as { id: string };
    projectPath = `${base}/api/projects/${project.id}`;
  });

  afterAll(async () => {
    await app.close();
  });

  it("accepts .xlsx uploads, lists sheets, and previews the first sheet", async () => {
    const bytes = await readFile(workbookPath);
    const form = new FormData();
    form.append(
      "file",
      new Blob([bytes], {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      }),
      "orders.xlsx",
    );
    const uploadRes = await fetch(`${projectPath}/files`, { method: "POST", body: form });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as {
      fileId: string;
      format: string;
      sheets?: string[];
      schema: Array<{ name: string }>;
      preview: { rows: unknown[] };
    };
    expect(uploaded.format).toBe("xlsx");
    expect(uploaded.sheets).toEqual(["Orders", "Titled", "NoHeader", "Dupes"]);
    expect(uploaded.schema.map((c) => c.name)).toContain("order_id");
    expect(uploaded.preview.rows).toHaveLength(2);

    const listRes = await fetch(`${projectPath}/files`);
    const listed = (await listRes.json()) as Array<{ fileId: string; sheets?: string[] }>;
    expect(listed.find((f) => f.fileId === uploaded.fileId)?.sheets).toEqual([
      "Orders",
      "Titled",
      "NoHeader",
      "Dupes",
    ]);

    const del = await fetch(`${projectPath}/files/${uploaded.fileId}`, { method: "DELETE" });
    expect(del.status).toBe(204);
  });

  it("runs a flow over an uploaded workbook through the API", async () => {
    const bytes = await readFile(workbookPath);
    const form = new FormData();
    form.append("file", new Blob([bytes]), "run-me.xlsx");
    const uploadRes = await fetch(`${projectPath}/files`, { method: "POST", body: form });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as { fileId: string };
    try {
      const runRes = await fetch(`${projectPath}/flows/run`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          flow: {
            version: 1,
            nodes: [
              {
                id: "x",
                type: "excelSource",
                data: {
                  fileId: uploaded.fileId,
                  sheet: "Titled",
                  skipRows: 2,
                },
              },
              { id: "out", type: "output", data: {} },
            ],
            edges: [{ source: "x", target: "out" }],
          },
        }),
      });
      expect(runRes.status).toBe(200);
      const body = (await runRes.json()) as {
        preview: { rows: Array<Record<string, unknown>> };
      };
      expect(body.preview.rows.map((r) => r["category"])).toEqual(["dairy", "veg"]);
    } finally {
      await fetch(`${projectPath}/files/${uploaded.fileId}`, { method: "DELETE" });
    }
  });
});
