import { pathToFileURL } from "node:url";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import multipart from "@fastify/multipart";
import {
  DbConnectionInputSchema,
  ExportRequestSchema,
  RunRequestSchema,
  SavedFlowInputSchema,
} from "@polar-sextant/flow";
import type { ExportFormat } from "@polar-sextant/flow";
import {
  connectionExists,
  createConnection,
  deleteConnection,
  executeSql,
  fetchRows,
  getConnection,
  initConnectionsDir,
  insertRows,
  listColumns,
  listConnections,
  listTables,
  rebuildConnections,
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
  getFileInfo,
  getFilePreview,
  getStoredFile,
  initUploadDir,
  listStoredFiles,
  rebuildRegistry,
  saveUpload,
} from "./files.js";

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

  app.post("/api/files", async (request, reply) => {
    let data;
    try {
      data = await request.file();
    } catch {
      return reply
        .code(400)
        .send({ error: "No file uploaded. Send a file as multipart field \"file\"." });
    }
    if (!data) {
      return reply.code(400).send({ error: "No file uploaded. Send a file as multipart field \"file\"." });
    }
    const buffer = await data.toBuffer();
    const uploaded = await saveUpload({ originalName: data.filename, buffer });
    return reply.code(201).send(uploaded);
  });

  const flowSources: FlowSources = {
    resolveFile: (fileId, nodeIdForError) => {
      const stored = getStoredFile(fileId);
      if (!stored) {
        throw new FlowError(400, `Unknown source file "${fileId}".`, nodeIdForError);
      }
      return { path: stored.path, format: stored.format };
    },
    fetchRows: (connectionId, query) => fetchRows(connectionId, query),
    insertRows: (connectionId, table, targets, rows) =>
      insertRows(connectionId, table, targets, rows),
    executeSql: (connectionId, sql) => executeSql(connectionId, sql),
    fileExists: (fileId) => getStoredFile(fileId) !== undefined,
    connectionExists: (id) => connectionExists(id),
    connectionKind: (id) => getConnection(id)?.kind ?? "postgres",
  };

  app.get("/api/files", async () => listStoredFiles());

  app.get<{ Params: { id: string } }>("/api/files/:id", async (request) => {
    return getFileInfo(request.params.id);
  });

  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
    "/api/files/:id/preview",
    async (request) => {
      return getFilePreview(request.params.id, request.query.limit);
    },
  );

  app.delete<{ Params: { id: string } }>("/api/files/:id", async (request, reply) => {
    await deleteStoredFile(request.params.id);
    return reply.code(204).send();
  });

  const parseConnectionInput = (body: unknown) => DbConnectionInputSchema.safeParse(body);

  app.get("/api/connections", async () => listConnections());

  app.post("/api/connections/test", async (request, reply) => {
    const parsed = parseConnectionInput(request.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue ? `${issue.path.join(".")}: ${issue.message}` : "Invalid request";
      return reply.code(400).send({ error: `Invalid connection — ${where}` });
    }
    await testConnection(parsed.data);
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>("/api/connections/:id/test", async (request) => {
    await testStoredConnection(request.params.id);
    return { ok: true };
  });

  app.get<{ Params: { id: string } }>("/api/connections/:id/tables", async (request) => {
    return { tables: await listTables(request.params.id) };
  });

  app.get<{ Params: { id: string; table: string } }>(
    "/api/connections/:id/tables/:table/columns",
    async (request) => {
      return { columns: await listColumns(request.params.id, request.params.table) };
    },
  );

  app.post("/api/connections", async (request, reply) => {
    const parsed = parseConnectionInput(request.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue ? `${issue.path.join(".")}: ${issue.message}` : "Invalid request";
      return reply.code(400).send({ error: `Invalid connection — ${where}` });
    }
    const created = await createConnection(parsed.data);
    return reply.code(201).send(created);
  });

  app.put<{ Params: { id: string } }>("/api/connections/:id", async (request, reply) => {
    const parsed = parseConnectionInput(request.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue ? `${issue.path.join(".")}: ${issue.message}` : "Invalid request";
      return reply.code(400).send({ error: `Invalid connection — ${where}` });
    }
    return updateConnection(request.params.id, parsed.data);
  });

  app.delete<{ Params: { id: string } }>("/api/connections/:id", async (request, reply) => {
    await deleteConnection(request.params.id);
    return reply.code(204).send();
  });

  app.post("/api/flows/run", async (request, reply) => {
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

    const { flow, previewLimit, nodeId } = parsed.data;
    const result = await runFlow(flow, flowSources, { previewLimit, nodeId });
    return reply.send(result);
  });

  const CONTENT_TYPES: Record<ExportFormat, string> = {
    csv: "text/csv",
    json: "application/json",
    ndjson: "application/x-ndjson",
    parquet: "application/vnd.apache.parquet",
  };

  app.post("/api/flows/export", async (request, reply) => {
    const parsed = ExportRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue ? `${issue.path.join(".")}: ${issue.message}` : "Invalid request";
      return reply.code(400).send({ error: `Invalid export request — ${where}` });
    }
    const { flow, format } = parsed.data;
    const df = await collectFlowFrame(flow, flowSources);
    const buffer = serializeFrame(df, format);
    return reply
      .header("Content-Type", CONTENT_TYPES[format])
      .header("Content-Disposition", `attachment; filename="polar-sextant-result.${format}"`)
      .send(buffer);
  });

  app.post("/api/flows", async (request, reply) => {
    const parsed = SavedFlowInputSchema.safeParse(request.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue ? `${issue.path.join(".")}: ${issue.message}` : "Invalid request";
      return reply.code(400).send({ error: `Invalid saved flow — ${where}` });
    }
    const saved = await saveFlowRecord(parsed.data);
    return reply.code(201).send(saved);
  });

  app.get("/api/flows", async () => listFlowRecords());

  app.get<{ Params: { id: string } }>("/api/flows/:id", async (request) => {
    return getFlowRecord(request.params.id);
  });

  app.put<{ Params: { id: string } }>("/api/flows/:id", async (request, reply) => {
    const parsed = SavedFlowInputSchema.safeParse(request.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue ? `${issue.path.join(".")}: ${issue.message}` : "Invalid request";
      return reply.code(400).send({ error: `Invalid saved flow — ${where}` });
    }
    return updateFlowRecord(request.params.id, parsed.data);
  });

  app.delete<{ Params: { id: string } }>("/api/flows/:id", async (request, reply) => {
    await deleteFlowRecord(request.params.id);
    return reply.code(204).send();
  });

  await initUploadDir();
  const restored = await rebuildRegistry();
  if (restored > 0) app.log.info(`Restored ${restored} uploaded file(s) from disk`);
  await initConnectionsDir();
  const restoredConnections = await rebuildConnections();
  if (restoredConnections > 0) {
    app.log.info(`Restored ${restoredConnections} database connection(s) from disk`);
  }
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
