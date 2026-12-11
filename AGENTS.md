# Polar Sextant — agent notes

Web UI for Polars flows: Mantine + React Flow editor (`apps/web`) → Fastify API + `nodejs-polars` (`apps/api`); shared flow IR/zod/codegen in `packages/flow` (consumed as TS source via its `exports`, no build step).

## Commands

```bash
npm install
npm run dev            # API :3001 + web :5173 together — uploads fail with web alone
npm run typecheck      # all workspaces (there is no lint/format/CI gate)
npm run test           # vitest, apps/api only
npm run test --workspace=@polar-sextant/api -- tests/codegen.test.ts   # single file
npm run build:web      # tsc --noEmit && vite build
npm run smoke:api      # nodejs-polars lazy pipeline smoke test
```

Verification gate: `typecheck` → `test` → `build:web` (add `smoke:api` when touching engine/Polars calls).

## Architecture

- Entrypoints: `apps/web/src/main.tsx` (compact theme), `apps/web/src/App.tsx` (shell/graph/run), `apps/api/src/server.ts` — exports `buildApp()`, listens only when run as main; tests import `buildApp()` and listen on port 0.
- `packages/flow/src/index.ts`: IR + zod schemas shared by web/API. `packages/flow/src/codegen.ts`: TS/Python code generation from the same IR.
- Engine: `apps/api/src/flow/validate.ts` (graph checks) + `engine.ts` (lazy execution); `apps/api/src/frames.ts` (read/serialize/sanitize, shared with uploads in `files.ts`).
- Runtime state is git-ignored `data/` (`uploads/<uuid>.<ext>`, `flows/<id>.json`). Upload registry is in-memory, rebuilt from disk at API startup. Env: `PORT`/`HOST`/`MAX_UPLOAD_MB` (API), `POLAR_SEXTANT_DATA_DIR` (data root).
  - Gotcha: `files.ts` resolves the data dir once at import time; `flowStore.ts` resolves per call — env stubbing in tests only affects the flow store.
- Errors from run/export: `{error, nodeId?}` — 400 validation, 422 execution. The UI highlights the node by `nodeId`; keep that contract.

## Hard-earned gotchas

- **npm workspaces only** (`package-lock.json`); don't introduce pnpm. Node ≥20.
- **Mantine is pinned alpha** (`10.0.0-alpha.0` for core/hooks/data-grid): upgrades are deliberate bumps of all `@mantine/*` together. v10 quirks: `useComputedColorScheme` lives in `@mantine/core` (not hooks); `Tabs` and `Accordion` have no `size` prop (palette categories use `Accordion`); DataGrid `size` is a `useDataGrid` option, not a component prop — and `apps/web/src/ResultPreview.tsx` is the only place that should touch the DataGrid API.
- **Compact theme is intentional** (desktop-only app): shrunk font/spacing tokens + `xs` defaults in `main.tsx`, 1024px min-width in `index.css`. Don't "restore" default sizes/spacing.
- **`nodejs-polars` 0.26.2 quirks** (see comments in `frames.ts`/`engine.ts`): native NDJSON (`readJsonLines`) is missing — NDJSON is parsed in JS via `readRecords`; no `collectSchema()` — the engine validates each node with `limit(0).collect()`, which also yields per-node schemas; comparison methods are `gtEq`/`ltEq` (not `gte`/`lte`), arithmetic is `add/sub/mul/div`; lazy join `on`-overload lacks `"right"` — engine and TS codegen swap frames, Python uses native `how="right"`.
- **Changing a node kind's semantics touches four places**: flow IR/zod (`packages/flow`), engine (`apps/api/src/flow`), both code generators (`codegen.ts`), and web inspector/summary (`NodeInspector.tsx`, `flowGraph.ts`). Tests per layer live in `apps/api/tests/`.
- **Typed ports live in `PORTS`** (`packages/flow`): per-kind input/output definitions (`table|series|scalar|void`) drive card handles, connection validation, and engine wiring (frames keyed by `nodeId#portId`; split's `rest` output is a separate frame/`_rest` codegen variable). Void ports exist on all kinds (except source-in/output-out) and carry a boolean dependency signal (engine `signals` in run responses, `<var>_active` in codegen): normal nodes emit AND(incoming signals) && built-ok, and failures on void-only branches emit `false` instead of aborting (data-path failures still 422 with `nodeId`); a node with an inactive dependency still builds but emits `false` — in full-run mode (target = output, incl. export) it contributes no rows downstream (`limit(0)` frames, schemas intact), while per-node Preview always shows its would-be frame and is never disabled (disabling is reserved for future destructive action nodes). Void edges never satisfy required data ports — dependency-only wiring still fails preview/run validation (missing `main`/`right`, found 0), and a failed preview clears stale results/schemas in the UI. Logic kinds (`and`/`or`/`xor`/`not`, void-only ports in `LOGIC_NODE_KINDS`) fold signals — And/Or/Xor need ≥1 void input, Not exactly 1.
- **Sources vault**: `source` node data is `{fileId}` or `{connectionId, query}` (zod union in `packages/flow`); the engine resolves via injectable `FlowSources`. Postgres goes through `pg` pools in `apps/api/src/connections.ts` (registry rebuilt at startup like uploads; credentials plaintext in `data/connections/*.json` — local app only, never returned by the API). Vault files/connections are deletable from the panel (`DELETE /api/files/:id` removes registry entry + stored file; flows referencing either then fail validation as unknown). Connection add/edit lives in a Mantine `Modal` (`SourcesVault.tsx`), not inline in the panel. Gotchas: int8 needs the BigInt type parser registered in connections.ts, and explicit `pl.Int64` Series dtype alongside BigInt values silently yields nulls in nodejs-polars 0.26.2 — `frames.ts` infers dtypes when values exist (explicit only for empty/all-null columns). Duplicate result column names collapse (the binding rejects duplicate columns).
- **React Flow**: `@xyflow/react` 13.1 has no `colorMode` prop (dark canvas handled by CSS vars in `index.css`). Initial zoom is a fixed `defaultViewport` 0.85 — don't re-add mount `fitView` (zooms ~2× on the lone seed node). `focusNode` pans at constant zoom.
- **Inspector forms use local `useState` drafts + Apply**, not Mantine `useForm`: graph state lives in React Flow nodes, and v10 `useForm` is uncontrolled-by-default with `form.key` removed.
- **Saved/imported flows reference upload `fileId`s**: after a server restart, rebuilt uploads lose original filenames (`<uuid>.<ext>`); flow import remaps by file name when possible.
- On `npm install` in some environments, an npm `allowScripts` warning about esbuild's postinstall appears — builds still pass; ignore it.
