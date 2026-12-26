/**
 * Shared types and zod schemas for Polar Sextant: the serializable flow IR
 * plus the preview payloads exchanged between the API (nodejs-polars) and
 * the web app. The API validates every run request against these schemas,
 * so the graph editor and the executor always agree on the contract.
 *
 * MVP node catalog: source (file) / excelSource (spreadsheet) / dbQuery
 * (database query) / dbTable (table/view source) / filter /
 * select / withColumn / sort / groupBy / join / union / split / if / and /
 * or / xor / not / limit / runFlow (call a saved flow) / forEachRow (call a
 * saved flow once per input row) / insert (terminal DB sink) / executeSql
 * (void-only SQL command) / writeFile (terminal Sources Vault sink) / output. The `if` node is a control gate over its
 * input table: it evaluates its conditions to one boolean and activates
 * either its `true` or `false` dependency output (never both).
 * The logic kinds are pure control nodes over boolean `void` dependency
 * signals. `withColumn` expressions
 * are a small closed set (column, literal, binary arithmetic, cast) — no
 * arbitrary code. Filter/split condition values may instead reference a
 * flow-global parameter (`Flow.parameters`, `$name` in the UI). Nodes
 * connect through typed ports (see `PORTS` below):
 * table/series/scalar data ports plus void dependency ports.
 */
import { z } from "zod";

/** One column of a Polars frame, e.g. `{ name: "price", dtype: "Float64" }`. */
export interface ColumnSchema {
  name: string;
  dtype: string;
}

/** A bounded page of rows plus the schema that describes them. */
export interface PreviewPayload {
  schema: ColumnSchema[];
  rows: Record<string, unknown>[];
  /** Total rows in the full frame, when known (preview may be truncated). */
  totalRows?: number;
}

export type FileFormat = "csv" | "json" | "ndjson" | "parquet" | "xlsx";

/** Output formats shared by downloads and `writeFile` nodes. */
export const ExportFormatSchema = z.enum(["csv", "json", "ndjson", "parquet"]);
export type ExportFormat = z.infer<typeof ExportFormatSchema>;

export interface FrameShape {
  rows: number;
  columns: number;
}

/** Response of `POST /api/files`: stored file metadata plus a bounded preview. */
export interface UploadedFile {
  fileId: string;
  fileName: string;
  format: FileFormat;
  schema: ColumnSchema[];
  shape: FrameShape;
  preview: PreviewPayload;
  /** Worksheet names, for `.xlsx` uploads (first sheet when absent). */
  sheets?: string[];
}

/** Node kinds in the MVP flow catalog. */
export const FLOW_NODE_KINDS = [
  "source",
  "excelSource",
  "dbQuery",
  "dbTable",
  "filter",
  "columnFilter",
  "select",
  "columnPick",
  "withColumn",
  "sort",
  "groupBy",
  "pivot",
  "unpivot",
  "join",
  "union",
  "split",
  "if",
  "and",
  "or",
  "xor",
  "not",
  "limit",
  "runFlow",
  "forEachRow",
  "insert",
  "executeSql",
  "writeFile",
  "output",
] as const;

export type PortType = "table" | "series" | "scalar" | "void";

export interface PortDef {
  id: string;
  type: PortType;
  /** Input ports only: exactly one incoming edge required when true. */
  required?: boolean;
}

const tableIn = (id: string, required = true): PortDef => ({ id, type: "table", required });
const tableOut = (id: string): PortDef => ({ id, type: "table" });
const voidIn: PortDef = { id: "voidIn", type: "void" };
const voidOut: PortDef = { id: "voidOut", type: "void" };

/**
 * Typed ports per node kind — the single source of truth for handle
 * rendering (web), connection validation (API), and engine wiring.
 * Data ports of the same type connect; `void` ports carry ordering
 * dependencies only. Legacy edges without `sourceHandle` resolve to the
 * node's `out` port. Array order is the top-to-bottom handle order on
 * the node card, with the `void` dependency port always first.
 */
export const PORTS: Record<FlowNodeKind, { inputs: PortDef[]; outputs: PortDef[] }> = {
  source: { inputs: [], outputs: [voidOut, tableOut("out")] },
  excelSource: { inputs: [], outputs: [voidOut, tableOut("out")] },
  dbQuery: { inputs: [], outputs: [voidOut, tableOut("out")] },
  dbTable: { inputs: [], outputs: [voidOut, tableOut("out")] },
  filter: { inputs: [voidIn, tableIn("main")], outputs: [voidOut, tableOut("out")] },
  columnFilter: { inputs: [voidIn, tableIn("main")], outputs: [voidOut, tableOut("out")] },
  select: { inputs: [voidIn, tableIn("main")], outputs: [voidOut, tableOut("out")] },
  columnPick: { inputs: [voidIn, tableIn("main")], outputs: [voidOut, tableOut("out")] },
  withColumn: { inputs: [voidIn, tableIn("main")], outputs: [voidOut, tableOut("out")] },
  sort: { inputs: [voidIn, tableIn("main")], outputs: [voidOut, tableOut("out")] },
  groupBy: { inputs: [voidIn, tableIn("main")], outputs: [voidOut, tableOut("out")] },
  pivot: { inputs: [voidIn, tableIn("main")], outputs: [voidOut, tableOut("out")] },
  unpivot: { inputs: [voidIn, tableIn("main")], outputs: [voidOut, tableOut("out")] },
  join: {
    inputs: [voidIn, tableIn("main"), tableIn("right")],
    outputs: [voidOut, tableOut("out")],
  },
  union: {
    inputs: [voidIn, tableIn("main"), tableIn("right")],
    outputs: [voidOut, tableOut("out")],
  },
  split: {
    inputs: [voidIn, tableIn("main")],
    outputs: [voidOut, tableOut("matching"), tableOut("rest")],
  },
  // Control gate over the input table: evaluates `conditions` (ANDed)
  // reduced by `quantifier` (any/all/none) to one boolean and activates
  // exactly one dependency output. No data output or `out` port, so edges
  // must specify sourceHandle ("true" or "false").
  if: {
    inputs: [voidIn, tableIn("main")],
    outputs: [
      { id: "true", type: "void" },
      { id: "false", type: "void" },
    ],
  },
  and: { inputs: [voidIn], outputs: [voidOut] },
  or: { inputs: [voidIn], outputs: [voidOut] },
  xor: { inputs: [voidIn], outputs: [voidOut] },
  not: { inputs: [voidIn], outputs: [voidOut] },
  limit: { inputs: [voidIn, tableIn("main")], outputs: [voidOut, tableOut("out")] },
  // Calls another saved flow: parameters are bound statically by name
  // (`bindings`), and the callee's first declared output table is the result.
  runFlow: { inputs: [voidIn], outputs: [voidOut, tableOut("out")] },
  // Calls another saved flow once per row of the input table: each callee
  // input is bound to a literal, a caller parameter, or an input row column;
  // callee output tables are concatenated in input-row order.
  forEachRow: { inputs: [voidIn, tableIn("main")], outputs: [voidOut, tableOut("out")] },
  // Terminal sink: consumes a table and writes it to a database table.
  // No table output; downstream nodes can only depend on it via `voidOut`
  // (e.g. wiring `voidOut` into the output node's `voidIn`).
  insert: { inputs: [voidIn, tableIn("main")], outputs: [voidOut] },
  // Void-only command node: runs arbitrary SQL on a full run; carries no
  // data frame — downstream nodes can only depend on it via `voidOut`.
  executeSql: { inputs: [voidIn], outputs: [voidOut] },
  // Terminal sink: serializes its input table and stores it as a new file in
  // the active project's Sources Vault on a full run. No table output.
  writeFile: { inputs: [voidIn, tableIn("main")], outputs: [voidOut] },
  output: { inputs: [voidIn, tableIn("main")], outputs: [] },
};

/** The output port an edge without `sourceHandle` intends (or undefined if ambiguous/absent). */
export function defaultSourcePort(kind: FlowNodeKind): PortDef | undefined {
  const outputs = PORTS[kind].outputs;
  return outputs.find((p) => p.id === "out");
}

/**
 * Primary table output port for a node kind: `out` when present, otherwise
 * the first table port (e.g. `split` → `matching`). Undefined for kinds that
 * produce no table frame (sinks, logic, `output`).
 */
export function primaryTableOutputPort(kind: FlowNodeKind): PortDef | undefined {
  const tablePorts = PORTS[kind].outputs.filter((p) => p.type === "table");
  return tablePorts.find((p) => p.id === "out") ?? tablePorts[0];
}

/**
 * Implicit result node for a flow without an `output` node: the last node in
 * topological order that produces a table frame. `topoOrder` must list node
 * ids in topological order.
 */
export function implicitFlowResultNodeId(
  nodes: readonly { id: string; type: FlowNodeKind }[],
  topoOrder: readonly string[],
): string | undefined {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  for (let i = topoOrder.length - 1; i >= 0; i--) {
    const node = byId.get(topoOrder[i]!);
    if (node && primaryTableOutputPort(node.type)) return node.id;
  }
  return undefined;
}

/** Boolean logic kinds — pure control nodes (void ports only, no data frame). */
export const LOGIC_NODE_KINDS = ["and", "or", "xor", "not"] as const;
export type LogicNodeKind = (typeof LOGIC_NODE_KINDS)[number];

export function isLogicKind(kind: FlowNodeKind): kind is LogicNodeKind {
  return (LOGIC_NODE_KINDS as readonly string[]).includes(kind);
}

/**
 * Terminal side-effect sink kinds. Full runs execute these even when they
 * are not wired upstream of an Output node (they produce no table result).
 */
export const SIDE_EFFECT_NODE_KINDS = ["insert", "executeSql", "writeFile"] as const;

export function isSideEffectNodeKind(kind: FlowNodeKind): boolean {
  return (SIDE_EFFECT_NODE_KINDS as readonly string[]).includes(kind);
}

export type FlowNodeKind = (typeof FLOW_NODE_KINDS)[number];

const id = z.string().min(1);

export const FilterOpSchema = z.enum([
  "eq",
  "neq",
  "contains",
  "notContains",
  "startsWith",
  "endsWith",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
  "isNull",
  "notNull",
]);
export type FilterOp = z.infer<typeof FilterOpSchema>;

const VALUE_OPS: ReadonlySet<string> = new Set([
  "eq",
  "neq",
  "contains",
  "notContains",
  "startsWith",
  "endsWith",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
]);

/**
 * Flow-global parameters: named, typed values defined once on the flow
 * (`Flow.parameters`) and referenced from filter/split conditions as
 * `{ kind: "param", name }` (displayed `$name`), and in `dbQuery` /
 * `executeSql` SQL text as `{{name}}` placeholders, instead of repeating
 * a literal. The stored `defaultValue` is what runs/codegen use.
 */
export const ParameterNameSchema = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Parameter name must be a valid identifier")
  .max(100);

export const FlowParameterTypeSchema = z.enum([
  "string",
  "number",
  "boolean",
  "string[]",
  "number[]",
]);
export type FlowParameterType = z.infer<typeof FlowParameterTypeSchema>;

export type FlowParameterValue = string | number | boolean | string[] | number[];

/** A parameter value as stored in a declaration default or supplied at run time. */
export const FlowParameterValueSchema = z.union([
  z.string(),
  z.number().finite(),
  z.boolean(),
  z.array(z.string()),
  z.array(z.number().finite()),
]);

/** Run-time parameter overrides keyed by parameter name. */
export const ParameterValuesSchema = z.record(z.string(), FlowParameterValueSchema);
export type ParameterValues = z.infer<typeof ParameterValuesSchema>;

/** Whether a default value's shape matches its declared parameter type. */
export function parameterValueMatchesType(
  type: FlowParameterType,
  value: unknown,
): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "string[]":
      return Array.isArray(value) && value.every((v) => typeof v === "string");
    case "number[]":
      return (
        Array.isArray(value) &&
        value.every((v) => typeof v === "number" && Number.isFinite(v))
      );
  }
}

export const FlowParameterSchema = z
  .object({
    name: ParameterNameSchema,
    type: FlowParameterTypeSchema,
    defaultValue: FlowParameterValueSchema,
    description: z.string().max(500).optional(),
    /**
     * When true, the parameter is an external input: its default can be
     * overridden per run (`RunRequest.parameters`) and, later, bound by
     * callers of this flow. Internal parameters keep their declared
     * default and cannot be overridden.
     */
    input: z.boolean().optional(),
  })
  .superRefine((param, ctx) => {
    if (!parameterValueMatchesType(param.type, param.defaultValue)) {
      ctx.addIssue({
        code: "custom",
        path: ["defaultValue"],
        message: `Default value does not match parameter type "${param.type}"`,
      });
    }
  });
export type FlowParameter = z.infer<typeof FlowParameterSchema>;

export type FilterScalar = string | number | boolean | null;

/**
 * A filter condition's comparison value: either an inline literal (array
 * for `in`) or a reference to a flow parameter (`$name` in the UI).
 * Legacy flows stored the bare literal (`value: 42`, `value: ["a"]`);
 * the schema below normalizes those to `{ kind: "literal", value }`, and
 * the engine/codegen helpers accept the bare form defensively for
 * programmatic callers that bypass zod.
 */
export type FilterValue =
  | { kind: "literal"; value: FilterScalar | FilterScalar[] }
  | { kind: "param"; name: string };

const FilterScalarSchema = z.union([
  z.string(),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);

export const FilterValueSchema = z
  .union([
    z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("literal"),
        value: z.union([FilterScalarSchema, z.array(FilterScalarSchema)]),
      }),
      z.object({ kind: z.literal("param"), name: ParameterNameSchema }),
    ]),
    z.union([FilterScalarSchema, z.array(FilterScalarSchema)]),
  ])
  .transform(
    (v): FilterValue =>
      typeof v === "object" && v !== null && !Array.isArray(v) && "kind" in v
        ? (v as FilterValue)
        : { kind: "literal", value: v as FilterScalar | FilterScalar[] },
  );

/** Normalize a legacy bare value or canonical ref to the canonical form. */
export function normalizeFilterValue(value: unknown): FilterValue | undefined {
  if (value === undefined) return undefined;
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const rec = value as { kind?: unknown; value?: unknown; name?: unknown };
    if (rec.kind === "param" && typeof rec.name === "string") {
      return { kind: "param", name: rec.name };
    }
    if (rec.kind === "literal") {
      return { kind: "literal", value: rec.value as FilterScalar | FilterScalar[] };
    }
  }
  return { kind: "literal", value: value as FilterScalar | FilterScalar[] };
}

/** Parameter name referenced by a filter value, when it is a param ref. */
export function filterValueParamName(value: unknown): string | undefined {
  const normalized = normalizeFilterValue(value);
  return normalized?.kind === "param" ? normalized.name : undefined;
}

/** Declared parameters of a flow keyed by name (later duplicates win). */
export function flowParameterMap(
  flow: { parameters?: readonly FlowParameter[] },
): Map<string, FlowParameter> {
  return new Map((flow.parameters ?? []).map((p) => [p.name, p]));
}

/** Resolve a filter value to its concrete literal (its default for params). */
export function resolveFilterValue(
  value: unknown,
  params: ReadonlyMap<string, FlowParameter>,
): unknown {
  const normalized = normalizeFilterValue(value);
  if (!normalized) return undefined;
  return normalized.kind === "literal"
    ? normalized.value
    : params.get(normalized.name)?.defaultValue;
}

/**
 * SQL text templates (`dbQuery.query`, `executeSql.sql`): a parameter is
 * referenced inline as `{{name}}` (whitespace tolerated) in a value
 * position, unquoted by the author — e.g.
 * `WHERE price > {{minPrice}} AND category IN {{allowedCategories}}`.
 * `renderSqlTemplate` substitutes each reference with a dialect-rendered
 * literal of the parameter's default (strings single-quoted with quotes
 * doubled; booleans `TRUE`/`FALSE` on Postgres, `1`/`0` on SQL Server;
 * lists parenthesized for `IN`, `(NULL)` when empty). Substitution is
 * naive text replacement: references inside string literals or comments
 * are replaced too, and parameters are values only — never identifiers.
 * Only well-formed `{{identifier}}` counts as a reference, so other
 * braces (JSON literals in SQL) pass through untouched.
 */
function sqlParamRefPattern(): RegExp {
  return /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
}

/** Unique parameter names referenced by `{{name}}` placeholders, in order. */
export function extractSqlParameterRefs(text: string): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(sqlParamRefPattern())) {
    const name = match[1]!;
    if (!seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  }
  return names;
}

function sqlStringLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function renderSqlParamValue(param: FlowParameter, dialect: DbKind): string {
  const value = param.defaultValue;
  switch (param.type) {
    case "string":
      return sqlStringLiteral(String(value));
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new Error(`Parameter "$${param.name}" is not a finite number.`);
      }
      return String(value);
    case "boolean":
      return dialect === "sqlserver" ? (value ? "1" : "0") : value ? "TRUE" : "FALSE";
    case "string[]": {
      const items = value as string[];
      return items.length > 0
        ? `(${items.map((item) => sqlStringLiteral(String(item))).join(", ")})`
        : "(NULL)";
    }
    case "number[]": {
      const items = value as number[];
      for (const item of items) {
        if (typeof item !== "number" || !Number.isFinite(item)) {
          throw new Error(`Parameter "$${param.name}" contains a non-finite number.`);
        }
      }
      return items.length > 0 ? `(${items.join(", ")})` : "(NULL)";
    }
  }
}

/**
 * Resolve every `{{name}}` placeholder in SQL text to its parameter's
 * default, rendered for the target dialect. Throws on an unknown name.
 */
export function renderSqlTemplate(
  text: string,
  params: ReadonlyMap<string, FlowParameter>,
  dialect: DbKind = "postgres",
): string {
  return text.replace(sqlParamRefPattern(), (_match, name: string) => {
    const param = params.get(name);
    if (!param) {
      throw new Error(
        `Unknown parameter "{{${name}}}" in SQL template (define "$${name}" in the Parameters panel).`,
      );
    }
    return renderSqlParamValue(param, dialect);
  });
}

export const FilterConditionSchema = z
  .object({
    column: id,
    op: FilterOpSchema,
    /**
     * Value to compare against: an inline literal (array for `in`) or a
     * `$param` reference. Required for value ops; ignored for
     * isNull/notNull (a param ref there is rejected — see validateFlow).
     * Legacy bare literals are normalized to `{ kind: "literal" }`.
     */
    value: FilterValueSchema.optional(),
  })
  .superRefine((condition, ctx) => {
    if (VALUE_OPS.has(condition.op) && condition.value === undefined) {
      ctx.addIssue({
        code: "custom",
        message: `Filter op "${condition.op}" requires a value`,
      });
    }
    if (
      condition.op === "in" &&
      condition.value?.kind === "literal" &&
      !Array.isArray(condition.value.value)
    ) {
      ctx.addIssue({ code: "custom", message: 'Filter op "in" requires an array value' });
    }
    if (
      (condition.op === "isNull" || condition.op === "notNull") &&
      condition.value?.kind === "param"
    ) {
      ctx.addIssue({
        code: "custom",
        message: `Filter op "${condition.op}" does not take a parameter value`,
      });
    }
  });
export type FilterCondition = z.infer<typeof FilterConditionSchema>;

export const ColumnFilterOpSchema = z.enum([
  "eq",
  "neq",
  "contains",
  "notContains",
  "startsWith",
  "endsWith",
]);
export type ColumnFilterOp = z.infer<typeof ColumnFilterOpSchema>;

/** One rule matched against each column name (string literal or `$param`). */
export const ColumnFilterConditionSchema = z
  .object({
    op: ColumnFilterOpSchema,
    value: FilterValueSchema,
  })
  .superRefine((condition, ctx) => {
    if (
      condition.value.kind === "literal" &&
      typeof condition.value.value !== "string"
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Column filter literal value must be a string",
      });
    }
  });
export type ColumnFilterCondition = z.infer<typeof ColumnFilterConditionSchema>;

/**
 * How an `if` node reduces its row predicate over the input table to one
 * branch boolean. Null predicate results never count as a match:
 * - `any`: at least one row matches (empty / all-null -> false)
 * - `all`: every row matches (empty -> true; any non-match or null -> false)
 * - `none`: no row matches (empty / all-null -> true)
 */
export const IfQuantifierSchema = z.enum(["any", "all", "none"]);
export type IfQuantifier = z.infer<typeof IfQuantifierSchema>;

export const IfDataSchema = z.object({
  quantifier: IfQuantifierSchema.default("any"),
  /** ANDed row predicate, same condition language as filter/split. */
  conditions: z.array(FilterConditionSchema).min(1),
});
export type IfData = z.infer<typeof IfDataSchema>;

export const ColumnFilterModeSchema = z.enum(["keep", "drop"]);
export type ColumnFilterMode = z.infer<typeof ColumnFilterModeSchema>;

export const ColumnFilterDataSchema = z.object({
  mode: ColumnFilterModeSchema.default("keep"),
  conditions: z.array(ColumnFilterConditionSchema).min(1),
});
export type ColumnFilterData = z.infer<typeof ColumnFilterDataSchema>;

export const ColumnPickDataSchema = z.object({
  /** Columns to keep from the main input, in output order. */
  columns: z.array(id),
});
export type ColumnPickData = z.infer<typeof ColumnPickDataSchema>;

const SelectColumnSchema = z.object({
  name: id,
  alias: id.optional(),
});

const SortKeySchema = z.object({
  column: id,
  descending: z.boolean().default(false),
});

const AggFnSchema = z.enum(["sum", "mean", "min", "max", "count", "first", "last"]);
export type AggFn = z.infer<typeof AggFnSchema>;

const AggregationSchema = z.object({
  /** Source column; omit only for `count` (count of rows). */
  column: id.optional(),
  fn: AggFnSchema,
  alias: id,
});

export const PivotAggFnSchema = z.enum([
  "sum",
  "max",
  "min",
  "mean",
  "median",
  "first",
  "last",
  "count",
]);
export type PivotAggFn = z.infer<typeof PivotAggFnSchema>;

const LiteralValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);

export const OperandSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("column"), column: id }),
  z.object({ kind: z.literal("literal"), value: LiteralValueSchema }),
]);
export type Operand = z.infer<typeof OperandSchema>;

export const BinaryOpSchema = z.enum(["add", "sub", "mul", "div"]);
export type BinaryOp = z.infer<typeof BinaryOpSchema>;

/** Polars canonical dtype names accepted by cast expressions. */
export const CastDtypeSchema = z.enum(["Int64", "UInt64", "Float64", "String", "Bool", "Date"]);
export type CastDtype = z.infer<typeof CastDtypeSchema>;

export const ExpressionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("column"), column: id }),
  z.object({ kind: z.literal("literal"), value: LiteralValueSchema }),
  z.object({
    kind: z.literal("binary"),
    op: BinaryOpSchema,
    left: OperandSchema,
    right: OperandSchema,
  }),
  z.object({ kind: z.literal("cast"), column: id, dtype: CastDtypeSchema }),
]);
export type Expression = z.infer<typeof ExpressionSchema>;

export const DerivedColumnSchema = z.object({
  alias: id,
  expr: ExpressionSchema,
});
export type DerivedColumn = z.infer<typeof DerivedColumnSchema>;

const JoinHowSchema = z.enum(["inner", "left", "right", "full"]);
export type JoinHow = z.infer<typeof JoinHowSchema>;

/** Maximum length of a node's optional user description (after trimming). */
export const NODE_DESCRIPTION_MAX_LENGTH = 280;

const nodeBase = {
  id,
  /** Optional short user note shown on the node card, errors, and code comments. */
  description: z.string().trim().max(NODE_DESCRIPTION_MAX_LENGTH).optional(),
};

/**
 * A `source` node references an uploaded file (`fileId`). A `dbQuery` node
 * references a database connection plus SQL query (`connectionId` + `query`).
 * Credentials for connections live server-side only (see DbConnectionInfo).
 */
export const SourceDataSchema = z.object({ fileId: id });
export type SourceData = z.infer<typeof SourceDataSchema>;

/**
 * Read options shared by the `excelSource` node and the generic `source`
 * node when it points at a spreadsheet (mirrors the main PyPolars
 * `read_excel` knobs: sheet, header, row window, empty trimming).
 */
export interface ExcelReadOptions {
  /** Worksheet by name; omit for the first sheet. */
  sheet?: string;
  /** First remaining row is the header (default true); false → `column_0…`. */
  hasHeader?: boolean;
  /** Rows to skip before the header/data (default 0). */
  skipRows?: number;
  /** Max data rows to read, after the header; omit for all. */
  nRows?: number;
  /** Drop rows that are entirely empty (default true). */
  dropEmptyRows?: boolean;
  /** Drop columns that are entirely empty (default true). */
  dropEmptyCols?: boolean;
}

export const ExcelSourceDataSchema = z.object({
  fileId: id,
  sheet: z.string().trim().min(1).max(200).optional(),
  hasHeader: z.boolean().default(true),
  skipRows: z.number().int().min(0).max(1_000_000).default(0),
  nRows: z.number().int().positive().max(10_000_000).optional(),
  dropEmptyRows: z.boolean().default(true),
  dropEmptyCols: z.boolean().default(true),
});
export type ExcelSourceData = z.infer<typeof ExcelSourceDataSchema>;

export const DbQueryDataSchema = z.object({ connectionId: id, query: z.string().trim().min(1) });
export type DbQueryData = z.infer<typeof DbQueryDataSchema>;

/** Database object kind listed by the Table/View picker. */
export const DbObjectTypeSchema = z.enum(["table", "view"]);
export type DbObjectType = z.infer<typeof DbObjectTypeSchema>;

/** Plain SQL identifier (schema, table, or view name) — quoted per dialect server-side. */
export const DbIdentifierSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Expected a plain SQL identifier");

/**
 * A `dbTable` node reads the full contents (`SELECT *`) of a schema-qualified
 * table or view on a vault connection. `objectType` records how the object
 * was picked in the schema → Table/View → name tree.
 */
export const DbTableDataSchema = z.object({
  connectionId: id,
  schema: DbIdentifierSchema,
  name: DbIdentifierSchema,
  objectType: DbObjectTypeSchema,
});
export type DbTableData = z.infer<typeof DbTableDataSchema>;

/**
 * An `insert` node (terminal sink) appends its input frame to a database
 * table on the referenced connection. `table` is `name` or `schema.name`
 * (identifiers only — quoted per dialect server-side, never raw SQL).
 * `columns` optionally maps input columns to target columns (subset +
 * rename); omitted means identity mapping over all input columns.
 */
export const InsertTableSchema = z
  .string()
  .trim()
  .regex(
    /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/,
    "Table must be a plain name or schema.name",
  );

export const InsertColumnSchema = z.object({ source: id, target: id });
export type InsertColumn = z.infer<typeof InsertColumnSchema>;

export const InsertDataSchema = z.object({
  connectionId: id,
  table: InsertTableSchema,
  columns: z.array(InsertColumnSchema).min(1).optional(),
});
export type InsertData = z.infer<typeof InsertDataSchema>;

/**
 * An `executeSql` node runs an arbitrary SQL command (any statement(s) the
 * driver accepts) against the referenced connection. Void ports only: it
 * sits in dependency chains (e.g. before an `insert` that writes to a
 * table it creates) and executes on full runs only, like `insert`.
 */
export const ExecuteSqlDataSchema = z.object({
  connectionId: id,
  sql: z.string().trim().min(1),
});
export type ExecuteSqlData = z.infer<typeof ExecuteSqlDataSchema>;

/**
 * A `writeFile` node saves its input frame into the active project's
 * Sources Vault as a new file. `name` is either a literal base filename or
 * a reference to a flow string parameter; the extension is assigned from
 * the chosen Polars output format (`csv`, `json`, `ndjson`, `parquet`).
 */
export const WriteFileNameSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("literal"), value: z.string().trim().min(1).max(200) }),
  z.object({ kind: z.literal("param"), name: ParameterNameSchema }),
]);
export type WriteFileName = z.infer<typeof WriteFileNameSchema>;

export const WriteFileDataSchema = z.object({
  name: WriteFileNameSchema,
  format: ExportFormatSchema.default("csv"),
});
export type WriteFileData = z.infer<typeof WriteFileDataSchema>;

/** Strip path parts and illegal filename characters from a write-file base name. */
export function sanitizeWriteFileName(value: string): string {
  let base = value.trim();
  const slash = Math.max(base.lastIndexOf("/"), base.lastIndexOf("\\"));
  if (slash >= 0) base = base.slice(slash + 1);
  // Users may type the extension by habit; the chosen format always wins.
  base = base.replace(/\.(csv|json|ndjson|jsonl|parquet|xlsx)$/i, "");
  base = base
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+|[.\s]+$/g, "");
  return base;
}

/** Final vault filename for a `writeFile` node (extension matches format). */
export function writeFileNameWithExtension(base: string, format: ExportFormat): string {
  return `${sanitizeWriteFileName(base)}.${format}`;
}

/** Parameter name referenced by a `writeFile` node's name, when it is a param ref. */
export function writeFileNameParamName(name: WriteFileName | undefined): string | undefined {
  return name?.kind === "param" ? name.name : undefined;
}

/**
 * Static argument for one callee input parameter of a `runFlow` node:
 * either a literal value (checked against the callee parameter type) or a
 * reference to a parameter declared by the *caller* flow.
 */
export const RunFlowBindingSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("literal"), value: FlowParameterValueSchema }),
  z.object({ kind: z.literal("param"), name: ParameterNameSchema }),
]);
export type RunFlowBinding = z.infer<typeof RunFlowBindingSchema>;

export const RunFlowDataSchema = z.object({
  /** Saved flow id in the active project's flow store. */
  flowId: id,
  /** Callee input parameter name → literal or caller parameter reference. */
  bindings: z.record(z.string(), RunFlowBindingSchema).default({}),
});
export type RunFlowData = z.infer<typeof RunFlowDataSchema>;

/** Caller parameter names referenced by a Run Flow node's bindings (unique, in order). */
export function runFlowBindingParamNames(
  bindings: Record<string, RunFlowBinding> | undefined,
): string[] {
  const names: string[] = [];
  for (const binding of Object.values(bindings ?? {})) {
    if (binding.kind === "param" && !names.includes(binding.name)) names.push(binding.name);
  }
  return names;
}

/**
 * Argument for one callee input parameter of a `forEachRow` node: a static
 * literal, a reference to a parameter declared by the *caller* flow, or a
 * column of the node's input table (supplying that cell from each row).
 * Column bindings are limited to scalar parameter types (`string`, `number`,
 * `boolean`) — list parameters cannot come from a single row cell.
 */
export const ForEachRowBindingSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("literal"), value: FlowParameterValueSchema }),
  z.object({ kind: z.literal("param"), name: ParameterNameSchema }),
  z.object({ kind: z.literal("column"), column: id }),
]);
export type ForEachRowBinding = z.infer<typeof ForEachRowBindingSchema>;

export const ForEachRowDataSchema = z.object({
  /** Saved flow id in the active project's flow store. */
  flowId: id,
  /** Callee input parameter name → literal, caller parameter, or input row column. */
  bindings: z.record(z.string(), ForEachRowBindingSchema).default({}),
});
export type ForEachRowData = z.infer<typeof ForEachRowDataSchema>;

/** Caller parameter names referenced by a For Each Row node's bindings (unique, in order). */
export function forEachRowBindingParamNames(
  bindings: Record<string, ForEachRowBinding> | undefined,
): string[] {
  const names: string[] = [];
  for (const binding of Object.values(bindings ?? {})) {
    if (binding.kind === "param" && !names.includes(binding.name)) names.push(binding.name);
  }
  return names;
}

export const FlowNodeSchema = z.discriminatedUnion("type", [
  z.object({ ...nodeBase, type: z.literal("source"), data: SourceDataSchema }),
  z.object({ ...nodeBase, type: z.literal("excelSource"), data: ExcelSourceDataSchema }),
  z.object({ ...nodeBase, type: z.literal("dbQuery"), data: DbQueryDataSchema }),
  z.object({ ...nodeBase, type: z.literal("dbTable"), data: DbTableDataSchema }),
  z.object({
    ...nodeBase,
    type: z.literal("filter"),
    data: z.object({ conditions: z.array(FilterConditionSchema).min(1) }),
  }),
  z.object({
    ...nodeBase,
    type: z.literal("columnFilter"),
    data: ColumnFilterDataSchema,
  }),
  z.object({
    ...nodeBase,
    type: z.literal("select"),
    data: z.object({ columns: z.array(SelectColumnSchema).min(1) }),
  }),
  z.object({
    ...nodeBase,
    type: z.literal("columnPick"),
    data: ColumnPickDataSchema,
  }),
  z.object({
    ...nodeBase,
    type: z.literal("withColumn"),
    data: z.object({ columns: z.array(DerivedColumnSchema).min(1) }),
  }),
  z.object({
    ...nodeBase,
    type: z.literal("sort"),
    data: z.object({ by: z.array(SortKeySchema).min(1) }),
  }),
  z.object({
    ...nodeBase,
    type: z.literal("groupBy"),
    data: z.object({
      keys: z.array(id).default([]),
      aggregations: z.array(AggregationSchema).min(1),
    }),
  }),
  z.object({
    ...nodeBase,
    type: z.literal("pivot"),
    data: z.object({
      /** Row-defining columns kept as-is; empty = one row per `on` combination. */
      index: z.array(id).default([]),
      /** Column(s) whose values become the new columns. */
      on: z.array(id).min(1),
      /** Value column(s) moved under the new columns (`value_onvalue` when several). */
      values: z.array(id).min(1),
      aggregateFn: PivotAggFnSchema.default("first"),
      maintainOrder: z.boolean().default(false),
      sortColumns: z.boolean().default(false),
    }),
  }),
  z.object({
    ...nodeBase,
    type: z.literal("unpivot"),
    data: z.object({
      /** Identifier columns repeated on every output row; empty = none. */
      index: z.array(id).default([]),
      /** Value columns melted to rows; empty = every column not in `index`. */
      values: z.array(id).default([]),
      variableName: id.default("variable"),
      valueName: id.default("value"),
    }),
  }),
  z.object({
    ...nodeBase,
    type: z.literal("join"),
    data: z
      .object({
        /** Join keys with the same column name on both inputs. */
        on: z.array(id).default([]),
        /** Main-input key columns paired positionally with `rightOn`. */
        leftOn: z.array(id).optional(),
        /** Right-input key columns paired positionally with `leftOn`. */
        rightOn: z.array(id).optional(),
        how: JoinHowSchema,
      })
      .superRefine((data, ctx) => {
        if (data.on.length + (data.leftOn?.length ?? 0) === 0) {
          ctx.addIssue({
            code: "custom",
            path: ["on"],
            message: "Join requires at least one key column.",
          });
        }
        if ((data.leftOn?.length ?? 0) !== (data.rightOn?.length ?? 0)) {
          ctx.addIssue({
            code: "custom",
            path: ["rightOn"],
            message: "leftOn and rightOn must list the same number of columns.",
          });
        }
      }),
  }),
  z.object({
    ...nodeBase,
    type: z.literal("union"),
    data: z.object({}).default({}),
  }),
  z.object({
    ...nodeBase,
    type: z.literal("split"),
    data: z.object({ conditions: z.array(FilterConditionSchema).min(1) }),
  }),
  z.object({
    ...nodeBase,
    type: z.literal("if"),
    data: IfDataSchema,
  }),
  z.object({
    ...nodeBase,
    type: z.literal("and"),
    data: z.object({}).default({}),
  }),
  z.object({
    ...nodeBase,
    type: z.literal("or"),
    data: z.object({}).default({}),
  }),
  z.object({
    ...nodeBase,
    type: z.literal("xor"),
    data: z.object({}).default({}),
  }),
  z.object({
    ...nodeBase,
    type: z.literal("not"),
    data: z.object({}).default({}),
  }),
  z.object({ ...nodeBase, type: z.literal("limit"), data: z.object({ n: z.number().int().positive().max(10_000_000) }) }),
  z.object({ ...nodeBase, type: z.literal("runFlow"), data: RunFlowDataSchema }),
  z.object({ ...nodeBase, type: z.literal("forEachRow"), data: ForEachRowDataSchema }),
  z.object({ ...nodeBase, type: z.literal("insert"), data: InsertDataSchema }),
  z.object({ ...nodeBase, type: z.literal("executeSql"), data: ExecuteSqlDataSchema }),
  z.object({ ...nodeBase, type: z.literal("writeFile"), data: WriteFileDataSchema }),
  z.object({ ...nodeBase, type: z.literal("output"), data: z.object({}).default({}) }),
]);
export type FlowNode = z.infer<typeof FlowNodeSchema>;
export type SourceNode = Extract<FlowNode, { type: "source" }>;
export type ExcelSourceNode = Extract<FlowNode, { type: "excelSource" }>;
export type DbQueryNode = Extract<FlowNode, { type: "dbQuery" }>;
export type DbTableNode = Extract<FlowNode, { type: "dbTable" }>;
export type FilterNode = Extract<FlowNode, { type: "filter" }>;
export type ColumnFilterNode = Extract<FlowNode, { type: "columnFilter" }>;
export type SelectNode = Extract<FlowNode, { type: "select" }>;
export type ColumnPickNode = Extract<FlowNode, { type: "columnPick" }>;
export type WithColumnNode = Extract<FlowNode, { type: "withColumn" }>;
export type SortNode = Extract<FlowNode, { type: "sort" }>;
export type GroupByNode = Extract<FlowNode, { type: "groupBy" }>;
export type PivotNode = Extract<FlowNode, { type: "pivot" }>;
export type UnpivotNode = Extract<FlowNode, { type: "unpivot" }>;
export type JoinNode = Extract<FlowNode, { type: "join" }>;
export type UnionNode = Extract<FlowNode, { type: "union" }>;
export type SplitNode = Extract<FlowNode, { type: "split" }>;
export type IfNode = Extract<FlowNode, { type: "if" }>;
export type AndNode = Extract<FlowNode, { type: "and" }>;
export type OrNode = Extract<FlowNode, { type: "or" }>;
export type XorNode = Extract<FlowNode, { type: "xor" }>;
export type NotNode = Extract<FlowNode, { type: "not" }>;
export type LimitNode = Extract<FlowNode, { type: "limit" }>;
export type RunFlowNode = Extract<FlowNode, { type: "runFlow" }>;
export type ForEachRowNode = Extract<FlowNode, { type: "forEachRow" }>;
export type InsertNode = Extract<FlowNode, { type: "insert" }>;
export type ExecuteSqlNode = Extract<FlowNode, { type: "executeSql" }>;
export type WriteFileNode = Extract<FlowNode, { type: "writeFile" }>;
export type OutputNode = Extract<FlowNode, { type: "output" }>;

export const FlowEdgeSchema = z.object({
  source: id,
  target: id,
  /** Which output port of the source node this edge leaves (default: its `out` port). */
  sourceHandle: z.string().min(1).optional(),
  /** Which input port of the target node this edge feeds (default: `main`). */
  targetHandle: z.string().min(1).optional(),
});
export type FlowEdge = z.infer<typeof FlowEdgeSchema>;

/** A complete data flow as JSON — the unit the graph editor produces. */
export const FlowSchema = z.object({
  version: z.literal(1).default(1),
  /** Flow-global parameters referenced by filter, split, and column filter rules as `$name`. */
  parameters: z.array(FlowParameterSchema).optional(),
  nodes: z.array(FlowNodeSchema),
  edges: z.array(FlowEdgeSchema),
});
export type Flow = z.infer<typeof FlowSchema>;

/**
 * A flow exported/imported as a JSON file. `sources` records which uploaded
 * file each source node referenced at export time, so an import on another
 * machine/session can remap fileIds by matching file name.
 */
export const FlowFileSchema = z.object({
  format: z.literal("polar-sextant-flow"),
  version: z.literal(1),
  name: z.string().default("Imported flow"),
  flow: FlowSchema,
  positions: z.record(z.string(), z.object({ x: z.number(), y: z.number() })).optional(),
  sources: z
    .array(z.object({ fileId: z.string(), fileName: z.string() }))
    .optional(),
  /** Database connections referenced by dbQuery/dbTable/insert/executeSql nodes, for id remapping by name on import. */
  connections: z
    .array(z.object({ connectionId: z.string(), name: z.string() }))
    .optional(),
  /**
   * Saved flows referenced (transitively) by `runFlow` / `forEachRow` nodes in `flow`, in
   * dependency order (callees before callers). `name` allows remapping to an
   * existing saved flow with the same name on import; `flow` carries the
   * definition so a missing referenced flow can be recreated on import.
   */
  flows: z
    .array(
      z.object({
        flowId: z.string(),
        name: z.string(),
        flow: FlowSchema.optional(),
      }),
    )
    .optional(),
});
export type FlowFile = z.infer<typeof FlowFileSchema>;

/** Default rows returned per preview when the client sends no limit. */
export const DEFAULT_PREVIEW_ROWS = 1000;
/** Hard cap on preview rows; a limit of 0 ("no limit") returns up to this many. */
export const MAX_PREVIEW_ROWS = 5000;

export const RunRequestSchema = z.object({
  flow: FlowSchema,
  /** Max rows returned in the preview (default 1000; 0 = no limit, capped at MAX_PREVIEW_ROWS). */
  previewLimit: z.number().int().min(0).max(MAX_PREVIEW_ROWS).optional(),
  /** Preview this node's frame instead of the flow output (on-demand inspect). */
  nodeId: id.optional(),
  /**
   * Overrides for parameters declared with `input: true`, keyed by name.
   * Omitted inputs use their declared default; unknown/non-input names and
   * type mismatches are rejected during validation.
   */
  parameters: ParameterValuesSchema.optional(),
});
export type RunRequest = z.infer<typeof RunRequestSchema>;

export {
  generatePythonCode,
  generateTypeScriptCode,
} from "./codegen.js";
export type {
  CodegenFlowDefinitions,
  CodegenSourceInfo,
  CodegenSources,
} from "./codegen.js";

/**
 * Public view of a vault database connection. The password never leaves
 * the server; clients only see that one is stored (`hasPassword`).
 */
export type DbKind = "postgres" | "sqlserver";

export interface PostgresConnectionInfo {
  id: string;
  name: string;
  kind: "postgres";
  host: string;
  port: number;
  database: string;
  user: string;
  ssl: boolean;
  hasPassword: boolean;
}

export interface SqlServerConnectionInfo {
  id: string;
  name: string;
  kind: "sqlserver";
  /** Server address: `host`, `host\instance`, or `host:port` — passed straight to the driver. */
  server: string;
  database: string;
  user: string;
  encrypt: boolean;
  trustServerCertificate: boolean;
  hasPassword: boolean;
}

export type DbConnectionInfo = PostgresConnectionInfo | SqlServerConnectionInfo;

/** One schema-qualified table or view from a connection's metadata. */
export interface DbObjectInfo {
  schema: string;
  name: string;
  objectType: DbObjectType;
}

/** Response of `GET /api/connections/:id/tables` (schema-qualified names). */
export interface DbTablesResponse {
  tables: string[];
}

/** Response of `GET /api/connections/:id/objects` (tables and views for the picker). */
export interface DbObjectsResponse {
  objects: DbObjectInfo[];
}

/** Dialect-quoted SQL identifier (double quotes for Postgres, brackets for SQL Server). */
export function quoteDbIdentifier(kind: DbKind, part: string): string {
  return kind === "sqlserver"
    ? `[${part.replaceAll("]", "]]")}]`
    : `"${part.replaceAll('"', '""')}"`;
}

/** `SELECT * FROM <dialect-quoted schema.name>` for a Table/View source node. */
export function buildTableSelectSql(
  kind: DbKind,
  schema: string,
  name: string,
): string {
  return `SELECT * FROM ${quoteDbIdentifier(kind, schema)}.${quoteDbIdentifier(kind, name)}`;
}

/** Response of `GET /api/connections/:id/tables/:table/columns` (definition order). */
export interface DbColumnsResponse {
  columns: string[];
}

const ConnectionNameSchema = z.string().trim().min(1).max(100);
/** Optional on update: omit or empty to keep the stored password. */
const ConnectionPasswordSchema = z.string().optional();

export const DbConnectionInputSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("postgres"),
    name: ConnectionNameSchema,
    host: z.string().trim().min(1),
    port: z.number().int().min(1).max(65535).default(5432),
    database: z.string().trim().min(1),
    user: z.string().trim().min(1),
    password: ConnectionPasswordSchema,
    ssl: z.boolean().default(false),
  }),
  z.object({
    kind: z.literal("sqlserver"),
    name: ConnectionNameSchema,
    server: z.string().trim().min(1),
    database: z.string().trim().min(1),
    user: z.string().trim().min(1),
    password: ConnectionPasswordSchema,
    encrypt: z.boolean().default(true),
    trustServerCertificate: z.boolean().default(false),
  }),
]);
export type DbConnectionInput = z.infer<typeof DbConnectionInputSchema>;

/** Lightweight metadata for a stored upload (no preview rows). */
export interface FileInfo {
  fileId: string;
  fileName: string;
  format: FileFormat;
  schema: ColumnSchema[];
  shape: FrameShape;
  /** Worksheet names, for `.xlsx` uploads (first sheet when absent). */
  sheets?: string[];
}

export const ExportRequestSchema = z.object({
  flow: FlowSchema,
  format: ExportFormatSchema,
  /** Overrides for parameters declared with `input: true` (see `RunRequestSchema`). */
  parameters: ParameterValuesSchema.optional(),
});
export type ExportRequest = z.infer<typeof ExportRequestSchema>;

export interface NodePosition {
  x: number;
  y: number;
}

/** Body of `POST /api/flows` / `PUT /api/flows/:id` (drafts allowed: only zod-checked, not graph-validated). */
export const SavedFlowInputSchema = z.object({
  name: z.string().trim().min(1).max(200).default("Untitled flow"),
  flow: FlowSchema,
  positions: z.record(z.string(), z.object({ x: z.number(), y: z.number() })).optional(),
});
export type SavedFlowInput = z.infer<typeof SavedFlowInputSchema>;

/** A persisted flow as returned by the flows API. */
export interface SavedFlow {
  id: string;
  name: string;
  updatedAt: string;
  flow: Flow;
  positions?: Record<string, NodePosition>;
}

export const ProjectNameSchema = z.string().trim().min(1).max(200);
/** Body of `POST /api/projects` (no name creates an auto-persisted draft). */
export const ProjectCreateInputSchema = z.object({
  name: ProjectNameSchema.optional(),
});
export type ProjectCreateInput = z.infer<typeof ProjectCreateInputSchema>;
/** Body of `PUT /api/projects/:id` — names/renames and saves the project. */
export const ProjectUpdateInputSchema = z.object({
  name: ProjectNameSchema,
});
export type ProjectUpdateInput = z.infer<typeof ProjectUpdateInputSchema>;

/** A project owns one vault (uploads + connections) and its saved flows. */
export interface Project {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
}

/** Response of `POST /api/flows/run`. */
export interface RunResponse {
  /** Id of the node whose frame was previewed (output node by default). */
  previewedNodeId: string;
  preview: PreviewPayload;
  schema: ColumnSchema[];
  /** Schema of every node on the path to the previewed node, keyed by node id. */
  nodeSchemas: Record<string, ColumnSchema[]>;
  /**
   * Boolean dependency signal emitted by every built node (its `voidOut`
   * value), keyed by node id. Normal nodes emit `true` iff they built
   * successfully and all incoming dependency signals were active; logic
   * nodes fold their inputs. Nodes on void-only branches that fail emit
   * `false` instead of aborting the run.
   */
  signals: Record<string, boolean>;
  /**
   * Per-port dependency signals for control nodes with more than one void
   * output, keyed by node id then output port id (`{ true: bool, false: bool }`
   * for `if` nodes). Inactive upstream dependencies or upstream data-branch
   * inactivity make both outputs false. `signals[nodeId]` remains the node's
   * own active state (dependencies + input branch active, condition evaluated).
   */
  portSignals?: Record<string, Record<string, boolean>>;
  /**
   * Rows actually written by `insert` nodes during this run, keyed by node
   * id. Only populated on a full run (target = output) — per-node previews
   * and exports never write. Absent when no insert executed.
   */
  inserts?: Record<string, { table: string; rows: number }>;
  /**
   * SQL commands actually executed by `executeSql` nodes during this run,
   * keyed by node id (`rowsAffected` when the driver reports it). Same
   * full-run-only gating as `inserts`.
   */
  executes?: Record<string, { rowsAffected?: number }>;
  /**
   * Files written into the project's Sources Vault by `writeFile` nodes
   * during this run, keyed by node id. Full-run only, like `inserts`.
   */
  writes?: Record<string, { fileId: string; fileName: string; format: ExportFormat }>;
  /** True when the full frame has more rows than the preview. */
  truncated: boolean;
  totalRows?: number;
  timingMs: number;
}
