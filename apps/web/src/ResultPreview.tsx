import type { ReactNode } from "react";
import { Badge, Group, NumberFormatter, Text } from "@mantine/core";
import { DataGrid, useDataGrid } from "@mantine/data-grid";
import type { PreviewPayload } from "@polar-sextant/flow";

type Row = Record<string, unknown>;

const NUMERIC_DTYPE = /Int|UInt|Float|Decimal/i;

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
  fileName = "preview",
}: {
  payload: PreviewPayload;
  fileName?: string;
}) {
  const columns = payload.schema.map((column) => ({
    accessorKey: column.name,
    header: column.name,
    enableSorting: true,
    meta: NUMERIC_DTYPE.test(column.dtype) ? { align: "end" as const } : undefined,
    cell: ({ getValue }: { getValue: () => unknown }) => formatCell(getValue()),
  }));

  const store = useDataGrid({
    data: payload.rows,
    columns,
    getRowId: (_row: Row, index: number) => String(index),
    pageSize: 10,
    size: "xs",
    withGlobalFilter: true,
    withColumnVisibility: true,
  });

  return (
    <div>
      <DataGrid store={store} highlightOnHover minHeight={96}>
        <DataGrid.Toolbar>
          <DataGrid.GlobalFilter placeholder="Filter preview…" />
          <div style={{ flex: 1 }} />
          <DataGrid.ColumnVisibilityToggle />
          <DataGrid.ExportButton fileName={fileName} />
        </DataGrid.Toolbar>
        <DataGrid.Footer statusFormat="long" />
      </DataGrid>

      <Group gap="xs" mt="sm">
        <Text size="sm" c="dimmed">
          Schema:
        </Text>
        {payload.schema.map((column) => (
          <Badge key={column.name} variant="light" color="gray">
            {column.name}: {column.dtype}
          </Badge>
        ))}
      </Group>
    </div>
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
