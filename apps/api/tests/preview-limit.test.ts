import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { DEFAULT_PREVIEW_ROWS, MAX_PREVIEW_ROWS, RunRequestSchema } from "@polar-sextant/flow";
import { clampPreviewLimit } from "../src/frames.js";
import { buildApp } from "../src/server.js";

describe("clampPreviewLimit", () => {
  it("defaults absent/invalid limits to DEFAULT_PREVIEW_ROWS", () => {
    expect(clampPreviewLimit(undefined)).toBe(DEFAULT_PREVIEW_ROWS);
    expect(clampPreviewLimit("not-a-number")).toBe(DEFAULT_PREVIEW_ROWS);
    expect(clampPreviewLimit(-5)).toBe(DEFAULT_PREVIEW_ROWS);
    expect(clampPreviewLimit(Number.NaN)).toBe(DEFAULT_PREVIEW_ROWS);
  });

  it("treats 0 (and empty string) as no limit, capped at MAX_PREVIEW_ROWS", () => {
    expect(clampPreviewLimit(0)).toBe(MAX_PREVIEW_ROWS);
    expect(clampPreviewLimit("")).toBe(MAX_PREVIEW_ROWS);
    expect(clampPreviewLimit("0")).toBe(MAX_PREVIEW_ROWS);
  });

  it("floors fractional limits and caps at MAX_PREVIEW_ROWS", () => {
    expect(clampPreviewLimit(250)).toBe(250);
    expect(clampPreviewLimit(12.9)).toBe(12);
    expect(clampPreviewLimit(999_999)).toBe(MAX_PREVIEW_ROWS);
  });
});

describe("RunRequestSchema previewLimit", () => {
  const flow = { version: 1, nodes: [], edges: [] };

  it("accepts 0 (no limit) and omits-by-default", () => {
    expect(RunRequestSchema.safeParse({ flow, previewLimit: 0 }).success).toBe(true);
    expect(RunRequestSchema.safeParse({ flow }).success).toBe(true);
  });

  it("rejects negative and over-cap limits", () => {
    expect(RunRequestSchema.safeParse({ flow, previewLimit: -1 }).success).toBe(false);
    expect(RunRequestSchema.safeParse({ flow, previewLimit: MAX_PREVIEW_ROWS + 1 }).success).toBe(false);
  });
});

const ROW_COUNT = 1200;
const BIG_CSV = ["n,cat", ...Array.from({ length: ROW_COUNT }, (_, i) => `${i},c${i % 3}`)].join("\n");

let app: FastifyInstance;
let base: string;
let projectPath: string;
let fileId: string;

beforeAll(async () => {
  app = await buildApp();
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  if (address === null || typeof address === "string") throw new Error("No ephemeral port");
  base = `http://127.0.0.1:${address.port}`;
  const projectRes = await fetch(`${base}/api/projects/draft/ensure`, { method: "POST" });
  const project = (await projectRes.json()) as { id: string };
  projectPath = `${base}/api/projects/${project.id}`;

  const form = new FormData();
  form.append("file", new Blob([BIG_CSV], { type: "text/csv" }), "big.csv");
  const uploadRes = await fetch(`${projectPath}/files`, { method: "POST", body: form });
  expect(uploadRes.status).toBe(201);
  fileId = ((await uploadRes.json()) as { fileId: string }).fileId;
});

afterAll(async () => {
  await app.close();
});

async function runWithLimit(previewLimit?: number) {
  const res = await fetch(`${projectPath}/flows/run`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      flow: {
        version: 1,
        nodes: [
          { id: "s", type: "source", data: { fileId } },
          { id: "out", type: "output", data: {} },
        ],
        edges: [{ source: "s", target: "out" }],
      },
      ...(previewLimit === undefined ? {} : { previewLimit }),
    }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { preview: { rows: unknown[]; totalRows?: number } };
}

describe("POST /api/projects/:projectId/flows/run previewLimit integration", () => {
  it("defaults to 1000 rows when previewLimit is omitted", async () => {
    const body = await runWithLimit();
    expect(body.preview.rows).toHaveLength(DEFAULT_PREVIEW_ROWS);
    expect(body.preview.totalRows).toBe(ROW_COUNT);
  });

  it("previewLimit 0 returns all rows (no limit)", async () => {
    const body = await runWithLimit(0);
    expect(body.preview.rows).toHaveLength(ROW_COUNT);
    expect(body.preview.totalRows).toBe(ROW_COUNT);
  });

  it("explicit previewLimit caps the returned rows", async () => {
    const body = await runWithLimit(10);
    expect(body.preview.rows).toHaveLength(10);
    expect(body.preview.totalRows).toBe(ROW_COUNT);
  });
});
