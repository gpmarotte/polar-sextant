import pl from "nodejs-polars";
import type {
  AggFn,
  CastDtype,
  ColumnSchema,
  DbKind,
  DerivedColumn,
  Expression,
  FileFormat,
  FilterCondition,
  FlowParameter,
  InsertColumn,
  Operand,
  RunResponse,
} from "@polar-sextant/flow";
import {
  PORTS,
  isLogicKind,
  renderSqlTemplate,
  resolveFilterValue,
} from "@polar-sextant/flow";
import type { LogicNodeKind } from "@polar-sextant/flow";
import {
  clampPreviewLimit,
  frameFromRows,
  frameSchema,
  previewFromRecords,
  readExcelFrame,
  readFrame,
} from "../frames.js";
import type { DbFieldInfo, Frame } from "../frames.js";
import { FlowError } from "./errors.js";
import { validateFlow } from "./validate.js";
import type { ValidatedFlow } from "./validate.js";

export interface ResolvedFile {
  path: string;
  format: FileFormat;
}

/**
 * Injectable vault resolution (upload registry + connection vault in prod,
 * temp files/stubs in tests). Also satisfies validateFlow's SourceChecks.
 */
export interface FlowSources {
  resolveFile(fileId: string, nodeId: string): ResolvedFile;
  fetchRows(
    connectionId: string,
    query: string,
  ): Promise<{ rows: Record<string, unknown>[]; fields: DbFieldInfo[] }>;
  /** Append rows (keyed by target column) to a table on a vault connection. */
  insertRows(
    connectionId: string,
    table: string,
    targets: string[],
    rows: Record<string, unknown>[],
  ): Promise<{ inserted: number }>;
  /** Run an arbitrary SQL command on a vault connection. */
  executeSql(connectionId: string, sql: string): Promise<{ rowsAffected?: number }>;
  fileExists(fileId: string): boolean;
  connectionExists(connectionId: string): boolean;
  /** Dialect of a vault connection, for `{{param}}` SQL rendering (default postgres). */
  connectionKind?(connectionId: string): DbKind;
}

/**
 * A built sink node's deferred side effect (executed only on a full run,
 * in topological order across both kinds).
 */
type PendingSideEffect =
  | {
      kind: "insert";
      nodeId: string;
      connectionId: string;
      table: string;
      columns?: Array<{ source: string; target: string }>;
      /** `${nodeId}#${portId}` key of the input frame in the built frames map. */
      frameKey: string;
      /** Resolved after the build loop (post inactive-signal suppression). */
      frame?: LazyFrame;
    }
  | { kind: "executeSql"; nodeId: string; connectionId: string; sql: string };

export interface ExecuteOptions {
  previewLimit?: number;
  /** Preview this node instead of the output (on-demand inspect). */
  nodeId?: string;
}

type LazyFrame = ReturnType<Frame["lazy"]>;
type Expr = ReturnType<typeof pl.col>;

function detail(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.split("\n")[0].slice(0, 400);
}

function conditionExpr(
  condition: FilterCondition,
  params: ReadonlyMap<string, FlowParameter>,
): Expr {
  const column = pl.col(condition.column);
  // Param refs resolve to their flow default (validated upstream);
  // legacy bare literals pass through resolveFilterValue unchanged.
  const value = resolveFilterValue(condition.value, params) as
    | string
    | number
    | boolean;
  switch (condition.op) {
    case "eq":
      return column.eq(pl.lit(value));
    case "neq":
      return column.neq(pl.lit(value));
    // String ops are literal (never regex): contains passes literal=true.
    case "contains":
      return column.str.contains(String(value), true);
    case "notContains":
      return column.str.contains(String(value), true).not();
    case "startsWith":
      return column.str.startsWith(String(value));
    case "endsWith":
      return column.str.endsWith(String(value));
    case "gt":
      return column.gt(pl.lit(value));
    case "gte":
      return column.gtEq(pl.lit(value));
    case "lt":
      return column.lt(pl.lit(value));
    case "lte":
      return column.ltEq(pl.lit(value));
    case "in":
      return column.isIn(
        resolveFilterValue(condition.value, params) as unknown[],
      );
    case "isNull":
      return column.isNull();
    case "notNull":
      return column.isNotNull();
  }
}

const CAST_DTYPES: Record<CastDtype, unknown> = {
  Int64: pl.Int64,
  UInt64: pl.UInt64,
  Float64: pl.Float64,
  String: pl.String,
  Bool: pl.Bool,
  Date: pl.Date,
};

function operandExpr(operand: Operand): Expr {
  return operand.kind === "column"
    ? pl.col(operand.column)
    : pl.lit(operand.value as string | number | boolean);
}

function derivedExpr(derived: DerivedColumn): Expr {
  const expr: Expression = derived.expr;
  let result: Expr;
  switch (expr.kind) {
    case "column":
      result = pl.col(expr.column);
      break;
    case "literal":
      result = pl.lit(expr.value as string | number | boolean);
      break;
    case "cast":
      result = pl.col(expr.column).cast(CAST_DTYPES[expr.dtype] as never);
      break;
    case "binary": {
      const left = operandExpr(expr.left);
      const right = operandExpr(expr.right);
      switch (expr.op) {
        case "add":
          result = left.add(right);
          break;
        case "sub":
          result = left.sub(right);
          break;
        case "mul":
          result = left.mul(right);
          break;
        case "div":
          result = left.div(right);
          break;
      }
      break;
    }
  }
  return result.alias(derived.alias);
}

function aggregationExpr(agg: { column?: string; fn: AggFn; alias: string }): Expr {
  if (agg.fn === "count") {
    const expr = agg.column ? pl.col(agg.column).count() : pl.len();
    return expr.alias(agg.alias);
  }
  const column = pl.col(agg.column!);
  switch (agg.fn) {
    case "sum":
      return column.sum().alias(agg.alias);
    case "mean":
      return column.mean().alias(agg.alias);
    case "min":
      return column.min().alias(agg.alias);
    case "max":
      return column.max().alias(agg.alias);
    case "first":
      return column.first().alias(agg.alias);
    case "last":
      return column.last().alias(agg.alias);
  }
}

interface BuiltFrames {
  /** Frames keyed by `${nodeId}#${outputPortId}` (table ports only). */
  frames: Map<string, LazyFrame>;
  nodeSchemas: Record<string, ColumnSchema[]>;
  /** Boolean dependency signal emitted by each built node, keyed by node id. */
  signals: Record<string, boolean>;
  /** Deferred sink side effects, in topological order (never run during build). */
  pendingSideEffects: PendingSideEffect[];
}

/** Fold a logic node's incoming dependency signals. */
function logicSignal(kind: LogicNodeKind, inputs: boolean[]): boolean {
  switch (kind) {
    case "and":
      return inputs.every(Boolean);
    case "or":
      return inputs.some(Boolean);
    case "xor":
      return inputs.reduce((acc, v) => acc !== v, false);
    case "not":
      return !inputs[0];
  }
}

function predicateOf(
  conditions: FilterCondition[],
  params: ReadonlyMap<string, FlowParameter>,
): Expr {
  return conditions
    .map((c) => conditionExpr(c, params))
    .reduce((acc, e) => acc.and(e));
}

/**
 * Build (and eagerly validate) lazy frames for the given target node's
 * ancestors. Each produced output frame is validated with a
 * `limit(0).collect()` as it is built: nodejs-polars has no
 * `collectSchema()`, so this is also how per-node schemas (with dtypes)
 * are obtained — and it attributes plan errors (unknown column, type
 * mismatch…) to the node that caused them.
 *
 * Void (dependency) edges carry a boolean signal instead of a frame: a
 * normal node's signal is `true` iff it built successfully and every
 * incoming dependency signal was active; logic nodes fold their inputs.
 * A failure in a node the target needs only through void edges (a
 * "void-only branch") yields signal `false` rather than aborting the
 * run; failures on the data path still throw, attributed to the node.
 * A normal node with an inactive incoming signal still builds (and
 * validates) its frame but emits `false`. In full-run mode (flow runs
 * and exports) such a node contributes no rows downstream: its frames
 * are replaced with `limit(0)` versions (schemas intact). Per-node
 * previews always see the frame the node would produce, inactive or not.
 *
 * Sink nodes (`insert`, `executeSql`) produce no frame: builds only
 * validate (insert) / queue a pending side effect, which
 * `executeValidatedFlow` runs in topological order after a successful
 * preview collect — full runs only, never previews/exports.
 */
async function buildFrames(
  validated: ValidatedFlow,
  sources: FlowSources,
  targetNodeId: string,
  runMode: boolean,
): Promise<BuiltFrames> {
  const { nodeById, incoming, topoOrder, parameters } = validated;

  const ancestors = new Set<string>([targetNodeId]);
  const stack = [targetNodeId];
  while (stack.length > 0) {
    const id = stack.pop()!;
    for (const edge of incoming.get(id)!) {
      if (!ancestors.has(edge.source)) {
        ancestors.add(edge.source);
        stack.push(edge.source);
      }
    }
  }

  // Nodes whose frames the target actually needs: reachable from the
  // target through data edges only (target included). Any other ancestor
  // contributes only a dependency signal.
  const dataAncestors = new Set<string>([targetNodeId]);
  const dataStack = [targetNodeId];
  while (dataStack.length > 0) {
    const id = dataStack.pop()!;
    const owner = nodeById.get(id)!;
    for (const edge of incoming.get(id)!) {
      const port = PORTS[owner.type].inputs.find(
        (p) => p.id === (edge.targetHandle ?? "main"),
      );
      if (port?.type === "void") continue;
      if (!dataAncestors.has(edge.source)) {
        dataAncestors.add(edge.source);
        dataStack.push(edge.source);
      }
    }
  }

  const frames = new Map<string, LazyFrame>();
  const nodeSchemas: Record<string, ColumnSchema[]> = {};
  const signals: Record<string, boolean> = {};
  const pendingSideEffects: PendingSideEffect[] = [];
  const voidSignalIn = (nodeId: string): boolean[] =>
    incoming
      .get(nodeId)!
      .filter((e) => e.targetHandle === "voidIn")
      .map((e) => signals[e.source] ?? false);
  const frameOfPort = (nodeId: string, portId: string): LazyFrame =>
    frames.get(`${nodeId}#${portId}`)!;
  const dialectFor = (connectionId: string): DbKind =>
    sources.connectionKind?.(connectionId) ?? "postgres";

  for (const nodeId of topoOrder) {
    if (!ancestors.has(nodeId)) continue;
    const node = nodeById.get(nodeId)!;
    const edges = incoming.get(nodeId)!;
    const mainEdge = edges.find((e) => (e.targetHandle ?? "main") === "main");
    const rightEdge = edges.find((e) => e.targetHandle === "right");
    const mainInput = (): LazyFrame => frameOfPort(mainEdge!.source, mainEdge!.sourceHandle ?? "out");
    const rightInput = (): LazyFrame => frameOfPort(rightEdge!.source, rightEdge!.sourceHandle ?? "out");

    if (isLogicKind(node.type)) {
      signals[nodeId] = logicSignal(node.type, voidSignalIn(nodeId));
      continue;
    }

    try {
      const produced: Array<[string, LazyFrame]> = [];
      switch (node.type) {
        case "source": {
          const resolved = sources.resolveFile(node.data.fileId, node.id);
          const df = await readFrame(resolved.path, resolved.format);
          produced.push(["out", df.lazy()]);
          break;
        }
        case "excelSource": {
          const resolved = sources.resolveFile(node.data.fileId, node.id);
          const df = await readExcelFrame(resolved.path, node.data);
          produced.push(["out", df.lazy()]);
          break;
        }
        case "dbQuery": {
          const { rows, fields } = await sources.fetchRows(
            node.data.connectionId,
            renderSqlTemplate(node.data.query, parameters, dialectFor(node.data.connectionId)),
          );
          produced.push(["out", frameFromRows(rows, fields).lazy()]);
          break;
        }
        case "filter":
          produced.push([
            "out",
            mainInput().filter(predicateOf(node.data.conditions, parameters)),
          ]);
          break;
        case "split": {
          const predicate = predicateOf(node.data.conditions, parameters);
          produced.push(["matching", mainInput().filter(predicate)]);
          produced.push(["rest", mainInput().filter(predicate.not())]);
          break;
        }
        case "select":
          produced.push([
            "out",
            mainInput().select(
              node.data.columns.map((c) =>
                c.alias ? pl.col(c.name).alias(c.alias) : pl.col(c.name),
              ),
            ),
          ]);
          break;
        case "withColumn":
          produced.push([
            "out",
            mainInput().withColumns(...node.data.columns.map(derivedExpr)),
          ]);
          break;
        case "sort":
          produced.push([
            "out",
            mainInput().sort({
              by: node.data.by.map((k) => k.column),
              descending: node.data.by.map((k) => k.descending),
            }),
          ]);
          break;
        case "groupBy":
          produced.push([
            "out",
            mainInput()
              .groupBy(node.data.keys)
              .agg(...node.data.aggregations.map(aggregationExpr)),
          ]);
          break;
        case "pivot": {
          // nodejs-polars 0.26.2 has no lazy pivot — collect, pivot eagerly
          // (mirrors `union`), then hand the result back as a lazy frame.
          const collected = await mainInput().collect();
          const pivoted = collected.pivot(node.data.values, {
            index: node.data.index,
            on: node.data.on,
            aggregateFunc: node.data.aggregateFn,
            maintainOrder: node.data.maintainOrder,
            sortColumns: node.data.sortColumns,
            separator: "_",
          });
          produced.push(["out", pivoted.lazy()]);
          break;
        }
        case "unpivot": {
          // Empty `values` means every column not in `index` (Polars
          // default) — resolve against the input schema, which a lazy
          // plan cannot enumerate without collecting.
          let valueVars = node.data.values;
          if (valueVars.length === 0) {
            const schemaDf = await mainInput().limit(0).collect();
            const allNames = frameSchema(schemaDf).map((c) => c.name);
            valueVars = allNames.filter((name) => !node.data.index.includes(name));
          }
          produced.push([
            "out",
            mainInput().unpivot(node.data.index, valueVars, {
              variableName: node.data.variableName,
              valueName: node.data.valueName,
            }),
          ]);
          break;
        }
        case "join":
          // nodejs-polars' `on` join overload lacks "right"; a right join is
          // a left join with the frames swapped (column order follows the
          // right frame in that case).
          produced.push([
            "out",
            node.data.how === "right"
              ? rightInput().join(mainInput(), { on: node.data.on, how: "left" })
              : mainInput().join(rightInput(), { on: node.data.on, how: node.data.how }),
          ]);
          break;
        case "union": {
          const combined = pl.concat([await mainInput().collect(), await rightInput().collect()]);
          produced.push(["out", combined.lazy()]);
          break;
        }
        case "limit":
          produced.push(["out", mainInput().limit(node.data.n)]);
          break;
        case "insert": {
          // Terminal sink: produce no frame. Validate the input schema and
          // defer the write — buildFrames also serves per-node previews and
          // exports, which must never write. The frame is resolved from the
          // frames map after the loop so inactive-signal `limit(0)`
          // suppression of the upstream frame is honored.
          const inputSchemaDf = await mainInput().limit(0).collect();
          const inputSchema = frameSchema(inputSchemaDf);
          // The insert's recorded schema is the target table shape its
          // preview shows (mapped columns renamed, in mapping order). A
          // mapped source missing from the input is omitted here; the
          // preview collect / write phase reports it as 422 for this node.
          nodeSchemas[node.id] = node.data.columns
            ? node.data.columns.flatMap((c) => {
                const found = inputSchema.find((col) => col.name === c.source);
                return found ? [{ ...found, name: c.target }] : [];
              })
            : inputSchema;
          pendingSideEffects.push({
            kind: "insert",
            nodeId: node.id,
            connectionId: node.data.connectionId,
            table: node.data.table,
            columns: node.data.columns,
            frameKey: `${mainEdge!.source}#${mainEdge!.sourceHandle ?? "out"}`,
          });
          break;
        }
        case "executeSql": {
          // Void-only command node: no frame to validate — just queue the
          // command for the full-run execution phase (never during build,
          // so previews/exports cannot run it).
          pendingSideEffects.push({
            kind: "executeSql",
            nodeId: node.id,
            connectionId: node.data.connectionId,
            sql: renderSqlTemplate(
              node.data.sql,
              parameters,
              dialectFor(node.data.connectionId),
            ),
          });
          break;
        }
        case "output":
          break;
      }

      // Validate each produced frame eagerly; capture the primary schema.
      let primarySchema: ColumnSchema[] | undefined;
      for (const [portId, lf] of produced) {
        const schemaDf = await lf.limit(0).collect();
        if (!primarySchema) primarySchema = frameSchema(schemaDf);
        frames.set(`${nodeId}#${portId}`, lf);
      }
      if (primarySchema) nodeSchemas[nodeId] = primarySchema;
      const depSignals = voidSignalIn(nodeId);
      signals[nodeId] = depSignals.every(Boolean);
      if (runMode && depSignals.some((s) => !s)) {
        for (const [portId, lf] of produced) {
          frames.set(`${nodeId}#${portId}`, lf.limit(0));
        }
      }
    } catch (err) {
      // Drop any frames produced before the failure so descendants cannot
      // consume a half-built node's output.
      for (const key of [...frames.keys()]) {
        if (key.startsWith(`${nodeId}#`)) frames.delete(key);
      }
      if (dataAncestors.has(nodeId)) {
        if (err instanceof FlowError) throw err;
        throw new FlowError(422, `Node "${nodeId}" (${node.type}) failed: ${detail(err)}`, nodeId);
      }
      signals[nodeId] = false;
    }
  }

  for (const pending of pendingSideEffects) {
    if (pending.kind === "insert") pending.frame = frames.get(pending.frameKey);
  }

  return { frames, nodeSchemas, signals, pendingSideEffects };
}

/**
 * The frame an `insert` would write: the configured source→target column
 * mapping applied (subset + rename, in mapping order). Omitted mapping
 * means identity over all input columns. A mapped source absent from the
 * input fails at collect time, attributed to the insert by callers.
 */
function mappedInsertFrame(lf: LazyFrame, columns?: InsertColumn[]): LazyFrame {
  if (!columns) return lf;
  return lf.select(columns.map((c) => pl.col(c.source).alias(c.target)));
}

/** The frame to preview/collect for a node: its `out` (or `matching`) port, resolving output pass-through. */
function frameForPreview(
  validated: ValidatedFlow,
  frames: Map<string, LazyFrame>,
  nodeId: string,
): LazyFrame {
  const node = validated.nodeById.get(nodeId)!;
  if (isLogicKind(node.type)) return pl.DataFrame({}).lazy();
  if (node.type === "output") {
    const mainEdge = validated.edges.find(
      (e) => e.target === nodeId && e.targetHandle === "main",
    )!;
    return frames.get(`${mainEdge.source}#${mainEdge.sourceHandle}`)!;
  }
  if (node.type === "insert") {
    // Previewing an insert shows the frame that *would* be written, with
    // its column mapping applied (target names, unmapped columns dropped);
    // the per-node preview path never executes the write itself.
    const mainEdge = validated.edges.find(
      (e) => e.target === nodeId && e.targetHandle === "main",
    )!;
    return mappedInsertFrame(
      frames.get(`${mainEdge.source}#${mainEdge.sourceHandle}`)!,
      node.data.columns,
    );
  }
  if (node.type === "executeSql") {
    // No data frame exists to preview (and previewing must not run it).
    return pl.DataFrame({}).lazy();
  }
  return frames.get(`${nodeId}#out`) ?? frames.get(`${nodeId}#matching`)!;
}

/**
 * Node a full run/export previews when no per-node preview is requested:
 * the first declared output, else the last data-producing node in topo
 * order (an insert previews its would-be frame), else the last node
 * overall (executeSql/logic-only flows). Undefined for an empty flow.
 */
function previewTargetId(validated: ValidatedFlow): string | undefined {
  if (validated.outputId) return validated.outputId;
  const { nodeById, topoOrder } = validated;
  for (let i = topoOrder.length - 1; i >= 0; i--) {
    const node = nodeById.get(topoOrder[i])!;
    if (!isLogicKind(node.type) && node.type !== "executeSql") return node.id;
  }
  return topoOrder[topoOrder.length - 1];
}

export async function executeValidatedFlow(
  validated: ValidatedFlow,
  sources: FlowSources,
  options: ExecuteOptions = {},
): Promise<RunResponse> {
  const started = performance.now();
  const { nodeById } = validated;

  // No explicit nodeId = full run: preview the flow's target node and
  // execute sink side effects. An explicit nodeId (even the output) is a
  // per-node preview: ancestors only, never any side effects.
  const fullRun = options.nodeId === undefined;
  const previewedNodeId = options.nodeId ?? previewTargetId(validated);
  if (previewedNodeId === undefined) {
    throw new FlowError(400, "Flow is empty — add a node to run it.");
  }
  if (!nodeById.has(previewedNodeId)) {
    throw new FlowError(400, `Unknown node "${previewedNodeId}".`, previewedNodeId);
  }

  const { frames, nodeSchemas, signals, pendingSideEffects } = await buildFrames(
    validated,
    sources,
    previewedNodeId,
    fullRun,
  );
  const previewedLf = frameForPreview(validated, frames, previewedNodeId);
  const limit = clampPreviewLimit(options.previewLimit);

  let collected: Frame;
  try {
    collected = await previewedLf.limit(limit).collect();
  } catch (err) {
    throw new FlowError(
      422,
      `Node "${previewedNodeId}" failed during execution: ${detail(err)}`,
      previewedNodeId,
    );
  }

  // Deferred sink side effects (insert writes + executeSql commands):
  // execute only on a full run, after the preview collect has validated
  // the data path, in topological order, and only for nodes whose
  // dependency signal is active. Per-node previews and the download-export
  // path (collectFlowFrame) never reach this code.
  const inserts: NonNullable<RunResponse["inserts"]> = {};
  const executes: NonNullable<RunResponse["executes"]> = {};
  if (fullRun) {
    for (const pending of pendingSideEffects) {
      if (signals[pending.nodeId] !== true) continue;
      if (pending.kind === "executeSql") {
        try {
          const { rowsAffected } = await sources.executeSql(
            pending.connectionId,
            pending.sql,
          );
          executes[pending.nodeId] =
            rowsAffected === undefined ? {} : { rowsAffected };
        } catch (err) {
          if (err instanceof FlowError) throw err;
          throw new FlowError(
            422,
            `Execute SQL node "${pending.nodeId}" failed: ${detail(err)}`,
            pending.nodeId,
          );
        }
        continue;
      }
      if (!pending.frame) continue;
      try {
        const df = await pending.frame.collect();
        if (df.height === 0) continue;
        const schema = frameSchema(df);
        const columns =
          pending.columns ?? schema.map((c) => ({ source: c.name, target: c.name }));
        const available = new Set(schema.map((c) => c.name));
        for (const col of columns) {
          if (!available.has(col.source)) {
            throw new FlowError(
              422,
              `Insert node "${pending.nodeId}" column "${col.source}" is not in its input frame.`,
              pending.nodeId,
            );
          }
        }
        const records = df.toRecords() as Record<string, unknown>[];
        const projected = records.map((row) =>
          Object.fromEntries(columns.map((c) => [c.target, row[c.source]])),
        );
        const { inserted } = await sources.insertRows(
          pending.connectionId,
          pending.table,
          columns.map((c) => c.target),
          projected,
        );
        inserts[pending.nodeId] = { table: pending.table, rows: inserted };
      } catch (err) {
        if (err instanceof FlowError) throw err;
        throw new FlowError(
          422,
          `Insert node "${pending.nodeId}" failed: ${detail(err)}`,
          pending.nodeId,
        );
      }
    }
  }

  let totalRows: number | undefined;
  try {
    const countDf = await previewedLf.select(pl.len().alias("__n")).collect();
    const count = (countDf.toRecords() as Record<string, unknown>[])[0]?.["__n"];
    if (typeof count === "number") totalRows = count;
  } catch {
    totalRows = undefined;
  }

  const schema = frameSchema(collected);
  return {
    previewedNodeId,
    preview: previewFromRecords(
      schema,
      collected.toRecords() as Record<string, unknown>[],
      totalRows,
    ),
    schema,
    nodeSchemas,
    signals,
    ...(Object.keys(inserts).length > 0 ? { inserts } : {}),
    ...(Object.keys(executes).length > 0 ? { executes } : {}),
    truncated: totalRows !== undefined ? totalRows > limit : collected.height >= limit,
    ...(totalRows !== undefined ? { totalRows } : {}),
    timingMs: Math.round(performance.now() - started),
  };
}

/** Validate then execute — the one-call entry point used by the API route. */
export async function runFlow(
  flow: Parameters<typeof validateFlow>[0],
  sources: FlowSources,
  options: ExecuteOptions = {},
): Promise<RunResponse> {
  const validated = validateFlow(flow, sources);
  return executeValidatedFlow(validated, sources, options);
}

/** Execute a flow to a full materialized frame (for download export). Never runs sink side effects. */
export async function collectFlowFrame(
  flow: Parameters<typeof validateFlow>[0],
  sources: FlowSources,
): Promise<Frame> {
  const validated = validateFlow(flow, sources);
  const targetId = previewTargetId(validated);
  if (targetId === undefined) {
    throw new FlowError(400, "Flow is empty — nothing to export.");
  }
  const { frames } = await buildFrames(validated, sources, targetId, true);
  try {
    return await frameForPreview(validated, frames, targetId).collect();
  } catch (err) {
    throw new FlowError(422, `Node "${targetId}" failed during execution: ${detail(err)}`, targetId);
  }
}
