# Polar Sextant

![Polar Sextant workspace](docs/screenshots/workspace.png)

A web UI for building and running Polars data flows: a Mantine-based
visual flow editor (graph + code export) backed by a Node server running
[`nodejs-polars`](https://github.com/pola-rs/nodejs-polars).

## Overview

The UI is desktop-only and compact: a Mantine v10 theme with shrunk
font/spacing tokens and small default component sizes, slim 44px header,
narrower side panels, denser node cards and preview grid, and a 1024px
minimum app width.

Flows are built on a React Flow canvas from source nodes through
transforms to sinks, then executed server-side as Polars lazy plans.
New flows start empty; an output node is optional.

## Features

- **Visual editor**: `@xyflow/react` canvas with a Mantine palette
  (grouped by Input & output / Transform / Combine / Logic & control),
  custom node cards (config summary, last-run schema chips, error
  highlighting, inserted/executed badges), and an inspector panel with
  per-kind forms fed by upstream schemas. Nodes connect through typed
  ports (`packages/flow` `PORTS`): `table`/`series`/`scalar` data ports
  plus `void` dependency ports carrying boolean signals — logic nodes
  (`and`/`or`/`xor`/`not`) fold those signals to gate downstream work.
- **Node kinds**: `source` (uploaded file), `dbQuery` (SQL select),
  `filter` (filter rows by values), `columnFilter` (keep/drop columns by
  name rules, with string parameters), `select`, `withColumn`, `sort`,
  `groupBy`, `join`, `union`, `split`, `and`/`or`/`xor`/`not`, `limit`,
  `insert`, `executeSql`, and optional `output`. `withColumn` expressions are a closed set (copy
  column, literal, binary `+ − × ÷`, cast) — no arbitrary code in
  transforms.
- **Sources vault**: drag & drop uploads (CSV/JSON/NDJSON/Parquet,
  parsed server-side; preview via the alpha `@mantine/data-grid` in
  `apps/web/src/ResultPreview.tsx`, the single isolation point for that
  API) plus database connections — Postgres and SQL Server
  (`/api/connections` CRUD + test + table/column lookup endpoints).
  Passwords stay server-side (stored under `data/connections/`, never
  sent to the client); queries materialize into Polars frames with
  driver-neutral dtypes (int8 exact via BigInt; numeric/date kept
  textual, castable downstream).
- **Runs & previews**: `POST /api/flows/run` validates the flow IR
  (zod + graph checks; 400) and executes it (422), both with the
  offending `nodeId` so the UI can highlight it. Per-node **Preview**
  builds only that node's ancestors; a full run (and result download)
  previews through the first output node when present, otherwise the
  last data node. Inactive void branches contribute no rows on full
  runs but still preview their would-be frames per-node.
- **Database writes**: `insert` (append a frame to a table, with
  optional source→target column mapping; the inspector's table field is
  an Autocomplete over the connection's tables, and target fields
  suggest the table's columns) and `executeSql` (arbitrary SQL command,
  void ports only) are terminal side-effect sinks. They execute **only
  on full runs**, in topological order (one transaction per insert;
  chunked parameterized INSERTs with quoted identifiers), never on
  preview or download; counts surface in the run response (`inserts` /
  `executes`) on the node card and inspector.
- **Code export**: the results panel's **Code** tab (or header
  "Export code") generates runnable **TypeScript (`nodejs-polars`)** and
  **Python (PyPolars)** scripts live from the graph IR via
  `packages/flow/src/codegen.ts`, with copy/download (.ts/.py).
  Database access in generated code uses `pg`/`mssql` in TypeScript and
  `read_database_uri` (connectorx) / `write_database` / sqlalchemy in
  Python, taking credentials from environment variables
  (`POLAR_SEXTANT_DATABASE_URL`, `POLAR_SEXTANT_MSSQL_*`). Generated
  scripts perform the same writes when run.
- **Result download**: `POST /api/flows/export` materializes the full
  frame and downloads it as CSV/JSON/NDJSON/Parquet (Preview tab →
  format + "Download result") — not limited to the preview page.
- **Persistence & sharing**: flows save/load via a JSON file store
  (`data/flows/`, header name + Save/Saved flows library, positions
  preserved, "Unsaved changes" badge; drafts need only zod validity).
  Flow import/export downloads/uploads a `polar-sextant-flow` JSON file
  (IR + name + positions + source file/connection names, so imports on
  another session remap fileIds and connection ids by name).

## Architecture

- npm-workspaces monorepo (Node ≥20): `apps/web` (Vite + React 19 +
  TypeScript + **Mantine v10 alpha**, `10.0.0-alpha.0` for every
  `@mantine/*` package — upgrades are deliberate, tested bumps),
  `apps/api` (Fastify + `nodejs-polars`: upload parsing, flow
  validation/execution, connection vault), and `packages/flow` (shared
  IR/zod schemas and both code generators, consumed as TypeScript
  source — no build step).
- Runtime state is git-ignored `data/` (`uploads/<uuid>.<ext>`,
  `flows/<id>.json`, `connections/<id>.json`), indexed in-memory and
  rebuilt from disk at API startup. Environment: `PORT`/`HOST`/
  `MAX_UPLOAD_MB` (API, upload limit defaults to 50 MB) and
  `POLAR_SEXTANT_DATA_DIR` (data root override).

## Develop

```bash
npm install
npm run dev       # API (3001) + web (5173) together — uploads need both
# or separately, in two terminals:
npm run dev:web   # http://localhost:5173
npm run dev:api   # http://localhost:3001/health
npm run typecheck
npm run test      # vitest, apps/api only
npm run build:web
npm run smoke:api
```

Uploads fail if only the web server is running (the API on port 3001 does
the Polars parsing); the UI shows an “API server offline” banner in that case.

## Build

# 1. Build the optimized bundle (tsc + vite build -> apps/web/dist)
npm run build:web

# 2. Serve it locally (production preview)
npm run preview --workspace=@polar-sextant/web