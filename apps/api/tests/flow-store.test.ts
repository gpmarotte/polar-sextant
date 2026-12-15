import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server.js";

const FLOW = {
  version: 1,
  nodes: [
    { id: "s", type: "source", data: { fileId: "file-1" } },
    { id: "out", type: "output", data: {} },
  ],
  edges: [{ source: "s", target: "out" }],
};

let app: FastifyInstance;
let base: string;
let projectPath: string;

beforeAll(async () => {
  app = await buildApp();
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  if (address === null || typeof address === "string") throw new Error("No ephemeral port");
  base = `http://127.0.0.1:${address.port}`;
});

beforeEach(async () => {
  const dir = await mkdtemp(join(tmpdir(), "polar-sextant-flows-"));
  vi.stubEnv("POLAR_SEXTANT_DATA_DIR", dir);
  const projectRes = await request("POST", "/api/projects/draft/ensure");
  const project = (await projectRes.json()) as { id: string };
  projectPath = `${base}/api/projects/${project.id}`;
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await app.close();
});

async function request(method: string, path: string, body?: unknown) {
  return fetch(`${base}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
}

describe("saved flows API", () => {
  it("creates, lists, reads, updates and deletes a flow", async () => {
    const created = await fetch(`${projectPath}/flows`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "My flow",
        flow: FLOW,
        positions: { s: { x: 10, y: 20 }, out: { x: 300, y: 20 } },
      }),
    });
    expect(created.status).toBe(201);
    const saved = (await created.json()) as {
      id: string;
      name: string;
      updatedAt: string;
      flow: unknown;
      positions: Record<string, { x: number; y: number }>;
    };
    expect(saved.id).toBeTruthy();
    expect(saved.positions).toEqual({ s: { x: 10, y: 20 }, out: { x: 300, y: 20 } });

    const list = (await (await fetch(`${projectPath}/flows`)).json()) as Array<{
      id: string;
      name: string;
    }>;
    expect(list).toEqual([expect.objectContaining({ id: saved.id, name: "My flow" })]);

    const fetched = (await (await fetch(`${projectPath}/flows/${saved.id}`)).json()) as {
      flow: { nodes: Array<{ id: string }> };
    };
    expect(fetched.flow.nodes.map((n) => n.id)).toEqual(["s", "out"]);

    const updated = await fetch(`${projectPath}/flows/${saved.id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Renamed", flow: FLOW }),
    });
    expect(updated.status).toBe(200);
    expect(((await updated.json()) as { name: string }).name).toBe("Renamed");

    const deleted = await fetch(`${projectPath}/flows/${saved.id}`, { method: "DELETE" });
    expect(deleted.status).toBe(204);

    const missing = await fetch(`${projectPath}/flows/${saved.id}`);
    expect(missing.status).toBe(404);
  });

  it("returns 404 updating an unknown flow", async () => {
    const res = await fetch(`${projectPath}/flows/nope-unknown`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "X", flow: FLOW }),
    });
    expect(res.status).toBe(404);
  });

  it("returns 400 for a structurally invalid flow body", async () => {
    const res = await fetch(`${projectPath}/flows`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Bad",
        flow: { nodes: [{ id: 42 }], edges: [] },
      }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("Invalid saved flow");
  });
});
