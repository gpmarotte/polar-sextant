# Polar Sextant

A web UI for building and running Polars data flows: a Mantine-based
visual flow editor (graph + code export) backed by a Node server running
[`nodejs-polars`](https://github.com/pola-rs/nodejs-polars).

## Status: Phase 6+ — withColumn expressions + flow import/export + compact desktop UI

The UI is desktop-only and compact: a Mantine v10 theme with shrunk
font/spacing tokens and small default component sizes, slim 44px header,
narrower side panels, denser node cards and preview grid, and a 1024px
minimum app width.

- npm-workspaces monorepo: `apps/web`, `apps/api`, `packages/flow`
  (pnpm isn't available in the dev environment; npm workspaces keeps the
  same layout with no extra tooling).
- Web: Vite + React 19 + TypeScript + **Mantine v10 alpha**
  (`10.0.0-alpha.0`, pinned exactly for every `@mantine/*` package —
  alpha upgrades should be deliberate, tested bumps).
- The alpha `@mantine/data-grid` renders a schema-driven preview
  (`apps/web/src/ResultPreview.tsx` is the single isolation point for
  the grid API) from a Polars-shaped sample payload.
- API: Fastify with `GET /health`, file upload/preview endpoints backed
  by `nodejs-polars`, plus a smoke test (`npm run smoke:api`) verifying a
  lazy filter/groupBy/agg/collect pipeline.
- Uploads: `POST /api/files` (multipart field `file`, ≤50 MB) parses
  CSV/JSON/NDJSON/Parquet server-side and returns
  `{ fileId, fileName, format, schema, shape, preview }`; the web UI
  uploads via drag & drop and renders the preview with the DataGrid.
  `GET /api/files/:id` and `GET /api/files/:id/preview?limit=1000` re-read
  the stored file. Uploads are stored under `data/uploads/` (git-ignored;
  override with `POLAR_SEXTANT_DATA_DIR`), indexed in-memory by `fileId`.

- Flow engine: `POST /api/flows/run` executes a serializable flow IR
  (`packages/flow`: source/filter/select/sort/groupBy/join/limit/output,
  zod-validated) as a `LazyFrame` graph — one limited collect at the
  previewed node (`nodeId` in the request previews any intermediate node;
  default is the output). Validation errors are 400 and execution errors
  422, both with the offending `nodeId` when known. Covered by vitest
  (`npm run test`): linear/groupBy/join pipelines, per-node previews,
  rejection cases, and an upload→run integration test.

- Graph UI: React Flow canvas (`@xyflow/react`) with a Mantine palette
  (upload + add-node), custom node cards (config summary, last-run schema
  chips, error highlighting), and a Mantine inspector panel with per-kind
  forms (column pickers fed by upstream schemas). Uploading a file adds a
  wired source node; **Run flow** posts the serialized IR to
  `/api/flows/run` and shows the result in a bottom panel (Preview
  DataGrid / per-node Schema / Errors tabs). The inspector's
  “Preview node” uses the on-demand per-node run.

- Code export: the results panel's **Code** tab (or the header
  “Export code” button) generates runnable **TypeScript
  (`nodejs-polars`, lazy plan with a single `collect()`)** and
  **Python (PyPolars, eager)** scripts live from the graph IR via the
  shared generator in `packages/flow/src/codegen.ts`, with copy/download
  (.ts/.py). Both outputs were executed against a fixture and matched
  the server engine's results.
- Result export: `POST /api/flows/export` runs the flow to a full frame
  and downloads it as CSV/JSON/NDJSON/Parquet (Preview tab → format +
  “Download result”) — not limited to the preview page.
- Persistence: flows save/load via JSON file store under `data/flows/`
  (`POST/GET/PUT/DELETE /api/flows`, header name + Save/Saved flows
  library in the UI, positions preserved, “Unsaved changes” badge).
- Sources vault: the left panel (`Sources vault`) manages both uploaded
  files and Postgres connections (`/api/connections` CRUD + test endpoints;
  records stored server-side under `data/connections/`, passwords never
  sent to the client). A `source` node references either `{fileId}` or
  `{connectionId, query}`; queries execute via `pg` and materialize into
  Polars frames (int8 exact via BigInt; numeric/date kept textual in v1).
  Generated TS uses `pg`, generated Python uses native `read_database_uri`
  (connectorx); both take the DSN from `POLAR_SEXTANT_DATABASE_URL`.
- `withColumn` expressions: derived columns from a closed expression set
  (copy column, literal, binary `+ − × ÷` over column/literal operands,
  cast to Int64/UInt64/Float64/String/Bool/Date) — executed by the engine,
  shown in node summaries/inspector, and rendered by both code generators.
- `insert` sink: a terminal node (`{connectionId, table, columns?}`)
  that appends its input frame to a DB table (schema-qualified name;
  optional source→target column mapping, identity by default). The
  inspector's table lookup (`GET /api/connections/:id/tables`) lists the
  connection's tables when it connects, and the table name saves on
  lookup-pick/field blur. It has
  no table output — wire its `voidOut` into the output node's `voidIn`
  (and the data itself into `output.main`). Writes happen **only on a
  full run**, silently, in one transaction per insert node (chunked
  parameterized INSERTs, quoted identifiers); per-node Preview and
  result download never write. Inserted row counts come back in the
  run response (`inserts`) and show on the node card/inspector.
  Generated TS mirrors the transactional insert; generated Python uses
  `write_database(..., if_table_exists="append")`.
- `executeSql` node: runs an arbitrary SQL command
  (`{connectionId, sql}`) against a vault connection. Void ports only —
  no data in or out; wire `voidOut` into whatever it must precede
  (e.g. an `insert`), and its own void inputs gate it. Same execution
  rules as `insert` (full runs only, never preview/export, topo-ordered
  with inserts, counts in `executes`); generated scripts emit the raw
  command (`pg`/`mssql` query in TS, sqlalchemy `text()` in Python).
- Flow import/export: header buttons download/upload a
  `polar-sextant-flow` JSON file (IR + name + positions + source file
  names, so imports on another session remap source fileIds by name).
  A bare flow JSON object is also accepted on import.
  Drafts save with zod-only validation; graph validation still happens
  on run. On startup the API rebuilds its upload registry from
  `data/uploads/`, so saved flows stay runnable after a restart
  (rebuilt entries show their stored `<uuid>.<ext>` names).

## Develop

```bash
npm install
npm run dev       # API (3001) + web (5173) together — uploads need both
# or separately, in two terminals:
npm run dev:web   # http://localhost:5173
npm run dev:api   # http://localhost:3001/health
npm run typecheck
npm run build:web
npm run smoke:api
```

Uploads fail if only the web server is running (the API on port 3001 does
the Polars parsing); the UI shows an “API server offline” banner in that case.

## Mantine MCP server

The repo ships the official [`@mantine/mcp-server`](https://www.npmjs.com/package/@mantine/mcp-server)
for MCP-capable editors/agents, configured in `opencode.json` (OpenCode,
under `mcp.servers.mantine`) and `.mcp.json` (`mcpServers.mantine`, for
other clients). Both pin the same alpha as the app's `@mantine/*`
packages (`10.0.0-alpha.0`) and point the docs data at
`https://alpha.mantine.dev/mcp` via `MANTINE_MCP_DATA_URL`, so answers
match the installed alpha API — check with `opencode mcp list`.

Tools: `search_docs`, `get_item_doc`, `get_item_props`, `list_items`,
`get_api` (component/hook docs, props, and signatures — including the
`@mantine/data-grid` guides). Bump the pinned version in both config
files together with the other `@mantine/*` packages; once v10 is stable,
drop the `MANTINE_MCP_DATA_URL` env var (defaults to `mantine.dev/mcp`).
