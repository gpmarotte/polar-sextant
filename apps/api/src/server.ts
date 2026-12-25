import { pathToFileURL } from "node:url";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import multipart from "@fastify/multipart";
import {
  DbConnectionInputSchema,
  ExportRequestSchema,
  ProjectCreateInputSchema,
  ProjectUpdateInputSchema,
  RunRequestSchema,
  SavedFlowInputSchema,
} from "@polar-sextant/flow";
import type { ExportFormat, Flow } from "@polar-sextant/flow";
import {
  connectionExists,
  createConnection,
  deleteConnection,
  ensureProjectConnections,
  executeSql,
  fetchRows,
  forgetProjectConnections,
  getConnection,
  insertRows,
  listColumns,
  listConnections,
  listObjects,
  listTables,
  testConnection,
  testStoredConnection,
  updateConnection,
} from "./connections.js";
import { HttpError } from "./errors.js";
import { FlowError } from "./flow/errors.js";
import { collectFlowFrame, runFlow } from "./flow/engine.js";
import type { FlowSources } from "./flow/engine.js";
import { serializeFrame } from "./frames.js";
import {
  deleteFlowRecord,
  getFlowRecord,
  listFlowRecords,
  saveFlowRecord,
  updateFlowRecord,
} from "./flowStore.js";
import {
  deleteStoredFile,
  ensureProjectFiles,
  forgetProjectFiles,
  getFileInfo,
  getFilePreview,
  getStoredFile,
  listStoredFiles,
  readStoredFileDownload,
  saveUpload,
} from "./files.js";
import {
  createProjectRecord,
  deleteProjectRecord,
  getProjectRecord,
  listProjectRecords,
  saveProjectRecord,
} from "./projects.js";

export async function buildApp(): Promise<FastifyInstance> {
  const maxUploadMb = Number(process.env.MAX_UPLOAD_MB ?? 50);
  const app = Fastify({ logger: true });

  await app.register(multipart, {
    limits: {
      fileSize: maxUploadMb * 1024 * 1024,
      files: 1,
    },
  });

  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof FlowError) {
      return reply
        .code(err.status)
        .send({ error: err.message, ...(err.nodeId ? { nodeId: err.nodeId } : {}) });
    }
    if (err instanceof HttpError) {
      return reply.code(err.status).send({ error: err.message });
    }
    if ((err as { code?: string }).code === "FST_REQ_FILE_TOO_LARGE") {
      return reply.code(413).send({ error: `File exceeds the ${maxUploadMb} MB upload limit.` });
    }
    app.log.error(err);
    return reply.code(500).send({ error: err instanceof Error ? err.message : "Internal error" });
  });

  app.get("/health", async () => ({ ok: true }));
  // Same handler under /api so the web app can reach it through the Vite proxy.
  app.get("/api/health", async () => ({ ok: true }));

  // --- Projects ---------------------------------------------------------------

  app.get("/api/projects", async () => listProjectRecords());

  app.post("/api/projects", async (request, reply) => {
    const parsed = ProjectCreateInputSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue ? `${issue.path.join(".")}: ${issue.message}` : "Invalid request";
      return reply.code(400).send({ error: `Invalid project — ${where}` });
    }
    const created = await createProjectRecord(parsed.data);
    return reply.code(201).send(created);
  });

  app.get<{ Params: { projectId: string } }>(
    "/api/projects/:projectId",
    async (request) => getProjectRecord(request.params.projectId),
  );

  app.put<{ Params: { projectId: string } }>(
    "/api/projects/:projectId",
    async (request, reply) => {
      const parsed = ProjectUpdateInputSchema.safeParse(request.body);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const where = issue ? `${issue.path.join(".")}: ${issue.message}` : "Invalid request";
        return reply.code(400).send({ error: `Invalid project — ${where}` });
      }
      return saveProjectRecord(request.params.projectId, parsed.data);
    },
  );

  app.delete<{ Params: { projectId: string } }>(
    "/api/projects/:projectId",
    async (request, reply) => {
      const { projectId } = request.params;
      await deleteProjectRecord(projectId);
      forgetProjectFiles(projectId);
      forgetProjectConnections(projectId);
      return reply.code(204).send();
    },
  );

  async function flowSourcesFor(projectId: string): Promise<FlowSources> {
    await ensureProjectFiles(projectId);
    await ensureProjectConnections(projectId);
    // Snapshot the project's saved flows so `runFlow` nodes resolve their
    // callees synchronously during validation; skip records that vanished or
    // are unreadable (they surface as unknown-flow validation errors).
    const savedFlows = new Map<string, Flow>();
    try {
      const summaries = await listFlowRecords(projectId);
      await Promise.all(
        summaries.map(async (summary) => {
          try {
            const record = await getFlowRecord(projectId, summary.id);
            savedFlows.set(summary.id, record.flow);
          } catch {
            // Missing/corrupt record — leave it unresolved.
          }
        }),
      );
    } catch {
      // Flow store unavailable — run without subflow definitions.
    }
    return {
      resolveFile: (fileId, nodeIdForError) => {
        const stored = getStoredFile(projectId, fileId);
        if (!stored) {
          throw new FlowError(400, `Unknown source file "${fileId}".`, nodeIdForError);
        }
        return { path: stored.path, format: stored.format };
      },
      fetchRows: (connectionId, query) => fetchRows(projectId, connectionId, query),
      insertRows: (connectionId, table, targets, rows) =>
        insertRows(projectId, connectionId, table, targets, rows),
      executeSql: (connectionId, sql) => executeSql(projectId, connectionId, sql),
      writeFile: async (fileName, _format, buffer) => {
        const uploaded = await saveUpload(projectId, {
          originalName: fileName,
          buffer,
        });
        return { fileId: uploaded.fileId, fileName: uploaded.fileName };
      },
      fileExists: (fileId) => getStoredFile(projectId, fileId) !== undefined,
      connectionExists: (id) => connectionExists(projectId, id),
      connectionKind: (id) => getConnection(projectId, id)?.kind ?? "postgres",
      getFlow: (flowId) => savedFlows.get(flowId),
    };
  }

  // --- Project-scoped files vault --------------------------------------------

  app.get<{ Params: { projectId: string } }>(
    "/api/projects/:projectId/files",
    async (request) => {
      await getProjectRecord(request.params.projectId);
      return listStoredFiles(request.params.projectId);
    },
  );

  app.post<{ Params: { projectId: string } }>(
    "/api/projects/:projectId/files",
    async (request, reply) => {
      const { projectId } = request.params;
      await getProjectRecord(projectId);
      let data;
      try {
        data = await request.file();
      } catch {
        return reply
          .code(400)
          .send({ error: "No file uploaded. Send a file as multipart field \"file\"." });
      }
      if (!data) {
        return reply
          .code(400)
          .send({ error: "No file uploaded. Send a file as multipart field \"file\"." });
      }
      const buffer = await data.toBuffer();
      const uploaded = await saveUpload(projectId, {
        originalName: data.filename,
        buffer,
      });
      return reply.code(201).send(uploaded);
    },
  );

  app.get<{ Params: { projectId: string; id: string } }>(
    "/api/projects/:projectId/files/:id",
    async (request) => {
      await getProjectRecord(request.params.projectId);
      return getFileInfo(request.params.projectId, request.params.id);
    },
  );

  app.get<{
    Params: { projectId: string; id: string };
    Querystring: { limit?: string };
  }>("/api/projects/:projectId/files/:id/preview", async (request) => {
    await getProjectRecord(request.params.projectId);
    return getFilePreview(
      request.params.projectId,
      request.params.id,
      request.query.limit,
    );
  });

  const FILE_CONTENT_TYPES: Record<string, string> = {
    csv: "text/csv",
    json: "application/json",
    ndjson: "application/x-ndjson",
    parquet: "application/vnd.apache.parquet",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  };

  app.get<{ Params: { projectId: string; id: string } }>(
    "/api/projects/:projectId/files/:id/download",
    async (request, reply) => {
      await getProjectRecord(request.params.projectId);
      const { fileName, format, buffer } = await readStoredFileDownload(
        request.params.projectId,
        request.params.id,
      );
      const fallback =
        fileName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") ||
        `file.${format}`;
      const disposition = `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
      return reply
        .header("Content-Type", FILE_CONTENT_TYPES[format] ?? "application/octet-stream")
        .header("Content-Disposition", disposition)
        .send(buffer);
    },
  );

  app.delete<{ Params: { projectId: string; id: string } }>(
    "/api/projects/:projectId/files/:id",
    async (request, reply) => {
      await getProjectRecord(request.params.projectId);
      await deleteStoredFile(request.params.projectId, request.params.id);
      return reply.code(204).send();
    },
  );

  // --- Project-scoped connections vault --------------------------------------

  const parseConnectionInput = (body: unknown) => DbConnectionInputSchema.safeParse(body);

  app.get<{ Params: { projectId: string } }>(
    "/api/projects/:projectId/connections",
    async (request) => {
      await getProjectRecord(request.params.projectId);
      return listConnections(request.params.projectId);
    },
  );

  app.post<{ Params: { projectId: string } }>(
    "/api/projects/:projectId/connections/test",
    async (request, reply) => {
      await getProjectRecord(request.params.projectId);
      const parsed = parseConnectionInput(request.body);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const where = issue ? `${issue.path.join(".")}: ${issue.message}` : "Invalid request";
        return reply.code(400).send({ error: `Invalid connection — ${where}` });
      }
      await testConnection(parsed.data);
      return { ok: true };
    },
  );

  app.post<{ Params: { projectId: string; id: string } }>(
    "/api/projects/:projectId/connections/:id/test",
    async (request) => {
      await getProjectRecord(request.params.projectId);
      await testStoredConnection(request.params.projectId, request.params.id);
      return { ok: true };
    },
  );

  app.get<{ Params: { projectId: string; id: string } }>(
    "/api/projects/:projectId/connections/:id/tables",
    async (request) => {
      await getProjectRecord(request.params.projectId);
      return {
        tables: await listTables(request.params.projectId, request.params.id),
      };
    },
  );

  app.get<{ Params: { projectId: string; id: string } }>(
    "/api/projects/:projectId/connections/:id/objects",
    async (request) => {
      await getProjectRecord(request.params.projectId);
      return {
        objects: await listObjects(request.params.projectId, request.params.id),
      };
    },
  );

  app.get<{ Params: { projectId: string; id: string; table: string } }>(
    "/api/projects/:projectId/connections/:id/tables/:table/columns",
    async (request) => {
      await getProjectRecord(request.params.projectId);
      return {
        columns: await listColumns(
          request.params.projectId,
          request.params.id,
          request.params.table,
        ),
      };
    },
  );

  app.post<{ Params: { projectId: string } }>(
    "/api/projects/:projectId/connections",
    async (request, reply) => {
      const { projectId } = request.params;
      await getProjectRecord(projectId);
      const parsed = parseConnectionInput(request.body);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const where = issue ? `${issue.path.join(".")}: ${issue.message}` : "Invalid request";
        return reply.code(400).send({ error: `Invalid connection — ${where}` });
      }
      const created = await createConnection(projectId, parsed.data);
      return reply.code(201).send(created);
    },
  );

  app.put<{ Params: { projectId: string; id: string } }>(
    "/api/projects/:projectId/connections/:id",
    async (request, reply) => {
      const { projectId, id } = request.params;
      await getProjectRecord(projectId);
      const parsed = parseConnectionInput(request.body);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const where = issue ? `${issue.path.join(".")}: ${issue.message}` : "Invalid request";
        return reply.code(400).send({ error: `Invalid connection — ${where}` });
      }
      return updateConnection(projectId, id, parsed.data);
    },
  );

  app.delete<{ Params: { projectId: string; id: string } }>(
    "/api/projects/:projectId/connections/:id",
    async (request, reply) => {
      await getProjectRecord(request.params.projectId);
      await deleteConnection(request.params.projectId, request.params.id);
      return reply.code(204).send();
    },
  );

  // --- Project-scoped flow execution / export --------------------------------

  app.post<{ Params: { projectId: string } }>(
    "/api/projects/:projectId/flows/run",
    async (request, reply) => {
      const { projectId } = request.params;
      await getProjectRecord(projectId);
      const parsed = RunRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path ?? [];
        const nodeIndex = path[0] === "flow" && path[1] === "nodes" ? Number(path[2]) : NaN;
        const rawNodes = (
          request.body as { flow?: { nodes?: Array<{ id?: unknown }> } } | undefined
        )?.flow?.nodes;
        const rawNodeId = Number.isFinite(nodeIndex) ? rawNodes?.[nodeIndex]?.id : undefined;
        const nodeId = typeof rawNodeId === "string" ? rawNodeId : undefined;
        const where = issue ? `${issue.path.join(".")}: ${issue.message}` : "Invalid request";
        return reply.code(400).send({
          error: `Invalid run request — ${where}`,
          ...(nodeId ? { nodeId } : {}),
        });
      }

      const { flow, previewLimit, nodeId, parameters } = parsed.data;
      const result = await runFlow(flow, await flowSourcesFor(projectId), {
        previewLimit,
        nodeId,
        parameters,
      });
      return reply.send(result);
    },
  );

  const CONTENT_TYPES: Record<ExportFormat, string> = {
    csv: "text/csv",
    json: "application/json",
    ndjson: "application/x-ndjson",
    parquet: "application/vnd.apache.parquet",
  };

  app.post<{ Params: { projectId: string } }>(
    "/api/projects/:projectId/flows/export",
    async (request, reply) => {
      const { projectId } = request.params;
      await getProjectRecord(projectId);
      const parsed = ExportRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const where = issue ? `${issue.path.join(".")}: ${issue.message}` : "Invalid request";
        return reply.code(400).send({ error: `Invalid export request — ${where}` });
      }
      const { flow, format, parameters } = parsed.data;
      const df = await collectFlowFrame(flow, await flowSourcesFor(projectId), { parameters });
      const buffer = serializeFrame(df, format);
      return reply
        .header("Content-Type", CONTENT_TYPES[format])
        .header("Content-Disposition", `attachment; filename="polar-sextant-result.${format}"`)
        .send(buffer);
    },
  );

  // --- Project-scoped saved flows --------------------------------------------

  app.post<{ Params: { projectId: string } }>(
    "/api/projects/:projectId/flows",
    async (request, reply) => {
      const { projectId } = request.params;
      await getProjectRecord(projectId);
      const parsed = SavedFlowInputSchema.safeParse(request.body);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const where = issue ? `${issue.path.join(".")}: ${issue.message}` : "Invalid request";
        return reply.code(400).send({ error: `Invalid saved flow — ${where}` });
      }
      const saved = await saveFlowRecord(projectId, parsed.data);
      return reply.code(201).send(saved);
    },
  );

  app.get<{ Params: { projectId: string } }>(
    "/api/projects/:projectId/flows",
    async (request) => {
      await getProjectRecord(request.params.projectId);
      return listFlowRecords(request.params.projectId);
    },
  );

  app.get<{ Params: { projectId: string; id: string } }>(
    "/api/projects/:projectId/flows/:id",
    async (request) => {
      await getProjectRecord(request.params.projectId);
      return getFlowRecord(request.params.projectId, request.params.id);
    },
  );

  app.put<{ Params: { projectId: string; id: string } }>(
    "/api/projects/:projectId/flows/:id",
    async (request, reply) => {
      const { projectId, id } = request.params;
      await getProjectRecord(projectId);
      const parsed = SavedFlowInputSchema.safeParse(request.body);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const where = issue ? `${issue.path.join(".")}: ${issue.message}` : "Invalid request";
        return reply.code(400).send({ error: `Invalid saved flow — ${where}` });
      }
      return updateFlowRecord(projectId, id, parsed.data);
    },
  );

  app.delete<{ Params: { projectId: string; id: string } }>(
    "/api/projects/:projectId/flows/:id",
    async (request, reply) => {
      await getProjectRecord(request.params.projectId);
      await deleteFlowRecord(request.params.projectId, request.params.id);
      return reply.code(204).send();
    },
  );

  return app;
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const port = Number(process.env.PORT ?? 3001);
  const host = process.env.HOST ?? "127.0.0.1";
  const app = await buildApp();
  await app.listen({ port, host });
}
