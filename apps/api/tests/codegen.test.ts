import { describe, expect, it } from "vitest";
import type { Flow } from "@polar-sextant/flow";
import { generatePythonCode, generateTypeScriptCode } from "@polar-sextant/flow";

const sources = new Map([
  ["orders-id", { fileName: "orders.csv", format: "csv" as const }],
  ["customers-id", { fileName: "customers.parquet", format: "parquet" as const }],
]);

/** Deliberately unordered nodes: codegen must topologically sort. */
const flow: Flow = {
  version: 1,
  nodes: [
    { id: "out", type: "output", data: {} },
    {
      id: "g",
      type: "groupBy",
      data: {
        keys: ["category"],
        aggregations: [
          { column: "price", fn: "sum", alias: "total" },
          { fn: "count", alias: "n" },
        ],
      },
    },
    { id: "j", type: "join", data: { on: ["customer_id"], how: "right" } },
    {
      id: "f",
      type: "filter",
      data: {
        conditions: [
          { column: "category", op: "eq", value: { kind: "literal", value: "fruit" } },
          { column: "quantity", op: "gt", value: { kind: "literal", value: 1 } },
        ],
      },
    },
    { id: "s1", type: "source", data: { fileId: "orders-id" } },
    { id: "s2", type: "source", data: { fileId: "customers-id" } },
    { id: "lim", type: "limit", data: { n: 5 } },
  ],
  edges: [
    { source: "s1", target: "f" },
    { source: "f", target: "j" },
    { source: "s2", target: "j", targetHandle: "right" },
    { source: "j", target: "g" },
    { source: "g", target: "lim" },
    { source: "lim", target: "out" },
  ],
};

describe("generateTypeScriptCode", () => {
  const ts = generateTypeScriptCode(flow, sources);

  it("emits sources with labels and formats", () => {
    expect(ts).toContain('pl.readCSV("./orders.csv").lazy()');
    expect(ts).toContain('pl.readParquet("./customers.parquet").lazy()');
  });

  it("emits filter/select expressions with .and chaining", () => {
    expect(ts).toContain('pl.col("category").eq(pl.lit("fruit"))');
    expect(ts).toContain(".and(");
    expect(ts).toContain('pl.col("quantity").gt(pl.lit(1))');
  });

  it("emits groupBy aggregations including pl.len() count", () => {
    expect(ts).toContain('.groupBy(["category"])');
    expect(ts).toContain('pl.col("price").sum().alias("total")');
    expect(ts).toContain('pl.len().alias("n")');
  });

  it("swaps frames for right joins like the engine", () => {
    expect(ts).toContain("// right join: frames swapped");
    expect(ts).toContain('s2.join(f, { on: ["customer_id"], how: "left" })');
  });

  it("defines variables in topological order and collects once", () => {
    const srcIdx = ts.indexOf("const s1");
    const filterIdx = ts.indexOf("const f =");
    const joinIdx = ts.indexOf("const j =");
    expect(srcIdx).toBeGreaterThan(-1);
    expect(srcIdx).toBeLessThan(filterIdx);
    expect(filterIdx).toBeLessThan(joinIdx);
    expect(ts).toContain("async function polarSextantFlow() {");
    expect(ts).toContain("const lim = g.limit(5);");
    expect(ts).toContain("const out = lim;");
    expect(ts).toContain("return out;");
    expect(ts).toContain("const result = await (await polarSextantFlow()).collect();");
    expect(ts).toContain("console.log(result.toString());");
  });

  it("falls back to fileId.csv for unknown sources", () => {
    const orphan: Flow = {
      version: 1,
      nodes: [
        { id: "s", type: "source", data: { fileId: "abc-123" } },
        { id: "out", type: "output", data: {} },
      ],
      edges: [{ source: "s", target: "out" }],
    };
    expect(generateTypeScriptCode(orphan)).toContain('pl.readCSV("./abc-123.csv")');
  });

  it("handles an empty flow", () => {
    const empty: Flow = { version: 1, nodes: [], edges: [] };
    const code = generateTypeScriptCode(empty);
    expect(code).toContain('import pl from "nodejs-polars";');
    expect(code).toContain("async function polarSextantFlow() {");
    expect(code).toContain("(empty flow");
    expect(code).not.toContain("console.log(result.toString());");
  });
});

describe("generatePythonCode", () => {
  const py = generatePythonCode(flow, sources);

  it("emits sources with snake_case readers", () => {
    expect(py).toContain('pl.read_csv("./orders.csv")');
    expect(py).toContain('pl.read_parquet("./customers.parquet")');
  });

  it("emits parenthesized & filters", () => {
    expect(py).toContain('(pl.col("category") == "fruit")');
    expect(py).toContain('& (pl.col("quantity") > 1)');
  });

  it("emits native right join and groupBy aggregations", () => {
    expect(py).toContain('how="right"');
    expect(py).toContain('.group_by(["category"])');
    expect(py).toContain('pl.col("price").sum().alias("total")');
    expect(py).toContain('pl.len().alias("n")');
  });

  it("ends with a flow function, result assignment, and print", () => {
    expect(py).toContain("def polar_sextant_flow():");
    expect(py).toContain("g.head(5)");
    expect(py).toContain("    return out");
    expect(py).toContain("result = polar_sextant_flow()");
    expect(py).toContain("print(result)");
  });

  it("handles an empty flow without an entrypoint", () => {
    const empty: Flow = { version: 1, nodes: [], edges: [] };
    const code = generatePythonCode(empty);
    expect(code).toContain("def polar_sextant_flow():");
    expect(code).toContain("(empty flow");
    expect(code).not.toContain("result = polar_sextant_flow()");
  });
});

describe("string filter ops codegen", () => {
  const stringFlow: Flow = {
    version: 1,
    nodes: [
      { id: "s", type: "source", data: { fileId: "orders-id" } },
      {
        id: "f",
        type: "filter",
        data: {
          conditions: [
            { column: "category", op: "contains", value: { kind: "literal", value: "ru" } },
            { column: "category", op: "notContains", value: { kind: "literal", value: "veg" } },
            { column: "name", op: "startsWith", value: { kind: "literal", value: "A" } },
            { column: "name", op: "endsWith", value: { kind: "literal", value: "e" } },
          ],
        },
      },
      { id: "out", type: "output", data: {} },
    ],
    edges: [
      { source: "s", target: "f" },
      { source: "f", target: "out" },
    ],
  };

  it("emits literal string ops in TypeScript", () => {
    const ts = generateTypeScriptCode(stringFlow, sources);
    expect(ts).toContain('.str.contains("ru", true)');
    expect(ts).toContain('.str.contains("veg", true).not()');
    expect(ts).toContain('.str.startsWith("A")');
    expect(ts).toContain('.str.endsWith("e")');
  });

  it("emits literal string ops in Python", () => {
    const py = generatePythonCode(stringFlow, sources);
    expect(py).toContain('.str.contains("ru", literal=True)');
    expect(py).toContain('~pl.col("category").str.contains("veg", literal=True)');
    expect(py).toContain('.str.starts_with("A")');
    expect(py).toContain('.str.ends_with("e")');
  });
});

describe("withColumn codegen", () => {
  const wcFlow: Flow = {
    version: 1,
    nodes: [
      { id: "s", type: "source", data: { fileId: "orders-id" } },
      {
        id: "wc",
        type: "withColumn",
        data: {
          columns: [
            {
              alias: "line_total",
              expr: {
                kind: "binary",
                op: "mul",
                left: { kind: "column", column: "price" },
                right: { kind: "column", column: "quantity" },
              },
            },
            {
              alias: "price_int",
              expr: { kind: "cast", column: "price", dtype: "Int64" },
            },
          ],
        },
      },
      { id: "out", type: "output", data: {} },
    ],
    edges: [
      { source: "s", target: "wc" },
      { source: "wc", target: "out" },
    ],
  };

  it("emits withColumns in TypeScript", () => {
    const ts = generateTypeScriptCode(wcFlow, sources);
    expect(ts).toContain(
      's.withColumns(pl.col("price").mul(pl.col("quantity")).alias("line_total"), pl.col("price").cast(pl.Int64).alias("price_int"))',
    );
  });

  it("emits with_columns in Python", () => {
    const py = generatePythonCode(wcFlow, sources);
    expect(py).toContain(
      's.with_columns((pl.col("price") * pl.col("quantity")).alias("line_total"), pl.col("price").cast(pl.Int64).alias("price_int"))',
    );
  });
});

describe("insert codegen", () => {
  const insertSources = new Map([
    ["orders-id", { fileName: "orders.csv", format: "csv" as const }],
    ["pg1", { fileName: "PG", connectionName: "PG", connectionKind: "postgres" as const }],
    ["ms1", { fileName: "MS", connectionName: "MS", connectionKind: "sqlserver" as const }],
  ]);
  const sinkFlow = (connectionId: string, table: string, mapped = true): Flow => ({
    version: 1,
    nodes: [
      { id: "s", type: "source", data: { fileId: "orders-id" } },
      {
        id: "ins",
        type: "insert",
        data: {
          connectionId,
          table,
          ...(mapped ? { columns: [{ source: "order_id", target: "id" }] } : {}),
        },
      },
      { id: "out", type: "output", data: {} },
    ],
    edges: [
      { source: "s", target: "ins" },
      { source: "s", target: "out" },
      { source: "ins", target: "out", sourceHandle: "voidOut", targetHandle: "voidIn" },
    ],
  });

  it("emits a gated transactional Postgres insert in TypeScript (no frame var)", () => {
    const ts = generateTypeScriptCode(sinkFlow("pg1", "public.orders"), insertSources);
    expect(ts).not.toContain("const ins =");
    expect(ts).toContain("const ins_active = true;");
    expect(ts).toContain('const ins_mapping = [["order_id","id"]];');
    expect(ts).toContain('await pgClient.query("BEGIN");');
    expect(ts).toContain('INSERT INTO \\"public\\".\\"orders\\"');
    expect(ts).toContain("polarSextantNormalizeValue");
    expect(ts).toContain('await pgClient.query("COMMIT");');
  });

  it("emits a transactional SQL Server insert in TypeScript", () => {
    const ts = generateTypeScriptCode(sinkFlow("ms1", "dbo.orders"), insertSources);
    expect(ts).toContain("new sql.Transaction(mssqlPool)");
    expect(ts).toContain("INSERT INTO [dbo].[orders]");
    expect(ts).toContain("polarSextantMssqlType");
    expect(ts).toContain("polarSextantQuoteMssqlIdent");
  });

  it("emits identity mapping when columns are omitted", () => {
    const ts = generateTypeScriptCode(sinkFlow("pg1", "orders", false), insertSources);
    expect(ts).toContain("const ins_mapping = null;");
  });

  it("emits write_database append in Python with mapping select", () => {
    const py = generatePythonCode(sinkFlow("pg1", "public.orders"), insertSources);
    expect(py).toContain('ins_df = s.select([pl.col("order_id").alias("id")])');
    expect(py).toContain("if ins_active and not ins_df.is_empty():");
    expect(py).toContain('table_name="public.orders"');
    expect(py).toContain('if_table_exists="append"');
    expect(py).toContain('os.environ["POLAR_SEXTANT_DATABASE_URL"]');
  });
});

describe("executeSql codegen", () => {
  const execSources = new Map([
    ["orders-id", { fileName: "orders.csv", format: "csv" as const }],
    ["pg1", { fileName: "PG", connectionName: "PG", connectionKind: "postgres" as const }],
    ["ms1", { fileName: "MS", connectionName: "MS", connectionKind: "sqlserver" as const }],
  ]);
  const execFlow = (connectionId: string): Flow => ({
    version: 1,
    nodes: [
      { id: "s", type: "source", data: { fileId: "orders-id" } },
      {
        id: "exec",
        type: "executeSql",
        data: { connectionId, sql: "UPDATE orders SET category = 'x' WHERE order_id = 1" },
      },
      { id: "out", type: "output", data: {} },
    ],
    edges: [
      { source: "s", target: "out" },
      { source: "exec", target: "out", sourceHandle: "voidOut", targetHandle: "voidIn" },
    ],
  });

  it("emits a gated Postgres command in TypeScript (no frame var)", () => {
    const ts = generateTypeScriptCode(execFlow("pg1"), execSources);
    expect(ts).not.toContain("const exec =");
    expect(ts).toContain("const exec_active = true;");
    expect(ts).toContain(
      `await pgClient.query("UPDATE orders SET category = 'x' WHERE order_id = 1");`,
    );
  });

  it("emits a gated SQL Server command in TypeScript", () => {
    const ts = generateTypeScriptCode(execFlow("ms1"), execSources);
    expect(ts).toContain(
      `await mssqlPool.request().query("UPDATE orders SET category = 'x' WHERE order_id = 1");`,
    );
  });

  it("emits a gated sqlalchemy command in Python", () => {
    const py = generatePythonCode(execFlow("pg1"), execSources);
    expect(py).toContain("if exec_active:");
    expect(py).toContain("from sqlalchemy import create_engine, text");
    expect(py).toContain(
      `exec_conn.execute(text("UPDATE orders SET category = 'x' WHERE order_id = 1"))`,
    );
  });
});

describe("differently named join keys codegen", () => {
  const flowWith = (how: "left" | "right"): Flow => ({
    version: 1,
    nodes: [
      { id: "s1", type: "source", data: { fileId: "orders-id" } },
      { id: "s2", type: "source", data: { fileId: "customers-id" } },
      {
        id: "j",
        type: "join",
        data: { on: [], leftOn: ["customer_id"], rightOn: ["cid"], how },
      },
      { id: "out", type: "output", data: {} },
    ],
    edges: [
      { source: "s1", target: "j" },
      { source: "s2", target: "j", targetHandle: "right" },
      { source: "j", target: "out" },
    ],
  });

  it("emits leftOn/rightOn for a left join in TypeScript", () => {
    const ts = generateTypeScriptCode(flowWith("left"), sources);
    expect(ts).toContain(
      'const j = s1.join(s2, { leftOn: ["customer_id"], rightOn: ["cid"], how: "left", coalesce: false });',
    );
  });

  it("swaps frames and key pairs for a right join in TypeScript", () => {
    const ts = generateTypeScriptCode(flowWith("right"), sources);
    expect(ts).toContain("// right join: frames swapped");
    expect(ts).toContain(
      'const j = s2.join(s1, { leftOn: ["cid"], rightOn: ["customer_id"], how: "left", coalesce: false });',
    );
  });

  it("emits native left_on/right_on joins in Python", () => {
    const leftPy = generatePythonCode(flowWith("left"), sources);
    expect(leftPy).toContain(
      'left_on=["customer_id"], right_on=["cid"], coalesce=False, how="left"',
    );
    const rightPy = generatePythonCode(flowWith("right"), sources);
    expect(rightPy).toContain(
      'left_on=["customer_id"], right_on=["cid"], coalesce=False, how="right"',
    );
  });

  it("renames and merges same-name keys mixed into a different-key join", () => {
    const flow: Flow = {
      version: 1,
      nodes: [
        { id: "s1", type: "source", data: { fileId: "orders-id" } },
        { id: "s2", type: "source", data: { fileId: "customers-id" } },
        {
          id: "j",
          type: "join",
          data: { on: ["id"], leftOn: ["customer_id"], rightOn: ["cid"], how: "full" },
        },
        { id: "out", type: "output", data: {} },
      ],
      edges: [
        { source: "s1", target: "j" },
        { source: "s2", target: "j", targetHandle: "right" },
        { source: "j", target: "out" },
      ],
    };
    const ts = generateTypeScriptCode(flow, sources);
    expect(ts).toContain(
      'const j_join_right = s2.rename({"id":"__polar_sextant_join_key_j_0"});',
    );
    expect(ts).toContain(
      'const j_joined = s1.join(j_join_right, { leftOn: ["id", "customer_id"], rightOn: ["__polar_sextant_join_key_j_0", "cid"], how: "full", coalesce: false });',
    );
    expect(ts).toContain(".withColumns(");
    expect(ts).toContain('.drop("__polar_sextant_join_key_j_0")');

    const py = generatePythonCode(flow, sources);
    expect(py).toContain(
      'j_join_right = s2.rename({"id":"__polar_sextant_join_key_j_0"})',
    );
    expect(py).toContain(
      'j_joined = s1.join(j_join_right, left_on=["id", "customer_id"], right_on=["__polar_sextant_join_key_j_0", "cid"], coalesce=False, how="full")',
    );
    expect(py).toContain("pl.coalesce(");
    expect(py).toContain('.drop("__polar_sextant_join_key_j_0")');
  });
});

describe("dbTable source codegen", () => {
  const tableSources = new Map([
    ["pg1", { fileName: "PG", connectionName: "PG", connectionKind: "postgres" as const }],
    ["ms1", { fileName: "MS", connectionName: "MS", connectionKind: "sqlserver" as const }],
  ]);
  const tableFlow = (connectionId: string, objectType: "table" | "view" = "table"): Flow => ({
    version: 1,
    nodes: [
      {
        id: "tbl",
        type: "dbTable",
        data: { connectionId, schema: "sales", name: "monthly_orders", objectType },
      },
      { id: "out", type: "output", data: {} },
    ],
    edges: [{ source: "tbl", target: "out" }],
  });

  it("emits a Postgres SELECT * in TypeScript", () => {
    const ts = generateTypeScriptCode(tableFlow("pg1", "view"), tableSources);
    expect(ts).toContain('// postgres connection "PG" (POLAR_SEXTANT_DATABASE_URL)');
    expect(ts).toContain(
      'const tbl = pl.readRecords((await pgClient.query("SELECT * FROM \\"sales\\".\\"monthly_orders\\"")).rows).lazy();',
    );
  });

  it("emits a bracket-quoted SQL Server SELECT * in TypeScript", () => {
    const ts = generateTypeScriptCode(tableFlow("ms1"), tableSources);
    expect(ts).toContain('// sqlserver connection "MS" (POLAR_SEXTANT_MSSQL_* env vars)');
    expect(ts).toContain(
      'const tbl = pl.readRecords((await mssqlPool.request().query("SELECT * FROM [sales].[monthly_orders]")).recordset).lazy();',
    );
  });

  it("emits connectorx read_database_uri in Python", () => {
    const py = generatePythonCode(tableFlow("pg1"), tableSources);
    expect(py).toContain("import os");
    expect(py).toContain(
      'tbl = pl.read_database_uri(query="SELECT * FROM \\"sales\\".\\"monthly_orders\\"", uri=os.environ["POLAR_SEXTANT_DATABASE_URL"], engine="connectorx")',
    );
    const pyMs = generatePythonCode(tableFlow("ms1"), tableSources);
    expect(pyMs).toContain('query="SELECT * FROM [sales].[monthly_orders]"');
  });
});
