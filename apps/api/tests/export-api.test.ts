import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server.js";

let app: FastifyInstance;
let base: string;
let projectPath: string;

beforeAll(async () => {
  app = await buildApp();
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  if (address === null || typeof address === "string") throw new Error("No ephemeral port");
  base = `http://127.0.0.1:${address.port}`;
  const projectRes = await fetch(`${base}/api/projects/draft/ensure`, { method: "POST" });
  const project = (await projectRes.json()) as { id: string };
  projectPath = `${base}/api/projects/${project.id}`;
});

afterAll(async () => {
  await app.close();
});

async function uploadCsv(csv: string): Promise<string> {
  const form = new FormData();
  form.append("file", new Blob([csv], { type: "text/csv" }), "data.csv");
  const res = await fetch(`${projectPath}/files`, { method: "POST", body: form });
  expect(res.status).toBe(201);
  return ((await res.json()) as { fileId: string }).fileId;
}

function simpleFlow(fileId: string) {
  return {
    version: 1,
    nodes: [
      { id: "s", type: "source", data: { fileId } },
      { id: "out", type: "output", data: {} },
    ],
    edges: [{ source: "s", target: "out" }],
  };
}

describe("POST /api/projects/:projectId/flows/export", () => {
  it("exports the full result as CSV (beyond preview limits)", async () => {
    const rows = Array.from({ length: 1500 }, (_, i) => `${i},grp${i % 3},${i}`).join("\n");
    const fileId = await uploadCsv(`id,grp,val\n${rows}\n`);

    const res = await fetch(`${projectPath}/flows/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ flow: simpleFlow(fileId), format: "csv" }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("polar-sextant-result.csv");
    const text = await res.text();
    const lines = text.trim().split("\n");
    expect(lines[0]).toBe("id,grp,val");
    expect(lines).toHaveLength(1501);
    expect(lines[1500]).toBe("1499,grp2,1499");
  });

  it("exports Parquet with PAR1 magic bytes", async () => {
    const fileId = await uploadCsv("a,b\n1,x\n2,y\n");
    const res = await fetch(`${projectPath}/flows/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ flow: simpleFlow(fileId), format: "parquet" }),
    });
    expect(res.status).toBe(200);
    const buf = Buffer.from(await res.arrayBuffer());
    expect(buf.subarray(0, 4).toString("ascii")).toBe("PAR1");
    expect(buf.subarray(-4).toString("ascii")).toBe("PAR1");
  });

  it("returns 400 with nodeId for an invalid flow", async () => {
    const fileId = await uploadCsv("a\n1\n");
    const res = await fetch(`${projectPath}/flows/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        flow: {
          version: 1,
          nodes: [
            { id: "s", type: "source", data: { fileId } },
            { id: "out", type: "output", data: {} },
          ],
          edges: [],
        },
        format: "csv",
      }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; nodeId?: string };
    expect(body.nodeId).toBe("out");
  });

  it("returns 400 for an unknown format", async () => {
    const res = await fetch(`${projectPath}/flows/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ flow: simpleFlow("whatever"), format: "xml" }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("Invalid export request");
  });
});
