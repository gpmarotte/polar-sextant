import pl from "nodejs-polars";
import type {
  AggFn,
  CastDtype,
  ColumnFilterCondition,
  ColumnSchema,
  DbKind,
  DerivedColumn,
  ExportFormat,
  Expression,
  FileFormat,
  FilterCondition,
  Flow,
  FlowParameter,
  FlowParameterType,
  FlowParameterValue,
  InsertColumn,
  Operand,
  ParameterValues,
  RunResponse,
} from "@polar-sextant/flow";
import {
  PORTS,
  buildTableSelectSql,
  extractSqlParameterRefs,
  filterValueParamName,
  forEachRowBindingParamNames,
  isLogicKind,
  isSideEffectNodeKind,
  parameterValueMatchesType,
  primaryTableOutputPort,
  renderSqlTemplate,
  resolveFilterValue,
  runFlowBindingParamNames,
  sanitizeWriteFileName,
  writeFileNameParamName,
  writeFileNameWithExtension,
} from "@polar-sextant/flow";
import type { LogicNodeKind } from "@polar-sextant/flow";
import {
  clampPreviewLimit,
  frameFromRows,
  frameSchema,
  previewFromRecords,
  readExcelFrame,
  readFrame,
  serializeFrame,
} from "../frames.js";
import type { DbFieldInfo, Frame } from "../frames.js";
import { FlowError, nodeErrorLabel } from "./errors.js";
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
  /**
   * Store serialized output bytes as a new file in the active project's
   * Sources Vault (for `writeFile` nodes on full runs).
   */
  writeFile?(
    fileName: string,
    format: ExportFormat,
    buffer: Buffer,
  ): Promise<{ fileId: string; fileName: string }>;
  fileExists(fileId: string): boolean;
  connectionExists(connectionId: string): boolean;
  /** Dialect of a vault connection, for `{{param}}` SQL rendering (default postgres). */
  connectionKind?(connectionId: string): DbKind;
  /** Resolve a saved flow by id (for validating `runFlow` nodes). */
  getFlow?(flowId: string): Flow | undefined;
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
      /** `${prefix}${nodeId}#${portId}` key of the input frame in the built frames map. */
      frameKey: string;
      /** Scoped signal keys (own node + enclosing Run Flow calls) gating execution. */
      gateKeys: string[];
      /** Outermost root-flow call node to attribute execution errors to, if nested. */
      errorNodeId?: string;
      /** Display label of that outermost call node ("Run Flow" / "For Each Row"). */
      errorCallLabel?: "Run Flow" | "For Each Row";
      /** Resolved after the build (post inactive-signal suppression). */
      frame?: LazyFrame;
    }
  | {
      kind: "executeSql";
      nodeId: string;
      connectionId: string;
      sql: string;
      gateKeys: string[];
      errorNodeId?: string;
      errorCallLabel?: "Run Flow" | "For Each Row";
    }
  | {
      kind: "writeFile";
      nodeId: string;
      fileName: string;
      format: ExportFormat;
      /** Key of the input frame in the built frames map. */
      frameKey: string;
      /** Scoped signal key of the main input's source node. */
      inputGateKey: string;
      gateKeys: string[];
      errorNodeId?: string;
      errorCallLabel?: "Run Flow" | "For Each Row";
      frame?: LazyFrame;
    };

export interface ExecuteOptions {
  previewLimit?: number;
  /** Preview this node instead of the output (on-demand inspect). */
  nodeId?: string;
  /** Overrides for parameters declared with `input: true`. */
  parameters?: ParameterValues;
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
  /** Frames keyed by `${prefix}${nodeId}#${outputPortId}` (table ports only). */
  frames: Map<string, LazyFrame>;
  /** Root-flow node schemas, keyed by root node id. */
  nodeSchemas: Record<string, ColumnSchema[]>;
  /** Root-flow dependency signals, keyed by root node id. */
  signals: Record<string, boolean>;
  /** Root-flow per-port dependency signals (multi-output control nodes like `if`). */
  portSignals: Record<string, Record<string, boolean>>;
  /** Every scope's signals keyed by scoped node key (for side-effect gating). */
  scopedSignals: Map<string, boolean>;
  /** Deferred sink side effects, in topological order (never run during build). */
  pendingSideEffects: PendingSideEffect[];
  /** True when a preview-capped For Each Row stopped before exhausting its rows. */
  previewTruncated: boolean;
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

function columnNameMatches(
  name: string,
  conditions: ColumnFilterCondition[],
  params: ReadonlyMap<string, FlowParameter>,
): boolean {
  return conditions.every((condition) => {
    const raw = resolveFilterValue(condition.value, params);
    const value = String(raw ?? "");
    switch (condition.op) {
      case "eq":
        return name === value;
      case "neq":
        return name !== value;
      case "contains":
        return name.includes(value);
      case "notContains":
        return !name.includes(value);
      case "startsWith":
        return name.startsWith(value);
      case "endsWith":
        return name.endsWith(value);
    }
  });
}

/** Whether a Polars column dtype can supply a scalar callee parameter type. */
function dtypeSupportsParameter(dtype: string, type: FlowParameterType): boolean {
  switch (type) {
    case "string":
      return /^(String|Utf8|Categorical|Enum)/i.test(dtype);
    case "number":
      return /^(Int|UInt|Float|Decimal)/i.test(dtype);
    case "boolean":
      return /^(Bool|Boolean)$/i.test(dtype);
    default:
      return false;
  }
}

/** Convert one row cell to a callee parameter value, or undefined when invalid. */
function rowColumnValue(
  value: unknown,
  type: FlowParameterType,
): FlowParameterValue | undefined {
  switch (type) {
    case "string":
      return typeof value === "string" ? value : undefined;
    case "number":
      if (typeof value === "number" && Number.isFinite(value)) return value;
      if (
        typeof value === "bigint" &&
        value >= BigInt(Number.MIN_SAFE_INTEGER) &&
        value <= BigInt(Number.MAX_SAFE_INTEGER)
      ) {
        return Number(value);
      }
      return undefined;
    case "boolean":
      return typeof value === "boolean" ? value : undefined;
    default:
      return undefined;
  }
}

/** Parameter names referenced anywhere in one flow's own graph (mirrors codegen). */
function referencedParameterNames(flow: Flow): Set<string> {
  const names = new Set<string>();
  for (const node of flow.nodes) {
    if (
      node.type === "filter" ||
      node.type === "columnFilter" ||
      node.type === "split" ||
      node.type === "if"
    ) {
      for (const condition of node.data.conditions) {
        const name = filterValueParamName(condition.value);
        if (name !== undefined) names.add(name);
      }
    } else if (node.type === "dbQuery" || node.type === "executeSql") {
      const text = node.type === "dbQuery" ? node.data.query : node.data.sql;
      for (const name of extractSqlParameterRefs(text)) names.add(name);
    } else if (node.type === "runFlow") {
      for (const name of runFlowBindingParamNames(node.data.bindings)) names.add(name);
    } else if (node.type === "forEachRow") {
      for (const name of forEachRowBindingParamNames(node.data.bindings)) {
        names.add(name);
      }
    } else if (node.type === "writeFile") {
      const name = writeFileNameParamName(node.data.name);
      if (name !== undefined) names.add(name);
    }
  }
  return names;
}

/** Whether a flow (or any transitively referenced callee) queues sink side effects. */
function flowHasSideEffectNodes(
  flow: Flow,
  sources: FlowSources,
  visited: Set<string> = new Set(),
): boolean {
  for (const node of flow.nodes) {
    if (
      node.type === "insert" ||
      node.type === "executeSql" ||
      node.type === "writeFile"
    ) {
      return true;
    }
    if (node.type !== "runFlow" && node.type !== "forEachRow") continue;
    const flowId = node.data.flowId;
    if (!flowId || visited.has(flowId)) continue;
    visited.add(flowId);
    const callee = sources.getFlow?.(flowId);
    if (callee && flowHasSideEffectNodes(callee, sources, visited)) return true;
  }
  return false;
}

/** Memoize an async load for the duration of one engine execution. */
function memoizedPromise<T>(
  cache: Map<string, Promise<T>>,
  key: string,
  load: () => Promise<T>,
): Promise<T> {
  let pending = cache.get(key);
  if (!pending) {
    pending = load();
    cache.set(key, pending);
  }
  return pending;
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
 * `runFlow` nodes inline their validated callee graphs into the same pass
 * under a prefixed scope (`<callNodeId>:`) with the callee's effective
 * (bound) parameters. Frames/signals are keyed by scoped node key; the
 * response exposes only root-scope schemas/signals. Nested failures wrap
 * to the outermost root-flow Run Flow node id.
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
  previewRowCap?: { nodeId: string; limit: number },
  includeSideEffectRoots = false,
): Promise<BuiltFrames> {
  const frames = new Map<string, LazyFrame>();
  const scopedSignals = new Map<string, boolean>();
  const rootNodeSchemas: Record<string, ColumnSchema[]> = {};
  const rootSignals: Record<string, boolean> = {};
  const rootPortSignals: Record<string, Record<string, boolean>> = {};
  const pendingSideEffects: PendingSideEffect[] = [];
  let previewTruncated = false;
  // Callee invocations inside For Each Row re-read the same project files
  // and run the same parameter-independent SQL for every input row; memoize
  // within one execution so a per-row loop doesn't re-materialize sources.
  const fileFrameCache = new Map<string, Promise<Frame>>();
  const excelFrameCache = new Map<string, Promise<Frame>>();
  const dbQueryFrameCache = new Map<string, Promise<Frame>>();

  const buildScope = async (
    scope: ValidatedFlow,
    scopeTargetNodeId: string,
    prefix: string,
    depth: number,
    ancestorGateKeys: readonly string[],
    rootCallNodeId: string | undefined,
    rootCallLabel: "Run Flow" | "For Each Row" | undefined,
    previewRowCap?: { nodeId: string; limit: number },
  ): Promise<void> => {
    const { nodeById, incoming, topoOrder, parameters } = scope;

    // Full runs also build terminal side-effect sinks that aren't wired
    // upstream of the target (e.g. an Output branch alongside a writeFile
    // branch); their side effects are queued like any other sink.
    const rootIds = [scopeTargetNodeId];
    if (includeSideEffectRoots) {
      for (const node of nodeById.values()) {
        if (isSideEffectNodeKind(node.type)) rootIds.push(node.id);
      }
    }

    const ancestors = new Set<string>(rootIds);
    const stack = [...rootIds];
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
    // targets through data edges only (targets included). Any other ancestor
    // contributes only a dependency signal.
    const dataAncestors = new Set<string>(rootIds);
    const dataStack = [...rootIds];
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

    const keyOf = (nodeId: string): string => `${prefix}${nodeId}`;
    const frameKey = (nodeId: string, portId: string): string =>
      `${keyOf(nodeId)}#${portId}`;
    const voidSignalIn = (nodeId: string): boolean[] =>
      incoming
        .get(nodeId)!
        .filter((e) => e.targetHandle === "voidIn")
        .map((e) => {
          const sourceKey = keyOf(e.source);
          // Port-qualified signals (e.g. `if`'s `true`/`false` outputs) win
          // over the source node's single node-level signal.
          if (e.sourceHandle) {
            const portSignal = scopedSignals.get(`${sourceKey}#${e.sourceHandle}`);
            if (portSignal !== undefined) return portSignal;
          }
          return scopedSignals.get(sourceKey) ?? false;
        });
    const frameOfPort = (nodeId: string, portId: string): LazyFrame =>
      frames.get(frameKey(nodeId, portId))!;
    const dialectFor = (connectionId: string): DbKind =>
      sources.connectionKind?.(connectionId) ?? "postgres";

    for (const nodeId of topoOrder) {
      if (!ancestors.has(nodeId)) continue;
      const node = nodeById.get(nodeId)!;
      const nodeKey = keyOf(nodeId);
      const edges = incoming.get(nodeId)!;
      const mainEdge = edges.find((e) => (e.targetHandle ?? "main") === "main");
      const rightEdge = edges.find((e) => e.targetHandle === "right");
      const mainInput = (): LazyFrame =>
        frameOfPort(mainEdge!.source, mainEdge!.sourceHandle ?? "out");
      const rightInput = (): LazyFrame =>
        frameOfPort(rightEdge!.source, rightEdge!.sourceHandle ?? "out");

      if (isLogicKind(node.type)) {
        const signal = logicSignal(node.type, voidSignalIn(nodeId));
        scopedSignals.set(nodeKey, signal);
        if (depth === 0) rootSignals[nodeId] = signal;
        continue;
      }

      try {
        const produced: Array<[string, LazyFrame]> = [];
        // `if` sets its own node- and port-level signals (they depend on data
        // plus the input branch's active state), so skip the generic block.
        let skipGenericSignal = false;
        switch (node.type) {
          case "source": {
            const resolved = sources.resolveFile(node.data.fileId, node.id);
            const df = await memoizedPromise(
              fileFrameCache,
              `${resolved.path}\u0000${resolved.format}`,
              () => readFrame(resolved.path, resolved.format),
            );
            produced.push(["out", df.lazy()]);
            break;
          }
          case "excelSource": {
            const resolved = sources.resolveFile(node.data.fileId, node.id);
            const df = await memoizedPromise(
              excelFrameCache,
              `${resolved.path}\u0000${JSON.stringify(node.data)}`,
              () => readExcelFrame(resolved.path, node.data),
            );
            produced.push(["out", df.lazy()]);
            break;
          }
          case "dbQuery": {
            const renderedSql = renderSqlTemplate(
              node.data.query,
              parameters,
              dialectFor(node.data.connectionId),
            );
            const df = await memoizedPromise(
              dbQueryFrameCache,
              `${node.data.connectionId}\u0000${renderedSql}`,
              async () => {
                const { rows, fields } = await sources.fetchRows(
                  node.data.connectionId,
                  renderedSql,
                );
                return frameFromRows(rows, fields);
              },
            );
            produced.push(["out", df.lazy()]);
            break;
          }
          case "dbTable": {
            const sql = buildTableSelectSql(
              dialectFor(node.data.connectionId),
              node.data.schema,
              node.data.name,
            );
            const df = await memoizedPromise(
              dbQueryFrameCache,
              `${node.data.connectionId}\u0000${sql}`,
              async () => {
                const { rows, fields } = await sources.fetchRows(
                  node.data.connectionId,
                  sql,
                );
                return frameFromRows(rows, fields);
              },
            );
            produced.push(["out", df.lazy()]);
            break;
          }
          case "filter":
            produced.push([
              "out",
              mainInput().filter(predicateOf(node.data.conditions, parameters)),
            ]);
            break;
          case "columnFilter": {
            const schemaDf = await mainInput().limit(0).collect();
            const allNames = frameSchema(schemaDf).map((c) => c.name);
            const matched = new Set(
              allNames.filter((name) =>
                columnNameMatches(name, node.data.conditions, parameters),
              ),
            );
            const selected =
              node.data.mode === "drop"
                ? allNames.filter((name) => !matched.has(name))
                : allNames.filter((name) => matched.has(name));
            produced.push(["out", mainInput().select(selected.map((name) => pl.col(name)))]);
            break;
          }
          case "split": {
            const predicate = predicateOf(node.data.conditions, parameters);
            produced.push(["matching", mainInput().filter(predicate)]);
            produced.push(["rest", mainInput().filter(predicate.not())]);
            break;
          }
          case "if": {
            // Control gate: reduce the ANDed row predicate over the input
            // table to one boolean (nulls count as non-matches). Only the
            // boolean is materialized, not the rows.
            const predicate = predicateOf(node.data.conditions, parameters);
            const condition = predicate.fillNull(false);
            const quantifier = node.data.quantifier;
            const aggregate =
              quantifier === "all" ? condition.all() : condition.any();
            const evaluated = await mainInput()
              .select(aggregate.alias("__if"))
              .collect();
            const matched =
              (evaluated.toRecords() as Record<string, unknown>[])[0]?.["__if"] ===
              true;
            const result = quantifier === "none" ? !matched : matched;
            const depsActive = voidSignalIn(nodeId).every(Boolean);
            const inputActive = mainEdge
              ? scopedSignals.get(keyOf(mainEdge.source)) === true
              : false;
            const active = depsActive && inputActive;
            const branchTrue = active && result;
            const branchFalse = active && !result;
            scopedSignals.set(`${nodeKey}#true`, branchTrue);
            scopedSignals.set(`${nodeKey}#false`, branchFalse);
            scopedSignals.set(nodeKey, active);
            if (depth === 0) {
              rootSignals[nodeId] = active;
              rootPortSignals[nodeId] = { true: branchTrue, false: branchFalse };
            }
            skipGenericSignal = true;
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
          case "columnPick":
            produced.push([
              "out",
              mainInput().select(node.data.columns.map((name) => pl.col(name))),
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
          case "join": {
            // nodejs-polars' `on` join overload lacks "right"; a right join is
            // a left join with the frames swapped (column order follows the
            // right frame in that case) — join keys swap alongside the frames.
            const hasDifferentKeys =
              (node.data.leftOn?.length ?? 0) > 0 || (node.data.rightOn?.length ?? 0) > 0;
            const leftKeys = [...node.data.on, ...(node.data.leftOn ?? [])];
            const rightKeys = [...node.data.on, ...(node.data.rightOn ?? [])];
            const swapped = node.data.how === "right";
            const leftFrame = swapped ? rightInput() : mainInput();
            const rightFrame = swapped ? mainInput() : rightInput();
            const how: "left" | "inner" | "full" = swapped
              ? "left"
              : node.data.how === "inner" || node.data.how === "full"
                ? node.data.how
                : "left";
            if (!hasDifferentKeys) {
              produced.push([
                "out",
                leftFrame.join(rightFrame, { on: node.data.on, how }),
              ]);
              break;
            }
            const joinLeftKeys = swapped ? rightKeys : leftKeys;
            const joinRightKeys = swapped ? leftKeys : rightKeys;
            // Differently named pairs keep both key columns (`coalesce: false`).
            // Shared-name keys (same-name `on` keys, or same-name pairs) are
            // renamed on the right frame first so both sides survive, then
            // merged back into a single column after the join.
            const renameMap: Record<string, string> = {};
            const sharedKeys: Array<{ original: string; temp: string }> = [];
            joinLeftKeys.forEach((leftKey, i) => {
              const rightKey = joinRightKeys[i]!;
              if (leftKey !== rightKey) return;
              const temp = `__polar_sextant_join_key_${nodeId.replace(/[^A-Za-z0-9_]/g, "_")}_${i}`;
              renameMap[rightKey] = temp;
              sharedKeys.push({ original: leftKey, temp });
            });
            const rightPrepared =
              sharedKeys.length > 0 ? rightFrame.rename(renameMap) : rightFrame;
            const effectiveRightKeys = joinRightKeys.map(
              (key) => renameMap[key] ?? key,
            );
            let joined = leftFrame.join(rightPrepared, {
              leftOn: joinLeftKeys,
              rightOn: effectiveRightKeys,
              how,
              coalesce: false,
            });
            if (sharedKeys.length > 0) {
              if (how === "full") {
                joined = joined.withColumns(
                  ...sharedKeys.map(({ original, temp }) =>
                    pl
                      .when(pl.col(original).isNull())
                      .then(pl.col(temp))
                      .otherwise(pl.col(original))
                      .alias(original),
                  ),
                );
              }
              joined = joined.drop(sharedKeys.map(({ temp }) => temp));
            }
            produced.push(["out", joined]);
            break;
          }
          case "union": {
            const combined = pl.concat([await mainInput().collect(), await rightInput().collect()]);
            produced.push(["out", combined.lazy()]);
            break;
          }
          case "limit":
            produced.push(["out", mainInput().limit(node.data.n)]);
            break;
          case "runFlow": {
            const callee = scope.runFlowCallees.get(nodeId);
            if (!callee) {
              throw new FlowError(
                400,
                `Run Flow node "${nodeId}" has no validated callee.`,
                nodeId,
              );
            }
            const calleeTargetId = callee.resultNodeId;
            if (!calleeTargetId) {
              throw new FlowError(
                400,
                `Run Flow node "${nodeId}" references a flow without a table result.`,
                nodeId,
              );
            }
            const nestedPrefix = `${nodeKey}:`;
            try {
              await buildScope(
                callee,
                calleeTargetId,
                nestedPrefix,
                depth + 1,
                [...ancestorGateKeys, nodeKey],
                depth === 0 ? nodeId : rootCallNodeId,
                depth === 0 ? "Run Flow" : rootCallLabel,
              );
            } catch (err) {
              for (const key of [...frames.keys()]) {
                if (key.startsWith(nestedPrefix)) frames.delete(key);
              }
              if (err instanceof FlowError) {
                throw new FlowError(
                  err.status,
                  `Run Flow node "${nodeId}" failed: ${err.message}`,
                  nodeId,
                );
              }
              throw new FlowError(
                422,
                `Run Flow node "${nodeId}" failed: ${detail(err)}`,
                nodeId,
              );
            }
            const calleeFrame = calleeResultFrame(callee, frames, nestedPrefix);
            if (!calleeFrame) {
              throw new FlowError(
                422,
                `Run Flow node "${nodeId}" produced no output frame.`,
                nodeId,
              );
            }
            produced.push(["out", calleeFrame]);
            break;
          }
          case "forEachRow": {
            const callee = scope.forEachRowCallees.get(nodeId);
            if (!callee) {
              throw new FlowError(
                400,
                `For Each Row node "${nodeId}" has no validated callee.`,
                nodeId,
              );
            }
            const calleeTargetId = callee.resultNodeId;
            if (!calleeTargetId) {
              throw new FlowError(
                400,
                `For Each Row node "${nodeId}" references a flow without a table result.`,
                nodeId,
              );
            }
            const cleanupPrefix = (keyPrefix: string): void => {
              for (const key of [...frames.keys()]) {
                if (key.startsWith(keyPrefix)) frames.delete(key);
              }
            };
            const resultFrameFor = (
              validatedCallee: ValidatedFlow,
              keyPrefix: string,
            ): LazyFrame => {
              const frame = calleeResultFrame(validatedCallee, frames, keyPrefix);
              if (!frame) {
                throw new FlowError(
                  422,
                  `For Each Row node "${nodeId}" produced no output frame.`,
                  nodeId,
                );
              }
              return frame;
            };
            const callErrorLabel =
              depth === 0 ? "For Each Row" : (rootCallLabel ?? "For Each Row");
            const callErrorNodeId = depth === 0 ? nodeId : rootCallNodeId;
            try {
              const inputDf = await mainInput().collect();
              const inputSchema = frameSchema(inputDf);
              const inputRows = inputDf.toRecords() as Record<string, unknown>[];
              const bindings = node.data.bindings ?? {};
              const calleeParameters = callee.flow.parameters ?? [];

              // Column bindings are known statically once the input frame's
              // schema is available: check presence and scalar dtype
              // compatibility before running any row.
              for (const param of calleeParameters) {
                if (param.input !== true) continue;
                const binding = bindings[param.name];
                if (binding?.kind !== "column") continue;
                const column = inputSchema.find((c) => c.name === binding.column);
                if (!column) {
                  throw new Error(
                    `binding for "$${param.name}" references column "${binding.column}", which is not present in the input table.`,
                  );
                }
                if (!dtypeSupportsParameter(column.dtype, param.type)) {
                  throw new Error(
                    `binding for "$${param.name}" references column "${binding.column}" of dtype "${column.dtype}", which cannot supply parameter type "${param.type}".`,
                  );
                }
              }

              const resultFrames: Frame[] = [];
              const rowCap =
                previewRowCap?.nodeId === nodeId ? previewRowCap.limit : undefined;
              let collectedRows = 0;
              const referencedParams = referencedParameterNames(callee.flow);
              // Repeated row invocations with the same effective overrides for
              // the parameters the callee actually reads produce identical
              // output; skip rebuilding/collecting them. Side-effecting callees
              // must run once per row so every queued write stays accounted for.
              const rowCacheEnabled = !flowHasSideEffectNodes(callee.flow, sources);
              const rowResultCache = new Map<string, Frame>();
              const cacheKeyParams = calleeParameters.filter(
                (param) => param.input === true && referencedParams.has(param.name),
              );
              for (let rowIndex = 0; rowIndex < inputRows.length; rowIndex++) {
                const row = inputRows[rowIndex]!;
                const rowPrefix = `${nodeKey}:row${rowIndex}:`;
                const pendingStart = pendingSideEffects.length;
                try {
                  const overrides: ParameterValues = {};
                  for (const param of calleeParameters) {
                    if (param.input !== true) continue;
                    const binding = bindings[param.name];
                    if (!binding) {
                      throw new Error(
                        `missing a binding for input parameter "$${param.name}".`,
                      );
                    }
                    if (binding.kind === "literal") {
                      overrides[param.name] = binding.value;
                    } else if (binding.kind === "param") {
                      const callerParam = parameters.get(binding.name);
                      if (!callerParam) {
                        throw new Error(
                          `binding for "$${param.name}" references unknown parameter "$${binding.name}".`,
                        );
                      }
                      overrides[param.name] = callerParam.defaultValue;
                    } else if (binding.kind === "column") {
                      const raw = row[binding.column];
                      const converted = rowColumnValue(raw, param.type);
                      if (
                        converted === undefined ||
                        !parameterValueMatchesType(param.type, converted)
                      ) {
                        const got =
                          raw === null || raw === undefined
                            ? "null"
                            : `a ${typeof raw} value`;
                        throw new Error(
                          `binding for "$${param.name}" from column "${binding.column}" has ${got}, expected parameter type "${param.type}".`,
                        );
                      }
                      overrides[param.name] = converted;
                    } else {
                      throw new Error(
                        `invalid binding for "$${param.name}".`,
                      );
                    }
                  }
                  const cacheKey = rowCacheEnabled
                    ? JSON.stringify(
                        cacheKeyParams.map((param) => [
                          param.name,
                          overrides[param.name],
                        ]),
                      )
                    : undefined;
                  const cachedRow =
                    cacheKey !== undefined ? rowResultCache.get(cacheKey) : undefined;
                  const remaining =
                    rowCap === undefined ? undefined : rowCap - collectedRows;
                  let rowDf: Frame;
                  if (cachedRow) {
                    if (remaining !== undefined && cachedRow.height > remaining) {
                      resultFrames.push(cachedRow.head(remaining));
                      previewTruncated = true;
                      break;
                    }
                    rowDf = cachedRow;
                  } else {
                    const rowValidated = validateFlow(callee.flow, sources, overrides);
                    await buildScope(
                      rowValidated,
                      calleeTargetId,
                      rowPrefix,
                      depth + 1,
                      [...ancestorGateKeys, nodeKey],
                      callErrorNodeId,
                      callErrorLabel,
                    );
                    const rowFrame = resultFrameFor(rowValidated, rowPrefix);
                    // Preview-capped rows collect one extra row to learn
                    // whether the preview cut the frame short without running
                    // the rest of the callee's row loop.
                    rowDf =
                      remaining === undefined
                        ? await rowFrame.collect()
                        : await rowFrame.limit(remaining + 1).collect();
                    // Resolve sink frames before dropping this row's scoped
                    // frames so deferred full-run side effects keep their data.
                    for (let p = pendingStart; p < pendingSideEffects.length; p++) {
                      const pending = pendingSideEffects[p]!;
                      if (
                        (pending.kind === "insert" || pending.kind === "writeFile") &&
                        pending.frame === undefined
                      ) {
                        pending.frame = frames.get(pending.frameKey);
                      }
                    }
                    cleanupPrefix(rowPrefix);
                    if (remaining !== undefined && rowDf.height > remaining) {
                      resultFrames.push(rowDf.head(remaining));
                      previewTruncated = true;
                      break;
                    }
                    if (cacheKey !== undefined) rowResultCache.set(cacheKey, rowDf);
                  }
                  resultFrames.push(rowDf);
                  if (remaining !== undefined) {
                    collectedRows += rowDf.height;
                    if (collectedRows >= rowCap!) {
                      if (rowIndex < inputRows.length - 1) previewTruncated = true;
                      break;
                    }
                  }
                } catch (err) {
                  cleanupPrefix(rowPrefix);
                  const message = err instanceof Error ? err.message : String(err);
                  throw new FlowError(
                    err instanceof FlowError ? err.status : 422,
                    `For Each Row node "${nodeId}" failed on row ${rowIndex + 1}: ${message}`,
                    nodeId,
                  );
                }
              }

              if (resultFrames.length > 0) {
                const combined =
                  resultFrames.length === 1
                    ? resultFrames[0]!
                    : pl.concat(resultFrames);
                produced.push(["out", combined.lazy()]);
              } else {
                // No input rows: probe the callee with its declared defaults
                // solely to recover the output schema, discarding side effects.
                const probePrefix = `${nodeKey}:empty:`;
                const pendingStart = pendingSideEffects.length;
                try {
                  const probeValidated = validateFlow(callee.flow, sources);
                  await buildScope(
                    probeValidated,
                    calleeTargetId,
                    probePrefix,
                    depth + 1,
                    [...ancestorGateKeys, nodeKey],
                    callErrorNodeId,
                    callErrorLabel,
                  );
                  const probeFrame = resultFrameFor(probeValidated, probePrefix);
                  const emptyDf = await probeFrame.limit(0).collect();
                  produced.push(["out", emptyDf.lazy()]);
                } finally {
                  pendingSideEffects.length = pendingStart;
                  cleanupPrefix(probePrefix);
                  for (const key of [...scopedSignals.keys()]) {
                    if (key.startsWith(probePrefix)) scopedSignals.delete(key);
                  }
                }
              }
            } catch (err) {
              if (
                err instanceof FlowError &&
                err.nodeId === nodeId &&
                err.message.startsWith(`For Each Row node "${nodeId}" failed`)
              ) {
                throw err;
              }
              const message = err instanceof Error ? err.message : String(err);
              throw new FlowError(
                err instanceof FlowError ? err.status : 422,
                `For Each Row node "${nodeId}" failed: ${message}`,
                nodeId,
              );
            }
            break;
          }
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
            const insertSchema = node.data.columns
              ? node.data.columns.flatMap((c) => {
                  const found = inputSchema.find((col) => col.name === c.source);
                  return found ? [{ ...found, name: c.target }] : [];
                })
              : inputSchema;
            if (depth === 0) rootNodeSchemas[nodeId] = insertSchema;
            pendingSideEffects.push({
              kind: "insert",
              nodeId,
              connectionId: node.data.connectionId,
              table: node.data.table,
              columns: node.data.columns,
              frameKey: frameKey(mainEdge!.source, mainEdge!.sourceHandle ?? "out"),
              gateKeys: [...ancestorGateKeys, nodeKey],
              ...(rootCallNodeId !== undefined
                ? { errorNodeId: rootCallNodeId, errorCallLabel: rootCallLabel }
                : {}),
            });
            break;
          }
          case "executeSql": {
            // Void-only command node: no frame to validate — just queue the
            // command for the full-run execution phase (never during build,
            // so previews/exports cannot run it).
            pendingSideEffects.push({
              kind: "executeSql",
              nodeId,
              connectionId: node.data.connectionId,
              sql: renderSqlTemplate(
                node.data.sql,
                parameters,
                dialectFor(node.data.connectionId),
              ),
              gateKeys: [...ancestorGateKeys, nodeKey],
              ...(rootCallNodeId !== undefined
                ? { errorNodeId: rootCallNodeId, errorCallLabel: rootCallLabel }
                : {}),
            });
            break;
          }
          case "writeFile": {
            // Terminal sink: validate the input schema and queue a write for
            // a full run (previews/exports must never write). Param names
            // are resolved against effective (possibly per-row) overrides.
            const rawName =
              node.data.name.kind === "literal"
                ? node.data.name.value
                : parameters.get(node.data.name.name)?.defaultValue;
            if (typeof rawName !== "string") {
              throw new FlowError(
                422,
                node.data.name.kind === "param"
                  ? `Write file node "${nodeId}" could not resolve parameter "$${node.data.name.name}" to a string.`
                  : `Write file node "${nodeId}" needs a filename.`,
                nodeId,
              );
            }
            const baseName = sanitizeWriteFileName(rawName);
            if (!baseName) {
              throw new FlowError(
                422,
                `Write file node "${nodeId}" resolved filename is empty after removing path and illegal characters.`,
                nodeId,
              );
            }
            const inputSchemaDf = await mainInput().limit(0).collect();
            const inputSchema = frameSchema(inputSchemaDf);
            if (depth === 0) rootNodeSchemas[nodeId] = inputSchema;
            pendingSideEffects.push({
              kind: "writeFile",
              nodeId,
              fileName: writeFileNameWithExtension(baseName, node.data.format),
              format: node.data.format,
              frameKey: frameKey(mainEdge!.source, mainEdge!.sourceHandle ?? "out"),
              inputGateKey: keyOf(mainEdge!.source),
              gateKeys: [...ancestorGateKeys, nodeKey],
              ...(rootCallNodeId !== undefined
                ? { errorNodeId: rootCallNodeId, errorCallLabel: rootCallLabel }
                : {}),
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
          frames.set(frameKey(nodeId, portId), lf);
        }
        if (primarySchema && depth === 0) rootNodeSchemas[nodeId] = primarySchema;
        if (!skipGenericSignal) {
          const depSignals = voidSignalIn(nodeId);
          const signal = depSignals.every(Boolean);
          scopedSignals.set(nodeKey, signal);
          if (depth === 0) rootSignals[nodeId] = signal;
          if (runMode && depSignals.some((s) => !s)) {
            for (const [portId, lf] of produced) {
              frames.set(frameKey(nodeId, portId), lf.limit(0));
            }
          }
        }
      } catch (err) {
        // Drop any frames produced before the failure so descendants cannot
        // consume a half-built node's output.
        for (const key of [...frames.keys()]) {
          if (key.startsWith(`${nodeKey}#`)) frames.delete(key);
        }
        if (dataAncestors.has(nodeId) || node.type === "if" || node.type === "writeFile") {
          if (err instanceof FlowError) throw err;
          throw new FlowError(422, `${nodeErrorLabel(node)} failed: ${detail(err)}`, nodeId);
        }
        scopedSignals.set(nodeKey, false);
        if (depth === 0) rootSignals[nodeId] = false;
      }
    }
  };

  await buildScope(
    validated,
    targetNodeId,
    "",
    0,
    [],
    undefined,
    undefined,
    previewRowCap,
  );

  for (const pending of pendingSideEffects) {
    if (
      (pending.kind === "insert" || pending.kind === "writeFile") &&
      pending.frame === undefined
    ) {
      pending.frame = frames.get(pending.frameKey);
    }
  }

  return {
    frames,
    nodeSchemas: rootNodeSchemas,
    signals: rootSignals,
    portSignals: rootPortSignals,
    scopedSignals,
    pendingSideEffects,
    previewTruncated,
  };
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
  if (node.type === "if") return pl.DataFrame({}).lazy();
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
  if (node.type === "writeFile") {
    // Previewing a writeFile node shows the frame that *would* be written;
    // the write happens only on a full run.
    const mainEdge = validated.edges.find(
      (e) => e.target === nodeId && e.targetHandle === "main",
    )!;
    return frames.get(`${mainEdge.source}#${mainEdge.sourceHandle}`)!;
  }
  return frames.get(`${nodeId}#out`) ?? frames.get(`${nodeId}#matching`)!;
}

/**
 * Frame a validated callee flow returns as its table result: the `main`
 * input of its explicit output node when present, otherwise the primary
 * table output of its implicit result node (last table-producing node in
 * topological order).
 */
function calleeResultFrame(
  callee: ValidatedFlow,
  frames: Map<string, LazyFrame>,
  keyPrefix: string,
): LazyFrame | undefined {
  const resultNodeId = callee.resultNodeId;
  if (!resultNodeId) return undefined;
  if (callee.outputId) {
    const outputEdge = callee.edges.find(
      (edge) => edge.target === callee.outputId && edge.targetHandle === "main",
    );
    return outputEdge
      ? frames.get(
          `${keyPrefix}${outputEdge.source}#${outputEdge.sourceHandle}`,
        )
      : undefined;
  }
  const resultNode = callee.nodeById.get(resultNodeId);
  const port = resultNode ? primaryTableOutputPort(resultNode.type) : undefined;
  return port
    ? frames.get(`${keyPrefix}${resultNodeId}#${port.id}`)
    : undefined;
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
    if (!isLogicKind(node.type) && node.type !== "executeSql" && node.type !== "if") {
      return node.id;
    }
  }
  return topoOrder[topoOrder.length - 1];
}

/**
 * When a per-node preview targets a For Each Row node directly (or an output
 * that merely passes its frame through), the preview only needs `limit`
 * output rows. Let the node stop running input rows once that many rows are
 * collected, instead of materializing the concatenation of every invocation.
 */
function forEachRowPreviewRowLimit(
  validated: ValidatedFlow,
  previewedNodeId: string,
  limit: number,
): { nodeId: string; limit: number } | undefined {
  const node = validated.nodeById.get(previewedNodeId);
  if (!node) return undefined;
  if (node.type === "forEachRow") return { nodeId: previewedNodeId, limit };
  if (node.type !== "output") return undefined;
  const edge = validated.edges.find(
    (e) => e.target === previewedNodeId && e.targetHandle === "main",
  );
  const source = edge ? validated.nodeById.get(edge.source) : undefined;
  return source?.type === "forEachRow" ? { nodeId: source.id, limit } : undefined;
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

  const limit = clampPreviewLimit(options.previewLimit);
  const {
    frames,
    nodeSchemas,
    signals,
    portSignals,
    scopedSignals,
    pendingSideEffects,
    previewTruncated,
  } = await buildFrames(
    validated,
    sources,
    previewedNodeId,
    fullRun,
    fullRun
      ? undefined
      : forEachRowPreviewRowLimit(validated, previewedNodeId, limit),
    fullRun,
  );
  const previewedLf = frameForPreview(validated, frames, previewedNodeId);

  let collected: Frame;
  try {
    collected = await previewedLf.limit(limit).collect();
  } catch (err) {
    const previewedNode = validated.nodeById.get(previewedNodeId);
    throw new FlowError(
      422,
      `${previewedNode ? nodeErrorLabel(previewedNode) : `Node "${previewedNodeId}"`} failed during execution: ${detail(err)}`,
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
  const writes: NonNullable<RunResponse["writes"]> = {};
  if (fullRun) {
    for (const pending of pendingSideEffects) {
      if (!pending.gateKeys.every((key) => scopedSignals.get(key) === true)) {
        continue;
      }
      const errorNodeId = pending.errorNodeId ?? pending.nodeId;
      const sideEffectError = (message: string): FlowError =>
        new FlowError(
          422,
          pending.errorNodeId
            ? `${pending.errorCallLabel ?? "Run Flow"} node "${pending.errorNodeId}" failed: ${message}`
            : message,
          errorNodeId,
        );
      if (pending.kind === "executeSql") {
        try {
          const { rowsAffected } = await sources.executeSql(
            pending.connectionId,
            pending.sql,
          );
          const previous = executes[pending.nodeId];
          executes[pending.nodeId] =
            rowsAffected === undefined && previous?.rowsAffected === undefined
              ? {}
              : {
                  rowsAffected:
                    (previous?.rowsAffected ?? 0) + (rowsAffected ?? 0),
                };
        } catch (err) {
          if (err instanceof FlowError) throw err;
          throw sideEffectError(
            `Execute SQL node "${pending.nodeId}" failed: ${detail(err)}`,
          );
        }
        continue;
      }
      if (pending.kind === "writeFile") {
        // Skip writes on inactive data branches (the node or its main input
        // source emitted signal false); active empty frames still write.
        if (scopedSignals.get(pending.inputGateKey) !== true) continue;
        if (!sources.writeFile) {
          throw sideEffectError(
            `Write file node "${pending.nodeId}" cannot write files in this environment.`,
          );
        }
        if (!pending.frame) {
          throw sideEffectError(
            `Write file node "${pending.nodeId}" has no input frame.`,
          );
        }
        try {
          const df = await pending.frame.collect();
          const buffer = serializeFrame(df, pending.format);
          const written = await sources.writeFile(
            pending.fileName,
            pending.format,
            buffer,
          );
          writes[pending.nodeId] = {
            fileId: written.fileId,
            fileName: written.fileName,
            format: pending.format,
          };
        } catch (err) {
          if (err instanceof FlowError) throw err;
          throw sideEffectError(
            `Write file node "${pending.nodeId}" failed: ${detail(err)}`,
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
            throw sideEffectError(
              `Insert node "${pending.nodeId}" column "${col.source}" is not in its input frame.`,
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
        const previous = inserts[pending.nodeId];
        inserts[pending.nodeId] = {
          table: pending.table,
          rows: (previous?.rows ?? 0) + inserted,
        };
      } catch (err) {
        if (err instanceof FlowError) throw err;
        throw sideEffectError(
          `Insert node "${pending.nodeId}" failed: ${detail(err)}`,
        );
      }
    }
  }

  let totalRows: number | undefined;
  if (!previewTruncated) {
    try {
      const countDf = await previewedLf.select(pl.len().alias("__n")).collect();
      const count = (countDf.toRecords() as Record<string, unknown>[])[0]?.["__n"];
      if (typeof count === "number") totalRows = count;
    } catch {
      totalRows = undefined;
    }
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
    ...(Object.keys(portSignals).length > 0 ? { portSignals } : {}),
    ...(Object.keys(inserts).length > 0 ? { inserts } : {}),
    ...(Object.keys(executes).length > 0 ? { executes } : {}),
    ...(Object.keys(writes).length > 0 ? { writes } : {}),
    truncated: previewTruncated
      ? true
      : totalRows !== undefined
        ? totalRows > limit
        : collected.height >= limit,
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
  const validated = validateFlow(flow, sources, options.parameters);
  return executeValidatedFlow(validated, sources, options);
}

/** Execute a flow to a full materialized frame (for download export). Never runs sink side effects. */
export async function collectFlowFrame(
  flow: Parameters<typeof validateFlow>[0],
  sources: FlowSources,
  options: Pick<ExecuteOptions, "parameters"> = {},
): Promise<Frame> {
  const validated = validateFlow(flow, sources, options.parameters);
  const targetId = previewTargetId(validated);
  if (targetId === undefined) {
    throw new FlowError(400, "Flow is empty — nothing to export.");
  }
  const { frames } = await buildFrames(validated, sources, targetId, true);
  try {
    return await frameForPreview(validated, frames, targetId).collect();
  } catch (err) {
    const targetNode = validated.nodeById.get(targetId);
    throw new FlowError(
      422,
      `${targetNode ? nodeErrorLabel(targetNode) : `Node "${targetId}"`} failed during execution: ${detail(err)}`,
      targetId,
    );
  }
}
