import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactNode, RefObject } from "react";
import {
  Button,
  Group,
  HoverCard,
  Menu,
  NumberFormatter,
  Paper,
  Skeleton,
  Stack,
  Text,
  UnstyledButton,
} from "@mantine/core";
import { DataGrid, useDataGrid } from "@mantine/data-grid";
import { IconCheck, IconDownload, IconInfoCircle, IconListDetails } from "@tabler/icons-react";
import type { ColumnFiltersState } from "@tanstack/react-table";
import type { ExportFormat, PreviewPayload } from "@polar-sextant/flow";

type Row = Record<string, unknown>;

const NUMERIC_DTYPE = /Int|UInt|Float|Decimal/i;

/** Max main-thread busy time per facet-computation slice before yielding. */
const SLICE_BUDGET_MS = 8;
const EMPTY_FACET_ENTRIES: Record<string, FacetEntry[]> = {};

/**
 * DataGrid compact styling. `xs` is the smallest named DataGrid size; these
 * `--dg-*` overrides take the preview one step below it for a denser table.
 * Module-level (stable identity): a fresh style object per render would
 * churn the grid on every facet-slice commit.
 */
const PREVIEW_GRID_STYLE = {
  fontFamily: "var(--mantine-font-family-monospace)",
  "--dg-font-size": "11px",
  "--dg-row-height": "24px",
  "--dg-header-height": "24px",
  "--dg-cell-padding-x": "6px",
  "--dg-cell-padding-y": "2px",
  "--dg-icon-size": "12px",
} as CSSProperties;

/**
 * Formats offered by the toolbar Export menu. These are the server export
 * formats (`POST /api/flows/export`), not the DataGrid built-in client's:
 * `DataGrid.ExportButton` only supports csv/excel/print/copy of the
 * (bounded, sanitized) preview rows and cannot be extended.
 */
const EXPORT_FORMATS: Array<{ value: ExportFormat; label: string }> = [
  { value: "csv", label: "CSV" },
  { value: "json", label: "JSON" },
  { value: "ndjson", label: "NDJSON" },
  { value: "parquet", label: "Parquet" },
];

/**
 * Single isolation point for Mantine v10's alpha DataGrid.
 * If the alpha API changes (or we fall back to @mantine/core Table),
 * only this component changes — callers pass a schema + rows payload.
 *
 * MVP mode is client-side: the API returns a bounded preview and the grid
 * sorts/filters/paginates that preview in-browser. Grid sort/filter is a
 * view operation only and never modifies the flow IR.
 */
interface PreviewTruncation {
  rows: number;
  totalRows?: number;
  limit: number;
  onChangeLimit: () => void;
}

export function ResultPreview({
  payload,
  onExport,
  exporting = false,
  stale = false,
  truncation,
}: {
  payload: PreviewPayload;
  /** Download the full flow result in the chosen format (server export). */
  onExport?: (format: ExportFormat) => void;
  exporting?: boolean;
  /** Flow changed since this result was produced; dim + disable export. */
  stale?: boolean;
  /** Present when the returned preview was capped below the full result. */
  truncation?: PreviewTruncation;
}) {
  const [truncationHoverKey, setTruncationHoverKey] = useState(0);
  // Filter state is controlled here (rather than living only inside the
  // grid) so the facet cards below re-render with fresh counts whenever
  // any filter changes.
  const [columnFilters, setColumnFilters] = useState<ColumnFiltersState>([]);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [globalFilter, setGlobalFilter] = useState<any>("");
  const [showValues, setShowValues] = useState(false);
  const cardsRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const gridWrapRef = useRef<HTMLDivElement>(null);
  const [rootHeight, setRootHeight] = useState<number | null>(null);
  // Measured grid chrome (toolbar + footer + frame around the scroll
  // viewport). The `height` prop sizes only the viewport, so the chrome must
  // be subtracted from the budget — a hardcoded guess leaves dead space (or
  // overflow) below the grid. Null until first measured.
  const [gridChrome, setGridChrome] = useState<number | null>(null);
  // Measured cards-strip chrome: strip height minus the card list height it
  // was rendered with (card padding/header + strip paddingBottom + the
  // strip's own horizontal scrollbar, whose thickness varies by OS). The
  // hardcoded CARD_CHROME guess underestimated this, so strip + gaps + grid
  // exceeded the root height by a few px and a vertical scrollbar appeared
  // whenever the Values cards were visible. Null until first measured.
  const [stripChrome, setStripChrome] = useState<number | null>(null);

  // The results panel is resizable (splitter): track its inner height so
  // the facet cards + grid can shrink to fit it instead of scrolling the
  // whole preview. The root is a flex child with a definite height, so
  // observing it does not feed back into the allocation below.
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const update = () => setRootHeight(el.clientHeight);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Vertical budget: facet card list (max 158) + grid viewport shrink into
  // the measured height. The grid's `height` prop sizes only its scroll
  // viewport, so its chrome (toolbar + footer + frame) is measured rather
  // than guessed — see gridChrome below.
  const CARD_CHROME_FALLBACK = 52;
  const stripChromeHeight = stripChrome ?? CARD_CHROME_FALLBACK;
  const GRID_CHROME_FALLBACK = 102;
  const gridChromeHeight = gridChrome ?? GRID_CHROME_FALLBACK;
  // Root gap is 8px between the cards strip and the grid; the strip is
  // display:none while hidden, so then there is no gap at all.
  const totalGaps = showValues ? 8 : 0;
  let listMaxHeight = 158;
  let gridViewport: number | undefined;
  if (rootHeight !== null) {
    const budget = Math.max(0, rootHeight - totalGaps);
    gridViewport = 24 + Math.min(10, payload.rows.length) * 24;
    if (showValues) {
      let excess = stripChromeHeight + listMaxHeight + gridChromeHeight + gridViewport - budget;
      if (excess > 0) {
        const shrink = Math.min(excess, listMaxHeight - 48);
        listMaxHeight -= shrink;
        excess -= shrink;
      }
      if (excess > 0) {
        const shrink = Math.min(excess, gridViewport - 72);
        gridViewport -= shrink;
        excess -= shrink;
      }
      if (excess > 0) {
        listMaxHeight = Math.max(24, listMaxHeight - excess);
      }
      if (excess < 0) {
        // Surplus space (a tall panel): grow the grid viewport to fill it.
        gridViewport -= excess;
      }
    } else {
      // Cards hidden: the grid owns the whole budget. Size the viewport to
      // fill it exactly (minus the grid's own chrome) so the content reaches
      // the pane edges; keep a small floor so the header + a couple of rows
      // stay usable on a very short pane. No card-list shrink here — the
      // strip isn't rendered, so "shrinking" it would free no real space.
      gridViewport = Math.max(72, budget - gridChromeHeight);
    }
  }

  // Measure the grid chrome once it has a definite viewport height: total
  // wrapper height minus the viewport height we asked for. Chrome is
  // independent of the viewport height, so this converges after one pass and
  // stays stable across resize ticks (the functional update bails when the
  // value is unchanged, so it doesn't feed back into the allocation above).
  // The cards-strip chrome is measured inside FacetCardsStrip (which
  // re-renders on its own as entries land, without re-rendering this
  // parent) and reported up via handleStripChromeMeasured below.
  useLayoutEffect(() => {
    const wrap = gridWrapRef.current;
    if (!wrap || gridViewport === undefined) return;
    const measured = wrap.offsetHeight - gridViewport;
    setGridChrome((prev) => (prev === null || Math.abs(prev - measured) > 0.5 ? measured : prev));
  });

  // Memoized on the payload: a fresh `columns` array (with fresh `cell` /
  // `filterFn` closures) on every render would rebuild the TanStack column
  // instances and re-run `prepareColumns` on each resize tick. The payload is
  // stable between runs, so these only recompute when the data/schema changes.
  const facetKinds = useMemo(
    () => payload.schema.map((column) => facetKindFor(column, payload.rows)),
    [payload.schema, payload.rows],
  );
  const columns = useMemo(
    () =>
      payload.schema.map((column, index) => {
        const alignEnd = NUMERIC_DTYPE.test(column.dtype);
        return {
          accessorKey: column.name,
          header: column.name,
          enableSorting: true,
          filterFn: FILTER_FNS[facetKinds[index]],
          meta: alignEnd ? { align: "end" as const } : undefined,
          cell: ({ getValue }: { getValue: () => unknown }) => formatCell(getValue()),
        };
      }),
    [payload.schema, facetKinds],
  );

  const store = useDataGrid({
    data: payload.rows,
    columns,
    getRowId: (_row: Row, index: number) => String(index),
    pageSize: 10,
    size: "xs",
    withGlobalFilter: true,
    withColumnVisibility: true,
    withFiltering: true,
    withFaceting: true,
    columnFilters,
    onColumnFiltersChange: setColumnFilters,
    globalFilter,
    onGlobalFilterChange: setGlobalFilter,
  });

  // The store object (and its inline methods) are recreated every render, but
  // the underlying table instance is stable. Expose a stable setter so the
  // memoized facet cards don't re-render just because the store identity changed.
  const storeRef = useRef(store);
  storeRef.current = store;
  const setColumnFilter = useCallback((columnId: string, value: unknown) => {
    storeRef.current.setColumnFilter(columnId, value);
  }, []);

  // Stable callback for FacetCardsStrip's strip-chrome measurements; bails
  // out when unchanged so measurement doesn't feed back into allocation.
  const handleStripChromeMeasured = useCallback((measured: number) => {
    setStripChrome((prev) => (prev === null || Math.abs(prev - measured) > 0.5 ? measured : prev));
  }, []);

  // Grid -> cards horizontal scroll sync: mirror the table viewport's x
  // offset onto the facet cards strip above it. Memoized so the prop object
  // keeps its identity across facet-slice commits.
  // Scrollbar tuning: DataGrid hardcodes ScrollArea `scrollbarSize: 4` and
  // ScrollArea defaults to hover-only bars (and the inner padding leaves a
  // ~2.4px thumb) — too thin/hidden to be usable. `scrollAreaProps` is spread
  // after DataGrid's defaults, so these override them.
  const gridScrollAreaProps = useMemo(
    () => ({
      scrollbarSize: 10,
      type: "auto" as const,
      scrollHideDelay: 1500,
      onScrollPositionChange: ({ x }: { x: number }) => {
        if (cardsRef.current) cardsRef.current.scrollLeft = x;
      },
    }),
    [],
  );

  return (
    <div
      ref={rootRef}
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        minHeight: 0,
        overflowY: "auto",
        gap: 8,
        opacity: stale ? 0.55 : 1,
      }}
    >
      <FacetCardsStrip
        visible={showValues}
        payload={payload}
        facetKinds={facetKinds}
        columnFilters={columnFilters}
        globalFilter={globalFilter}
        storeRef={storeRef}
        onSetColumnFilter={setColumnFilter}
        onStripChromeMeasured={handleStripChromeMeasured}
        listMaxHeight={listMaxHeight}
        cardsRef={cardsRef}
      />
      {/* Measurement wrapper: its height minus the viewport height we pass
          to the grid yields the grid chrome (see useLayoutEffect above). */}
      <div ref={gridWrapRef} style={{ flexShrink: 0 }}>
        <DataGrid
          store={store}
          highlightOnHover
          height={gridViewport}
          estimateRowHeight={24}
          scrollAreaProps={gridScrollAreaProps}
          style={PREVIEW_GRID_STYLE}
        >
          <DataGrid.Toolbar>
            <DataGrid.GlobalFilter
              placeholder="Filter preview…"
              textInputProps={{ "aria-label": "Filter preview rows" }}
            />
            {truncation && (
              <HoverCard
                key={truncationHoverKey}
                width={340}
                position="bottom-start"
                withArrow
                shadow="md"
                openDelay={150}
                closeDelay={100}
                interactive
                events={{ hover: true, focus: true, touch: true }}
                withinPortal
                zIndex={150}
              >
                <HoverCard.Target>
                  <UnstyledButton
                    aria-label={`Preview truncated to ${truncation.rows.toLocaleString()} rows`}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 4,
                      height: 24,
                      padding: "0 8px",
                      borderRadius: "var(--mantine-radius-sm)",
                      background: "var(--mantine-color-blue-light)",
                      color: "var(--mantine-color-blue-light-color)",
                      fontSize: "var(--mantine-font-size-xs)",
                      fontWeight: 500,
                      lineHeight: 1,
                      whiteSpace: "nowrap",
                      flexShrink: 0,
                    }}
                  >
                    <IconInfoCircle size={14} stroke={1.75} />
                    Preview {truncation.rows.toLocaleString()} rows
                  </UnstyledButton>
                </HoverCard.Target>
                <HoverCard.Dropdown>
                  <Stack gap="xs">
                    <Text size="sm">
                      Showing the first {truncation.rows.toLocaleString()}
                      {truncation.totalRows !== undefined
                        ? ` of ${truncation.totalRows.toLocaleString()}`
                        : ""}{" "}
                      rows — preview is capped at {truncation.limit.toLocaleString()} rows.
                      Export downloads the full result.
                    </Text>
                    <Button
                      size="xs"
                      variant="subtle"
                      style={{ alignSelf: "flex-start", paddingInline: 0 }}
                      onClick={() => {
                        truncation.onChangeLimit();
                        setTruncationHoverKey((key) => key + 1);
                      }}
                    >
                      Change limit
                    </Button>
                  </Stack>
                </HoverCard.Dropdown>
              </HoverCard>
            )}
            <div style={{ flex: 1 }} />
            <DataGrid.ColumnVisibilityToggle />
            <Button
              variant={showValues ? "light" : "default"}
              color={showValues ? "blue" : undefined}
              size="grid-toolbar"
              leftSection={<IconListDetails size={16} />}
              aria-pressed={showValues}
              title="Toggle column values"
              onClick={() => setShowValues((v) => !v)}
            >
              Values
            </Button>
            {onExport &&
              (stale ? (
                <Button
                  variant="default"
                  size="grid-toolbar"
                  leftSection={<IconDownload size={16} />}
                  disabled
                  title="Flow changed since this run — rerun to export"
                >
                  Export
                </Button>
              ) : (
                <Menu withinPortal position="bottom-end">
                  <Menu.Target>
                    <Button
                      variant="default"
                      size="grid-toolbar"
                      leftSection={<IconDownload size={16} />}
                      loading={exporting}
                    >
                      Export
                    </Button>
                  </Menu.Target>
                  <Menu.Dropdown>
                    {EXPORT_FORMATS.map((format) => (
                      <Menu.Item
                        key={format.value}
                        disabled={exporting}
                        onClick={() => onExport(format.value)}
                      >
                        {format.label}
                      </Menu.Item>
                    ))}
                  </Menu.Dropdown>
                </Menu>
              ))}
          </DataGrid.Toolbar>
          <DataGrid.Footer statusFormat="long" />
        </DataGrid>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Faceted column values: distinct-value counts per column, shown    */
/* click-to-filter. Total counts come from the preview rows;          */
/* "filtered" counts come from TanStack faceting (rows matching all   */
/* filters except this column's own).                                 */
/* ------------------------------------------------------------------ */

type FacetKind = "categorical" | "numeric" | "date" | "time";

interface FacetEntry {
  key: string;
  label: string;
  total: number;
  filtered: number;
  value: unknown;
}

interface FacetStore {
  table?: unknown;
}

type FilterRow = { getValue: (columnId: string) => unknown };

/** String key for a categorical cell; null marks the (empty) bucket. */
function facetKey(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object") return JSON.stringify(value) ?? String(value);
  return String(value);
}

function parseDateMs(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value !== "") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

function parseTimeSec(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?$/.exec(value.trim());
  if (!match) return null;
  const seconds = Number(match[3] ?? 0);
  const fraction = match[4] ? Number(`0.${match[4]}`) : 0;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + seconds + fraction;
}

function facetKindFor(column: { name: string; dtype: string }, rows: Row[]): FacetKind {
  const sample: unknown[] = [];
  for (const row of rows) {
    const value = row[column.name];
    if (value !== null && value !== undefined && value !== "") {
      sample.push(value);
      if (sample.length >= 20) break;
    }
  }
  if (sample.length === 0) return "categorical";
  if (/^Datetime/i.test(column.dtype) || /^Date/i.test(column.dtype)) {
    return sample.some((v) => parseDateMs(v) !== null) ? "date" : "categorical";
  }
  if (column.dtype === "Time") {
    return sample.some((v) => parseTimeSec(v) !== null) ? "time" : "categorical";
  }
  if (NUMERIC_DTYPE.test(column.dtype) && sample.every((v) => typeof v === "number")) {
    return "numeric";
  }
  return "categorical";
}

const FILTER_FNS: Record<
  FacetKind,
  (row: FilterRow, columnId: string, value: unknown) => boolean
> = {
  categorical: (row, columnId, value) =>
    facetKey(row.getValue(columnId)) === (value as { v: string | null }).v,
  numeric: (row, columnId, value) => {
    const cell = row.getValue(columnId);
    if (typeof cell !== "number") return false;
    const { v, lo, hi } = value as { v?: number; lo?: number; hi?: number | null };
    return v !== undefined ? cell === v : cell >= (lo ?? -Infinity) && (hi == null || cell < hi);
  },
  date: (row, columnId, value) => {
    const cell = parseDateMs(row.getValue(columnId));
    if (cell === null) return false;
    const { v, lo, hi } = value as { v?: number; lo?: number; hi?: number | null };
    return v !== undefined ? cell === v : cell >= (lo ?? -Infinity) && (hi == null || cell < hi);
  },
  time: (row, columnId, value) => {
    const cell = parseTimeSec(row.getValue(columnId));
    if (cell === null) return false;
    const { v, lo, hi } = value as { v?: number; lo?: number; hi?: number | null };
    return v !== undefined ? cell === v : cell >= (lo ?? -Infinity) && (hi == null || cell < hi);
  },
};

/**
 * Resolves once the browser is idle (or after a bounded wait), letting the
 * facet scheduler paint skeletons / partially filled cards between slices
 * instead of monopolizing the main thread.
 */
function yieldToIdle(): Promise<void> {
  return new Promise((resolve) => {
    const ric = (
      window as unknown as {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      }
    ).requestIdleCallback;
    if (ric) ric.call(window, () => resolve(), { timeout: 50 });
    else setTimeout(resolve, 0);
  });
}

/** Raw faceted value→count map from the underlying TanStack table (the Mantine store wrapper drops counts). */
function rawFacetedMap(store: FacetStore, columnId: string): Map<unknown, number> | undefined {
  const table = store.table as
    | { getColumn?: (id: string) => { getFacetedUniqueValues?: unknown } | undefined }
    | undefined;
  const column = table?.getColumn?.(columnId);
  const fn = column?.getFacetedUniqueValues;
  return typeof fn === "function" ? (fn as () => Map<unknown, number>).call(column) : undefined;
}

function formatCount(n: number): string {
  return n.toLocaleString();
}

function numberDecimals(step: number): number {
  if (step >= 1) return Number.isInteger(step) ? 0 : 2;
  return Math.min(6, Math.floor(-Math.log10(step)) + 2);
}

function makeNumberFormatter(decimals: number): (n: number) => string {
  const fmt = new Intl.NumberFormat(undefined, { maximumFractionDigits: decimals });
  return (n) => fmt.format(n);
}

function buildFacetEntries(args: {
  kind: FacetKind;
  dtype: string;
  columnId: string;
  rows: Row[];
  faceted: Map<unknown, number> | undefined;
}): FacetEntry[] {
  const { kind, dtype, columnId, rows, faceted } = args;

  if (kind === "categorical") {
    const totals = new Map<string | null, number>();
    const filtered = new Map<string | null, number>();
    for (const row of rows) {
      const key = facetKey(row[columnId]);
      totals.set(key, (totals.get(key) ?? 0) + 1);
    }
    faceted?.forEach((count, key) => {
      const k = facetKey(key);
      filtered.set(k, (filtered.get(k) ?? 0) + count);
    });
    const keys = new Set<string | null>([...totals.keys(), ...filtered.keys()]);
    return [...keys]
      .map((key) => ({
        key: `c:${key ?? ""}`,
        label: key ?? "(empty)",
        total: totals.get(key) ?? 0,
        filtered: filtered.get(key) ?? 0,
        value: { v: key },
      }))
      .sort((a, b) => {
        if (a.value.v === null) return 1;
        if (b.value.v === null) return -1;
        return b.total - a.total || a.label.localeCompare(b.label);
      });
  }

  if (kind === "numeric") {
    const totals = new Map<number, number>();
    const filtered = new Map<number, number>();
    for (const row of rows) {
      const value = row[columnId];
      if (typeof value === "number" && Number.isFinite(value)) {
        totals.set(value, (totals.get(value) ?? 0) + 1);
      }
    }
    faceted?.forEach((count, key) => {
      const n = typeof key === "number" ? key : Number(key);
      if (Number.isFinite(n)) filtered.set(n, (filtered.get(n) ?? 0) + count);
    });
    const values = [...totals.keys()].sort((a, b) => a - b);
    if (values.length === 0) return [];
    const isInt = /^U?Int/i.test(dtype);
    if (values.length <= 20) {
      const fmt = makeNumberFormatter(isInt ? 0 : 6);
      return values.map((v) => ({
        key: `n:${v}`,
        label: fmt(v),
        total: totals.get(v) ?? 0,
        filtered: filtered.get(v) ?? 0,
        value: { v },
      }));
    }
    const min = values[0];
    const max = values[values.length - 1];
    let step = (max - min) / 15;
    if (isInt) step = Math.max(1, Math.ceil(step));
    const binCount = Math.max(1, Math.ceil((max - min) / step));
    const fmt = makeNumberFormatter(isInt ? 0 : numberDecimals(step));
    const binTotals = new Array<number>(binCount).fill(0);
    const binFiltered = new Array<number>(binCount).fill(0);
    const binIndex = (v: number) => Math.min(binCount - 1, Math.floor((v - min) / step));
    totals.forEach((count, v) => (binTotals[binIndex(v)] += count));
    filtered.forEach((count, v) => {
      if (v >= min && v <= max) binFiltered[binIndex(v)] += count;
    });
    return Array.from({ length: binCount }, (_, i) => {
      const lo = min + i * step;
      const last = i === binCount - 1;
      const hi = last ? null : lo + step;
      const labelEnd = last ? max : isInt ? lo + step - 1 : lo + step;
      return {
        key: `r:${lo}:${hi ?? ""}`,
        label: `${fmt(lo)} – ${fmt(labelEnd)}`,
        total: binTotals[i],
        filtered: binFiltered[i],
        value: { lo, hi },
      };
    });
  }

  if (kind === "time") {
    const totals = new Map<number, number>();
    const filtered = new Map<number, number>();
    for (const row of rows) {
      const sec = parseTimeSec(row[columnId]);
      if (sec !== null) totals.set(sec, (totals.get(sec) ?? 0) + 1);
    }
    faceted?.forEach((count, key) => {
      const sec = parseTimeSec(key);
      if (sec !== null) filtered.set(sec, (filtered.get(sec) ?? 0) + count);
    });
    const values = [...totals.keys()].sort((a, b) => a - b);
    if (values.length === 0) return [];
    const withSeconds = values.some((v) => Math.abs(v - Math.round(v)) > 1e-9 || Math.round(v) % 60 !== 0);
    const fmtTime = (sec: number, seconds: boolean) => {
      const pad = (n: number) => String(n).padStart(2, "0");
      const h = Math.floor(sec / 3600) % 24;
      const m = Math.floor(sec / 60) % 60;
      const s = Math.floor(sec) % 60;
      return seconds ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(h)}:${pad(m)}`;
    };
    if (values.length <= 20) {
      return values.map((v) => ({
        key: `t:${v}`,
        label: fmtTime(v, withSeconds),
        total: totals.get(v) ?? 0,
        filtered: filtered.get(v) ?? 0,
        value: { v },
      }));
    }
    const entries: FacetEntry[] = [];
    const firstHour = Math.floor(values[0] / 3600) * 3600;
    for (let lo = firstHour; lo <= values[values.length - 1]; lo += 3600) {
      const hi = lo + 3600;
      let total = 0;
      let filteredCount = 0;
      totals.forEach((count, v) => {
        if (v >= lo && v < hi) total += count;
      });
      filtered.forEach((count, v) => {
        if (v >= lo && v < hi) filteredCount += count;
      });
      entries.push({
        key: `tr:${lo}`,
        label: `${fmtTime(lo, false)} – ${fmtTime(hi, false)}`,
        total,
        filtered: filteredCount,
        value: { lo, hi },
      });
    }
    return entries;
  }

  // date / datetime (epoch ms)
  const totals = new Map<number, number>();
  const filtered = new Map<number, number>();
  for (const row of rows) {
    const ms = parseDateMs(row[columnId]);
    if (ms !== null) totals.set(ms, (totals.get(ms) ?? 0) + 1);
  }
  faceted?.forEach((count, key) => {
    const ms = parseDateMs(key);
    if (ms !== null) filtered.set(ms, (filtered.get(ms) ?? 0) + count);
  });
  const values = [...totals.keys()].sort((a, b) => a - b);
  if (values.length === 0) return [];
  const min = values[0];
  const max = values[values.length - 1];
  if (values.length <= 20) {
    const isDateOnly = /^Date(?!\w)/i.test(dtype);
    const allMidnight = values.every((v) => {
      const d = new Date(v);
      return d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0;
    });
    const allMinute = values.every((v) => new Date(v).getUTCSeconds() === 0 && new Date(v).getUTCMilliseconds() === 0);
    const allSecond = values.every((v) => new Date(v).getUTCMilliseconds() === 0);
    const fmt = (ms: number) => {
      const iso = new Date(ms).toISOString();
      if (isDateOnly || allMidnight) return iso.slice(0, 10);
      const time = iso.slice(11, 19);
      if (allMinute) return `${iso.slice(0, 10)} ${time.slice(0, 5)}`;
      if (allSecond) return `${iso.slice(0, 10)} ${time}`;
      return `${iso.slice(0, 10)} ${time}.${String(new Date(ms).getUTCMilliseconds()).padStart(3, "0")}`;
    };
    return values.map((v) => ({
      key: `d:${v}`,
      label: fmt(v),
      total: totals.get(v) ?? 0,
      filtered: filtered.get(v) ?? 0,
      value: { v },
    }));
  }
  const monthFmt = new Intl.DateTimeFormat("en-US", {
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
  const units: Array<{ floor: (ms: number) => number; add: (ms: number) => number; label: (s: number, e: number) => string }> = [
    {
      floor: (ms) => {
        const d = new Date(ms);
        return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours());
      },
      add: (ms) => ms + 3600_000,
      label: (s) => new Date(s).toISOString().slice(0, 13).replace("T", " "),
    },
    {
      floor: (ms) => {
        const d = new Date(ms);
        return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
      },
      add: (ms) => ms + 86400_000,
      label: (s) => new Date(s).toISOString().slice(0, 10),
    },
    {
      floor: (ms) => {
        const d = new Date(ms);
        const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
        return midnight - ((d.getUTCDay() + 6) % 7) * 86400_000;
      },
      add: (ms) => ms + 7 * 86400_000,
      label: (s, e) =>
        `${new Date(s).toISOString().slice(0, 10)} – ${new Date(e - 86400_000).toISOString().slice(0, 10)}`,
    },
    {
      floor: (ms) => {
        const d = new Date(ms);
        return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
      },
      add: (ms) => {
        const d = new Date(ms);
        return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
      },
      label: (s) => monthFmt.format(new Date(s)),
    },
    {
      floor: (ms) => {
        const d = new Date(ms);
        return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - (d.getUTCMonth() % 3), 1);
      },
      add: (ms) => {
        const d = new Date(ms);
        return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 3, 1);
      },
      label: (s) => {
        const d = new Date(s);
        return `${d.getUTCFullYear()} Q${Math.floor(d.getUTCMonth() / 3) + 1}`;
      },
    },
    {
      floor: (ms) => Date.UTC(new Date(ms).getUTCFullYear(), 0, 1),
      add: (ms) => Date.UTC(new Date(ms).getUTCFullYear() + 1, 0, 1),
      label: (s) => String(new Date(s).getUTCFullYear()),
    },
    {
      floor: (ms) => {
        const y = new Date(ms).getUTCFullYear();
        return Date.UTC(y - (y % 5), 0, 1);
      },
      add: (ms) => Date.UTC(new Date(ms).getUTCFullYear() + 5, 0, 1),
      label: (s) => {
        const y = new Date(s).getUTCFullYear();
        return `${y}–${y + 4}`;
      },
    },
  ];
  let chosen = units[units.length - 1];
  let starts: number[] = [];
  for (const unit of units) {
    const list: number[] = [];
    let start = unit.floor(min);
    while (start <= max && list.length < 500) {
      list.push(start);
      start = unit.add(start);
    }
    if (list.length <= 20) {
      chosen = unit;
      starts = list;
      break;
    }
    chosen = unit;
    starts = list;
  }
  const endOf = (i: number) => (i + 1 < starts.length ? starts[i + 1] : null);
  const bucketIndex = (ms: number) => {
    let idx = starts.length - 1;
    while (idx > 0 && ms < starts[idx]) idx -= 1;
    return idx;
  };
  const binTotals = new Array<number>(starts.length).fill(0);
  const binFiltered = new Array<number>(starts.length).fill(0);
  totals.forEach((count, v) => (binTotals[bucketIndex(v)] += count));
  filtered.forEach((count, v) => {
    if (v >= min && v <= max) binFiltered[bucketIndex(v)] += count;
  });
  return starts.map((start, i) => {
    const end = endOf(i);
    return {
      key: `dr:${start}:${end ?? ""}`,
      label: chosen.label(start, end ?? chosen.add(start)),
      total: binTotals[i],
      filtered: binFiltered[i],
      value: { lo: start, hi: end },
    };
  });
}

/**
 * The facet cards strip: owns the computed entries and the chunked
 * scheduler that fills them. Kept as its own subtree (always mounted,
 * `display: none` while hidden) so a slice commit re-renders only the
 * strip — never the parent, whose DataGrid would otherwise re-render with
 * every slice. Entries are computed here instead of synchronously during
 * card render: showing the strip first paints skeleton cards, then columns
 * are filled in short slices (~SLICE_BUDGET_MS each) separated by idle
 * yields, so the compute never blocks the main thread. `source` ties the
 * entries to the payload they were computed from — entries from a previous
 * payload are ignored (skeletons), while entries from the same payload
 * stay visible (stale) until a filter-driven recompute replaces them.
 */
function FacetCardsStrip({
  visible,
  payload,
  facetKinds,
  columnFilters,
  globalFilter,
  storeRef,
  onSetColumnFilter,
  onStripChromeMeasured,
  listMaxHeight,
  cardsRef,
}: {
  visible: boolean;
  payload: PreviewPayload;
  facetKinds: FacetKind[];
  columnFilters: ColumnFiltersState;
  globalFilter: unknown;
  storeRef: { current: FacetStore };
  onSetColumnFilter: (columnId: string, value: unknown) => void;
  onStripChromeMeasured: (chrome: number) => void;
  listMaxHeight: number;
  cardsRef: RefObject<HTMLDivElement | null>;
}) {
  const [facetState, setFacetState] = useState<{
    source: PreviewPayload;
    entries: Record<string, FacetEntry[]>;
  }>({ source: payload, entries: EMPTY_FACET_ENTRIES });
  const facetStateRef = useRef(facetState);
  facetStateRef.current = facetState;
  const facetScheduledRef = useRef<{ payload: PreviewPayload; sig: string } | null>(null);

  // Report the strip's actual chrome (strip height minus the list height it
  // was rendered with) after every strip render: skeleton cards, real
  // cards, and headers with a Clear button all have different heights, and
  // this subtree re-renders on its own as entries land — the parent's
  // layout effects don't run then. The parent bails out when unchanged.
  useLayoutEffect(() => {
    if (!visible) return;
    const el = cardsRef.current;
    if (!el) return;
    onStripChromeMeasured(el.offsetHeight - listMaxHeight);
  });

  useEffect(() => {
    if (!visible) return;
    const sig = JSON.stringify([columnFilters, globalFilter]);
    const scheduled = facetScheduledRef.current;
    if (scheduled && scheduled.payload === payload && scheduled.sig === sig) return;
    facetScheduledRef.current = { payload, sig };

    let cancelled = false;
    let finished = false;
    const job = async () => {
      // Let the skeleton commit paint before any compute starts.
      await yieldToIdle();
      if (cancelled) return;
      const current = facetStateRef.current;
      const sameSource =
        current.source.rows === payload.rows && current.source.schema === payload.schema;
      const baseEntries = sameSource ? current.entries : EMPTY_FACET_ENTRIES;
      // No prior entries for this payload: reveal each card as soon as its
      // slice lands. Recomputing after a filter change: accumulate locally
      // and swap all cards atomically at the end, keeping the previous
      // (stale) counts visible meanwhile instead of flashing skeletons.
      const progressive = Object.keys(baseEntries).length === 0;
      const nextEntries: Record<string, FacetEntry[]> = { ...baseEntries };
      // Progressive commits are batched per slice (one setState per yield),
      // not per column.
      let sliceEntries: Record<string, FacetEntry[]> = {};
      const flushSlice = () => {
        if (Object.keys(sliceEntries).length === 0) return;
        const toFlush = sliceEntries;
        sliceEntries = {};
        setFacetState((prev) => {
          const base =
            prev.source.rows === payload.rows && prev.source.schema === payload.schema
              ? prev.entries
              : EMPTY_FACET_ENTRIES;
          return { source: payload, entries: { ...base, ...toFlush } };
        });
      };
      let sliceStart = performance.now();
      for (let i = 0; i < payload.schema.length; i++) {
        if (cancelled) return;
        const column = payload.schema[i];
        const entries = buildFacetEntries({
          kind: facetKinds[i],
          dtype: column.dtype,
          columnId: column.name,
          rows: payload.rows,
          faceted: rawFacetedMap(storeRef.current, column.name),
        });
        if (progressive) sliceEntries[column.name] = entries;
        else nextEntries[column.name] = entries;
        const last = i === payload.schema.length - 1;
        if (last || performance.now() - sliceStart >= SLICE_BUDGET_MS) {
          flushSlice();
          if (!last) {
            await yieldToIdle();
            sliceStart = performance.now();
          }
        }
      }
      if (cancelled) return;
      finished = true;
      if (!progressive) setFacetState({ source: payload, entries: nextEntries });
    };
    void job();
    return () => {
      cancelled = true;
      // An unfinished job must be reschedulable (e.g. Values toggled back on
      // with the same payload/filters); a finished one stays cached.
      if (!finished) facetScheduledRef.current = null;
    };
  }, [visible, payload, facetKinds, columnFilters, globalFilter, storeRef]);

  const facetSourceMatches =
    facetState.source.rows === payload.rows && facetState.source.schema === payload.schema;
  const readyFacetEntries = facetSourceMatches ? facetState.entries : EMPTY_FACET_ENTRIES;
  const valuesLoading = payload.schema.some((c) => readyFacetEntries[c.name] === undefined);

  return (
    <div
      ref={cardsRef}
      aria-busy={(visible && valuesLoading) || undefined}
      aria-hidden={!visible || undefined}
      style={{
        display: visible ? "flex" : "none",
        gap: 8,
        flexShrink: 0,
        overflowX: "auto",
        paddingBottom: 4,
        fontFamily: "var(--mantine-font-family-monospace)",
      }}
    >
      {payload.schema.map((column) => {
        const entries = readyFacetEntries[column.name];
        return entries !== undefined ? (
          <ColumnFacetCard
            key={column.name}
            label={column.name}
            columnId={column.name}
            filterValue={columnFilters.find((f) => f.id === column.name)?.value}
            entries={entries}
            onSetColumnFilter={onSetColumnFilter}
            listMaxHeight={listMaxHeight}
          />
        ) : (
          <ColumnFacetCardSkeleton key={column.name} label={column.name} listMaxHeight={listMaxHeight} />
        );
      })}
    </div>
  );
}

/**
 * Placeholder shown while a column's facet entries are being computed by
 * the scheduler in FacetCardsStrip. Mirrors ColumnFacetCard's geometry
 * (260px Paper, header, subheader, `listMaxHeight` list) so swapping in the
 * real card causes no layout shift. The column label is real — it comes
 * from the schema, which is known immediately; only the values are pending.
 */
const ColumnFacetCardSkeleton = memo(function ColumnFacetCardSkeleton({
  label,
  listMaxHeight,
}: {
  label: string;
  listMaxHeight: number;
}) {
  return (
    <Paper withBorder radius="sm" p="xs" style={{ flex: "0 0 260px", width: 260 }}>
      <Text size="xs" fw={600} truncate>
        {label}
      </Text>
      <div aria-hidden="true" style={{ marginTop: 6 }}>
        <Skeleton height="0.75rem" width="55%" radius={4} />
      </div>
      <div
        aria-hidden="true"
        style={{
          maxHeight: listMaxHeight,
          overflow: "hidden",
          marginTop: 8,
          display: "flex",
          flexDirection: "column",
          gap: 4,
        }}
      >
        {Array.from({ length: 8 }, (_, i) => (
          <Skeleton key={i} height="1.05rem" radius={4} width={i % 3 === 2 ? "70%" : "100%"} />
        ))}
      </div>
    </Paper>
  );
});

/**
 * Memoized: entries are computed by the scheduler in FacetCardsStrip (keeping
 * their identity between renders), so during a panel resize only
 * `listMaxHeight` changes and the card re-renders just to apply the new
 * list height — no O(rows) facet scans happen here.
 * `onSetColumnFilter` is a stable callback.
 */
const ColumnFacetCard = memo(function ColumnFacetCard({
  label,
  columnId,
  filterValue,
  entries,
  onSetColumnFilter,
  listMaxHeight,
}: {
  label: string;
  columnId: string;
  /** Current column filter value (undefined = no active filter). */
  filterValue: unknown;
  /** Facet entries computed by the scheduler (stable until filters/data change). */
  entries: FacetEntry[];
  onSetColumnFilter: (columnId: string, value: unknown) => void;
  listMaxHeight: number;
}) {
  const maxTotal = Math.max(1, ...entries.map((e) => e.total));
  // Serialize the active filter once per render instead of once per entry.
  const currentJson = filterValue === undefined ? undefined : JSON.stringify(filterValue);

  const selectEntry = (entry: FacetEntry) => {
    const isActive = currentJson !== undefined && currentJson === JSON.stringify(entry.value);
    onSetColumnFilter(columnId, isActive ? undefined : entry.value);
  };

  return (
    <Paper withBorder radius="sm" p="xs" style={{ flex: "0 0 260px", width: 260 }}>
          <Group justify="space-between" gap="xs" wrap="nowrap">
            <Text size="xs" fw={600} truncate>
              {label}
            </Text>
            {filterValue !== undefined && (
              <Button
                size="xs"
                variant="subtle"
                onClick={() => onSetColumnFilter(columnId, undefined)}
              >
                Clear
              </Button>
            )}
          </Group>
          <Text size="xs" c="dimmed">
            {formatCount(entries.length)} value{entries.length === 1 ? "" : "s"}
          </Text>
          <div style={{ maxHeight: listMaxHeight, overflowY: "auto", marginTop: 4 }}>
            {entries.length === 0 ? (
              <Text size="xs" c="dimmed" p="xs">
                No values
              </Text>
            ) : (
              entries.map((entry) => {
                const isActive =
                  currentJson !== undefined && currentJson === JSON.stringify(entry.value);
                // Faceted counts exclude this column's own filter, which
                // would paint every row blue after a selection. While this
                // column has an active filter, only the selected row keeps
                // its blue bar; the rest show gray (total) only.
                const effectiveFiltered =
                  filterValue === undefined || isActive ? entry.filtered : 0;
                return (
                    <UnstyledButton
                      key={entry.key}
                      type="button"
                      onClick={() => selectEntry(entry)}
                      style={{
                        display: "block",
                        position: "relative",
                        width: "100%",
                        overflow: "hidden",
                        borderRadius: 4,
                        padding: "2px 6px",
                        textAlign: "left",
                      }}
                    >
                      <span
                        style={{
                          position: "absolute",
                          top: 0,
                          bottom: 0,
                          left: 0,
                          width: `${(entry.total / maxTotal) * 100}%`,
                          background: "var(--mantine-color-gray-light)",
                        }}
                      />
                      <span
                        style={{
                          position: "absolute",
                          top: 0,
                          bottom: 0,
                          left: 0,
                          width: `${(effectiveFiltered / maxTotal) * 100}%`,
                          background: "var(--mantine-color-blue-light)",
                        }}
                      />
                      <span
                        style={{
                          position: "relative",
                          display: "flex",
                          alignItems: "center",
                          gap: 4,
                          fontSize: 12,
                          lineHeight: 1.35,
                        }}
                      >
                        <span
                          style={{
                            flex: 1,
                            minWidth: 0,
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                            fontWeight: isActive ? 600 : 400,
                          }}
                        >
                          {entry.label}
                        </span>
                        {isActive && (
                          <IconCheck size={11} color="var(--mantine-color-blue-6)" />
                        )}
                      </span>
                    </UnstyledButton>
                );
              })
            )}
          </div>
    </Paper>
  );
});

function formatCell(value: unknown): ReactNode {
  if (value === null || value === undefined) {
    return <Text span c="dimmed">—</Text>;
  }
  if (typeof value === "number") {
    return <NumberFormatter value={value} thousandSeparator />;
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  return String(value);
}
