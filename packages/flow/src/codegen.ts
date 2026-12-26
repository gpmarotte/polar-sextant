/**
 * Code generation: turn a flow IR into runnable nodejs-polars (TypeScript)
 * and Python Polars scripts. Pure string generation from the same IR the
 * server executes, so the exported code mirrors engine semantics:
 * - TypeScript output is a lazy plan with a single `collect()` at the end
 *   (right joins swap frames, exactly like the server engine).
 * - Python output is idiomatic eager Polars.
 */
import {
  buildTableSelectSql,
  extractSqlParameterRefs,
  filterValueParamName,
  forEachRowBindingParamNames,
  implicitFlowResultNodeId,
  isLogicKind,
  normalizeFilterValue,
  runFlowBindingParamNames,
  writeFileNameParamName,
  writeFileNameWithExtension,
} from "./index.js";
import type {
  ColumnFilterCondition,
  DbKind,
  DerivedColumn,
  ExcelSourceData,
  FileFormat,
  FilterCondition,
  Flow,
  FlowParameter,
  FlowParameterValue,
  ForEachRowBinding,
  LogicNodeKind,
  Operand,
  RunFlowBinding,
} from "./index.js";

export interface CodegenSourceInfo {
  fileName: string;
  format?: FileFormat;
  /** For database connections (keyed by connectionId): display name. */
  connectionName?: string;
  /** Database dialect for a connection source (defaults to postgres when absent). */
  connectionKind?: DbKind;
}

export type CodegenSources =
  | ReadonlyMap<string, CodegenSourceInfo>
  | Record<string, CodegenSourceInfo>;

/** Saved flow definitions available to resolve `runFlow` references during codegen. */
export type CodegenFlowDefinitions =
  | ReadonlyMap<string, Flow>
  | Record<string, Flow>;

function sourceMap(sources: CodegenSources | undefined): Map<string, CodegenSourceInfo> {
  if (!sources) return new Map();
  return sources instanceof Map ? new Map(sources) : new Map(Object.entries(sources));
}

/** Single-line node description for generated comments (empty when unset/blank). */
function nodeDescriptionText(description: string | undefined): string {
  return (description ?? "").replace(/\s+/g, " ").trim();
}

function formatFromLabel(label: string, fallback: FileFormat): FileFormat {
  if (label.endsWith(".xlsx")) return "xlsx";
  if (label.endsWith(".parquet")) return "parquet";
  if (label.endsWith(".ndjson") || label.endsWith(".jsonl")) return "ndjson";
  if (label.endsWith(".json")) return "json";
  if (label.endsWith(".csv")) return "csv";
  return fallback;
}

function topoOrder(flow: Flow): string[] {
  const indegree = new Map(flow.nodes.map((n) => [n.id, 0]));
  const outgoing = new Map<string, string[]>(flow.nodes.map((n) => [n.id, []]));
  for (const edge of flow.edges) {
    if (!indegree.has(edge.source) || !indegree.has(edge.target)) continue;
    indegree.set(edge.target, indegree.get(edge.target)! + 1);
    outgoing.get(edge.source)!.push(edge.target);
  }
  const order = new Map(flow.nodes.map((n, i) => [n.id, i]));
  const ready = flow.nodes.filter((n) => indegree.get(n.id) === 0).map((n) => n.id);
  const result: string[] = [];
  while (ready.length > 0) {
    ready.sort((a, b) => order.get(a)! - order.get(b)!);
    const id = ready.shift()!;
    result.push(id);
    for (const target of outgoing.get(id)!) {
      const next = indegree.get(target)! - 1;
      indegree.set(target, next);
      if (next === 0) ready.push(target);
    }
  }
  // Cyclic/invalid leftovers: emit in declared order (best effort).
  for (const node of flow.nodes) {
    if (!result.includes(node.id)) result.push(node.id);
  }
  return result;
}

function varNames(flow: Flow): Map<string, string> {
  const used = new Set<string>();
  const names = new Map<string, string>();
  for (const node of flow.nodes) {
    let base = node.id.replace(/[^A-Za-z0-9_]/g, "_");
    if (/^[0-9]/.test(base)) base = `n_${base}`;
    if (!base) base = "node";
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate)) candidate = `${base}_${suffix++}`;
    used.add(candidate);
    names.set(node.id, candidate);
  }
  return names;
}

/** Variable holding a specific output port of a node (`rest` gets its own variable). */
function portVar(names: Map<string, string>, nodeId: string, portId?: string): string {
  const base = names.get(nodeId) ?? "df";
  return portId === "rest" ? `${base}_rest` : base;
}

function voidDependencyEdges(flow: Flow, nodeId: string): Flow["edges"] {
  return flow.edges.filter(
    (e) => e.target === nodeId && e.targetHandle === "voidIn",
  );
}

function voidDependencies(flow: Flow, nodeId: string): string[] {
  return voidDependencyEdges(flow, nodeId).map((e) => e.source);
}

/**
 * Boolean expression for an incoming void dependency edge's source signal.
 * `if` sources expose port-specific signals (`<var>_true`/`<var>_false`);
 * every other source uses its single `<var>_active` signal.
 */
function voidDependencyActive(
  flow: Flow,
  names: Map<string, string>,
  edge: Flow["edges"][number],
): string {
  const sourceNode = flow.nodes.find((n) => n.id === edge.source);
  if (sourceNode?.type === "if") {
    const handle = edge.sourceHandle === "false" ? "false" : "true";
    return `${names.get(edge.source) ?? "df"}_${handle}`;
  }
  return activeVar(names, edge.source);
}

function voidDependencyActiveExprs(
  flow: Flow,
  names: Map<string, string>,
  nodeId: string,
): string[] {
  return voidDependencyEdges(flow, nodeId).map((edge) =>
    voidDependencyActive(flow, names, edge),
  );
}

/** Boolean dependency-signal variable for a node (`<var>_active`). */
function activeVar(names: Map<string, string>, nodeId: string): string {
  return `${names.get(nodeId) ?? "df"}_active`;
}

function quotePgIdent(part: string): string {
  return `"${part.replaceAll('"', '""')}"`;
}

function quoteMssqlIdent(part: string): string {
  return `[${part.replaceAll("]", "]]")}]`;
}

/** Dialect-quoted `schema.table` / `table` for generated INSERT statements. */
function qualifiedTableName(kind: "postgres" | "sqlserver", table: string): string {
  const quote = kind === "sqlserver" ? quoteMssqlIdent : quotePgIdent;
  return table.split(".").map(quote).join(".");
}

function tsLogicExpr(kind: LogicNodeKind, deps: string[]): string {
  switch (kind) {
    case "and":
      return deps.length ? deps.join(" && ") : "true";
    case "or":
      return deps.length ? deps.join(" || ") : "false";
    case "xor":
      return deps.reduce((acc, d) => `(${acc} !== ${d})`, "false");
    case "not":
      return `!(${deps[0] ?? "true"})`;
  }
}

function pyLogicExpr(kind: LogicNodeKind, deps: string[]): string {
  switch (kind) {
    case "and":
      return deps.length ? deps.join(" and ") : "True";
    case "or":
      return deps.length ? deps.join(" or ") : "False";
    case "xor":
      return deps.reduce((acc, d) => `(${acc} != ${d})`, "False");
    case "not":
      return `not (${deps[0] ?? "True"})`;
  }
}

function tsLiteral(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(tsLiteral).join(", ")}]`;
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value === null) return "null";
  return JSON.stringify(value) ?? "undefined";
}

function pyLiteral(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(pyLiteral).join(", ")}]`;
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "number") return String(value);
  if (value === null || value === undefined) return "None";
  return JSON.stringify(value) ?? "None";
}

/** `PARAMS.<name>` for identifier-safe names, `PARAMS["<name>"]` otherwise. */
function tsParamRef(name: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)
    ? `PARAMS.${name}`
    : `PARAMS[${JSON.stringify(name)}]`;
}

/**
 * Render a filter value for embedding in an expression: param refs become
 * `PARAMS.<name>` lookups (defaults live in the emitted header), literals
 * (and legacy bare values) inline as before.
 */
function tsFilterValue(value: unknown): string {
  const normalized = normalizeFilterValue(value);
  if (normalized?.kind === "param") return tsParamRef(normalized.name);
  return tsLiteral(normalized?.value);
}

function tsStringFilterValue(value: unknown): string {
  const normalized = normalizeFilterValue(value);
  if (normalized?.kind === "param") return `String(${tsParamRef(normalized.name)})`;
  return tsLiteral(String(normalized?.value));
}

function pyFilterValue(value: unknown): string {
  const normalized = normalizeFilterValue(value);
  if (normalized?.kind === "param") return `PARAMS[${JSON.stringify(normalized.name)}]`;
  return pyLiteral(normalized?.value);
}

function pyStringFilterValue(value: unknown): string {
  const normalized = normalizeFilterValue(value);
  if (normalized?.kind === "param") return `PARAMS[${JSON.stringify(normalized.name)}]`;
  return pyLiteral(String(normalized?.value));
}

/**
 * Parameter names referenced anywhere in this flow: filter/split
 * condition param refs and `{{name}}` placeholders in dbQuery/executeSql
 * SQL text.
 */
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
      for (const name of forEachRowBindingParamNames(node.data.bindings)) names.add(name);
    } else if (node.type === "writeFile") {
      const name = writeFileNameParamName(node.data.name);
      if (name !== undefined) names.add(name);
    }
  }
  return names;
}

/**
 * Parameters that appear in the generated `PARAMS` object: those referenced
 * by conditions/SQL templates plus every declared run input (`input: true`),
 * so generated scripts expose the full run-input contract even when an
 * input is only forwarded (or not yet used).
 */
function codegenParameters(flow: Flow): FlowParameter[] {
  const referenced = referencedParameterNames(flow);
  return (flow.parameters ?? []).filter(
    (param) => referenced.has(param.name) || param.input === true,
  );
}

/** Effective value for generated code: run-time override when supplied, else default. */
function codegenParameterValue(
  param: FlowParameter,
  overrides?: Readonly<Record<string, FlowParameterValue>>,
): FlowParameterValue {
  return overrides && Object.prototype.hasOwnProperty.call(overrides, param.name)
    ? overrides[param.name]!
    : param.defaultValue;
}

/** Whether any dbQuery/executeSql SQL text contains `{{param}}` placeholders. */
function flowHasSqlTemplates(flow: Flow): boolean {
  return flow.nodes.some(
    (node) =>
      (node.type === "dbQuery" && extractSqlParameterRefs(node.data.query).length > 0) ||
      (node.type === "executeSql" && extractSqlParameterRefs(node.data.sql).length > 0),
  );
}

/** TS expression for a SQL text: render through the emitted helper when templated. */
function tsSqlTemplateCall(text: string, dialect: DbKind): string {
  return extractSqlParameterRefs(text).length > 0
    ? `polarSextantRenderSql(${JSON.stringify(text)}, PARAMS, ${JSON.stringify(dialect)})`
    : JSON.stringify(text);
}

/** Python expression for a SQL text: render through the emitted helper when templated. */
function pySqlTemplateCall(text: string, dialect: DbKind): string {
  return extractSqlParameterRefs(text).length > 0
    ? `_render_sql(${JSON.stringify(text)}, PARAMS, ${JSON.stringify(dialect)})`
    : JSON.stringify(text);
}

const TS_SQL_RENDER_HELPERS: string[] = [
  "function polarSextantSqlString(value) { return `'${String(value).replaceAll(\"'\", \"''\")}'`; }",
  "function polarSextantRenderSql(template, params, dialect) {",
  '  return template.replace(/\\{\\{\\s*([A-Za-z_][A-Za-z0-9_]*)\\s*\\}\\}/g, (_match, name) => {',
  "    const value = params[name];",
  '    if (Array.isArray(value)) return value.length === 0 ? "(NULL)" : "(" + value.map((item) => typeof item === "string" ? polarSextantSqlString(item) : String(item)).join(", ") + ")";',
  '    if (typeof value === "string") return polarSextantSqlString(value);',
  '    if (typeof value === "boolean") return dialect === "sqlserver" ? (value ? "1" : "0") : (value ? "TRUE" : "FALSE");',
  "    return String(value);",
  "  });",
  "}",
];

const PY_SQL_RENDER_HELPERS: string[] = [
  "def _render_sql_string(value):",
  "    return \"'\" + str(value).replace(\"'\", \"''\") + \"'\"",
  "",
  "def _render_sql(template, params, dialect):",
  "    def _value(name):",
  "        value = params[name]",
  "        if isinstance(value, list):",
  '            if not value:',
  '                return "(NULL)"',
  '            return "(" + ", ".join(_render_sql_string(v) if isinstance(v, str) else str(v) for v in value) + ")"',
  "        if isinstance(value, str):",
  "            return _render_sql_string(value)",
  "        if isinstance(value, bool):",
  '            return ("1" if value else "0") if dialect == "sqlserver" else ("TRUE" if value else "FALSE")',
  "        return str(value)",
  "",
  '    return re.sub(r"\\{\\{\\s*([A-Za-z_][A-Za-z0-9_]*)\\s*\\}\\}", lambda m: _value(m.group(1)), template)',
  "",
];

/** TS helper resolving a parameterized `writeFile` name to its vault filename. */
const TS_WRITE_FILE_HELPERS: string[] = [
  "function polarSextantWriteFileName(value, format) {",
  '  let base = String(value ?? "").trim();',
  '  const slash = Math.max(base.lastIndexOf("/"), base.lastIndexOf("\\\\"));',
  "  if (slash >= 0) base = base.slice(slash + 1);",
  '  base = base.replace(/\\.(csv|json|ndjson|jsonl|parquet|xlsx)$/i, "");',
  '  base = base.replace(/[<>:"/\\\\|?*\\x00-\\x1f]/g, "_").replace(/\\s+/g, " ").replace(/^[.\\s]+|[.\\s]+$/g, "");',
  '  return base + "." + format;',
  "}",
];

/** Python helper resolving a parameterized `writeFile` name to its vault filename. */
const PY_WRITE_FILE_HELPERS: string[] = [
  "def _write_file_name(value, format):",
  '    base = str("" if value is None else value).strip()',
  '    slash = max(base.rfind("/"), base.rfind("\\\\"))',
  "    if slash >= 0:",
  "        base = base[slash + 1:]",
  '    base = re.sub(r"\\.(csv|json|ndjson|jsonl|parquet|xlsx)$", "", base, flags=re.IGNORECASE)',
  '    base = re.sub(r"[<>:\\"/\\\\|?*\\x00-\\x1f]", "_", base)',
  '    base = re.sub(r"\\s+", " ", base)',
  '    base = re.sub(r"^[.\\s]+|[.\\s]+$", "", base)',
  '    return base + "." + format',
  "",
];

/**
 * nodejs-polars has no Excel reader, so TS scripts bridge ExcelJS rows
 * into readRecords (mirroring the server engine's `readExcelWorkbook`).
 */
const TS_EXCEL_HELPERS: string[] = [
  "async function polarSextantReadExcel(path, options) {",
  '  const ExcelJS = (await import("exceljs")).default;',
  "  const workbook = new ExcelJS.Workbook();",
  "  await workbook.xlsx.readFile(path);",
  "  const worksheet = options.sheet ? workbook.getWorksheet(options.sheet) : workbook.worksheets[0];",
  '  if (!worksheet) throw new Error("Worksheet not found: " + options.sheet);',
  "  const flatten = (value) => {",
  "    if (value === null || value === undefined) return null;",
  "    if (value instanceof Date) return value;",
  '    if (typeof value === "object") {',
  '      if ("result" in value) return flatten(value.result);',
  '      if (Array.isArray(value.richText)) return value.richText.map((part) => String(part.text ?? "")).join("");',
  '      if (typeof value.text === "string") return value.text;',
  '      if ("error" in value) return null;',
  "      return String(value);",
  "    }",
  "    return value;",
  "  };",
  "  const isEmpty = (c) => c === null || c === undefined || c === \"\";",
  "  let rows = [];",
  "  worksheet.eachRow({ includeEmpty: true }, (row) => { rows.push(row.values.slice(1).map(flatten)); });",
  "  const width = rows.reduce((max, r) => Math.max(max, r.length), 0);",
  "  rows = rows.map((r) => Array.from({ length: width }, (_, i) => (i < r.length ? (r[i] ?? null) : null)));",
  "  if (options.skipRows) rows = rows.slice(options.skipRows);",
  "  if (options.dropEmptyRows !== false) rows = rows.filter((r) => r.some((c) => !isEmpty(c)));",
  "  let keep = Array.from({ length: width }, (_, i) => i);",
  "  if (options.dropEmptyCols !== false) keep = keep.filter((i) => rows.some((r) => !isEmpty(r[i])));",
  "  rows = rows.map((r) => keep.map((i) => r[i] ?? null));",
  "  let names; let dataRows;",
  "  if (options.hasHeader !== false) {",
  "    const headerRow = rows[0] ?? [];",
  "    const seen = new Map();",
  "    names = keep.map((_, i) => {",
  "      const cell = headerRow[i];",
  '      const base = cell === null || cell === undefined || String(cell) === "" ? "column_" + i : String(cell);',
  "      const count = (seen.get(base) ?? 0) + 1;",
  "      seen.set(base, count);",
  '      return count === 1 ? base : base + "_" + count;',
  "    });",
  "    dataRows = rows.slice(1);",
  "  } else {",
  '    names = keep.map((_, i) => "column_" + i);',
  "    dataRows = rows;",
  "  }",
  "  if (options.nRows !== undefined) dataRows = dataRows.slice(0, options.nRows);",
  "  return dataRows.map((row) => Object.fromEntries(names.map((name, i) => [name, row[i] ?? null])));",
  "}",
];

/** JSON options object for the TS Excel helper (only fields the node sets). */
function tsExcelOptions(data: ExcelSourceData): string {
  const options: Record<string, unknown> = {};
  if (data.sheet !== undefined) options.sheet = data.sheet;
  if (data.hasHeader !== undefined) options.hasHeader = data.hasHeader;
  if (data.skipRows !== undefined) options.skipRows = data.skipRows;
  if (data.nRows !== undefined) options.nRows = data.nRows;
  if (data.dropEmptyRows !== undefined) options.dropEmptyRows = data.dropEmptyRows;
  if (data.dropEmptyCols !== undefined) options.dropEmptyCols = data.dropEmptyCols;
  return JSON.stringify(options);
}

/** Python `pl.read_excel` kwargs (leading comma included, or empty). */
function pyExcelKwargs(data: ExcelSourceData): string {
  const parts: string[] = [];
  if (data.sheet !== undefined) parts.push(`sheet_name=${JSON.stringify(data.sheet)}`);
  if (data.hasHeader !== undefined) {
    parts.push(`has_header=${data.hasHeader ? "True" : "False"}`);
  }
  const readOptions: string[] = [];
  if (data.skipRows) readOptions.push(`"skip_rows": ${data.skipRows}`);
  if (data.nRows !== undefined) readOptions.push(`"n_rows": ${data.nRows}`);
  if (readOptions.length > 0) parts.push(`read_options={${readOptions.join(", ")}}`);
  if (data.dropEmptyRows !== undefined) {
    parts.push(`drop_empty_rows=${data.dropEmptyRows ? "True" : "False"}`);
  }
  if (data.dropEmptyCols !== undefined) {
    parts.push(`drop_empty_cols=${data.dropEmptyCols ? "True" : "False"}`);
  }
  return parts.length > 0 ? `, ${parts.join(", ")}` : "";
}

function tsColumnNameCondition(condition: ColumnFilterCondition): string {
  const value = tsStringFilterValue(condition.value);
  switch (condition.op) {
    case "eq":
      return `c === ${value}`;
    case "neq":
      return `c !== ${value}`;
    case "contains":
      return `c.includes(${value})`;
    case "notContains":
      return `!c.includes(${value})`;
    case "startsWith":
      return `c.startsWith(${value})`;
    case "endsWith":
      return `c.endsWith(${value})`;
  }
}

function tsColumnNamePredicate(conditions: ColumnFilterCondition[]): string {
  return conditions
    .map(tsColumnNameCondition)
    .reduce((acc, expr) => `(${acc} && ${expr})`);
}

function tsCondition(condition: FilterCondition): string {
  const column = `pl.col(${JSON.stringify(condition.column)})`;
  switch (condition.op) {
    case "eq":
      return `${column}.eq(pl.lit(${tsFilterValue(condition.value)}))`;
    case "neq":
      return `${column}.neq(pl.lit(${tsFilterValue(condition.value)}))`;
    case "contains":
      return `${column}.str.contains(${tsStringFilterValue(condition.value)}, true)`;
    case "notContains":
      return `${column}.str.contains(${tsStringFilterValue(condition.value)}, true).not()`;
    case "startsWith":
      return `${column}.str.startsWith(${tsStringFilterValue(condition.value)})`;
    case "endsWith":
      return `${column}.str.endsWith(${tsStringFilterValue(condition.value)})`;
    case "gt":
      return `${column}.gt(pl.lit(${tsFilterValue(condition.value)}))`;
    case "gte":
      return `${column}.gtEq(pl.lit(${tsFilterValue(condition.value)}))`;
    case "lt":
      return `${column}.lt(pl.lit(${tsFilterValue(condition.value)}))`;
    case "lte":
      return `${column}.ltEq(pl.lit(${tsFilterValue(condition.value)}))`;
    case "in":
      return `${column}.isIn(${tsFilterValue(condition.value)})`;
    case "isNull":
      return `${column}.isNull()`;
    case "notNull":
      return `${column}.isNotNull()`;
    default:
      return `${column}.eq(pl.lit(${tsFilterValue(condition.value)}))`;
  }
}

function pyColumnNameCondition(condition: ColumnFilterCondition): string {
  const value = pyStringFilterValue(condition.value);
  switch (condition.op) {
    case "eq":
      return `c == ${value}`;
    case "neq":
      return `c != ${value}`;
    case "contains":
      return `${value} in c`;
    case "notContains":
      return `${value} not in c`;
    case "startsWith":
      return `c.startswith(${value})`;
    case "endsWith":
      return `c.endswith(${value})`;
  }
}

function pyColumnNamePredicate(conditions: ColumnFilterCondition[]): string {
  return conditions
    .map(pyColumnNameCondition)
    .reduce((acc, expr) => `(${acc} and ${expr})`);
}

function pyCondition(condition: { column: string; op: string; value?: unknown }): string {
  const column = `pl.col(${JSON.stringify(condition.column)})`;
  switch (condition.op) {
    case "eq":
      return `(${column} == ${pyFilterValue(condition.value)})`;
    case "neq":
      return `(${column} != ${pyFilterValue(condition.value)})`;
    case "contains":
      return `${column}.str.contains(${pyStringFilterValue(condition.value)}, literal=True)`;
    case "notContains":
      return `~${column}.str.contains(${pyStringFilterValue(condition.value)}, literal=True)`;
    case "startsWith":
      return `${column}.str.starts_with(${pyStringFilterValue(condition.value)})`;
    case "endsWith":
      return `${column}.str.ends_with(${pyStringFilterValue(condition.value)})`;
    case "gt":
      return `(${column} > ${pyFilterValue(condition.value)})`;
    case "gte":
      return `(${column} >= ${pyFilterValue(condition.value)})`;
    case "lt":
      return `(${column} < ${pyFilterValue(condition.value)})`;
    case "lte":
      return `(${column} <= ${pyFilterValue(condition.value)})`;
    case "in":
      return `${column}.is_in(${pyFilterValue(condition.value)})`;
    case "isNull":
      return `${column}.is_null()`;
    case "notNull":
      return `${column}.is_not_null()`;
    default:
      return `(${column} == ${pyFilterValue(condition.value)})`;
  }
}

const TS_BINARY_METHODS = { add: "add", sub: "sub", mul: "mul", div: "div" } as const;
const PY_BINARY_SYMBOLS = { add: "+", sub: "-", mul: "*", div: "/" } as const;

function tsOperand(operand: Operand): string {
  return operand.kind === "column"
    ? `pl.col(${JSON.stringify(operand.column)})`
    : `pl.lit(${tsLiteral(operand.value)})`;
}

function tsDerived(derived: DerivedColumn): string {
  const expr = derived.expr;
  let rendered: string;
  switch (expr.kind) {
    case "column":
      rendered = `pl.col(${JSON.stringify(expr.column)})`;
      break;
    case "literal":
      rendered = `pl.lit(${tsLiteral(expr.value)})`;
      break;
    case "cast":
      rendered = `pl.col(${JSON.stringify(expr.column)}).cast(pl.${expr.dtype})`;
      break;
    case "binary":
      rendered = `${tsOperand(expr.left)}.${TS_BINARY_METHODS[expr.op]}(${tsOperand(expr.right)})`;
      break;
  }
  return `${rendered}.alias(${JSON.stringify(derived.alias)})`;
}

function pyOperand(operand: Operand): string {
  return operand.kind === "column"
    ? `pl.col(${JSON.stringify(operand.column)})`
    : pyLiteral(operand.value);
}

function pyDerived(derived: DerivedColumn): string {
  const expr = derived.expr;
  let rendered: string;
  switch (expr.kind) {
    case "column":
      rendered = `pl.col(${JSON.stringify(expr.column)})`;
      break;
    case "literal":
      rendered = pyLiteral(expr.value);
      break;
    case "cast":
      rendered = `pl.col(${JSON.stringify(expr.column)}).cast(pl.${expr.dtype === "Bool" ? "Boolean" : expr.dtype})`;
      break;
    case "binary":
      rendered = `(${pyOperand(expr.left)} ${PY_BINARY_SYMBOLS[expr.op]} ${pyOperand(expr.right)})`;
      break;
  }
  return `${rendered}.alias(${JSON.stringify(derived.alias)})`;
}

function aggSuffixes(
  agg: { column?: string; fn: string; alias: string },
  render: (column: string, fn: string) => string,
): string {
  return render(agg.column ?? "", agg.fn) + `.alias(${JSON.stringify(agg.alias)})`;
}

function flowDefinitionsMap(
  definitions: CodegenFlowDefinitions | undefined,
): Map<string, Flow> {
  if (!definitions) return new Map();
  return definitions instanceof Map
    ? new Map(definitions)
    : new Map(Object.entries(definitions));
}

interface SubflowClosureEntry {
  flowId: string;
  flow: Flow;
}

/** Referenced flows in dependency order (callees before callers); throws on missing/cycles. */
function collectSubflowClosure(
  root: Flow,
  definitions: ReadonlyMap<string, Flow>,
): SubflowClosureEntry[] {
  const ordered: SubflowClosureEntry[] = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const visitDependencies = (flow: Flow): void => {
    for (const node of flow.nodes) {
      if (node.type !== "runFlow" && node.type !== "forEachRow") continue;
      const label = node.type === "runFlow" ? "Run Flow" : "For Each Row";
      const flowId = node.data.flowId;
      if (visiting.has(flowId)) {
        throw new Error(
          `${label} node "${node.id}" creates a cyclic flow reference involving "${flowId}".`,
        );
      }
      if (visited.has(flowId)) continue;
      const callee = definitions.get(flowId);
      if (!callee) {
        throw new Error(
          `${label} node "${node.id}" references unknown flow "${flowId}" (no definition supplied for code generation).`,
        );
      }
      visiting.add(flowId);
      visitDependencies(callee);
      visiting.delete(flowId);
      visited.add(flowId);
      ordered.push({ flowId, flow: callee });
    }
  };
  visitDependencies(root);
  return ordered;
}

function sanitizeFlowIdentifier(flowId: string): string {
  const cleaned = flowId.replace(/[^A-Za-z0-9_]/g, "_");
  return cleaned || "flow";
}

function assignSubflowFunctionNames(
  ordered: readonly SubflowClosureEntry[],
  rootName: string,
  prefix: string,
): Map<string, string> {
  const used = new Set<string>([rootName]);
  const names = new Map<string, string>();
  for (const entry of ordered) {
    const base = `${prefix}${sanitizeFlowIdentifier(entry.flowId)}`;
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate)) candidate = `${base}_${suffix++}`;
    used.add(candidate);
    names.set(entry.flowId, candidate);
  }
  return names;
}

function codegenResultNodeId(flow: Flow): string | undefined {
  const outputNode = flow.nodes.find((n) => n.type === "output");
  if (outputNode) return outputNode.id;
  return implicitFlowResultNodeId(flow.nodes, topoOrder(flow));
}

function orderedRunFlowBindings(
  bindings: Record<string, RunFlowBinding>,
  callee: Flow | undefined,
): Array<[string, RunFlowBinding]> {
  const keys: string[] = [];
  for (const param of callee?.parameters ?? []) {
    if (Object.prototype.hasOwnProperty.call(bindings, param.name)) keys.push(param.name);
  }
  for (const key of Object.keys(bindings)) {
    if (!keys.includes(key)) keys.push(key);
  }
  return keys.map((key) => [key, bindings[key]!]);
}

function tsBindingKey(name: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name);
}

function orderedForEachRowBindings(
  bindings: Record<string, ForEachRowBinding>,
  callee: Flow | undefined,
): Array<[string, ForEachRowBinding]> {
  const keys: string[] = [];
  for (const param of callee?.parameters ?? []) {
    if (Object.prototype.hasOwnProperty.call(bindings, param.name)) keys.push(param.name);
  }
  for (const key of Object.keys(bindings)) {
    if (!keys.includes(key)) keys.push(key);
  }
  return keys.map((key) => [key, bindings[key]!]);
}

function tsRunFlowCall(
  nodeId: string,
  flowId: string,
  bindings: Record<string, RunFlowBinding>,
  definitions: ReadonlyMap<string, Flow>,
  functionNames: ReadonlyMap<string, string>,
): string {
  const fnName = functionNames.get(flowId);
  if (!fnName) {
    throw new Error(
      `Run Flow node "${nodeId}" references unknown flow "${flowId}" (no definition supplied for code generation).`,
    );
  }
  const entries = orderedRunFlowBindings(bindings, definitions.get(flowId)).map(
    ([name, binding]) =>
      `${tsBindingKey(name)}: ${
        binding.kind === "literal" ? tsLiteral(binding.value) : tsParamRef(binding.name)
      }`,
  );
  return `${fnName}(${entries.length > 0 ? `{ ${entries.join(", ")} }` : "{}"})`;
}

function tsForEachRowCall(
  nodeId: string,
  flowId: string,
  bindings: Record<string, ForEachRowBinding>,
  rowVar: string,
  definitions: ReadonlyMap<string, Flow>,
  functionNames: ReadonlyMap<string, string>,
): string {
  const fnName = functionNames.get(flowId);
  if (!fnName) {
    throw new Error(
      `For Each Row node "${nodeId}" references unknown flow "${flowId}" (no definition supplied for code generation).`,
    );
  }
  const entries = orderedForEachRowBindings(bindings, definitions.get(flowId)).map(
    ([name, binding]) =>
      `${tsBindingKey(name)}: ${
        binding.kind === "literal"
          ? tsLiteral(binding.value)
          : binding.kind === "param"
            ? tsParamRef(binding.name)
            : `${rowVar}[${JSON.stringify(binding.column)}]`
      }`,
  );
  return `${fnName}(${entries.length > 0 ? `{ ${entries.join(", ")} }` : "{}"})`;
}

function pyRunFlowCall(
  nodeId: string,
  flowId: string,
  bindings: Record<string, RunFlowBinding>,
  definitions: ReadonlyMap<string, Flow>,
  functionNames: ReadonlyMap<string, string>,
): string {
  const fnName = functionNames.get(flowId);
  if (!fnName) {
    throw new Error(
      `Run Flow node "${nodeId}" references unknown flow "${flowId}" (no definition supplied for code generation).`,
    );
  }
  const entries = orderedRunFlowBindings(bindings, definitions.get(flowId)).map(
    ([name, binding]) =>
      `${JSON.stringify(name)}: ${
        binding.kind === "literal"
          ? pyLiteral(binding.value)
          : `PARAMS[${JSON.stringify(binding.name)}]`
      }`,
  );
  return `${fnName}(${entries.length > 0 ? `{ ${entries.join(", ")} }` : "{}"})`;
}

function pyForEachRowCall(
  nodeId: string,
  flowId: string,
  bindings: Record<string, ForEachRowBinding>,
  rowVar: string,
  definitions: ReadonlyMap<string, Flow>,
  functionNames: ReadonlyMap<string, string>,
): string {
  const fnName = functionNames.get(flowId);
  if (!fnName) {
    throw new Error(
      `For Each Row node "${nodeId}" references unknown flow "${flowId}" (no definition supplied for code generation).`,
    );
  }
  const entries = orderedForEachRowBindings(bindings, definitions.get(flowId)).map(
    ([name, binding]) =>
      `${JSON.stringify(name)}: ${
        binding.kind === "literal"
          ? pyLiteral(binding.value)
          : binding.kind === "param"
            ? `PARAMS[${JSON.stringify(binding.name)}]`
            : `${rowVar}[${JSON.stringify(binding.column)}]`
      }`,
  );
  return `${fnName}(${entries.length > 0 ? `{ ${entries.join(", ")} }` : "{}"})`;
}

interface TsCodegenFlags {
  needsReadFile: boolean;
  needsExcel: boolean;
  needsPg: boolean;
  needsMssql: boolean;
  needsInsertHelpers: boolean;
  needsMssqlTypeHelper: boolean;
  needsFsWrite: boolean;
  needsWriteFileHelper: boolean;
}

function tsFlowBody(
  flow: Flow,
  sourceInfo: ReadonlyMap<string, CodegenSourceInfo>,
  definitions: ReadonlyMap<string, Flow>,
  functionNames: ReadonlyMap<string, string>,
  flags: TsCodegenFlags,
): { body: string[]; resultExpr?: string } {
  const names = varNames(flow);
  const byId = new Map(flow.nodes.map((n) => [n.id, n]));
  const body: string[] = [];

  for (const nodeId of topoOrder(flow)) {
    const node = byId.get(nodeId);
    if (!node) continue;
    const v = names.get(nodeId)!;
    const mainEdge = flow.edges.find(
      (e) => e.target === nodeId && (e.targetHandle ?? "main") === "main",
    );
    const rightEdge = flow.edges.find(
      (e) => e.target === nodeId && e.targetHandle === "right",
    );
    const input = mainEdge ? portVar(names, mainEdge.source, mainEdge.sourceHandle) : null;
    const rightVarResolved = rightEdge
      ? portVar(names, rightEdge.source, rightEdge.sourceHandle)
      : null;
    body.push(`// ${node.id} (${node.type})`);
    const description = nodeDescriptionText(node.description);
    if (description) body.push(`// description: ${description}`);
    for (const dep of voidDependencies(flow, nodeId)) body.push(`// depends on: ${dep}`);
    let sideEffectBlock: string[] = [];
    switch (node.type) {
      case "source": {
        const info = sourceInfo.get(node.data.fileId);
        const label = info?.fileName ?? `${node.data.fileId}.csv`;
        const format = info ? info.format : formatFromLabel(label, "csv");
        const path = JSON.stringify(`./${label}`);
        if (format === "ndjson") {
          flags.needsReadFile = true;
          body.push(
            `const ${v} = pl.readRecords((await readFile(${path}, "utf8")).trim().split("\\n").filter(Boolean).map((line) => JSON.parse(line))).lazy();`,
          );
        } else if (format === "xlsx") {
          flags.needsExcel = true;
          body.push(`const ${v} = pl.readRecords(await polarSextantReadExcel(${path}, {})).lazy();`);
        } else if (format === "parquet") {
          body.push(`const ${v} = pl.readParquet(${path}).lazy();`);
        } else if (format === "json") {
          body.push(`const ${v} = pl.readJSON(${path}, { format: "json" }).lazy();`);
        } else {
          body.push(`const ${v} = pl.readCSV(${path}).lazy();`);
        }
        break;
      }
      case "excelSource": {
        const info = sourceInfo.get(node.data.fileId);
        const label = info?.fileName ?? `${node.data.fileId}.xlsx`;
        const path = JSON.stringify(`./${label}`);
        flags.needsExcel = true;
        body.push(`// Excel source "${label}" (requires the "exceljs" package)`);
        body.push(
          `const ${v} = pl.readRecords(await polarSextantReadExcel(${path}, ${tsExcelOptions(node.data)})).lazy();`,
        );
        break;
      }
      case "dbQuery": {
        const info = sourceInfo.get(node.data.connectionId);
        const label = info?.connectionName ?? info?.fileName ?? node.data.connectionId;
        if (info?.connectionKind === "sqlserver") {
          flags.needsMssql = true;
          body.push(`// sqlserver connection "${label}" (POLAR_SEXTANT_MSSQL_* env vars)`);
          body.push(
            `const ${v} = pl.readRecords((await mssqlPool.request().query(${tsSqlTemplateCall(node.data.query, "sqlserver")})).recordset).lazy();`,
          );
        } else {
          flags.needsPg = true;
          body.push(`// postgres connection "${label}" (POLAR_SEXTANT_DATABASE_URL)`);
          body.push(
            `const ${v} = pl.readRecords((await pgClient.query(${tsSqlTemplateCall(node.data.query, "postgres")})).rows).lazy();`,
          );
        }
        break;
      }
      case "dbTable": {
        const info = sourceInfo.get(node.data.connectionId);
        const label = info?.connectionName ?? info?.fileName ?? node.data.connectionId;
        const sqlserver = info?.connectionKind === "sqlserver";
        const sql = buildTableSelectSql(
          sqlserver ? "sqlserver" : "postgres",
          node.data.schema,
          node.data.name,
        );
        if (sqlserver) {
          flags.needsMssql = true;
          body.push(`// sqlserver connection "${label}" (POLAR_SEXTANT_MSSQL_* env vars)`);
          body.push(
            `const ${v} = pl.readRecords((await mssqlPool.request().query(${JSON.stringify(sql)})).recordset).lazy();`,
          );
        } else {
          flags.needsPg = true;
          body.push(`// postgres connection "${label}" (POLAR_SEXTANT_DATABASE_URL)`);
          body.push(
            `const ${v} = pl.readRecords((await pgClient.query(${JSON.stringify(sql)})).rows).lazy();`,
          );
        }
        break;
      }
      case "filter": {
        const exprs = node.data.conditions.map(tsCondition);
        const predicate = exprs.reduce((acc, e) => `${acc}.and(${e})`);
        body.push(`const ${v} = ${input ?? "pl.DataFrame({}).lazy()"}.filter(${predicate});`);
        break;
      }
      case "columnFilter": {
        const inputVar = input ?? "pl.DataFrame({}).lazy()";
        const predicate = tsColumnNamePredicate(node.data.conditions);
        const selected =
          node.data.mode === "drop"
            ? `${v}_all.filter((c) => !${v}_cols.includes(c))`
            : `${v}_cols`;
        body.push(
          `const ${v}_all = (await ${inputVar}.limit(0).collect()).columns;`,
          `const ${v}_cols = ${v}_all.filter((c) => ${predicate});`,
          `const ${v} = ${inputVar}.select(${selected}.map((c) => pl.col(c)));`,
        );
        break;
      }
      case "select":
        body.push(
          `const ${v} = ${input ?? "pl.DataFrame({}).lazy()"}.select(${node.data.columns
            .map((c) => (c.alias ? `pl.col(${JSON.stringify(c.name)}).alias(${JSON.stringify(c.alias)})` : `pl.col(${JSON.stringify(c.name)})`))
            .join(", ")});`,
        );
        break;
      case "columnPick":
        body.push(
          `const ${v} = ${input ?? "pl.DataFrame({}).lazy()"}.select([${node.data.columns
            .map((name) => `pl.col(${JSON.stringify(name)})`)
            .join(", ")}]);`,
        );
        break;
      case "withColumn":
        body.push(
          `const ${v} = ${input ?? "pl.DataFrame({}).lazy()"}.withColumns(${node.data.columns.map(tsDerived).join(", ")});`,
        );
        break;
      case "sort":
        body.push(
          `const ${v} = ${input ?? "pl.DataFrame({}).lazy()"}.sort({ by: [${node.data.by.map((k) => JSON.stringify(k.column)).join(", ")}], descending: [${node.data.by.map((k) => String(k.descending)).join(", ")}] });`,
        );
        break;
      case "groupBy":
        body.push(
          `const ${v} = ${input ?? "pl.DataFrame({}).lazy()"}.groupBy([${node.data.keys.map((k) => JSON.stringify(k)).join(", ")}]).agg(${node.data.aggregations
            .map((a) =>
              aggSuffixes(a, (column, fn) =>
                fn === "count"
                  ? column
                    ? `pl.col(${JSON.stringify(column)}).count()`
                    : "pl.len()"
                  : `pl.col(${JSON.stringify(column)}).${fn}()`,
              ),
            )
            .join(", ")});`,
        );
        break;
      case "pivot": {
        // No lazy pivot in nodejs-polars: collect, pivot, back to lazy
        // (mirrors the server engine).
        body.push(
          `const ${v} = (await ${input ?? "pl.DataFrame({}).lazy()"}.collect()).pivot(${JSON.stringify(node.data.values)}, { index: ${JSON.stringify(node.data.index)}, on: ${JSON.stringify(node.data.on)}, aggregateFunc: ${JSON.stringify(node.data.aggregateFn)}, maintainOrder: ${String(node.data.maintainOrder)}, sortColumns: ${String(node.data.sortColumns)}, separator: "_" }).lazy();`,
        );
        break;
      }
      case "unpivot": {
        const unpivotOptions = `{ variableName: ${JSON.stringify(node.data.variableName)}, valueName: ${JSON.stringify(node.data.valueName)} }`;
        if (node.data.values.length > 0) {
          body.push(
            `const ${v} = ${input ?? "pl.DataFrame({}).lazy()"}.unpivot(${JSON.stringify(node.data.index)}, ${JSON.stringify(node.data.values)}, ${unpivotOptions});`,
          );
        } else {
          // Empty values = every non-index column: resolve at run time.
          body.push(
            `const ${v}_input = await ${input ?? "pl.DataFrame({}).lazy()"}.collect();`,
            `const ${v}_values = ${v}_input.columns.filter((c) => !${JSON.stringify(node.data.index)}.includes(c));`,
            `const ${v} = ${v}_input.unpivot(${JSON.stringify(node.data.index)}, ${v}_values, ${unpivotOptions}).lazy();`,
          );
        }
        break;
      }
      case "join": {
        const rightVar = rightVarResolved ?? "pl.DataFrame({}).lazy()";
        const mainVar = input ?? "pl.DataFrame({}).lazy()";
        const hasDifferentKeys =
          (node.data.leftOn?.length ?? 0) > 0 || (node.data.rightOn?.length ?? 0) > 0;
        const leftKeys = [...node.data.on, ...(node.data.leftOn ?? [])];
        const rightKeys = [...node.data.on, ...(node.data.rightOn ?? [])];
        const swapped = node.data.how === "right";
        const leftFrame = swapped ? rightVar : mainVar;
        const rightFrame = swapped ? mainVar : rightVar;
        const how: "left" | "inner" | "full" = swapped
          ? "left"
          : node.data.how === "inner" || node.data.how === "full"
            ? node.data.how
            : "left";
        const keyList = (keys: string[]) => `[${keys.map((k) => JSON.stringify(k)).join(", ")}]`;
        if (swapped) body.push("// right join: frames swapped (mirrors the server engine)");
        if (!hasDifferentKeys) {
          body.push(
            `const ${v} = ${leftFrame}.join(${rightFrame}, { on: ${keyList(node.data.on)}, how: ${JSON.stringify(how)} });`,
          );
          break;
        }
        const joinLeftKeys = swapped ? rightKeys : leftKeys;
        const joinRightKeys = swapped ? leftKeys : rightKeys;
        // Differently named pairs keep both key columns; shared-name keys are
        // renamed on the right frame and merged back after the join.
        const renameMap: Record<string, string> = {};
        const sharedKeys: Array<{ original: string; temp: string }> = [];
        joinLeftKeys.forEach((leftKey, i) => {
          const rightKey = joinRightKeys[i]!;
          if (leftKey !== rightKey) return;
          const temp = `__polar_sextant_join_key_${v}_${i}`;
          renameMap[rightKey] = temp;
          sharedKeys.push({ original: leftKey, temp });
        });
        let preparedRight = rightFrame;
        if (sharedKeys.length > 0) {
          body.push(
            `const ${v}_join_right = ${rightFrame}.rename(${JSON.stringify(renameMap)});`,
          );
          preparedRight = `${v}_join_right`;
        }
        const effectiveRightKeys = joinRightKeys.map((key) => renameMap[key] ?? key);
        const options = `{ leftOn: ${keyList(joinLeftKeys)}, rightOn: ${keyList(effectiveRightKeys)}, how: ${JSON.stringify(how)}, coalesce: false }`;
        if (sharedKeys.length === 0) {
          body.push(`const ${v} = ${leftFrame}.join(${preparedRight}, ${options});`);
          break;
        }
        body.push(`const ${v}_joined = ${leftFrame}.join(${preparedRight}, ${options});`);
        let chain = `${v}_joined`;
        if (how === "full") {
          const merges = sharedKeys.map(
            ({ original, temp }) =>
              `pl.when(pl.col(${JSON.stringify(original)}).isNull()).then(pl.col(${JSON.stringify(temp)})).otherwise(pl.col(${JSON.stringify(original)})).alias(${JSON.stringify(original)})`,
          );
          chain += `.withColumns(${merges.join(", ")})`;
        }
        const drops = sharedKeys.map(({ temp }) => JSON.stringify(temp)).join(", ");
        chain += `.drop(${drops})`;
        body.push(`const ${v} = ${chain};`);
        break;
      }
      case "union":
        body.push(
          `const ${v} = pl.concat([await ${input ?? "pl.DataFrame({}).lazy()"}.collect(), await ${rightVarResolved ?? "pl.DataFrame({}).lazy()"}.collect()]).lazy();`,
        );
        break;
      case "split": {
        const predicate = node.data.conditions
          .map(tsCondition)
          .reduce((acc, e) => `${acc}.and(${e})`);
        body.push(`const ${v} = ${input ?? "pl.DataFrame({}).lazy()"}.filter(${predicate});`);
        body.push(`const ${v}_rest = ${input ?? "pl.DataFrame({}).lazy()"}.filter(${predicate}.not());`);
        break;
      }
      case "if": {
        const predicate = node.data.conditions
          .map(tsCondition)
          .reduce((acc, e) => `${acc}.and(${e})`);
        const agg = node.data.quantifier === "all" ? "all" : "any";
        body.push(
          `const ${v}_matched = ((await ${input ?? "pl.DataFrame({}).lazy()"}.select((${predicate}).fillNull(false).${agg}().alias("__if")).collect()).toRecords()[0]?.["__if"]) === true;`,
        );
        body.push(
          `const ${v}_result = ${node.data.quantifier === "none" ? `!${v}_matched` : `${v}_matched`};`,
        );
        const gating = [
          ...voidDependencyActiveExprs(flow, names, nodeId),
          ...(mainEdge ? [activeVar(names, mainEdge.source)] : []),
        ];
        body.push(
          `const ${v}_active = ${gating.length ? gating.join(" && ") : "true"};`,
        );
        body.push(`const ${v}_true = ${v}_active && ${v}_result;`);
        body.push(`const ${v}_false = ${v}_active && !${v}_result;`);
        break;
      }
      case "and":
      case "or":
      case "xor":
      case "not": {
        const deps = voidDependencyActiveExprs(flow, names, nodeId);
        body.push(`const ${v}_active = ${tsLogicExpr(node.type, deps)};`);
        break;
      }
      case "limit":
        body.push(`const ${v} = ${input ?? "pl.DataFrame({}).lazy()"}.limit(${node.data.n});`);
        break;
      case "runFlow":
        body.push(
          `const ${v} = await ${tsRunFlowCall(nodeId, node.data.flowId, node.data.bindings, definitions, functionNames)};`,
        );
        break;
      case "forEachRow": {
        const inputVar = input ?? "pl.DataFrame({}).lazy()";
        body.push(
          `const ${v}_input = await ${inputVar}.collect();`,
          `const ${v}_rows = ${v}_input.toRecords();`,
          `const ${v}_results: any[] = [];`,
          `for (const ${v}_row of ${v}_rows) {`,
          `  const ${v}_row_result = await ${tsForEachRowCall(nodeId, node.data.flowId, node.data.bindings, `${v}_row`, definitions, functionNames)};`,
          `  ${v}_results.push(await ${v}_row_result.collect());`,
          `}`,
          `const ${v} = (${v}_results.length > 0 ? pl.concat(${v}_results) : pl.DataFrame({})).lazy();`,
        );
        break;
      }
      case "insert": {
        // Terminal sink: no frame variable. The write block is emitted after
        // this node's `<v>_active` line (below) so it can gate on it; unlike
        // in-app previews/exports, running this script performs the insert.
        const info = sourceInfo.get(node.data.connectionId);
        const label = info?.connectionName ?? info?.fileName ?? node.data.connectionId;
        const sqlserver = info?.connectionKind === "sqlserver";
        if (sqlserver) {
          flags.needsMssql = true;
          flags.needsMssqlTypeHelper = true;
        } else {
          flags.needsPg = true;
        }
        flags.needsInsertHelpers = true;
        const quoteFn = sqlserver ? "polarSextantQuoteMssqlIdent" : "polarSextantQuotePgIdent";
        const tableSql = qualifiedTableName(sqlserver ? "sqlserver" : "postgres", node.data.table);
        const mapping = node.data.columns
          ? JSON.stringify(node.data.columns.map((c) => [c.source, c.target]))
          : "null";
        const inputVar = input ?? "pl.DataFrame({}).lazy()";
        sideEffectBlock.push(
          `// insert into ${node.data.table} on "${label}" (${sqlserver ? "sqlserver" : "postgres"})`,
          `const ${v}_rows = ${v}_active ? (await ${inputVar}.collect()).toRecords() : [];`,
          `if (${v}_rows.length > 0) {`,
          `  const ${v}_mapping = ${mapping};`,
          `  const ${v}_sources = ${v}_mapping ? ${v}_mapping.map((c) => c[0]) : Object.keys(${v}_rows[0]);`,
          `  const ${v}_targets = ${v}_mapping ? ${v}_mapping.map((c) => c[1]) : ${v}_sources;`,
          `  const ${v}_columnsSql = ${v}_targets.map((t) => ${quoteFn}(t)).join(", ");`,
          `  const ${v}_chunkSize = Math.max(1, Math.floor(${sqlserver ? 2000 : 65535} / ${v}_targets.length));`,
        );
        if (sqlserver) {
          sideEffectBlock.push(
            `  const ${v}_tx = new sql.Transaction(mssqlPool);`,
            `  await ${v}_tx.begin();`,
            `  try {`,
            `    for (let ${v}_i = 0; ${v}_i < ${v}_rows.length; ${v}_i += ${v}_chunkSize) {`,
            `      const ${v}_chunk = ${v}_rows.slice(${v}_i, ${v}_i + ${v}_chunkSize);`,
            `      const ${v}_request = new sql.Request(${v}_tx);`,
            `      const ${v}_tuples = ${v}_chunk.map((row, ${v}_ri) =>`,
            `        "(" + ${v}_sources.map((s, ${v}_ci) => { ${v}_request.input("p" + (${v}_ri * ${v}_targets.length + ${v}_ci), polarSextantMssqlType(row[s] ?? null), polarSextantNormalizeValue(row[s] ?? null)); return "@p" + (${v}_ri * ${v}_targets.length + ${v}_ci); }).join(", ") + ")"`,
            `      );`,
            `      await ${v}_request.query(${JSON.stringify(`INSERT INTO ${tableSql} (`)} + ${v}_columnsSql + ") VALUES " + ${v}_tuples.join(", "));`,
            `    }`,
            `    await ${v}_tx.commit();`,
            `  } catch (${v}_err) { await ${v}_tx.rollback(); throw ${v}_err; }`,
          );
        } else {
          sideEffectBlock.push(
            `  await pgClient.query("BEGIN");`,
            `  try {`,
            `    for (let ${v}_i = 0; ${v}_i < ${v}_rows.length; ${v}_i += ${v}_chunkSize) {`,
            `      const ${v}_chunk = ${v}_rows.slice(${v}_i, ${v}_i + ${v}_chunkSize);`,
            `      const ${v}_params = [];`,
            `      const ${v}_tuples = ${v}_chunk.map((row, ${v}_ri) =>`,
            `        "(" + ${v}_sources.map((s, ${v}_ci) => { ${v}_params.push(polarSextantNormalizeValue(row[s] ?? null)); return "$" + (${v}_ri * ${v}_targets.length + ${v}_ci + 1); }).join(", ") + ")"`,
            `      );`,
            `      await pgClient.query(${JSON.stringify(`INSERT INTO ${tableSql} (`)} + ${v}_columnsSql + ") VALUES " + ${v}_tuples.join(", "), ${v}_params);`,
            `    }`,
            `    await pgClient.query("COMMIT");`,
            `  } catch (${v}_err) { await pgClient.query("ROLLBACK"); throw ${v}_err; }`,
          );
        }
        sideEffectBlock.push(`}`);
        break;
      }
      case "executeSql": {
        // Void-only command: no frame variable; emit the command after this
        // node's `<v>_active` line. Running this script executes the SQL.
        const info = sourceInfo.get(node.data.connectionId);
        const label = info?.connectionName ?? info?.fileName ?? node.data.connectionId;
        const sqlserver = info?.connectionKind === "sqlserver";
        if (sqlserver) flags.needsMssql = true;
        else flags.needsPg = true;
        sideEffectBlock.push(
          `// execute SQL on "${label}" (${sqlserver ? "sqlserver" : "postgres"})`,
          `if (${v}_active) {`,
          sqlserver
            ? `  await mssqlPool.request().query(${tsSqlTemplateCall(node.data.sql, "sqlserver")});`
            : `  await pgClient.query(${tsSqlTemplateCall(node.data.sql, "postgres")});`,
          `}`,
        );
        break;
      }
      case "writeFile": {
        // Terminal sink: no frame variable. The write block runs after this
        // node's `<v>_active` line and is gated on both the node's dependency
        // signals and its main input source's active signal. Running this
        // script writes the file; in-app previews/exports never do.
        flags.needsFsWrite = true;
        const format = node.data.format;
        const nameExpr =
          node.data.name.kind === "literal"
            ? JSON.stringify(
                writeFileNameWithExtension(node.data.name.value, format),
              )
            : `polarSextantWriteFileName(${tsParamRef(node.data.name.name)}, ${JSON.stringify(format)})`;
        if (node.data.name.kind === "param") flags.needsWriteFileHelper = true;
        const inputVar = input ?? "pl.DataFrame({}).lazy()";
        const inputActive = mainEdge ? activeVar(names, mainEdge.source) : "true";
        const serialize =
          format === "csv"
            ? `${v}_df.writeCSV()`
            : format === "json"
              ? `${v}_df.writeJSON({ format: "json" })`
              : format === "ndjson"
                ? `${v}_df.writeJSON({ format: "lines" })`
                : `${v}_df.writeParquet()`;
        sideEffectBlock.push(
          `// write file (${format}) into the Sources Vault`,
          `if (${v}_active && ${inputActive}) {`,
          `  const ${v}_file = ${nameExpr};`,
          `  const ${v}_df = await ${inputVar}.collect();`,
          `  const ${v}_buffer = ${serialize};`,
          `  await writeFile(${v}_file, ${v}_buffer);`,
          `  console.log("wrote " + ${v}_buffer.length + " bytes to " + ${v}_file);`,
          `}`,
        );
        break;
      }
      case "output":
        body.push(`const ${v} = ${input ?? "pl.DataFrame({}).lazy()"};`);
        break;
    }
    if (node.type !== "output" && node.type !== "if" && !isLogicKind(node.type)) {
      const deps = voidDependencyActiveExprs(flow, names, nodeId);
      body.push(`const ${v}_active = ${deps.length ? deps.join(" && ") : "true"};`);
    }
    body.push(...sideEffectBlock);
  }

  const resultNodeId = codegenResultNodeId(flow);
  return resultNodeId !== undefined
    ? { body, resultExpr: names.get(resultNodeId) ?? "pl.DataFrame({}).lazy()" }
    : { body };
}

/** Generate a TypeScript script using nodejs-polars (lazy, single collect). */
export function generateTypeScriptCode(
  flow: Flow,
  sources?: CodegenSources,
  parameterValues?: Readonly<Record<string, FlowParameterValue>>,
  flowDefinitions?: CodegenFlowDefinitions,
): string {
  const sourceInfo = sourceMap(sources);
  const definitions = flowDefinitionsMap(flowDefinitions);
  const ordered = collectSubflowClosure(flow, definitions);
  const functionNames = assignSubflowFunctionNames(
    ordered,
    "polarSextantFlow",
    "runFlow_",
  );
  const flags: TsCodegenFlags = {
    needsReadFile: false,
    needsExcel: false,
    needsPg: false,
    needsMssql: false,
    needsInsertHelpers: false,
    needsMssqlTypeHelper: false,
    needsFsWrite: false,
    needsWriteFileHelper: false,
  };

  const subflowFunctions: string[] = [];
  for (const entry of ordered) {
    const fnName = functionNames.get(entry.flowId)!;
    const subParams = codegenParameters(entry.flow);
    const { body, resultExpr } = tsFlowBody(
      entry.flow,
      sourceInfo,
      definitions,
      functionNames,
      flags,
    );
    const fnLines: string[] = [
      `async function ${fnName}(OVERRIDES: Record<string, any> = {}) {`,
    ];
    if (subParams.length > 0) {
      const defaults = subParams
        .map((p) => `${JSON.stringify(p.name)}: ${tsLiteral(p.defaultValue)}`)
        .join(", ");
      fnLines.push(`  const PARAMS = { ${defaults}, ...OVERRIDES };`);
    }
    if (resultExpr) {
      fnLines.push(...body.map((line) => (line ? `  ${line}` : "")));
      fnLines.push(`  return ${resultExpr};`);
    } else {
      fnLines.push("  return pl.DataFrame({}).lazy();");
    }
    fnLines.push("}", "");
    subflowFunctions.push(...fnLines);
  }

  const rootParams = codegenParameters(flow);
  const rootBody = tsFlowBody(flow, sourceInfo, definitions, functionNames, flags);
  const allFlows = [flow, ...ordered.map((entry) => entry.flow)];
  const needsSqlTemplates = allFlows.some(flowHasSqlTemplates);

  const lines: string[] = [
    "// Generated by Polar Sextant from the flow graph.",
    "// Lazy plan: execution happens at the collect() in the generated entrypoint.",
    'import pl from "nodejs-polars";',
  ];
  const moduleDefs: string[] = [];
  if (rootParams.length > 0) {
    moduleDefs.unshift(
      "// Flow parameters referenced as $name or {{name}} — edit values here to re-run with new inputs.",
      "const PARAMS = {",
      ...rootParams.map(
        (p) =>
          `  ${JSON.stringify(p.name)}: ${tsLiteral(
            codegenParameterValue(p, parameterValues),
          )},`,
      ),
      "} as const;",
      "",
    );
  }
  if (flags.needsPg) {
    moduleDefs.unshift(
      "const pgClient = new Client({ connectionString: process.env.POLAR_SEXTANT_DATABASE_URL });",
      "await pgClient.connect();",
    );
  }
  if (flags.needsMssql) {
    moduleDefs.unshift(
      "const mssqlPool = new sql.ConnectionPool({",
      '  server: process.env.POLAR_SEXTANT_MSSQL_SERVER ?? "localhost",',
      '  database: process.env.POLAR_SEXTANT_MSSQL_DATABASE ?? "master",',
      '  user: process.env.POLAR_SEXTANT_MSSQL_USER ?? "sa",',
      '  password: process.env.POLAR_SEXTANT_MSSQL_PASSWORD ?? "",',
      "  options: { encrypt: false, trustServerCertificate: true },",
      "});",
      "await mssqlPool.connect();",
    );
  }
  if (flags.needsInsertHelpers) {
    const helpers = [
      "function polarSextantNormalizeValue(value) {",
      "  if (value === undefined) return null;",
      "  if (value instanceof Date) return value.toISOString();",
      '  if (typeof value === "bigint") return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();',
      '  if (value !== null && typeof value === "object" && !(value instanceof Uint8Array)) return JSON.stringify(value);',
      "  return value;",
      "}",
      'function polarSextantQuotePgIdent(value) { return `"${String(value).replaceAll(\'"\', \'""\')}"`; }',
      'function polarSextantQuoteMssqlIdent(value) { return `[${String(value).replaceAll("]", "]]")}]`; }',
    ];
    if (flags.needsMssqlTypeHelper) {
      helpers.push(
        "function polarSextantMssqlType(value) {",
        '  if (value === null || typeof value === "string") return sql.NVarChar;',
        '  if (typeof value === "boolean") return sql.Bit;',
        '  if (typeof value === "number") return Number.isInteger(value) ? sql.BigInt : sql.Float;',
        '  if (value instanceof Uint8Array) return sql.VarBinary(sql.MAX);',
        "  return sql.NVarChar;",
        "}",
      );
    }
    moduleDefs.unshift(...helpers);
  }
  if (needsSqlTemplates) {
    moduleDefs.unshift(...TS_SQL_RENDER_HELPERS, "");
  }
  if (flags.needsWriteFileHelper) {
    moduleDefs.unshift(...TS_WRITE_FILE_HELPERS, "");
  }
  if (flags.needsExcel) {
    moduleDefs.unshift(...TS_EXCEL_HELPERS, "");
  }

  lines.push(...moduleDefs);
  if (lines[lines.length - 1] !== "") lines.push("");
  lines.push(...subflowFunctions);

  const fnParams = rootParams.length > 0 ? "PARAMS: Record<string, any>" : "";
  const callArgs = rootParams.length > 0 ? "PARAMS" : "";
  if (rootBody.resultExpr) {
    lines.push(
      `async function polarSextantFlow(${fnParams}) {`,
      ...rootBody.body.map((line) => (line ? `  ${line}` : "")),
      `  return ${rootBody.resultExpr};`,
      "}",
      "",
      `const result = await (await polarSextantFlow(${callArgs})).collect();`,
      ...(flags.needsPg ? ["await pgClient.end();"] : []),
      ...(flags.needsMssql ? ["await mssqlPool.close();"] : []),
      "console.log(result.toString());",
    );
  } else {
    lines.push(
      `async function polarSextantFlow(${fnParams}) {`,
      "  // (empty flow — connect a source node to generate code)",
      "}",
    );
  }
  if (flags.needsPg) lines.splice(2, 0, 'import { Client } from "pg";');
  if (flags.needsMssql) lines.splice(2, 0, 'import sql from "mssql";');
  const fsImports: string[] = [];
  if (flags.needsReadFile) fsImports.push("readFile");
  if (flags.needsFsWrite) fsImports.push("writeFile");
  if (fsImports.length > 0) {
    lines.splice(
      2,
      0,
      `import { ${fsImports.join(", ")} } from "node:fs/promises";`,
    );
  }
  return lines.join("\n") + "\n";
}

interface PyCodegenFlags {
  needsOs: boolean;
  needsWriteFileHelper: boolean;
}

function pyFlowBody(
  flow: Flow,
  sourceInfo: ReadonlyMap<string, CodegenSourceInfo>,
  definitions: ReadonlyMap<string, Flow>,
  functionNames: ReadonlyMap<string, string>,
  flags: PyCodegenFlags,
): { body: string[]; resultExpr?: string } {
  const names = varNames(flow);
  const byId = new Map(flow.nodes.map((n) => [n.id, n]));
  const body: string[] = [];

  for (const nodeId of topoOrder(flow)) {
    const node = byId.get(nodeId);
    if (!node) continue;
    const v = names.get(nodeId)!;
    const mainEdge = flow.edges.find(
      (e) => e.target === nodeId && (e.targetHandle ?? "main") === "main",
    );
    const rightEdge = flow.edges.find(
      (e) => e.target === nodeId && e.targetHandle === "right",
    );
    const input = mainEdge ? portVar(names, mainEdge.source, mainEdge.sourceHandle) : null;
    const rightVarResolved = rightEdge
      ? portVar(names, rightEdge.source, rightEdge.sourceHandle)
      : null;
    body.push(`# ${node.id} (${node.type})`);
    const description = nodeDescriptionText(node.description);
    if (description) body.push(`# description: ${description}`);
    for (const dep of voidDependencies(flow, nodeId)) body.push(`# depends on: ${dep}`);
    let sideEffectBlock: string[] = [];
    switch (node.type) {
      case "source": {
        const info = sourceInfo.get(node.data.fileId);
        const label = info?.fileName ?? `${node.data.fileId}.csv`;
        const format = info ? info.format : formatFromLabel(label, "csv");
        const path = JSON.stringify(`./${label}`);
        if (format === "xlsx") {
          body.push(`# Excel source "${label}" — requires: pip install fastexcel`);
          body.push(`${v} = pl.read_excel(${path})`);
          break;
        }
        const reader =
          format === "parquet"
            ? "read_parquet"
            : format === "json"
              ? "read_json"
              : format === "ndjson"
                ? "read_ndjson"
                : "read_csv";
        body.push(`${v} = pl.${reader}(${path})`);
        break;
      }
      case "excelSource": {
        const info = sourceInfo.get(node.data.fileId);
        const label = info?.fileName ?? `${node.data.fileId}.xlsx`;
        const path = JSON.stringify(`./${label}`);
        body.push(`# Excel source "${label}" — requires: pip install fastexcel`);
        body.push(`${v} = pl.read_excel(${path}${pyExcelKwargs(node.data)})`);
        break;
      }
      case "dbQuery": {
        flags.needsOs = true;
        const info = sourceInfo.get(node.data.connectionId);
        const label = info?.connectionName ?? info?.fileName ?? node.data.connectionId;
        const sqlserver = info?.connectionKind === "sqlserver";
        const scheme = sqlserver
          ? "mssql://user:password@server:port/database"
          : "postgresql://user:password@server:port/database";
        body.push(
          `# ${sqlserver ? "sqlserver" : "postgres"} connection "${label}" — requires: pip install connectorx`,
        );
        body.push(`# URI scheme: ${scheme}`);
        body.push(
          `${v} = pl.read_database_uri(query=${pySqlTemplateCall(node.data.query, sqlserver ? "sqlserver" : "postgres")}, uri=os.environ["POLAR_SEXTANT_DATABASE_URL"], engine="connectorx")`,
        );
        break;
      }
      case "dbTable": {
        flags.needsOs = true;
        const info = sourceInfo.get(node.data.connectionId);
        const label = info?.connectionName ?? info?.fileName ?? node.data.connectionId;
        const sqlserver = info?.connectionKind === "sqlserver";
        const scheme = sqlserver
          ? "mssql://user:password@server:port/database"
          : "postgresql://user:password@server:port/database";
        const sql = buildTableSelectSql(
          sqlserver ? "sqlserver" : "postgres",
          node.data.schema,
          node.data.name,
        );
        body.push(
          `# ${sqlserver ? "sqlserver" : "postgres"} connection "${label}" — requires: pip install connectorx`,
        );
        body.push(`# URI scheme: ${scheme}`);
        body.push(
          `${v} = pl.read_database_uri(query=${JSON.stringify(sql)}, uri=os.environ["POLAR_SEXTANT_DATABASE_URL"], engine="connectorx")`,
        );
        break;
      }
      case "filter": {
        const exprs = node.data.conditions.map(pyCondition);
        body.push(`${v} = ${input ?? "pl.DataFrame()"}.filter(${exprs.join(" & ")})`);
        break;
      }
      case "columnFilter": {
        const inputVar = input ?? "pl.DataFrame()";
        const predicate = pyColumnNamePredicate(node.data.conditions);
        const selected =
          node.data.mode === "drop"
            ? `[c for c in ${v}_all if c not in ${v}_cols]`
            : `${v}_cols`;
        body.push(
          `${v}_all = ${inputVar}.columns`,
          `${v}_cols = [c for c in ${v}_all if ${predicate}]`,
          `${v} = ${inputVar}.select(${selected})`,
        );
        break;
      }
      case "select":
        body.push(
          `${v} = ${input ?? "pl.DataFrame()"}.select(${node.data.columns
            .map((c) => (c.alias ? `pl.col(${JSON.stringify(c.name)}).alias(${JSON.stringify(c.alias)})` : `pl.col(${JSON.stringify(c.name)})`))
            .join(", ")})`,
        );
        break;
      case "columnPick":
        body.push(
          `${v} = ${input ?? "pl.DataFrame()"}.select([${node.data.columns
            .map((name) => `pl.col(${JSON.stringify(name)})`)
            .join(", ")}])`,
        );
        break;
      case "withColumn":
        body.push(
          `${v} = ${input ?? "pl.DataFrame()"}.with_columns(${node.data.columns.map(pyDerived).join(", ")})`,
        );
        break;
      case "sort":
        body.push(
          `${v} = ${input ?? "pl.DataFrame()"}.sort(by=[${node.data.by.map((k) => JSON.stringify(k.column)).join(", ")}], descending=[${node.data.by.map((k) => (k.descending ? "True" : "False")).join(", ")}])`,
        );
        break;
      case "groupBy":
        body.push(
          `${v} = ${input ?? "pl.DataFrame()"}.group_by([${node.data.keys.map((k) => JSON.stringify(k)).join(", ")}]).agg(${node.data.aggregations
            .map((a) =>
              aggSuffixes(a, (column, fn) =>
                fn === "count"
                  ? column
                    ? `pl.col(${JSON.stringify(column)}).count()`
                    : "pl.len()"
                  : `pl.col(${JSON.stringify(column)}).${fn}()`,
              ),
            )
            .join(", ")})`,
        );
        break;
      case "pivot":
        body.push(
          `${v} = ${input ?? "pl.DataFrame()"}.pivot(values=${JSON.stringify(node.data.values)}, index=${JSON.stringify(node.data.index)}, on=${JSON.stringify(node.data.on)}, aggregate_fn=${JSON.stringify(node.data.aggregateFn)}, maintain_order=${node.data.maintainOrder ? "True" : "False"}, sort_columns=${node.data.sortColumns ? "True" : "False"}, separator="_")`,
        );
        break;
      case "unpivot": {
        const pyIndex = JSON.stringify(node.data.index);
        const pyNames = `variable_name=${JSON.stringify(node.data.variableName)}, value_name=${JSON.stringify(node.data.valueName)}`;
        if (node.data.values.length > 0) {
          body.push(
            `${v} = ${input ?? "pl.DataFrame()"}.unpivot(on=${JSON.stringify(node.data.values)}, index=${pyIndex}, ${pyNames})`,
          );
        } else {
          // Empty values = every non-index column.
          body.push(
            `${v}_values = [c for c in ${input ?? "pl.DataFrame()"}.columns if c not in ${pyIndex}]`,
            `${v} = ${input ?? "pl.DataFrame()"}.unpivot(on=${v}_values, index=${pyIndex}, ${pyNames})`,
          );
        }
        break;
      }
      case "join": {
        const mainVar = input ?? "pl.DataFrame()";
        const rightVar = rightVarResolved ?? "pl.DataFrame()";
        const hasDifferentKeys =
          (node.data.leftOn?.length ?? 0) > 0 || (node.data.rightOn?.length ?? 0) > 0;
        const leftKeys = [...node.data.on, ...(node.data.leftOn ?? [])];
        const rightKeys = [...node.data.on, ...(node.data.rightOn ?? [])];
        const keyList = (keys: string[]) =>
          `[${keys.map((k) => JSON.stringify(k)).join(", ")}]`;
        if (!hasDifferentKeys) {
          body.push(
            `${v} = ${mainVar}.join(${rightVar}, on=${keyList(node.data.on)}, how=${JSON.stringify(node.data.how)})`,
          );
          break;
        }
        // Differently named pairs keep both key columns (`coalesce=False`);
        // shared-name keys are renamed on the right and merged back after.
        const renameMap: Record<string, string> = {};
        const sharedKeys: Array<{ original: string; temp: string }> = [];
        leftKeys.forEach((leftKey, i) => {
          const rightKey = rightKeys[i]!;
          if (leftKey !== rightKey) return;
          const temp = `__polar_sextant_join_key_${v}_${i}`;
          renameMap[rightKey] = temp;
          sharedKeys.push({ original: leftKey, temp });
        });
        let preparedRight = rightVar;
        if (sharedKeys.length > 0) {
          body.push(
            `${v}_join_right = ${rightVar}.rename(${JSON.stringify(renameMap)})`,
          );
          preparedRight = `${v}_join_right`;
        }
        const effectiveRightKeys = rightKeys.map((key) => renameMap[key] ?? key);
        const options = `left_on=${keyList(leftKeys)}, right_on=${keyList(effectiveRightKeys)}, coalesce=False, how=${JSON.stringify(node.data.how)}`;
        if (sharedKeys.length === 0) {
          body.push(`${v} = ${mainVar}.join(${preparedRight}, ${options})`);
          break;
        }
        body.push(`${v}_joined = ${mainVar}.join(${preparedRight}, ${options})`);
        let chain = `${v}_joined`;
        if (node.data.how === "full" || node.data.how === "right") {
          const merges = sharedKeys.map(
            ({ original, temp }) =>
              `pl.coalesce([pl.col(${JSON.stringify(original)}), pl.col(${JSON.stringify(temp)})]).alias(${JSON.stringify(original)})`,
          );
          chain += `.with_columns(${merges.join(", ")})`;
        }
        const drops = sharedKeys.map(({ temp }) => JSON.stringify(temp)).join(", ");
        chain += `.drop(${drops})`;
        body.push(`${v} = ${chain}`);
        break;
      }
      case "union":
        body.push(
          `${v} = pl.concat([${input ?? "pl.DataFrame()"}, ${rightVarResolved ?? "pl.DataFrame()"}])`,
        );
        break;
      case "split": {
        const predicate = node.data.conditions.map(pyCondition).join(" & ");
        body.push(`${v} = ${input ?? "pl.DataFrame()"}.filter(${predicate})`);
        body.push(`${v}_rest = ${input ?? "pl.DataFrame()"}.filter(~(${predicate}))`);
        break;
      }
      case "if": {
        const predicate = node.data.conditions.map(pyCondition).join(" & ");
        const agg = node.data.quantifier === "all" ? "all" : "any";
        body.push(
          `${v}_matched = bool(${input ?? "pl.DataFrame()"}.select((${predicate}).fill_null(False).${agg}().alias("__if")).to_series()[0])`,
        );
        body.push(
          `${v}_result = ${node.data.quantifier === "none" ? `not ${v}_matched` : `${v}_matched`}`,
        );
        const gating = [
          ...voidDependencyActiveExprs(flow, names, nodeId),
          ...(mainEdge ? [activeVar(names, mainEdge.source)] : []),
        ];
        body.push(`${v}_active = ${gating.length ? gating.join(" and ") : "True"}`);
        body.push(`${v}_true = ${v}_active and ${v}_result`);
        body.push(`${v}_false = ${v}_active and not ${v}_result`);
        break;
      }
      case "and":
      case "or":
      case "xor":
      case "not": {
        const deps = voidDependencyActiveExprs(flow, names, nodeId);
        body.push(`${v}_active = ${pyLogicExpr(node.type, deps)}`);
        break;
      }
      case "limit":
        body.push(`${v} = ${input ?? "pl.DataFrame()"}.head(${node.data.n})`);
        break;
      case "runFlow":
        body.push(
          `${v} = ${pyRunFlowCall(nodeId, node.data.flowId, node.data.bindings, definitions, functionNames)}`,
        );
        break;
      case "forEachRow": {
        const inputVar = input ?? "pl.DataFrame()";
        body.push(
          `${v}_rows = ${inputVar}.to_dicts()`,
          `${v}_results = []`,
          `for ${v}_row in ${v}_rows:`,
          `    ${v}_row_result = ${pyForEachRowCall(nodeId, node.data.flowId, node.data.bindings, `${v}_row`, definitions, functionNames)}`,
          `    ${v}_results.append(${v}_row_result)`,
          `${v} = pl.concat(${v}_results) if ${v}_results else pl.DataFrame()`,
        );
        break;
      }
      case "insert": {
        // Terminal sink: no frame variable. The write block is emitted after
        // this node's `<v>_active` line so it can gate on it; running this
        // script performs the insert (in-app previews/exports never do).
        flags.needsOs = true;
        const info = sourceInfo.get(node.data.connectionId);
        const label = info?.connectionName ?? info?.fileName ?? node.data.connectionId;
        const sqlserver = info?.connectionKind === "sqlserver";
        const inputVar = input ?? "pl.DataFrame()";
        const dfExpr = node.data.columns
          ? `${inputVar}.select([${node.data.columns.map((c) => `pl.col(${JSON.stringify(c.source)}).alias(${JSON.stringify(c.target)})`).join(", ")}])`
          : inputVar;
        sideEffectBlock.push(
          `# insert into ${node.data.table} on "${label}" (${sqlserver ? "sqlserver" : "postgres"}) — requires: pip install sqlalchemy pandas + the DB driver for your POLAR_SEXTANT_DATABASE_URL`,
          `${v}_df = ${dfExpr}`,
          `if ${v}_active and not ${v}_df.is_empty():`,
          `    ${v}_n = ${v}_df.write_database(table_name=${JSON.stringify(node.data.table)}, connection=os.environ["POLAR_SEXTANT_DATABASE_URL"], if_table_exists="append")`,
          `    print(f"inserted {${v}_n} rows into ${node.data.table}")`,
        );
        break;
      }
      case "executeSql": {
        // Void-only command: emit after this node's `<v>_active` line;
        // running this script executes the SQL.
        flags.needsOs = true;
        const info = sourceInfo.get(node.data.connectionId);
        const label = info?.connectionName ?? info?.fileName ?? node.data.connectionId;
        const sqlserver = info?.connectionKind === "sqlserver";
        sideEffectBlock.push(
          `# execute SQL on "${label}" (${sqlserver ? "sqlserver" : "postgres"}) — requires: pip install sqlalchemy + the DB driver for your POLAR_SEXTANT_DATABASE_URL`,
          `if ${v}_active:`,
          `    from sqlalchemy import create_engine, text`,
          `    with create_engine(os.environ["POLAR_SEXTANT_DATABASE_URL"]).connect() as ${v}_conn:`,
          `        ${v}_conn.execute(text(${pySqlTemplateCall(node.data.sql, sqlserver ? "sqlserver" : "postgres")}))`,
          `        ${v}_conn.commit()`,
        );
        break;
      }
      case "writeFile": {
        // Terminal sink: no frame variable. Running this script writes the
        // file; in-app previews/exports never do. Gated on the node's
        // dependency signals plus its main input source's active signal.
        const format = node.data.format;
        const nameExpr =
          node.data.name.kind === "literal"
            ? pyLiteral(writeFileNameWithExtension(node.data.name.value, format))
            : `_write_file_name(PARAMS[${JSON.stringify(node.data.name.name)}], ${JSON.stringify(format)})`;
        if (node.data.name.kind === "param") flags.needsWriteFileHelper = true;
        const inputVar = input ?? "pl.DataFrame()";
        const inputActive = mainEdge ? activeVar(names, mainEdge.source) : "True";
        const writer =
          format === "csv"
            ? "write_csv"
            : format === "json"
              ? "write_json"
              : format === "ndjson"
                ? "write_ndjson"
                : "write_parquet";
        sideEffectBlock.push(
          `# write file (${format}) into the Sources Vault`,
          `if ${v}_active and ${inputActive}:`,
          `    ${v}_file_name = ${nameExpr}`,
          `    ${inputVar}.${writer}(${v}_file_name)`,
          `    print(f"wrote {${v}_file_name}")`,
        );
        break;
      }
      case "output":
        body.push(`${v} = ${input ?? "pl.DataFrame()"}`);
        break;
    }
    if (node.type !== "output" && node.type !== "if" && !isLogicKind(node.type)) {
      const deps = voidDependencyActiveExprs(flow, names, nodeId);
      body.push(`${v}_active = ${deps.length ? deps.join(" and ") : "True"}`);
    }
    body.push(...sideEffectBlock);
  }

  const resultNodeId = codegenResultNodeId(flow);
  return resultNodeId !== undefined
    ? { body, resultExpr: names.get(resultNodeId) ?? "pl.DataFrame()" }
    : { body };
}

/** Generate a Python script using PyPolars (eager). */
export function generatePythonCode(
  flow: Flow,
  sources?: CodegenSources,
  parameterValues?: Readonly<Record<string, FlowParameterValue>>,
  flowDefinitions?: CodegenFlowDefinitions,
): string {
  const sourceInfo = sourceMap(sources);
  const definitions = flowDefinitionsMap(flowDefinitions);
  const ordered = collectSubflowClosure(flow, definitions);
  const functionNames = assignSubflowFunctionNames(
    ordered,
    "polar_sextant_flow",
    "run_flow_",
  );
  const flags: PyCodegenFlags = { needsOs: false, needsWriteFileHelper: false };

  const subflowFunctions: string[] = [];
  for (const entry of ordered) {
    const fnName = functionNames.get(entry.flowId)!;
    const subParams = codegenParameters(entry.flow);
    const { body, resultExpr } = pyFlowBody(
      entry.flow,
      sourceInfo,
      definitions,
      functionNames,
      flags,
    );
    const fnLines: string[] = [`def ${fnName}(OVERRIDES=None):`];
    if (subParams.length > 0) {
      const defaults = subParams
        .map((p) => `${JSON.stringify(p.name)}: ${pyLiteral(p.defaultValue)}`)
        .join(", ");
      fnLines.push(`    PARAMS = { ${defaults}, **(OVERRIDES or {}) }`);
    }
    if (resultExpr) {
      fnLines.push(...body.map((line) => (line ? `    ${line}` : "")));
      fnLines.push(`    return ${resultExpr}`);
    } else {
      fnLines.push("    return pl.DataFrame()");
    }
    fnLines.push("");
    subflowFunctions.push(...fnLines);
  }

  const rootParams = codegenParameters(flow);
  const rootBody = pyFlowBody(flow, sourceInfo, definitions, functionNames, flags);
  const allFlows = [flow, ...ordered.map((entry) => entry.flow)];
  const needsSqlTemplates = allFlows.some(flowHasSqlTemplates);
  const needsRe = needsSqlTemplates || flags.needsWriteFileHelper;

  const lines: string[] = [
    "# Generated by Polar Sextant from the flow graph.",
    "import polars as pl",
    "",
  ];

  if (rootParams.length > 0) {
    lines.push(
      "# Flow parameters referenced as $name or {{name}} — edit values here to re-run with new inputs.",
      "PARAMS = {",
      ...rootParams.map(
        (p) =>
          `    ${JSON.stringify(p.name)}: ${pyLiteral(
            codegenParameterValue(p, parameterValues),
          )},`,
      ),
      "}",
      "",
    );
  }

  if (needsSqlTemplates) {
    lines.push(...PY_SQL_RENDER_HELPERS);
  }
  if (flags.needsWriteFileHelper) {
    lines.push(...PY_WRITE_FILE_HELPERS);
  }
  lines.push(...subflowFunctions);

  const fnParams = rootParams.length > 0 ? "PARAMS" : "";
  if (rootBody.resultExpr) {
    lines.push(
      `def polar_sextant_flow(${fnParams}):`,
      ...rootBody.body.map((line) => (line ? `    ${line}` : "")),
      `    return ${rootBody.resultExpr}`,
      "",
      `result = polar_sextant_flow(${fnParams})`,
      "print(result)",
    );
  } else {
    lines.push(
      `def polar_sextant_flow(${fnParams}):`,
      "    # (empty flow — connect a source node to generate code)",
      "    pass",
    );
  }
  if (flags.needsOs) lines.splice(2, 0, "import os");
  if (needsRe) lines.splice(2, 0, "import re");
  return lines.join("\n") + "\n";
}
