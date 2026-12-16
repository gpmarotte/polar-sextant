/**
 * Code generation: turn a flow IR into runnable nodejs-polars (TypeScript)
 * and Python Polars scripts. Pure string generation from the same IR the
 * server executes, so the exported code mirrors engine semantics:
 * - TypeScript output is a lazy plan with a single `collect()` at the end
 *   (right joins swap frames, exactly like the server engine).
 * - Python output is idiomatic eager Polars.
 */
import {
  extractSqlParameterRefs,
  filterValueParamName,
  isLogicKind,
  normalizeFilterValue,
} from "./index.js";
import type {
  DbKind,
  DerivedColumn,
  ExcelSourceData,
  FileFormat,
  FilterCondition,
  Flow,
  LogicNodeKind,
  Operand,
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

function sourceMap(sources: CodegenSources | undefined): Map<string, CodegenSourceInfo> {
  if (!sources) return new Map();
  return sources instanceof Map ? new Map(sources) : new Map(Object.entries(sources));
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

function voidDependencies(flow: Flow, nodeId: string): string[] {
  return flow.edges
    .filter((e) => e.target === nodeId && e.targetHandle === "voidIn")
    .map((e) => e.source);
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
    if (node.type === "filter" || node.type === "split") {
      for (const condition of node.data.conditions) {
        const name = filterValueParamName(condition.value);
        if (name !== undefined) names.add(name);
      }
    } else if (node.type === "dbQuery" || node.type === "executeSql") {
      const text = node.type === "dbQuery" ? node.data.query : node.data.sql;
      for (const name of extractSqlParameterRefs(text)) names.add(name);
    }
  }
  return names;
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

/** Generate a TypeScript script using nodejs-polars (lazy, single collect). */
export function generateTypeScriptCode(
  flow: Flow,
  sources?: CodegenSources,
): string {
  const sourceInfo = sourceMap(sources);
  const names = varNames(flow);
  const byId = new Map(flow.nodes.map((n) => [n.id, n]));
  const lines: string[] = [
    "// Generated by Polar Sextant from the flow graph.",
    "// Lazy plan: execution happens at the collect() on the last line.",
    'import pl from "nodejs-polars";',
  ];
  let needsReadFile = false;
  let needsExcel = false;
  let needsPg = false;
  let needsMssql = false;
  let needsInsertHelpers = false;
  let needsMssqlTypeHelper = false;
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
    for (const dep of voidDependencies(flow, nodeId)) body.push(`// depends on: ${dep}`);
    let sideEffectBlock: string[] = [];
    switch (node.type) {
      case "source": {
        const info = sourceInfo.get(node.data.fileId);
        const label = info?.fileName ?? `${node.data.fileId}.csv`;
        const format = info ? info.format : formatFromLabel(label, "csv");
        const path = JSON.stringify(`./${label}`);
        if (format === "ndjson") {
          needsReadFile = true;
          body.push(
            `const ${v} = pl.readRecords((await readFile(${path}, "utf8")).trim().split("\\n").filter(Boolean).map((line) => JSON.parse(line))).lazy();`,
          );
        } else if (format === "xlsx") {
          needsExcel = true;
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
        needsExcel = true;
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
          needsMssql = true;
          body.push(`// sqlserver connection "${label}" (POLAR_SEXTANT_MSSQL_* env vars)`);
          body.push(
            `const ${v} = pl.readRecords((await mssqlPool.request().query(${tsSqlTemplateCall(node.data.query, "sqlserver")})).recordset).lazy();`,
          );
        } else {
          needsPg = true;
          body.push(`// postgres connection "${label}" (POLAR_SEXTANT_DATABASE_URL)`);
          body.push(
            `const ${v} = pl.readRecords((await pgClient.query(${tsSqlTemplateCall(node.data.query, "postgres")})).rows).lazy();`,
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
      case "select":
        body.push(
          `const ${v} = ${input ?? "pl.DataFrame({}).lazy()"}.select(${node.data.columns
            .map((c) => (c.alias ? `pl.col(${JSON.stringify(c.name)}).alias(${JSON.stringify(c.alias)})` : `pl.col(${JSON.stringify(c.name)})`))
            .join(", ")});`,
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
        if (node.data.how === "right") {
          body.push("// right join: frames swapped (mirrors the server engine)");
          body.push(
            `const ${v} = ${rightVar}.join(${mainVar}, { on: [${node.data.on.map((k) => JSON.stringify(k)).join(", ")}], how: "left" });`,
          );
        } else {
          body.push(
            `const ${v} = ${mainVar}.join(${rightVar}, { on: [${node.data.on.map((k) => JSON.stringify(k)).join(", ")}], how: ${JSON.stringify(node.data.how)} });`,
          );
        }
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
      case "and":
      case "or":
      case "xor":
      case "not": {
        const deps = voidDependencies(flow, nodeId).map((d) => activeVar(names, d));
        body.push(`const ${v}_active = ${tsLogicExpr(node.type, deps)};`);
        break;
      }
      case "limit":
        body.push(`const ${v} = ${input ?? "pl.DataFrame({}).lazy()"}.limit(${node.data.n});`);
        break;
      case "insert": {
        // Terminal sink: no frame variable. The write block is emitted after
        // this node's `<v>_active` line (below) so it can gate on it; unlike
        // in-app previews/exports, running this script performs the insert.
        const info = sourceInfo.get(node.data.connectionId);
        const label = info?.connectionName ?? info?.fileName ?? node.data.connectionId;
        const sqlserver = info?.connectionKind === "sqlserver";
        if (sqlserver) {
          needsMssql = true;
          needsMssqlTypeHelper = true;
        } else {
          needsPg = true;
        }
        needsInsertHelpers = true;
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
        if (sqlserver) needsMssql = true;
        else needsPg = true;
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
      case "output":
        body.push(`const ${v} = ${input ?? "pl.DataFrame({}).lazy()"};`);
        break;
    }
    if (node.type !== "output" && !isLogicKind(node.type)) {
      const deps = voidDependencies(flow, nodeId).map((d) => activeVar(names, d));
      body.push(`const ${v}_active = ${deps.length ? deps.join(" && ") : "true"};`);
    }
    body.push(...sideEffectBlock);
  }

  if (referencedParameterNames(flow).size > 0 && (flow.parameters?.length ?? 0) > 0) {
    body.unshift(
      "// Flow parameters referenced as $name or {{name}} — edit a default here to re-run with new values.",
      "const PARAMS = {",
      ...(flow.parameters ?? []).map(
        (p) => `  ${JSON.stringify(p.name)}: ${tsLiteral(p.defaultValue)},`,
      ),
      "} as const;",
      "",
    );
  }
  if (needsPg) {
    body.unshift(
      "const pgClient = new Client({ connectionString: process.env.POLAR_SEXTANT_DATABASE_URL });",
      "await pgClient.connect();",
    );
  }
  if (needsMssql) {
    body.unshift(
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
  if (needsInsertHelpers) {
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
    if (needsMssqlTypeHelper) {
      helpers.push(
        "function polarSextantMssqlType(value) {",
        '  if (value === null || typeof value === "string") return sql.NVarChar;',
        '  if (typeof value === "boolean") return sql.Bit;',
        '  if (typeof value === "number") return Number.isInteger(value) ? sql.BigInt : sql.Float;',
        "  if (value instanceof Uint8Array) return sql.VarBinary(sql.MAX);",
        "  return sql.NVarChar;",
        "}",
      );
    }
    body.unshift(...helpers);
  }
  if (flowHasSqlTemplates(flow)) {
    body.unshift(...TS_SQL_RENDER_HELPERS, "");
  }
  if (needsExcel) {
    body.unshift(...TS_EXCEL_HELPERS, "");
  }
  const outputNode = flow.nodes.find((n) => n.type === "output");
  const order = topoOrder(flow);
  const resultNodeId = outputNode?.id ?? order[order.length - 1];
  if (resultNodeId) {
    lines.push(
      ...body,
      "",
      `const result = await ${names.get(resultNodeId) ?? "pl.DataFrame({}).lazy()"}.collect();`,
      ...(needsPg ? ["await pgClient.end();"] : []),
      ...(needsMssql ? ["await mssqlPool.close();"] : []),
      "console.log(result.toString());",
    );
  } else {
    body.push("// (empty flow — connect a source node to generate code)");
    lines.push(...body);
  }
  if (needsReadFile) lines.splice(2, 0, 'import { readFile } from "node:fs/promises";');
  if (needsPg) lines.splice(2, 0, 'import { Client } from "pg";');
  if (needsMssql) lines.splice(2, 0, 'import sql from "mssql";');
  return lines.join("\n") + "\n";
}

/** Generate a Python script using PyPolars (eager). */
export function generatePythonCode(flow: Flow, sources?: CodegenSources): string {
  const sourceInfo = sourceMap(sources);
  const names = varNames(flow);
  const byId = new Map(flow.nodes.map((n) => [n.id, n]));
  const lines: string[] = [
    "# Generated by Polar Sextant from the flow graph.",
    "import polars as pl",
    "",
  ];
  let needsOs = false;

  if (referencedParameterNames(flow).size > 0 && (flow.parameters?.length ?? 0) > 0) {
    lines.push(
      "# Flow parameters referenced as $name or {{name}} — edit a default here to re-run with new values.",
      "PARAMS = {",
      ...(flow.parameters ?? []).map(
        (p) => `    ${JSON.stringify(p.name)}: ${pyLiteral(p.defaultValue)},`,
      ),
      "}",
      "",
    );
  }

  const needsRe = flowHasSqlTemplates(flow);
  if (needsRe) {
    lines.push(...PY_SQL_RENDER_HELPERS);
  }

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
    lines.push(`# ${node.id} (${node.type})`);
    for (const dep of voidDependencies(flow, nodeId)) lines.push(`# depends on: ${dep}`);
    let sideEffectBlock: string[] = [];
    switch (node.type) {
      case "source": {
        const info = sourceInfo.get(node.data.fileId);
        const label = info?.fileName ?? `${node.data.fileId}.csv`;
        const format = info ? info.format : formatFromLabel(label, "csv");
        const path = JSON.stringify(`./${label}`);
        if (format === "xlsx") {
          lines.push(`# Excel source "${label}" — requires: pip install fastexcel`);
          lines.push(`${v} = pl.read_excel(${path})`);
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
        lines.push(`${v} = pl.${reader}(${path})`);
        break;
      }
      case "excelSource": {
        const info = sourceInfo.get(node.data.fileId);
        const label = info?.fileName ?? `${node.data.fileId}.xlsx`;
        const path = JSON.stringify(`./${label}`);
        lines.push(`# Excel source "${label}" — requires: pip install fastexcel`);
        lines.push(`${v} = pl.read_excel(${path}${pyExcelKwargs(node.data)})`);
        break;
      }
      case "dbQuery": {
        needsOs = true;
        const info = sourceInfo.get(node.data.connectionId);
        const label = info?.connectionName ?? info?.fileName ?? node.data.connectionId;
        const sqlserver = info?.connectionKind === "sqlserver";
        const scheme = sqlserver
          ? "mssql://user:password@server:port/database"
          : "postgresql://user:password@server:port/database";
        lines.push(
          `# ${sqlserver ? "sqlserver" : "postgres"} connection "${label}" — requires: pip install connectorx`,
        );
        lines.push(`# URI scheme: ${scheme}`);
        lines.push(
          `${v} = pl.read_database_uri(query=${pySqlTemplateCall(node.data.query, sqlserver ? "sqlserver" : "postgres")}, uri=os.environ["POLAR_SEXTANT_DATABASE_URL"], engine="connectorx")`,
        );
        break;
      }
      case "filter": {
        const exprs = node.data.conditions.map(pyCondition);
        lines.push(`${v} = ${input ?? "pl.DataFrame()"}.filter(${exprs.join(" & ")})`);
        break;
      }
      case "select":
        lines.push(
          `${v} = ${input ?? "pl.DataFrame()"}.select(${node.data.columns
            .map((c) => (c.alias ? `pl.col(${JSON.stringify(c.name)}).alias(${JSON.stringify(c.alias)})` : `pl.col(${JSON.stringify(c.name)})`))
            .join(", ")})`,
        );
        break;
      case "withColumn":
        lines.push(
          `${v} = ${input ?? "pl.DataFrame()"}.with_columns(${node.data.columns.map(pyDerived).join(", ")})`,
        );
        break;
      case "sort":
        lines.push(
          `${v} = ${input ?? "pl.DataFrame()"}.sort(by=[${node.data.by.map((k) => JSON.stringify(k.column)).join(", ")}], descending=[${node.data.by.map((k) => (k.descending ? "True" : "False")).join(", ")}])`,
        );
        break;
      case "groupBy":
        lines.push(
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
        lines.push(
          `${v} = ${input ?? "pl.DataFrame()"}.pivot(values=${JSON.stringify(node.data.values)}, index=${JSON.stringify(node.data.index)}, on=${JSON.stringify(node.data.on)}, aggregate_fn=${JSON.stringify(node.data.aggregateFn)}, maintain_order=${node.data.maintainOrder ? "True" : "False"}, sort_columns=${node.data.sortColumns ? "True" : "False"}, separator="_")`,
        );
        break;
      case "unpivot": {
        const pyIndex = JSON.stringify(node.data.index);
        const pyNames = `variable_name=${JSON.stringify(node.data.variableName)}, value_name=${JSON.stringify(node.data.valueName)}`;
        if (node.data.values.length > 0) {
          lines.push(
            `${v} = ${input ?? "pl.DataFrame()"}.unpivot(on=${JSON.stringify(node.data.values)}, index=${pyIndex}, ${pyNames})`,
          );
        } else {
          // Empty values = every non-index column.
          lines.push(
            `${v}_values = [c for c in ${input ?? "pl.DataFrame()"}.columns if c not in ${pyIndex}]`,
            `${v} = ${input ?? "pl.DataFrame()"}.unpivot(on=${v}_values, index=${pyIndex}, ${pyNames})`,
          );
        }
        break;
      }
      case "join":
        lines.push(
          `${v} = ${input ?? "pl.DataFrame()"}.join(${rightVarResolved ?? "pl.DataFrame()"}, on=[${node.data.on.map((k) => JSON.stringify(k)).join(", ")}], how=${JSON.stringify(node.data.how)})`,
        );
        break;
      case "union":
        lines.push(
          `${v} = pl.concat([${input ?? "pl.DataFrame()"}, ${rightVarResolved ?? "pl.DataFrame()"}])`,
        );
        break;
      case "split": {
        const predicate = node.data.conditions.map(pyCondition).join(" & ");
        lines.push(`${v} = ${input ?? "pl.DataFrame()"}.filter(${predicate})`);
        lines.push(`${v}_rest = ${input ?? "pl.DataFrame()"}.filter(~(${predicate}))`);
        break;
      }
      case "and":
      case "or":
      case "xor":
      case "not": {
        const deps = voidDependencies(flow, nodeId).map((d) => activeVar(names, d));
        lines.push(`${v}_active = ${pyLogicExpr(node.type, deps)}`);
        break;
      }
      case "limit":
        lines.push(`${v} = ${input ?? "pl.DataFrame()"}.head(${node.data.n})`);
        break;
      case "insert": {
        // Terminal sink: no frame variable. The write block is emitted after
        // this node's `<v>_active` line so it can gate on it; running this
        // script performs the insert (in-app previews/exports never do).
        needsOs = true;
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
        needsOs = true;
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
      case "output":
        lines.push(`${v} = ${input ?? "pl.DataFrame()"}`);
        break;
    }
    if (node.type !== "output" && !isLogicKind(node.type)) {
      const deps = voidDependencies(flow, nodeId).map((d) => activeVar(names, d));
      lines.push(`${v}_active = ${deps.length ? deps.join(" and ") : "True"}`);
    }
    lines.push(...sideEffectBlock);
  }

  const outputNode = flow.nodes.find((n) => n.type === "output");
  const order = topoOrder(flow);
  const resultNodeId = outputNode?.id ?? order[order.length - 1];
  if (resultNodeId) {
    lines.push("", `result = ${names.get(resultNodeId) ?? "pl.DataFrame()"}`, "print(result)");
  } else {
    lines.push("# (empty flow — connect a source node to generate code)");
  }
  if (needsOs) lines.splice(2, 0, "import os");
  if (needsRe) lines.splice(2, 0, "import re");
  return lines.join("\n") + "\n";
}
