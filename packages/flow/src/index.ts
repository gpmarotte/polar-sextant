/**
 * Shared types and zod schemas for Polar Sextant: the serializable flow IR
 * plus the preview payloads exchanged between the API (nodejs-polars) and
 * the web app. The API validates every run request against these schemas,
 * so the graph editor and the executor always agree on the contract.
 *
 * MVP node catalog: source / filter / select / withColumn / sort /
 * groupBy / join / union / split / limit / output. `withColumn` expressions
 * are a small closed set (column, literal, binary arithmetic, cast) — no
 * arbitrary code. Nodes connect through typed ports (see `PORTS` below):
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

export type FileFormat = "csv" | "json" | "ndjson" | "parquet";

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
}

/** Node kinds in the MVP flow catalog. */
export const FLOW_NODE_KINDS = [
  "source",
  "filter",
  "select",
  "withColumn",
  "sort",
  "groupBy",
  "join",
  "union",
  "split",
  "limit",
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
 * node's `out` port.
 */
export const PORTS: Record<FlowNodeKind, { inputs: PortDef[]; outputs: PortDef[] }> = {
  source: { inputs: [], outputs: [tableOut("out"), voidOut] },
  filter: { inputs: [tableIn("main"), voidIn], outputs: [tableOut("out"), voidOut] },
  select: { inputs: [tableIn("main"), voidIn], outputs: [tableOut("out"), voidOut] },
  withColumn: { inputs: [tableIn("main"), voidIn], outputs: [tableOut("out"), voidOut] },
  sort: { inputs: [tableIn("main"), voidIn], outputs: [tableOut("out"), voidOut] },
  groupBy: { inputs: [tableIn("main"), voidIn], outputs: [tableOut("out"), voidOut] },
  join: {
    inputs: [tableIn("main"), tableIn("right"), voidIn],
    outputs: [tableOut("out"), voidOut],
  },
  union: {
    inputs: [tableIn("main"), tableIn("right"), voidIn],
    outputs: [tableOut("out"), voidOut],
  },
  split: {
    inputs: [tableIn("main"), voidIn],
    outputs: [tableOut("matching"), tableOut("rest"), voidOut],
  },
  limit: { inputs: [tableIn("main"), voidIn], outputs: [tableOut("out"), voidOut] },
  output: { inputs: [tableIn("main"), voidIn], outputs: [] },
};

/** The output port an edge without `sourceHandle` intends (or undefined if ambiguous/absent). */
export function defaultSourcePort(kind: FlowNodeKind): PortDef | undefined {
  const outputs = PORTS[kind].outputs;
  return outputs.find((p) => p.id === "out");
}

export type FlowNodeKind = (typeof FLOW_NODE_KINDS)[number];

const id = z.string().min(1);

export const FilterOpSchema = z.enum([
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
  "isNull",
  "notNull",
]);
export type FilterOp = z.infer<typeof FilterOpSchema>;

const VALUE_OPS: ReadonlySet<string> = new Set(["eq", "neq", "gt", "gte", "lt", "lte", "in"]);

export const FilterConditionSchema = z
  .object({
    column: id,
    op: FilterOpSchema,
    /** Literal to compare against; required for value ops, array for `in`. Ignored for isNull/notNull. */
    value: z.unknown().optional(),
  })
  .superRefine((condition, ctx) => {
    if (VALUE_OPS.has(condition.op) && condition.value === undefined) {
      ctx.addIssue({
        code: "custom",
        message: `Filter op "${condition.op}" requires a value`,
      });
    }
    if (condition.op === "in" && condition.value !== undefined && !Array.isArray(condition.value)) {
      ctx.addIssue({ code: "custom", message: 'Filter op "in" requires an array value' });
    }
  });
export type FilterCondition = z.infer<typeof FilterConditionSchema>;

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

const nodeBase = { id };

export const FlowNodeSchema = z.discriminatedUnion("type", [
  z.object({ ...nodeBase, type: z.literal("source"), data: z.object({ fileId: id }) }),
  z.object({
    ...nodeBase,
    type: z.literal("filter"),
    data: z.object({ conditions: z.array(FilterConditionSchema).min(1) }),
  }),
  z.object({
    ...nodeBase,
    type: z.literal("select"),
    data: z.object({ columns: z.array(SelectColumnSchema).min(1) }),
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
    type: z.literal("join"),
    data: z.object({ on: z.array(id).min(1), how: JoinHowSchema }),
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
    type: z.literal("limit"),
    data: z.object({ n: z.number().int().positive().max(10_000_000) }),
  }),
  z.object({ ...nodeBase, type: z.literal("output"), data: z.object({}).default({}) }),
]);
export type FlowNode = z.infer<typeof FlowNodeSchema>;
export type SourceNode = Extract<FlowNode, { type: "source" }>;
export type FilterNode = Extract<FlowNode, { type: "filter" }>;
export type SelectNode = Extract<FlowNode, { type: "select" }>;
export type WithColumnNode = Extract<FlowNode, { type: "withColumn" }>;
export type SortNode = Extract<FlowNode, { type: "sort" }>;
export type GroupByNode = Extract<FlowNode, { type: "groupBy" }>;
export type JoinNode = Extract<FlowNode, { type: "join" }>;
export type UnionNode = Extract<FlowNode, { type: "union" }>;
export type SplitNode = Extract<FlowNode, { type: "split" }>;
export type LimitNode = Extract<FlowNode, { type: "limit" }>;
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
});
export type FlowFile = z.infer<typeof FlowFileSchema>;

export const MAX_PREVIEW_ROWS = 5000;

export const RunRequestSchema = z.object({
  flow: FlowSchema,
  /** Max rows returned in the preview (default 1000, max 5000). */
  previewLimit: z.number().int().positive().max(MAX_PREVIEW_ROWS).optional(),
  /** Preview this node's frame instead of the flow output (on-demand inspect). */
  nodeId: id.optional(),
});
export type RunRequest = z.infer<typeof RunRequestSchema>;

export {
  generatePythonCode,
  generateTypeScriptCode,
} from "./codegen.js";
export type { CodegenSourceInfo, CodegenSources } from "./codegen.js";

/** Lightweight metadata for a stored upload (no preview rows). */
export interface FileInfo {
  fileId: string;
  fileName: string;
  format: FileFormat;
  schema: ColumnSchema[];
  shape: FrameShape;
}

export const ExportFormatSchema = z.enum(["csv", "json", "ndjson", "parquet"]);
export type ExportFormat = z.infer<typeof ExportFormatSchema>;

export const ExportRequestSchema = z.object({
  flow: FlowSchema,
  format: ExportFormatSchema,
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

/** Response of `POST /api/flows/run`. */
export interface RunResponse {
  /** Id of the node whose frame was previewed (output node by default). */
  previewedNodeId: string;
  preview: PreviewPayload;
  schema: ColumnSchema[];
  /** Schema of every node on the path to the previewed node, keyed by node id. */
  nodeSchemas: Record<string, ColumnSchema[]>;
  /** True when the full frame has more rows than the preview. */
  truncated: boolean;
  totalRows?: number;
  timingMs: number;
}
