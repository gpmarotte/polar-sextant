import pl from "nodejs-polars";
import type {
  AggFn,
  CastDtype,
  ColumnSchema,
  DerivedColumn,
  Expression,
  FileFormat,
  FilterCondition,
  Operand,
  RunResponse,
} from "@polar-sextant/flow";
import { PORTS, isLogicKind } from "@polar-sextant/flow";
import type { LogicNodeKind } from "@polar-sextant/flow";
import {
  clampPreviewLimit,
  frameFromPgRows,
  frameSchema,
  previewFromRecords,
  readFrame,
} from "../frames.js";
import type { Frame, PgFieldInfo } from "../frames.js";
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
  fetchPostgres(
    connectionId: string,
    query: string,
  ): Promise<{ rows: Record<string, unknown>[]; fields: PgFieldInfo[] }>;
  fileExists(fileId: string): boolean;
  connectionExists(connectionId: string): boolean;
}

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

function conditionExpr(condition: FilterCondition): Expr {
  const column = pl.col(condition.column);
  const value = condition.value as string | number | boolean;
  switch (condition.op) {
    case "eq":
      return column.eq(pl.lit(value));
    case "neq":
      return column.neq(pl.lit(value));
    case "gt":
      return column.gt(pl.lit(value));
    case "gte":
      return column.gtEq(pl.lit(value));
    case "lt":
      return column.lt(pl.lit(value));
    case "lte":
      return column.ltEq(pl.lit(value));
    case "in":
      return column.isIn(condition.value as unknown[]);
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

function predicateOf(conditions: FilterCondition[]): Expr {
  return conditions.map(conditionExpr).reduce((acc, e) => acc.and(e));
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
 * validates) its frame but emits `false`. In full-run mode (target is
 * the output node — flow runs and exports) such a node contributes no
 * rows downstream: its frames are replaced with `limit(0)` versions
 * (schemas intact). Per-node previews always see the frame the node
 * would produce, inactive or not.
 */
async function buildFrames(
  validated: ValidatedFlow,
  sources: FlowSources,
  targetNodeId: string,
): Promise<BuiltFrames> {
  const { nodeById, incoming, topoOrder } = validated;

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

  // Full-run mode (targeting the output node) vs per-node preview:
  // inactive nodes suppress their output only in full-run mode.
  const runMode = targetNodeId === validated.outputId;

  const frames = new Map<string, LazyFrame>();
  const nodeSchemas: Record<string, ColumnSchema[]> = {};
  const signals: Record<string, boolean> = {};
  const voidSignalIn = (nodeId: string): boolean[] =>
    incoming
      .get(nodeId)!
      .filter((e) => e.targetHandle === "voidIn")
      .map((e) => signals[e.source] ?? false);
  const frameOfPort = (nodeId: string, portId: string): LazyFrame =>
    frames.get(`${nodeId}#${portId}`)!;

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
          if ("fileId" in node.data) {
            const resolved = sources.resolveFile(node.data.fileId, node.id);
            const df = await readFrame(resolved.path, resolved.format);
            produced.push(["out", df.lazy()]);
          } else {
            const { rows, fields } = await sources.fetchPostgres(
              node.data.connectionId,
              node.data.query,
            );
            produced.push(["out", frameFromPgRows(rows, fields).lazy()]);
          }
          break;
        }
        case "filter":
          produced.push(["out", mainInput().filter(predicateOf(node.data.conditions))]);
          break;
        case "split": {
          const predicate = predicateOf(node.data.conditions);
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

  return { frames, nodeSchemas, signals };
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
  return frames.get(`${nodeId}#out`) ?? frames.get(`${nodeId}#matching`)!;
}

export async function executeValidatedFlow(
  validated: ValidatedFlow,
  sources: FlowSources,
  options: ExecuteOptions = {},
): Promise<RunResponse> {
  const started = performance.now();
  const { nodeById } = validated;

  const previewedNodeId = options.nodeId ?? validated.outputId;
  if (!nodeById.has(previewedNodeId)) {
    throw new FlowError(400, `Unknown node "${previewedNodeId}".`, previewedNodeId);
  }

  const { frames, nodeSchemas, signals } = await buildFrames(
    validated,
    sources,
    previewedNodeId,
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

/** Execute a flow to a full materialized frame (for download export). */
export async function collectFlowFrame(
  flow: Parameters<typeof validateFlow>[0],
  sources: FlowSources,
): Promise<Frame> {
  const validated = validateFlow(flow, sources);
  const { frames } = await buildFrames(validated, sources, validated.outputId);
  try {
    return await frameForPreview(validated, frames, validated.outputId).collect();
  } catch (err) {
    throw new FlowError(
      422,
      `Output node "${validated.outputId}" failed during execution: ${detail(err)}`,
      validated.outputId,
    );
  }
}
