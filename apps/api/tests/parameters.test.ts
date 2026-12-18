import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Flow, FlowNode } from "@polar-sextant/flow";
import {
  FilterConditionSchema,
  FlowParameterSchema,
  extractSqlParameterRefs,
  flowParameterMap,
  renderSqlTemplate,
} from "@polar-sextant/flow";
import { generatePythonCode, generateTypeScriptCode } from "@polar-sextant/flow";
import { runFlow } from "../src/flow/engine.js";
import type { FlowSources } from "../src/flow/engine.js";
import { FlowError } from "../src/flow/errors.js";
import { validateFlow } from "../src/flow/validate.js";

const ORDERS_CSV = `order_id,customer_id,category,price,quantity
1,10,fruit,1.5,2
2,11,veg,2.0,1
3,10,fruit,3.0,5
4,12,dairy,4.0,1
`;

let dir: string;
let sources: FlowSources;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "polar-sextant-params-test-"));
  const ordersPath = join(dir, "orders.csv");
  await writeFile(ordersPath, ORDERS_CSV);
  const files = new Map([["orders", { path: ordersPath, format: "csv" as const }]]);
  sources = {
    resolveFile: (fileId) => {
      const found = files.get(fileId);
      if (!found) throw new FlowError(400, `Unknown source file "${fileId}".`);
      return found;
    },
    fetchRows: async () => {
      throw new Error("Database is not available in this test harness.");
    },
    insertRows: async () => {
      throw new Error("Database is not available in this test harness.");
    },
    executeSql: async () => {
      throw new Error("Database is not available in this test harness.");
    },
    fileExists: (fileId) => files.has(fileId),
    connectionExists: () => false,
  };
});

afterAll(async () => {
  const { rm } = await import("node:fs/promises");
  await rm(dir, { recursive: true, force: true });
});

const src = (id: string, fileId: string): FlowNode => ({
  id,
  type: "source",
  data: { fileId },
});
const out = (id = "out"): FlowNode => ({ id, type: "output", data: {} });
const edgesOf = (...pairs: Array<[string, string]>): Flow["edges"] =>
  pairs.map(([source, target]) => ({ source, target }));

const PARAMS: Flow["parameters"] = [
  { name: "targetCategory", type: "string", defaultValue: "fruit" },
  { name: "minPrice", type: "number", defaultValue: 2 },
  { name: "allowedCategories", type: "string[]", defaultValue: ["fruit", "dairy"] },
  { name: "categoryFragment", type: "string", defaultValue: "ru" },
];

describe("parameter schemas", () => {
  it("normalizes legacy bare filter values to literal refs", () => {
    const parsed = FilterConditionSchema.parse({
      column: "category",
      op: "eq",
      value: "fruit",
    });
    expect(parsed.value).toEqual({ kind: "literal", value: "fruit" });

    const parsedIn = FilterConditionSchema.parse({
      column: "category",
      op: "in",
      value: ["fruit", "veg"],
    });
    expect(parsedIn.value).toEqual({ kind: "literal", value: ["fruit", "veg"] });
  });

  it("accepts canonical param refs and rejects them on null ops", () => {
    expect(
      FilterConditionSchema.safeParse({
        column: "price",
        op: "gt",
        value: { kind: "param", name: "minPrice" },
      }).success,
    ).toBe(true);
    expect(
      FilterConditionSchema.safeParse({
        column: "price",
        op: "isNull",
        value: { kind: "param", name: "minPrice" },
      }).success,
    ).toBe(false);
  });

  it("requires a param default matching its declared type", () => {
    expect(
      FlowParameterSchema.safeParse({
        name: "minPrice",
        type: "number",
        defaultValue: 2,
      }).success,
    ).toBe(true);
    expect(
      FlowParameterSchema.safeParse({
        name: "minPrice",
        type: "number",
        defaultValue: 2,
        input: true,
      }).success,
    ).toBe(true);
    expect(
      FlowParameterSchema.safeParse({
        name: "minPrice",
        type: "number",
        defaultValue: "two",
      }).success,
    ).toBe(false);
    expect(
      FlowParameterSchema.safeParse({
        name: "bad name!",
        type: "string",
        defaultValue: "x",
      }).success,
    ).toBe(false);
  });
});

describe("runFlow with parameters", () => {
  it("resolves string/number/list/string-op params in filters", async () => {
    const flow: Flow = {
      version: 1,
      parameters: PARAMS,
      nodes: [
        src("s", "orders"),
        {
          id: "f",
          type: "filter",
          data: {
            conditions: [
              { column: "category", op: "contains", value: { kind: "param", name: "categoryFragment" } },
              { column: "price", op: "gt", value: { kind: "param", name: "minPrice" } },
            ],
          },
        },
        out(),
      ],
      edges: edgesOf(["s", "f"], ["f", "out"]),
    };

    const result = await runFlow(flow, sources);
    expect(result.preview.rows.map((r) => r["order_id"])).toEqual([3]);
  });

  it("resolves a list parameter for `in`", async () => {
    const flow: Flow = {
      version: 1,
      parameters: PARAMS,
      nodes: [
        src("s", "orders"),
        {
          id: "f",
          type: "filter",
          data: {
            conditions: [
              { column: "category", op: "in", value: { kind: "param", name: "allowedCategories" } },
            ],
          },
        },
        out(),
      ],
      edges: edgesOf(["s", "f"], ["f", "out"]),
    };

    const result = await runFlow(flow, sources);
    expect(result.preview.rows.map((r) => r["order_id"])).toEqual([1, 3, 4]);
  });

  it("resolves parameters in split conditions", async () => {
    const flow: Flow = {
      version: 1,
      parameters: PARAMS,
      nodes: [
        src("s", "orders"),
        {
          id: "sp",
          type: "split",
          data: {
            conditions: [
              { column: "category", op: "eq", value: { kind: "param", name: "targetCategory" } },
            ],
          },
        },
        out(),
      ],
      edges: [
        { source: "s", target: "sp" },
        { source: "sp", target: "out", sourceHandle: "rest" },
      ],
    };

    const result = await runFlow(flow, sources);
    expect(result.preview.rows.map((r) => r["order_id"])).toEqual([2, 4]);
  });

  it("applies run input overrides for scalar and list inputs", async () => {
    const flow: Flow = {
      version: 1,
      parameters: [
        { name: "minPrice", type: "number", defaultValue: 2, input: true },
        { name: "allowedCategories", type: "string[]", defaultValue: ["fruit"], input: true },
      ],
      nodes: [
        src("s", "orders"),
        {
          id: "f",
          type: "filter",
          data: {
            conditions: [
              { column: "category", op: "in", value: { kind: "param", name: "allowedCategories" } },
              { column: "price", op: "gt", value: { kind: "param", name: "minPrice" } },
            ],
          },
        },
        out(),
      ],
      edges: edgesOf(["s", "f"], ["f", "out"]),
    };

    const defaults = await runFlow(flow, sources);
    expect(defaults.preview.rows.map((r) => r["order_id"])).toEqual([3]);

    const overridden = await runFlow(flow, sources, {
      parameters: { minPrice: 1.5, allowedCategories: ["fruit", "veg"] },
    });
    expect(overridden.preview.rows.map((r) => r["order_id"])).toEqual([2, 3]);
  });

  it("still runs legacy bare-literal flows constructed programmatically", async () => {
    const flow = {
      version: 1,
      nodes: [
        src("s", "orders"),
        {
          id: "f",
          type: "filter",
          data: { conditions: [{ column: "category", op: "eq", value: "fruit" }] },
        },
        out(),
      ],
      edges: edgesOf(["s", "f"], ["f", "out"]),
    } as unknown as Flow;

    const result = await runFlow(flow, sources);
    expect(result.preview.rows.map((r) => r["order_id"])).toEqual([1, 3]);
  });
});

describe("parameter validation", () => {
  const flowWith = (conditions: unknown, parameters?: Flow["parameters"]): Flow => ({
    version: 1,
    ...(parameters ? { parameters } : {}),
    nodes: [
      src("s", "orders"),
      { id: "f", type: "filter", data: { conditions } },
      out(),
    ] as Flow["nodes"],
    edges: edgesOf(["s", "f"], ["f", "out"]),
  });

  it("rejects unknown parameter references with the node id", () => {
    const flow = flowWith(
      [{ column: "price", op: "gt", value: { kind: "param", name: "nope" } }],
      PARAMS,
    );
    expect(() => validateFlow(flow, sources)).toThrowError(
      expect.objectContaining({ status: 400, nodeId: "f" }),
    );
    expect(() => validateFlow(flow, sources)).toThrow(/unknown parameter "\$nope"/);
  });

  it("rejects a scalar parameter on `in` and a list parameter on `eq`", () => {
    const scalarOnIn = flowWith(
      [{ column: "category", op: "in", value: { kind: "param", name: "targetCategory" } }],
      PARAMS,
    );
    expect(() => validateFlow(scalarOnIn, sources)).toThrowError(/requires a list parameter/);

    const listOnEq = flowWith(
      [{ column: "category", op: "eq", value: { kind: "param", name: "allowedCategories" } }],
      PARAMS,
    );
    expect(() => validateFlow(listOnEq, sources)).toThrowError(/requires a scalar parameter/);
  });

  it("rejects a non-string parameter on string ops", () => {
    const flow = flowWith(
      [{ column: "category", op: "contains", value: { kind: "param", name: "minPrice" } }],
      PARAMS,
    );
    expect(() => validateFlow(flow, sources)).toThrowError(/requires a string parameter/);
  });

  it("rejects duplicate parameter names", () => {
    const flow = flowWith(
      [{ column: "category", op: "eq", value: { kind: "param", name: "targetCategory" } }],
      [
        { name: "targetCategory", type: "string", defaultValue: "fruit" },
        { name: "targetCategory", type: "string", defaultValue: "veg" },
      ],
    );
    expect(() => validateFlow(flow, sources)).toThrowError(/Duplicate parameter/);
  });

  it("validates run input overrides against declarations and types", () => {
    const inputFlow: Flow = {
      version: 1,
      parameters: [
        { name: "minPrice", type: "number", defaultValue: 2, input: true },
        { name: "internalFlag", type: "boolean", defaultValue: true },
      ],
      nodes: [
        src("s", "orders"),
        {
          id: "f",
          type: "filter",
          data: {
            conditions: [
              { column: "price", op: "gt", value: { kind: "param", name: "minPrice" } },
            ],
          },
        },
        out(),
      ],
      edges: edgesOf(["s", "f"], ["f", "out"]),
    };
    expect(() => validateFlow(inputFlow, sources, { missing: 1 })).toThrowError(
      /does not match any declared parameter/,
    );
    expect(() => validateFlow(inputFlow, sources, { internalFlag: false })).toThrowError(
      /not declared as a run input/,
    );
    expect(() => validateFlow(inputFlow, sources, { minPrice: "two" as never })).toThrowError(
      /does not match parameter type "number"/,
    );
    const validated = validateFlow(inputFlow, sources, { minPrice: 2.5 });
    expect(validated.parameters.get("minPrice")?.defaultValue).toBe(2.5);
  });
});

describe("parameter codegen", () => {
  const paramFlow: Flow = {
    version: 1,
    parameters: PARAMS,
    nodes: [
      { id: "s", type: "source", data: { fileId: "orders-id" } },
      {
        id: "f",
        type: "filter",
        data: {
          conditions: [
            { column: "price", op: "gt", value: { kind: "param", name: "minPrice" } },
            { column: "category", op: "contains", value: { kind: "param", name: "categoryFragment" } },
            { column: "category", op: "in", value: { kind: "param", name: "allowedCategories" } },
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

  it("emits a PARAMS header and lookups in TypeScript", () => {
    const ts = generateTypeScriptCode(paramFlow);
    expect(ts).toContain("const PARAMS = {");
    expect(ts).toContain('"minPrice": 2');
    expect(ts).toContain('"allowedCategories": ["fruit", "dairy"]');
    expect(ts).toContain("async function polarSextantFlow(PARAMS: Record<string, any>) {");
    expect(ts).toContain("pl.lit(PARAMS.minPrice)");
    expect(ts).toContain("String(PARAMS.categoryFragment)");
    expect(ts).toContain("pl.col(\"category\").isIn(PARAMS.allowedCategories)");
    expect(ts).toContain("const result = await (await polarSextantFlow(PARAMS)).collect();");
  });

  it("emits a PARAMS header and lookups in Python", () => {
    const py = generatePythonCode(paramFlow);
    expect(py).toContain("PARAMS = {");
    expect(py).toContain('"minPrice": 2');
    expect(py).toContain("def polar_sextant_flow(PARAMS):");
    expect(py).toContain('(pl.col("price") > PARAMS["minPrice"])');
    expect(py).toContain('PARAMS["categoryFragment"]');
    expect(py).toContain('pl.col("category").is_in(PARAMS["allowedCategories"])');
    expect(py).toContain("result = polar_sextant_flow(PARAMS)");
  });

  it("bakes supplied run input values into the PARAMS header", () => {
    const values = { minPrice: 9, categoryFragment: "be" };
    const ts = generateTypeScriptCode(paramFlow, undefined, values);
    expect(ts).toContain('"minPrice": 9');
    expect(ts).toContain('"categoryFragment": "be"');
    expect(ts).not.toContain('"minPrice": 2');

    const py = generatePythonCode(paramFlow, undefined, values);
    expect(py).toContain('"minPrice": 9');
    expect(py).toContain('"categoryFragment": "be"');
    expect(py).not.toContain('"minPrice": 2');
  });

  it("exposes declared input parameters even when not referenced", () => {
    const flow: Flow = {
      version: 1,
      parameters: [{ name: "limitTotal", type: "number", defaultValue: 5, input: true }],
      nodes: [src("s", "orders"), out()],
      edges: edgesOf(["s", "out"]),
    };
    const ts = generateTypeScriptCode(flow);
    expect(ts).toContain("const PARAMS = {");
    expect(ts).toContain('"limitTotal": 5');
    const py = generatePythonCode(flow);
    expect(py).toContain("PARAMS = {");
    expect(py).toContain('"limitTotal": 5');
  });

  it("omits the header when no condition references a parameter", () => {
    const plain: Flow = {
      version: 1,
      parameters: PARAMS,
      nodes: paramFlow.nodes.map((n) =>
        n.type === "filter"
          ? {
              ...n,
              data: {
                conditions: [
                  { column: "price", op: "gt" as const, value: { kind: "literal" as const, value: 2 } },
                ],
              },
            }
          : n,
      ),
      edges: paramFlow.edges,
    };
    expect(generateTypeScriptCode(plain)).not.toContain("PARAMS");
    expect(generatePythonCode(plain)).not.toContain("PARAMS");
  });
});

describe("SQL template rendering", () => {
  const sqlParams = flowParameterMap({
    parameters: [
      ...PARAMS!,
      { name: "flag", type: "boolean", defaultValue: true },
      { name: "owner", type: "string", defaultValue: "O'Brien" },
      { name: "emptyList", type: "string[]", defaultValue: [] },
      { name: "scores", type: "number[]", defaultValue: [1, 2.5] },
    ],
  });

  it("extracts unique refs in order and ignores non-placeholders", () => {
    expect(
      extractSqlParameterRefs(
        "SELECT {{minPrice}}, {{ minPrice }}, {{targetCategory}} FROM t WHERE x = '{{{\"a\":1}}}'",
      ),
    ).toEqual(["minPrice", "targetCategory"]);
  });

  it("renders strings (quote-doubled), numbers, lists, and whitespace refs", () => {
    expect(
      renderSqlTemplate(
        "SELECT * FROM orders WHERE owner = {{owner}} AND price > {{ minPrice }} AND category IN {{allowedCategories}} AND score IN {{scores}}",
        sqlParams,
        "postgres",
      ),
    ).toBe(
      "SELECT * FROM orders WHERE owner = 'O''Brien' AND price > 2 AND category IN ('fruit', 'dairy') AND score IN (1, 2.5)",
    );
  });

  it("renders booleans per dialect and empty lists as (NULL)", () => {
    expect(renderSqlTemplate("active = {{flag}}", sqlParams, "postgres")).toBe(
      "active = TRUE",
    );
    expect(renderSqlTemplate("active = {{flag}}", sqlParams, "sqlserver")).toBe("active = 1");
    expect(renderSqlTemplate("IN {{emptyList}}", sqlParams, "postgres")).toBe("IN (NULL)");
  });

  it("leaves SQL without well-formed placeholders untouched", () => {
    const sql = `SELECT '{"a": {"b": 1}}' AS j, price::float FROM t WHERE x = $1`;
    expect(renderSqlTemplate(sql, sqlParams, "postgres")).toBe(sql);
  });

  it("throws on unknown parameter references", () => {
    expect(() => renderSqlTemplate("x = {{nope}}", sqlParams, "postgres")).toThrow(
      /Unknown parameter/,
    );
  });
});

describe("SQL templates in dbQuery/executeSql nodes", () => {
  const sqlQuery =
    "SELECT order_id FROM orders WHERE price > {{minPrice}} AND active = {{flag}} AND category IN {{allowedCategories}}";
  const sqlParamsList: Flow["parameters"] = [
    ...PARAMS!,
    { name: "flag", type: "boolean", defaultValue: true },
  ];

  it("validates unknown SQL refs as 400 with the node id (both kinds)", () => {
    const okSources = { ...sources, connectionExists: () => true };
    const dbFlow: Flow = {
      version: 1,
      nodes: [
        { id: "db", type: "dbQuery", data: { connectionId: "pg1", query: "SELECT {{nope}}" } },
        out(),
      ],
      edges: [{ source: "db", target: "out" }],
    };
    expect(() => validateFlow(dbFlow, okSources)).toThrowError(
      expect.objectContaining({ status: 400, nodeId: "db" }),
    );

    const execFlow: Flow = {
      version: 1,
      nodes: [
        src("s", "orders"),
        {
          id: "exec",
          type: "executeSql",
          data: { connectionId: "pg1", sql: "DELETE FROM t WHERE x = {{nope}}" },
        },
        out(),
      ],
      edges: [
        { source: "s", target: "out" },
        { source: "exec", target: "out", sourceHandle: "voidOut", targetHandle: "voidIn" },
      ],
    };
    expect(() => validateFlow(execFlow, okSources)).toThrowError(
      expect.objectContaining({ status: 400, nodeId: "exec" }),
    );
  });

  it("resolves dbQuery templates (dialect-aware) before fetching", async () => {
    let captured = "";
    const capturing: FlowSources = {
      ...sources,
      connectionExists: () => true,
      connectionKind: () => "sqlserver",
      fetchRows: async (_connectionId, query) => {
        captured = query;
        return {
          rows: [{ order_id: 1 }],
          fields: [{ name: "order_id", dtype: "int64" as const }],
        };
      },
    };
    const flow: Flow = {
      version: 1,
      parameters: sqlParamsList,
      nodes: [
        { id: "db", type: "dbQuery", data: { connectionId: "ms1", query: sqlQuery } },
        out(),
      ],
      edges: [{ source: "db", target: "out" }],
    };
    await runFlow(flow, capturing);
    expect(captured).toBe(
      "SELECT order_id FROM orders WHERE price > 2 AND active = 1 AND category IN ('fruit', 'dairy')",
    );
  });

  it("resolves executeSql templates on full runs only (never on preview)", async () => {
    const executed: string[] = [];
    const capturing: FlowSources = {
      ...sources,
      connectionExists: () => true,
      executeSql: async (_connectionId, sql) => {
        executed.push(sql);
        return { rowsAffected: 1 };
      },
    };
    const flow: Flow = {
      version: 1,
      parameters: sqlParamsList,
      nodes: [
        src("s", "orders"),
        {
          id: "exec",
          type: "executeSql",
          data: { connectionId: "pg1", sql: "DELETE FROM t WHERE price > {{minPrice}}" },
        },
        out(),
      ],
      edges: [
        { source: "s", target: "out" },
        { source: "exec", target: "out", sourceHandle: "voidOut", targetHandle: "voidIn" },
      ],
    };

    const preview = await runFlow(flow, capturing, { nodeId: "exec" });
    expect(preview.previewedNodeId).toBe("exec");
    expect(executed).toEqual([]);

    await runFlow(flow, capturing);
    expect(executed).toEqual(["DELETE FROM t WHERE price > 2"]);
  });

  it("codegen renders SQL templates through a runtime helper (TS + Python)", () => {
    const flow: Flow = {
      version: 1,
      parameters: sqlParamsList,
      nodes: [
        { id: "db", type: "dbQuery", data: { connectionId: "pg1", query: sqlQuery } },
        {
          id: "exec",
          type: "executeSql",
          data: { connectionId: "pg1", sql: "DELETE FROM t WHERE price > {{minPrice}}" },
        },
        out(),
      ],
      edges: [
        { source: "db", target: "out" },
        { source: "exec", target: "out", sourceHandle: "voidOut", targetHandle: "voidIn" },
      ],
    };

    const ts = generateTypeScriptCode(flow);
    expect(ts).toContain("function polarSextantRenderSql(");
    expect(ts).toContain('polarSextantRenderSql("SELECT order_id FROM orders WHERE price > {{minPrice}}');
    expect(ts).toContain('polarSextantRenderSql("DELETE FROM t WHERE price > {{minPrice}}", PARAMS, "postgres")');
    expect(ts).toContain('"minPrice": 2');

    const py = generatePythonCode(flow);
    expect(py).toContain("def _render_sql(");
    expect(py).toContain("import re");
    expect(py).toContain('_render_sql("SELECT order_id FROM orders WHERE price > {{minPrice}}');
    expect(py).toContain('_render_sql("DELETE FROM t WHERE price > {{minPrice}}", PARAMS, "postgres")');
  });

  it("codegen leaves untemplated SQL untouched (no helper emitted)", () => {
    const flow: Flow = {
      version: 1,
      parameters: sqlParamsList,
      nodes: [
        { id: "db", type: "dbQuery", data: { connectionId: "pg1", query: "SELECT 1" } },
        out(),
      ],
      edges: [{ source: "db", target: "out" }],
    };
    const ts = generateTypeScriptCode(flow);
    expect(ts).toContain('pgClient.query("SELECT 1")');
    expect(ts).not.toContain("polarSextantRenderSql");
    const py = generatePythonCode(flow);
    expect(py).toContain('query="SELECT 1"');
    expect(py).not.toContain("_render_sql");
  });
});
