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
import { clampPreviewLimit, frameSchema, previewFromRecords, readFrame } from "../frames.js";
import type { Frame } from "../frames.js";
import { FlowError } from "./errors.js";
import { validateFlow } from "./validate.js";
import type { ValidatedFlow } from "./validate.js";

export interface ResolvedSource {
  path: string;
  format: FileFormat;
}

/** Injectable source resolution (upload registry in prod, temp files in tests). */
export type SourceResolver = (fileId: string, nodeId: string) => ResolvedSource;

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
  frames: Map<string, LazyFrame>;
  nodeSchemas: Record<string, ColumnSchema[]>;
}

/**
 * Build (and eagerly validate) lazy frames for the given target node's
 * ancestors. Each node's plan is validated with a `limit(0).collect()` as
 * it is built: nodejs-polars has no `collectSchema()`, so this is also how
 * per-node schemas (with dtypes) are obtained — and it attributes plan
 * errors (unknown column, type mismatch…) to the node that caused them.
 */
async function buildFrames(
  validated: ValidatedFlow,
  resolveSource: SourceResolver,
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

  const frames = new Map<string, LazyFrame>();
  const nodeSchemas: Record<string, ColumnSchema[]> = {};
  const inputOf = (nodeId: string): LazyFrame => frames.get(nodeId)!;

  for (const nodeId of topoOrder) {
    if (!ancestors.has(nodeId)) continue;
    const node = nodeById.get(nodeId)!;
    const edges = incoming.get(nodeId)!;
    const mainInputId = edges.find((e) => (e.targetHandle ?? "main") === "main")?.source;
    const rightInputId = edges.find((e) => e.targetHandle === "right")?.source;

    try {
      let lf: LazyFrame;
      switch (node.type) {
        case "source": {
          const resolved = resolveSource(node.data.fileId, node.id);
          const df = await readFrame(resolved.path, resolved.format);
          lf = df.lazy();
          break;
        }
        case "filter": {
          const exprs = node.data.conditions.map(conditionExpr);
          const predicate = exprs.reduce((acc, e) => acc.and(e));
          lf = inputOf(mainInputId!).filter(predicate);
          break;
        }
        case "select":
          lf = inputOf(mainInputId!).select(
            node.data.columns.map((c) =>
              c.alias ? pl.col(c.name).alias(c.alias) : pl.col(c.name),
            ),
          );
          break;
        case "withColumn":
          lf = inputOf(mainInputId!).withColumns(
            ...node.data.columns.map(derivedExpr),
          );
          break;
        case "sort":
          lf = inputOf(mainInputId!).sort({
            by: node.data.by.map((k) => k.column),
            descending: node.data.by.map((k) => k.descending),
          });
          break;
        case "groupBy":
          lf = inputOf(mainInputId!)
            .groupBy(node.data.keys)
            .agg(...node.data.aggregations.map(aggregationExpr));
          break;
        case "join":
          // nodejs-polars' `on` join overload lacks "right"; a right join is
          // a left join with the frames swapped (column order follows the
          // right frame in that case).
          lf =
            node.data.how === "right"
              ? inputOf(rightInputId!).join(inputOf(mainInputId!), {
                  on: node.data.on,
                  how: "left",
                })
              : inputOf(mainInputId!).join(inputOf(rightInputId!), {
                  on: node.data.on,
                  how: node.data.how,
                });
          break;
        case "limit":
          lf = inputOf(mainInputId!).limit(node.data.n);
          break;
        case "output":
          lf = inputOf(mainInputId!);
          break;
      }

      // Validate this node's plan eagerly and capture its schema.
      const schemaDf = await lf.limit(0).collect();
      nodeSchemas[nodeId] = frameSchema(schemaDf);
      frames.set(nodeId, lf);
    } catch (err) {
      if (err instanceof FlowError) throw err;
      throw new FlowError(422, `Node "${nodeId}" (${node.type}) failed: ${detail(err)}`, nodeId);
    }
  }

  return { frames, nodeSchemas };
}

export async function executeValidatedFlow(
  validated: ValidatedFlow,
  resolveSource: SourceResolver,
  options: ExecuteOptions = {},
): Promise<RunResponse> {
  const started = performance.now();
  const { nodeById } = validated;

  const previewedNodeId = options.nodeId ?? validated.outputId;
  if (!nodeById.has(previewedNodeId)) {
    throw new FlowError(400, `Unknown node "${previewedNodeId}".`, previewedNodeId);
  }

  const { frames, nodeSchemas } = await buildFrames(validated, resolveSource, previewedNodeId);
  const previewedLf = frames.get(previewedNodeId)!;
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
    truncated: totalRows !== undefined ? totalRows > limit : collected.height >= limit,
    ...(totalRows !== undefined ? { totalRows } : {}),
    timingMs: Math.round(performance.now() - started),
  };
}

/** Validate then execute — the one-call entry point used by the API route. */
export async function runFlow(
  flow: Parameters<typeof validateFlow>[0],
  resolveSource: SourceResolver,
  sourceExists: (fileId: string) => boolean,
  options: ExecuteOptions = {},
): Promise<RunResponse> {
  const validated = validateFlow(flow, sourceExists);
  return executeValidatedFlow(validated, resolveSource, options);
}

/** Execute a flow to a full materialized frame (for download export). */
export async function collectFlowFrame(
  flow: Parameters<typeof validateFlow>[0],
  resolveSource: SourceResolver,
  sourceExists: (fileId: string) => boolean,
): Promise<Frame> {
  const validated = validateFlow(flow, sourceExists);
  const { frames } = await buildFrames(validated, resolveSource, validated.outputId);
  try {
    return await frames.get(validated.outputId)!.collect();
  } catch (err) {
    throw new FlowError(
      422,
      `Output node "${validated.outputId}" failed during execution: ${detail(err)}`,
      validated.outputId,
    );
  }
}
