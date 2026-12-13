import { useEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import {
  Badge,
  Button,
  Group,
  Menu,
  NumberFormatter,
  Paper,
  Text,
  UnstyledButton,
} from "@mantine/core";
import { DataGrid, useDataGrid } from "@mantine/data-grid";
import { IconCheck, IconDownload, IconListDetails } from "@tabler/icons-react";
import type { ColumnFiltersState } from "@tanstack/react-table";
import type { ExportFormat, PreviewPayload } from "@polar-sextant/flow";

type Row = Record<string, unknown>;

const NUMERIC_DTYPE = /Int|UInt|Float|Decimal/i;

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
export function ResultPreview({
  payload,
  onExport,
  exporting = false,
}: {
  payload: PreviewPayload;
  /** Download the full flow result in the chosen format (server export). */
  onExport?: (format: ExportFormat) => void;
  exporting?: boolean;
}) {
  // Filter state is controlled here (rather than living only inside the
  // grid) so the facet cards below re-render with fresh counts whenever
  // any filter changes.
  const [columnFilters, setColumnFilters] = useState<ColumnFiltersState>([]);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [globalFilter, setGlobalFilter] = useState<any>("");
  const [showValues, setShowValues] = useState(false);
  const cardsRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const [rootHeight, setRootHeight] = useState<number | null>(null);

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
  // the measured height; schema row keeps a single-line reserve.
  const SCHEMA_RESERVE = 26;
  const TOTAL_GAPS = 16;
  const CARD_CHROME = 52;
  const GRID_CHROME = 102;
  let listMaxHeight = 158;
  let gridViewport: number | undefined;
  if (rootHeight !== null) {
    const budget = Math.max(0, rootHeight - SCHEMA_RESERVE - TOTAL_GAPS);
    gridViewport = 24 + Math.min(10, payload.rows.length) * 24;
    let excess =
      (showValues ? CARD_CHROME + listMaxHeight : 0) + GRID_CHROME + gridViewport - budget;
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
      // Surplus space (e.g. Values cards hidden, or a tall panel): grow
      // the grid viewport to fill the panel instead of leaving dead
      // space below the schema row.
      gridViewport -= excess;
    }
  }

  const facetKinds = payload.schema.map((column) => facetKindFor(column, payload.rows));
  const columns = payload.schema.map((column, index) => {
    const alignEnd = NUMERIC_DTYPE.test(column.dtype);
    return {
      accessorKey: column.name,
      header: column.name,
      enableSorting: true,
      filterFn: FILTER_FNS[facetKinds[index]],
      meta: alignEnd ? { align: "end" as const } : undefined,
      cell: ({ getValue }: { getValue: () => unknown }) => formatCell(getValue()),
    };
  });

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
      }}
    >
      {showValues && (
        <div
          ref={cardsRef}
          style={{
            display: "flex",
            gap: 8,
            flexShrink: 0,
            overflowX: "auto",
            paddingBottom: 4,
            fontFamily: "var(--mantine-font-family-monospace)",
          }}
        >
          {payload.schema.map((column, index) => (
            <ColumnFacetCard
              key={column.name}
              label={column.name}
              columnId={column.name}
              kind={facetKinds[index]}
              dtype={column.dtype}
              rows={payload.rows}
              previewTotalRows={payload.totalRows}
              store={store}
              listMaxHeight={listMaxHeight}
            />
          ))}
        </div>
      )}
      <DataGrid
        store={store}
        highlightOnHover
        height={gridViewport}
        estimateRowHeight={24}
        // Grid -> cards horizontal scroll sync: mirror the table viewport's
        // x offset onto the facet cards strip above it.
        scrollAreaProps={{
          onScrollPositionChange: ({ x }) => {
            if (cardsRef.current) cardsRef.current.scrollLeft = x;
          },
        }}
        // `xs` is the smallest named DataGrid size; these `--dg-*` overrides
        // take the preview one step below it for a denser table. User style
        // wins over the size vars the grid generates for itself.
        style={
          {
            flexShrink: 0,
            fontFamily: "var(--mantine-font-family-monospace)",
            "--dg-font-size": "11px",
            "--dg-row-height": "24px",
            "--dg-header-height": "24px",
            "--dg-cell-padding-x": "6px",
            "--dg-cell-padding-y": "2px",
            "--dg-icon-size": "12px",
          } as CSSProperties
        }
      >
        <DataGrid.Toolbar>
          <DataGrid.GlobalFilter placeholder="Filter preview…" />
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
          {onExport && (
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
          )}
        </DataGrid.Toolbar>
        <DataGrid.Footer statusFormat="long" />
      </DataGrid>

      <Group
        gap="xs"
        wrap="nowrap"
        style={{ flexShrink: 0, overflowX: "auto", paddingBottom: 2 }}
      >
        <Text size="sm" c="dimmed" style={{ flexShrink: 0 }}>
          Schema:
        </Text>
        {payload.schema.map((column) => (
          <Badge key={column.name} variant="light" color="gray" style={{ flexShrink: 0 }}>
            {column.name}: {column.dtype}
          </Badge>
        ))}
      </Group>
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
  getColumnFilterValue: (columnId: string) => unknown;
  setColumnFilter: (columnId: string, value: unknown) => void;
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
  store: FacetStore;
}): FacetEntry[] {
  const { kind, dtype, columnId, rows, store } = args;
  const faceted = rawFacetedMap(store, columnId);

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

function ColumnFacetCard({
  label,
  columnId,
  kind,
  dtype,
  rows,
  previewTotalRows,
  store,
  listMaxHeight,
}: {
  label: string;
  columnId: string;
  kind: FacetKind;
  dtype: string;
  rows: Row[];
  previewTotalRows?: number;
  store: FacetStore;
  listMaxHeight: number;
}) {
  const currentValue = store.getColumnFilterValue(columnId);
  const entries = buildFacetEntries({ kind, dtype, columnId, rows, store });
  const maxTotal = Math.max(1, ...entries.map((e) => e.total));
  const truncated = previewTotalRows !== undefined && previewTotalRows > rows.length;

  const selectEntry = (entry: FacetEntry) => {
    const isActive =
      currentValue !== undefined && JSON.stringify(currentValue) === JSON.stringify(entry.value);
    store.setColumnFilter(columnId, isActive ? undefined : entry.value);
  };

  return (
    <Paper withBorder radius="sm" p="xs" style={{ flex: "0 0 260px", width: 260 }}>
          <Group justify="space-between" gap="xs" wrap="nowrap">
            <Text size="xs" fw={600} truncate>
              {label}
            </Text>
            {currentValue !== undefined && (
              <Button
                size="xs"
                variant="subtle"
                onClick={() => store.setColumnFilter(columnId, undefined)}
              >
                Clear
              </Button>
            )}
          </Group>
          <Text size="xs" c="dimmed">
            {entries.length} value{entries.length === 1 ? "" : "s"} · {formatCount(rows.length)}{" "}
            preview rows
            {truncated ? ` of ${formatCount(previewTotalRows)}` : ""}
          </Text>
          <div style={{ maxHeight: listMaxHeight, overflowY: "auto", marginTop: 4 }}>
            {entries.length === 0 ? (
              <Text size="xs" c="dimmed" p="xs">
                No values
              </Text>
            ) : (
              entries.map((entry) => {
                const isActive =
                  currentValue !== undefined &&
                  JSON.stringify(currentValue) === JSON.stringify(entry.value);
                // Faceted counts exclude this column's own filter, which
                // would paint every row blue after a selection. While this
                // column has an active filter, only the selected row keeps
                // its blue bar; the rest show gray (total) only.
                const effectiveFiltered =
                  currentValue === undefined || isActive ? entry.filtered : 0;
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
                          fontSize: 10,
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
}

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
