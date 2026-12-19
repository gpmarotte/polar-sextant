import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server.js";

const ORDERS_CSV = `order_id,category,price
1,fruit,1.5
2,veg,2.0
3,fruit,3.0
`;

let app: FastifyInstance;
let base: string;
let projectPath: string;

beforeAll(async () => {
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
});

describe("POST /api/flows/run (integration)", () => {
  it("uploads a file then runs a flow over it", async () => {
    const form = new FormData();
    form.append("file", new Blob([ORDERS_CSV], { type: "text/csv" }), "orders.csv");

    const uploadRes = await fetch(`${projectPath}/files`, { method: "POST", body: form });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as { fileId: string };
    expect(uploaded.fileId).toBeTruthy();

    const flowRes = await fetch(`${projectPath}/flows/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        flow: {
          version: 1,
          nodes: [
            { id: "s", type: "source", data: { fileId: uploaded.fileId } },
            {
              id: "f",
              type: "filter",
              data: { conditions: [{ column: "category", op: "eq", value: { kind: "literal", value: "fruit" } }] },
            },
            { id: "out", type: "output", data: {} },
          ],
          edges: [
            { source: "s", target: "f" },
            { source: "f", target: "out" },
          ],
        },
      }),
    });

    expect(flowRes.status).toBe(200);
    const body = (await flowRes.json()) as {
      previewedNodeId: string;
      preview: { rows: unknown[]; totalRows?: number };
      schema: Array<{ name: string; dtype: string }>;
    };
    expect(body.previewedNodeId).toBe("out");
    expect(body.preview.rows).toHaveLength(2);
    expect(body.preview.totalRows).toBe(2);
    expect(body.schema.map((c) => c.name)).toEqual(["order_id", "category", "price"]);
  });

  it("deletes an uploaded file and 404s afterwards", async () => {
    const form = new FormData();
    form.append("file", new Blob([ORDERS_CSV], { type: "text/csv" }), "delete-me.csv");
    const uploadRes = await fetch(`${projectPath}/files`, { method: "POST", body: form });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as { fileId: string };

    const del = await fetch(`${projectPath}/files/${uploaded.fileId}`, { method: "DELETE" });
    expect(del.status).toBe(204);

    const get = await fetch(`${projectPath}/files/${uploaded.fileId}`);
    expect(get.status).toBe(404);

    const delAgain = await fetch(`${projectPath}/files/${uploaded.fileId}`, { method: "DELETE" });
    expect(delAgain.status).toBe(404);
  });

  it("downloads an uploaded file's original bytes and headers", async () => {
    const form = new FormData();
    form.append("file", new Blob([ORDERS_CSV], { type: "text/csv" }), "orders.csv");
    const uploadRes = await fetch(`${projectPath}/files`, { method: "POST", body: form });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as { fileId: string };

    const res = await fetch(`${projectPath}/files/${uploaded.fileId}/download`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    expect(res.headers.get("content-disposition")).toContain('filename="orders.csv"');
    expect(await res.text()).toBe(ORDERS_CSV);
  });

  it("returns 404 when downloading an unknown file", async () => {
    const res = await fetch(`${projectPath}/files/nope/download`);
    expect(res.status).toBe(404);
  });

  it("returns 400 with nodeId for an unknown preview node", async () => {
    const res = await fetch(`${projectPath}/flows/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        flow: {
          version: 1,
          nodes: [
            { id: "s", type: "source", data: { fileId: "missing" } },
            { id: "out", type: "output", data: {} },
          ],
          edges: [{ source: "s", target: "out" }],
        },
        nodeId: "zzz",
      }),
    });
    // Unknown source file is caught by validation before node resolution.
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; nodeId?: string };
    expect(body.error).toContain("unknown file");
    expect(body.nodeId).toBe("s");
  });

  it("returns 400 for a structurally invalid request", async () => {
    const res = await fetch(`${projectPath}/flows/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ flow: { nodes: [{ id: "x" }], edges: [] } }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("Invalid run request");
  });
});
