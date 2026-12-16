import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server.js";

let app: FastifyInstance;
let base: string;

beforeAll(async () => {
  app = await buildApp();
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  if (address === null || typeof address === "string") throw new Error("No ephemeral port");
  base = `http://127.0.0.1:${address.port}`;
});

beforeEach(async () => {
  const dir = await mkdtemp(join(tmpdir(), "polar-sextant-projects-"));
  vi.stubEnv("POLAR_SEXTANT_DATA_DIR", dir);
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await app.close();
});

async function jsonRequest(method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { res, body: await res.json().catch(() => null) };
}

async function createNamedProject(name: string): Promise<string> {
  const { res, body } = await jsonRequest("POST", "/api/projects", { name });
  expect(res.status).toBe(201);
  return (body as { id: string }).id;
}

async function uploadCsv(projectId: string): Promise<string> {
  const form = new FormData();
  form.append("file", new Blob(["a,b\n1,2\n"], { type: "text/csv" }), "orders.csv");
  const res = await fetch(`${base}/api/projects/${projectId}/files`, {
    method: "POST",
    body: form,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { fileId: string }).fileId;
}

const CONNECTION_INPUT = {
  kind: "postgres",
  name: "Analytics",
  host: "127.0.0.1",
  port: 5432,
  database: "analytics",
  user: "analyst",
  password: "secret",
  ssl: false,
};

describe("projects API", () => {
  it("creates an Untitled project that can be renamed", async () => {
    const created = await jsonRequest("POST", "/api/projects", {});
    expect(created.res.status).toBe(201);
    const project = created.body as { id: string; name: string };
    expect(project.name).toBe("Untitled project");
    expect(project).not.toHaveProperty("saved");

    const renamed = await jsonRequest("PUT", `/api/projects/${project.id}`, {
      name: "Analytics project",
    });
    expect(renamed.res.status).toBe(200);
    expect(renamed.body).toMatchObject({ id: project.id, name: "Analytics project" });
    expect(renamed.body).not.toHaveProperty("saved");

    const list = await jsonRequest("GET", "/api/projects");
    expect(list.body).toEqual([
      expect.objectContaining({ id: project.id, name: "Analytics project" }),
    ]);

    const deleted = await jsonRequest("DELETE", `/api/projects/${project.id}`);
    expect(deleted.res.status).toBe(204);
    expect((await jsonRequest("GET", `/api/projects/${project.id}`)).res.status).toBe(404);
  });

  it("keeps vaults and saved flows isolated per project", async () => {
    const projectA = await createNamedProject("Project A");
    const projectB = await createNamedProject("Project B");

    const fileId = await uploadCsv(projectA);
    const connRes = await jsonRequest(
      "POST",
      `/api/projects/${projectA}/connections`,
      CONNECTION_INPUT,
    );
    expect(connRes.res.status).toBe(201);
    const connectionId = (connRes.body as { id: string }).id;
    const flowRes = await jsonRequest("POST", `/api/projects/${projectA}/flows`, {
      name: "A flow",
      flow: { version: 1, nodes: [], edges: [] },
    });
    expect(flowRes.res.status).toBe(201);

    expect(await (await fetch(`${base}/api/projects/${projectA}/files`)).json()).toHaveLength(1);
    expect(await (await fetch(`${base}/api/projects/${projectB}/files`)).json()).toEqual([]);
    expect(
      await (await fetch(`${base}/api/projects/${projectA}/connections`)).json(),
    ).toHaveLength(1);
    expect(
      await (await fetch(`${base}/api/projects/${projectB}/connections`)).json(),
    ).toEqual([]);
    expect(await (await fetch(`${base}/api/projects/${projectA}/flows`)).json()).toHaveLength(1);
    expect(await (await fetch(`${base}/api/projects/${projectB}/flows`)).json()).toEqual([]);

    const crossFileRun = await jsonRequest("POST", `/api/projects/${projectB}/flows/run`, {
      flow: {
        version: 1,
        nodes: [
          { id: "s", type: "source", data: { fileId } },
          { id: "out", type: "output", data: {} },
        ],
        edges: [{ source: "s", target: "out" }],
      },
    });
    expect(crossFileRun.res.status).toBe(400);
    expect((crossFileRun.body as { error: string }).error).toContain("unknown file");

    const crossConnectionRun = await jsonRequest(
      "POST",
      `/api/projects/${projectB}/flows/run`,
      {
        flow: {
          version: 1,
          nodes: [
            {
              id: "db",
              type: "dbQuery",
              data: { connectionId, query: "SELECT 1" },
            },
            { id: "out", type: "output", data: {} },
          ],
          edges: [{ source: "db", target: "out" }],
        },
      },
    );
    expect(crossConnectionRun.res.status).toBe(400);
    expect((crossConnectionRun.body as { error: string }).error).toContain("unknown connection");

    await jsonRequest("DELETE", `/api/projects/${projectA}`);
    expect((await fetch(`${base}/api/projects/${projectA}/files`)).status).toBe(404);
    expect(
      await (await fetch(`${base}/api/projects/${projectB}/files`)).json(),
    ).toEqual([]);
  });
});
