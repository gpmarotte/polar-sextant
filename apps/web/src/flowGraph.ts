import type { Node } from "@xyflow/react";
import type {
  ColumnFilterOp,
  ColumnSchema,
  DbConnectionInfo,
  DbKind,
  FilterCondition,
  FlowNode,
  FlowNodeKind,
  FileInfo,
  PortType,
  WriteFileName,
} from "@polar-sextant/flow";
import {
  ExportFormatSchema,
  normalizeFilterValue,
  writeFileNameWithExtension,
} from "@polar-sextant/flow";

/** Human label for a database dialect. */
export function connectionKindLabel(kind: DbKind): string {
  return kind === "sqlserver" ? "SQL Server" : "Postgres";
}

/** One-line `user@host/db` detail for a connection (kind-appropriate). */
export function connectionDetail(conn: DbConnectionInfo): string {
  return conn.kind === "sqlserver"
    ? `${conn.user}@${conn.server}/${conn.database}`
    : `${conn.user}@${conn.host}:${conn.port}/${conn.database}`;
}

/** Data carried by every canvas node; `flowData` is the exact IR payload. */
export interface GraphNodeData {
  [key: string]: unknown;
  kind: FlowNodeKind;
  flowData: Record<string, unknown>;
  /** Optional user note shown on the card and reused in errors/code comments. */
  description?: string;
  /** Output schema from the last run, when known. */
  schema?: ColumnSchema[];
  /** True when the last run failed at this node. */
  hasError?: boolean;
  /** Dependency signal on this node's void input(s) from the last run (AND of sources). */
  signalIn?: boolean;
  /** Dependency signal emitted on this node's void output from the last run. */
  signalOut?: boolean;
  /** Per-port dependency signals for multi-output control nodes (`if`). */
  signalOuts?: Record<string, boolean>;
  /** Display name for source nodes (the uploaded file's name). */
  fileLabel?: string;
  /** Display name for runFlow/forEachRow nodes (the referenced saved flow's name). */
  flowLabel?: string;
  /** Rows written by an `insert` node on the last full run, when known. */
  lastInserted?: number;
  /** Whether an `executeSql` node ran on the last full run. */
  lastExecuted?: boolean;
  /** Driver-reported affected rows for that execution, when known. */
  lastRowsAffected?: number;
  /** File written by a `writeFile` node on the last full run, when known. */
  lastWritten?: { fileId: string; fileName: string; format: string };
}

export type GraphNode = Node<GraphNodeData, "flowNode">;

/** Semantic port types: label + accent shared by handles, legend and validation copy. */
export const PORT_TYPE_META: Record<
  PortType,
  { label: string; color: string; description: string }
> = {
  table: {
    label: "Table",
    color: "#228be6",
    description: "Table / DataFrame — rows and columns",
  },
  series: {
    label: "Series",
    color: "#7048e8",
    description: "Series — a single column of values",
  },
  scalar: {
    label: "Scalar",
    color: "#f08c00",
    description: "Scalar — one value",
  },
  void: {
    label: "Dependency",
    color: "#2f9e44",
    description: "Dependency — ordering signal only, no data",
  },
};

/**
 * Category accents instead of per-kind rainbow colors: blue = table I/O,
 * violet = transform, cyan = combine, orange = database side effect, green =
 * dependency logic. Red stays reserved for errors and destructive actions.
 */
export const KIND_META: Record<FlowNodeKind, { label: string; color: string }> = {
  source: { label: "Source file", color: "blue" },
  excelSource: { label: "Excel source", color: "blue" },
  dbQuery: { label: "Source query", color: "blue" },
  dbTable: { label: "Table/View", color: "blue" },
  filter: { label: "Filter Rows", color: "violet" },
  columnFilter: { label: "Filter Columns", color: "violet" },
  select: { label: "Select", color: "violet" },
  columnPick: { label: "Column Pick", color: "violet" },
  withColumn: { label: "With column", color: "violet" },
  sort: { label: "Sort", color: "violet" },
  groupBy: { label: "Group by", color: "violet" },
  pivot: { label: "Pivot", color: "violet" },
  unpivot: { label: "Unpivot", color: "violet" },
  join: { label: "Join", color: "cyan" },
  union: { label: "Union", color: "cyan" },
  split: { label: "Split", color: "violet" },
  if: { label: "If", color: "green" },
  and: { label: "And", color: "green" },
  or: { label: "Or", color: "green" },
  xor: { label: "Xor", color: "green" },
  not: { label: "Not", color: "green" },
  limit: { label: "Limit", color: "violet" },
  runFlow: { label: "Run Flow", color: "green" },
  forEachRow: { label: "For Each Row", color: "green" },
  insert: { label: "Insert", color: "orange" },
  executeSql: { label: "Execute SQL", color: "orange" },
  writeFile: { label: "Write file", color: "orange" },
  output: { label: "Output", color: "blue" },
};

/** Human-readable node name (`Filter 1`) instead of a raw graph id (`filter-1`). */
export function nodeDisplayName(
  nodeId: string,
  nodes?: ReadonlyArray<{ id: string; data: { kind: FlowNodeKind } }>,
): string {
  const node = nodes?.find((item) => item.id === nodeId);
  const match = /^(.*)-(\d+)$/.exec(nodeId);
  const kind =
    node?.data.kind ??
    (match && Object.prototype.hasOwnProperty.call(KIND_META, match[1])
      ? (match[1] as FlowNodeKind)
      : undefined);
  if (!kind) return "Node";
  const label = KIND_META[kind].label;
  return match ? `${label} ${match[2]}` : label;
}

/** Deterministic ids (`filter-1`, `filter-2`, …) — handy for tests/debugging. */
export function makeNodeId(kind: FlowNodeKind, existing: ReadonlySet<string>): string {
  let n = 1;
  while (existing.has(`${kind}-${n}`)) n++;
  return `${kind}-${n}`;
}

type DataOf<K extends FlowNodeKind> = Extract<FlowNode, { type: K }>["data"];

export function defaultFlowData(
  kind: FlowNodeKind,
  uploads: FileInfo[],
  connections: DbConnectionInfo[] = [],
): Record<string, unknown> {
  // Defaults follow the most recently uploaded file, not uploads[0]
  // (after a restart the list is rebuilt from disk in arbitrary order).
  const firstFile = uploads[uploads.length - 1];
  const firstCol = firstFile?.schema[0]?.name ?? "value";
  const firstNumericCol =
    firstFile?.schema.find((c) => /Int|UInt|Float|Decimal/i.test(c.dtype))?.name ?? firstCol;
  switch (kind) {
    case "source": {
      return { fileId: firstFile?.fileId ?? "" } satisfies DataOf<"source">;
    }
    case "excelSource": {
      const excelFile = [...uploads].reverse().find((u) => u.format === "xlsx");
      return {
        fileId: excelFile?.fileId ?? "",
        hasHeader: true,
        skipRows: 0,
        dropEmptyRows: true,
        dropEmptyCols: true,
      } satisfies DataOf<"excelSource">;
    }
    case "dbQuery": {
      const connection = connections[0];
      if (connection) {
        return {
          connectionId: connection.id,
          query: "SELECT * FROM my_table",
        } satisfies DataOf<"dbQuery">;
      }
      return { connectionId: "", query: "SELECT * FROM my_table" } satisfies DataOf<"dbQuery">;
    }
    case "dbTable": {
      const connection = connections[0];
      return {
        connectionId: connection?.id ?? "",
        schema: connection?.kind === "sqlserver" ? "dbo" : "public",
        name: "my_table",
        objectType: "table",
      } satisfies DataOf<"dbTable">;
    }
    case "filter":
      return {
        conditions: [{ column: firstCol, op: "eq", value: { kind: "literal", value: "" } }],
      } satisfies DataOf<"filter">;
    case "columnFilter":
      return {
        mode: "keep",
        conditions: [{ op: "contains", value: { kind: "literal", value: "" } }],
      } satisfies DataOf<"columnFilter">;
    case "select":
      return { columns: [{ name: firstCol }] } satisfies DataOf<"select">;
    case "columnPick":
      return { columns: [] } satisfies DataOf<"columnPick">;
    case "withColumn":
      return {
        columns: [
          {
            alias: "derived",
            expr: {
              kind: "binary",
              op: "add",
              left: { kind: "column", column: firstNumericCol },
              right: { kind: "literal", value: 1 },
            },
          },
        ],
      } satisfies DataOf<"withColumn">;
    case "sort":
      return { by: [{ column: firstCol, descending: false }] } satisfies DataOf<"sort">;
    case "groupBy":
      return {
        keys: [firstCol],
        aggregations: [{ fn: "count", alias: "n" }],
      } satisfies DataOf<"groupBy">;
    case "pivot":
      return {
        index: [],
        on: [firstCol],
        values: [firstNumericCol],
        aggregateFn: "first",
        maintainOrder: false,
        sortColumns: false,
      } satisfies DataOf<"pivot">;
    case "unpivot":
      return {
        index: [],
        values: [],
        variableName: "variable",
        valueName: "value",
      } satisfies DataOf<"unpivot">;
    case "join":
      return { on: [], how: "left" } satisfies DataOf<"join">;
    case "union":
      return {} satisfies DataOf<"union">;
    case "split":
      return {
        conditions: [{ column: firstCol, op: "eq", value: { kind: "literal", value: "" } }],
      } satisfies DataOf<"split">;
    case "if":
      return {
        quantifier: "any",
        conditions: [{ column: firstCol, op: "eq", value: { kind: "literal", value: "" } }],
      } satisfies DataOf<"if">;
    case "and":
    case "or":
    case "xor":
    case "not":
      return {} satisfies DataOf<typeof kind & ("and" | "or" | "xor" | "not")>;
    case "limit":
      return { n: 100 } satisfies DataOf<"limit">;
    case "runFlow":
      return { flowId: "", bindings: {} } satisfies DataOf<"runFlow">;
    case "forEachRow":
      return { flowId: "", bindings: {} } satisfies DataOf<"forEachRow">;
    case "insert": {
      const connection = connections[0];
      return {
        connectionId: connection?.id ?? "",
        table: "my_table",
      } satisfies DataOf<"insert">;
    }
    case "executeSql": {
      const connection = connections[0];
      return {
        connectionId: connection?.id ?? "",
        sql: "-- SQL command to run on full flow run",
      } satisfies DataOf<"executeSql">;
    }
    case "writeFile":
      return {
        name: { kind: "literal", value: "output" },
        format: "csv",
      } satisfies DataOf<"writeFile">;
    case "output":
      return {} satisfies DataOf<"output">;
  }
}

const OP_SYMBOLS: Record<FilterCondition["op"], string> = {
  eq: "=",
  neq: "≠",
  contains: "contains",
  notContains: "doesn't contain",
  startsWith: "starts with",
  endsWith: "ends with",
  gt: ">",
  gte: "≥",
  lt: "<",
  lte: "≤",
  in: "in",
  isNull: "is null",
  notNull: "is not null",
};

const COLUMN_FILTER_OP_SYMBOLS: Record<ColumnFilterOp, string> = {
  eq: "=",
  neq: "≠",
  contains: "contains",
  notContains: "doesn't contain",
  startsWith: "starts with",
  endsWith: "ends with",
};

type ExprOf = DataOf<"withColumn">["columns"][number]["expr"];
type OperandOf = Extract<ExprOf, { kind: "binary" }>["left"];

function operandText(operand: OperandOf): string {
  return operand.kind === "column" ? operand.column : valueText(operand.value);
}

function exprText(expr: ExprOf): string {
  switch (expr.kind) {
    case "column":
      return expr.column;
    case "literal":
      return valueText(expr.value);
    case "cast":
      return `${expr.column}::${expr.dtype}`;
    case "binary": {
      const symbols = { add: "+", sub: "-", mul: "*", div: "/" } as const;
      return `${operandText(expr.left)} ${symbols[expr.op]} ${operandText(expr.right)}`;
    }
  }
}

function valueText(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (Array.isArray(value)) return value.map(valueText).join(", ");
  return String(value);
}

/** Display text for a filter value: `$name` for params, the literal otherwise. */
function filterValueText(value: unknown): string {
  const normalized = normalizeFilterValue(value);
  if (!normalized) return "";
  return normalized.kind === "param" ? `$${normalized.name}` : valueText(normalized.value);
}

/** One-line human-readable summary of a node's configuration for its card. */
export function summarizeFlowData(
  kind: FlowNodeKind,
  data: Record<string, unknown>,
  uploadsById: ReadonlyMap<string, FileInfo>,
  connectionsById?: ReadonlyMap<string, DbConnectionInfo>,
  flowNamesById?: ReadonlyMap<string, string>,
): string {
  switch (kind) {
    case "source": {
      const fileId = (data as DataOf<"source">).fileId;
      return uploadsById.get(fileId)?.fileName ?? (fileId ? fileId.slice(0, 8) + "…" : "(no file)");
    }
    case "excelSource": {
      const excelData = data as DataOf<"excelSource">;
      const fileId = excelData.fileId;
      const fileName =
        uploadsById.get(fileId)?.fileName ??
        (fileId ? fileId.slice(0, 8) + "…" : "(no file)");
      return excelData.sheet ? `${fileName} · ${excelData.sheet}` : fileName;
    }
    case "dbQuery": {
      const queryData = data as DataOf<"dbQuery">;
      const conn = connectionsById?.get(queryData.connectionId);
      const name = conn?.name ?? queryData.connectionId.slice(0, 8) + "…";
      const kind = conn ? connectionKindLabel(conn.kind) : "DB";
      return `${kind} · ${name} · ${queryData.query}`;
    }
    case "dbTable": {
      const tableData = data as DataOf<"dbTable">;
      const conn = connectionsById?.get(tableData.connectionId);
      const name = conn?.name ?? (tableData.connectionId ? tableData.connectionId.slice(0, 8) + "…" : "(no connection)");
      const kind = conn ? connectionKindLabel(conn.kind) : "DB";
      const object = tableData.schema && tableData.name ? `${tableData.schema}.${tableData.name}` : "(no table picked)";
      return `${kind} · ${name} · ${tableData.objectType === "view" ? "view" : "table"} ${object}`;
    }
    case "filter": {
      const conditions = (data as DataOf<"filter">).conditions ?? [];
      return conditions
        .map((c) => `${c.column} ${OP_SYMBOLS[c.op]}${c.value !== undefined ? ` ${filterValueText(c.value)}` : ""}`)
        .join("  AND  ");
    }
    case "columnFilter": {
      const filterData = data as DataOf<"columnFilter">;
      const conditions = filterData.conditions ?? [];
      const rules = conditions
        .map(
          (c) =>
            `name ${COLUMN_FILTER_OP_SYMBOLS[c.op]} ${filterValueText(c.value)}`,
        )
        .join("  AND  ");
      return `${filterData.mode === "drop" ? "drop" : "keep"}: ${rules}`;
    }
    case "select": {
      const columns = (data as DataOf<"select">).columns ?? [];
      return columns.map((c) => (c.alias ? `${c.name} → ${c.alias}` : c.name)).join(", ");
    }
    case "columnPick":
      return ((data as DataOf<"columnPick">).columns ?? []).join(", ");
    case "withColumn": {
      const columns = (data as DataOf<"withColumn">).columns ?? [];
      return columns.map((c) => `${c.alias} = ${exprText(c.expr)}`).join(", ");
    }
    case "sort": {
      const by = (data as DataOf<"sort">).by ?? [];
      return by.map((k) => `${k.column} ${k.descending ? "↓" : "↑"}`).join(", ");
    }
    case "groupBy": {
      const group = data as DataOf<"groupBy">;
      const keys = group.keys?.length ? group.keys.join(", ") : "(all rows)";
      const aggs = (group.aggregations ?? [])
        .map((a) => `${a.fn}(${a.column ?? "*"}) as ${a.alias}`)
        .join(", ");
      return `${keys} | ${aggs}`;
    }
    case "pivot": {
      const pivotData = data as DataOf<"pivot">;
      const perIndex = pivotData.index?.length ? ` per ${pivotData.index.join(", ")}` : "";
      return `${pivotData.aggregateFn ?? "first"}(${pivotData.values?.join(", ") ?? ""}) by ${pivotData.on?.join(", ") ?? ""}${perIndex}`;
    }
    case "unpivot": {
      const unpivotData = data as DataOf<"unpivot">;
      const melted = unpivotData.values?.length
        ? unpivotData.values.join(", ")
        : unpivotData.index?.length
          ? `all but ${unpivotData.index.join(", ")}`
          : "all columns";
      const kept = unpivotData.index?.length ? ` · keep ${unpivotData.index.join(", ")}` : "";
      return `${melted} → ${unpivotData.variableName ?? "variable"}/${unpivotData.valueName ?? "value"}${kept}`;
    }
    case "join": {
      const joinData = data as DataOf<"join">;
      const rightOn = joinData.rightOn ?? [];
      const keys = [
        ...(joinData.on ?? []),
        ...(joinData.leftOn ?? []).map((left, i) => `${left} → ${rightOn[i] ?? "?"}`),
      ];
      return `${joinData.how} on ${keys.join(", ")}`;
    }
    case "union":
      return "vertical concat";
    case "split": {
      const conditions = (data as DataOf<"split">).conditions ?? [];
      const text = conditions
        .map((c) => `${c.column} ${OP_SYMBOLS[c.op]}${c.value !== undefined ? ` ${filterValueText(c.value)}` : ""}`)
        .join("  AND  ");
      return `matching: ${text}`;
    }
    case "if": {
      const ifData = data as DataOf<"if">;
      const conditions = ifData.conditions ?? [];
      const text = conditions
        .map((c) => `${c.column} ${OP_SYMBOLS[c.op]}${c.value !== undefined ? ` ${filterValueText(c.value)}` : ""}`)
        .join("  AND  ");
      const quantifier = ifData.quantifier ?? "any";
      const prefix =
        quantifier === "all" ? "all rows" : quantifier === "none" ? "no row" : "any row";
      return `${prefix}: ${text}`;
    }
    case "and":
      return "all inputs active";
    case "or":
      return "any input active";
    case "xor":
      return "odd inputs active";
    case "not":
      return "inverts its input";
    case "limit":
      return `${(data as DataOf<"limit">).n ?? 0} rows`;
    case "runFlow": {
      const runData = data as DataOf<"runFlow">;
      const flowId = runData.flowId ?? "";
      const label =
        flowNamesById?.get(flowId) ??
        (flowId ? flowId.slice(0, 8) + "…" : "(no flow)");
      const bindings = runData.bindings ?? {};
      const details = Object.entries(bindings).map(
        ([name, binding]) =>
          `${name}=${binding.kind === "param" ? `$${binding.name}` : valueText(binding.value)}`,
      );
      return details.length > 0 ? `${label} · ${details.join(", ")}` : label;
    }
    case "forEachRow": {
      const rowData = data as DataOf<"forEachRow">;
      const flowId = rowData.flowId ?? "";
      const label =
        flowNamesById?.get(flowId) ??
        (flowId ? flowId.slice(0, 8) + "…" : "(no flow)");
      const bindings = rowData.bindings ?? {};
      const details = Object.entries(bindings).map(
        ([name, binding]) =>
          `${name}=${binding.kind === "param" ? `$${binding.name}` : binding.kind === "column" ? `[${binding.column}]` : valueText(binding.value)}`,
      );
      return details.length > 0 ? `${label} · ${details.join(", ")}` : label;
    }
    case "insert": {
      const insertData = data as DataOf<"insert">;
      const conn = connectionsById?.get(insertData.connectionId);
      const name = conn?.name ?? (insertData.connectionId ? insertData.connectionId.slice(0, 8) + "…" : "(no connection)");
      const kind = conn ? connectionKindLabel(conn.kind) : "DB";
      const mapping =
        insertData.columns && insertData.columns.length > 0
          ? ` (${insertData.columns.map((c) => (c.source === c.target ? c.source : `${c.source} → ${c.target}`)).join(", ")})`
          : "";
      return `${kind} · ${name} · ${insertData.table ?? ""}${mapping}`;
    }
    case "executeSql": {
      const execData = data as DataOf<"executeSql">;
      const conn = connectionsById?.get(execData.connectionId);
      const name = conn?.name ?? (execData.connectionId ? execData.connectionId.slice(0, 8) + "…" : "(no connection)");
      const kind = conn ? connectionKindLabel(conn.kind) : "DB";
      const sql = (execData.sql ?? "").replace(/\s+/g, " ").trim();
      return `${kind} · ${name} · ${sql.length > 80 ? sql.slice(0, 80) + "…" : sql}`;
    }
    case "writeFile": {
      const writeData = data as Partial<DataOf<"writeFile">>;
      const name: WriteFileName | undefined = writeData.name;
      const format = ExportFormatSchema.catch("csv").parse(writeData.format);
      if (!name) return `(no filename) · .${format}`;
      if (name.kind === "param") return `$${name.name} · .${format}`;
      const fileName = writeFileNameWithExtension(name.value, format);
      return fileName ? `${fileName}` : `(no filename) · .${format}`;
    }
    case "output":
      return "Output";
  }
}
