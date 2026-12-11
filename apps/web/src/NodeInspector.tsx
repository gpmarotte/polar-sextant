import { useState } from "react";
import {
  ActionIcon,
  Button,
  Group,
  MultiSelect,
  NumberInput,
  Select,
  Stack,
  Switch,
  Text,
  Textarea,
  TextInput,
} from "@mantine/core";
import type {
  AggFn,
  BinaryOp,
  CastDtype,
  DbConnectionInfo,
  DerivedColumn,
  FilterCondition,
  FilterOp,
  FlowNode,
  JoinHow,
  FileInfo,
  Operand,
} from "@polar-sextant/flow";
import type { GraphNode } from "./flowGraph";
import { KIND_META } from "./flowGraph";

export interface NodeInspectorProps {
  node: GraphNode;
  uploads: FileInfo[];
  connections: DbConnectionInfo[];
  /** Column names available at this node's input (for pickers). */
  columnNames: string[];
  onApply: (nodeId: string, flowData: Record<string, unknown>) => void;
  onPreview: (nodeId: string) => void;
  onDelete: (nodeId: string) => void;
  previewLoading: boolean;
}

type DataOf<K extends FlowNode["type"]> = Extract<FlowNode, { type: K }>["data"];

function ApplyButton({ onClick }: { onClick: () => void }) {
  return (
    <Button fullWidth onClick={onClick}>
      Apply settings
    </Button>
  );
}

function RemoveButton({ onClick, label }: { onClick: () => void; label: string }) {
  return (
    <ActionIcon variant="light" color="red" onClick={onClick} aria-label={label}>
      ✕
    </ActionIcon>
  );
}

/** Parse a text-input literal: booleans/numbers become typed values. */
function parseLiteral(text: string): string | number | boolean {
  const trimmed = text.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  return trimmed;
}

function valueToText(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (Array.isArray(value)) return value.map(valueToText).join(", ");
  return String(value);
}

function ColumnPicker({
  value,
  onChange,
  options,
  label,
  placeholder,
}: {
  value: string;
  onChange: (value: string) => void;
  options: string[];
  label?: string;
  placeholder?: string;
}) {
  if (options.length === 0) {
    return (
      <TextInput
        label={label}
        placeholder={placeholder ?? "column"}
        value={value}
        onChange={(e) => onChange(e.currentTarget.value)}
      />
    );
  }
  return (
    <Select
      label={label}
      placeholder={placeholder ?? "column"}
      searchable
      data={options}
      value={value || null}
      onChange={(v) => onChange(v ?? "")}
    />
  );
}

const OP_OPTIONS: Array<{ value: FilterOp; label: string }> = [
  { value: "eq", label: "= equals" },
  { value: "neq", label: "≠ not equals" },
  { value: "gt", label: "> greater than" },
  { value: "gte", label: "≥ ≥" },
  { value: "lt", label: "< less than" },
  { value: "lte", label: "≤ ≤" },
  { value: "in", label: "in (list)" },
  { value: "isNull", label: "is null" },
  { value: "notNull", label: "is not null" },
];

interface ConditionDraft {
  column: string;
  op: FilterOp;
  valueText: string;
}

function conditionsToDrafts(conditions: FilterCondition[]): ConditionDraft[] {
  return conditions.map((c) => ({
    column: c.column,
    op: c.op,
    valueText: valueToText(c.value),
  }));
}

function draftsToConditions(drafts: ConditionDraft[]): FilterCondition[] {
  return drafts.map((c) => {
    if (c.op === "isNull" || c.op === "notNull") return { column: c.column, op: c.op };
    if (c.op === "in") {
      return {
        column: c.column,
        op: c.op,
        value: c.valueText.split(",").map((part) => parseLiteral(part)).filter((v) => v !== ""),
      };
    }
    return { column: c.column, op: c.op, value: parseLiteral(c.valueText) };
  });
}

function ConditionsEditor({
  drafts,
  onChange,
  columnNames,
}: {
  drafts: ConditionDraft[];
  onChange: (drafts: ConditionDraft[]) => void;
  columnNames: string[];
}) {
  const update = (index: number, patch: Partial<ConditionDraft>) =>
    onChange(drafts.map((c, i) => (i === index ? { ...c, ...patch } : c)));

  return (
    <Stack gap="sm">
      {drafts.map((condition, i) => (
        <Group key={i} gap="xs" align="flex-end" wrap="nowrap">
          <ColumnPicker
            value={condition.column}
            options={columnNames}
            onChange={(v) => update(i, { column: v })}
          />
          <Select
            w={130}
            data={OP_OPTIONS}
            value={condition.op}
            onChange={(v) => update(i, { op: (v as FilterOp) ?? "eq" })}
          />
          <TextInput
            style={{ flex: 1 }}
            placeholder={condition.op === "in" ? "a, b, c" : "value"}
            disabled={condition.op === "isNull" || condition.op === "notNull"}
            value={condition.valueText}
            onChange={(e) => update(i, { valueText: e.currentTarget.value })}
          />
          <RemoveButton
            label="Remove condition"
            onClick={() => onChange(drafts.filter((_, j) => j !== i))}
          />
        </Group>
      ))}
      <Button
        variant="light"
        onClick={() =>
          onChange([
            ...drafts,
            { column: columnNames[0] ?? "", op: "eq", valueText: "" },
          ])
        }
      >
        + Add condition (AND)
      </Button>
    </Stack>
  );
}

function FilterForm({
  initial,
  columnNames,
  onApply,
}: {
  initial: DataOf<"filter">;
  columnNames: string[];
  onApply: (data: Record<string, unknown>) => void;
}) {
  const [drafts, setDrafts] = useState<ConditionDraft[]>(() =>
    conditionsToDrafts(initial.conditions),
  );
  return (
    <Stack gap="sm">
      <ConditionsEditor drafts={drafts} onChange={setDrafts} columnNames={columnNames} />
      <ApplyButton onClick={() => onApply({ conditions: draftsToConditions(drafts) })} />
    </Stack>
  );
}

function SplitForm({
  initial,
  columnNames,
  onApply,
}: {
  initial: DataOf<"split">;
  columnNames: string[];
  onApply: (data: Record<string, unknown>) => void;
}) {
  const [drafts, setDrafts] = useState<ConditionDraft[]>(() =>
    conditionsToDrafts(initial.conditions),
  );
  return (
    <Stack gap="sm">
      <Text size="xs" c="dimmed">
        Rows matching all conditions go to the <b>matching</b> output (top
        table handle on the right); the rest go to <b>rest</b> (bottom table
        handle on the right).
      </Text>
      <ConditionsEditor drafts={drafts} onChange={setDrafts} columnNames={columnNames} />
      <ApplyButton onClick={() => onApply({ conditions: draftsToConditions(drafts) })} />
    </Stack>
  );
}

function SelectForm({
  initial,
  columnNames,
  onApply,
}: {
  initial: DataOf<"select">;
  columnNames: string[];
  onApply: (data: Record<string, unknown>) => void;
}) {
  const [columns, setColumns] = useState(initial.columns.map((c) => ({ ...c, alias: c.alias ?? "" })));
  const update = (index: number, patch: Partial<{ name: string; alias: string }>) =>
    setColumns((prev) => prev.map((c, i) => (i === index ? { ...c, ...patch } : c)));

  return (
    <Stack gap="sm">
      {columns.map((column, i) => (
        <Group key={i} gap="xs" align="flex-end" wrap="nowrap">
          <ColumnPicker
            value={column.name}
            options={columnNames}
            onChange={(v) => update(i, { name: v })}
          />
          <TextInput
            style={{ flex: 1 }}
            placeholder="alias (optional)"
            value={column.alias}
            onChange={(e) => update(i, { alias: e.currentTarget.value })}
          />
          <RemoveButton
            label="Remove column"
            onClick={() => setColumns((prev) => prev.filter((_, j) => j !== i))}
          />
        </Group>
      ))}
      <Button
        variant="light"
        onClick={() => setColumns((prev) => [...prev, { name: columnNames[0] ?? "", alias: "" }])}
      >
        + Add column
      </Button>
      <ApplyButton
        onClick={() =>
          onApply({
            columns: columns.map((c) => (c.alias.trim() ? { name: c.name, alias: c.alias.trim() } : { name: c.name })),
          })
        }
      />
    </Stack>
  );
}

interface OperandDraft {
  kind: "column" | "literal";
  column: string;
  text: string;
}

function operandToDraft(operand: Operand): OperandDraft {
  return operand.kind === "column"
    ? { kind: "column", column: operand.column, text: "" }
    : { kind: "literal", column: "", text: valueToText(operand.value) };
}

function draftToOperand(draft: OperandDraft): Operand {
  return draft.kind === "column"
    ? { kind: "column", column: draft.column }
    : { kind: "literal", value: parseLiteral(draft.text) };
}

function OperandEditor({
  label,
  draft,
  options,
  onChange,
}: {
  label: string;
  draft: OperandDraft;
  options: string[];
  onChange: (draft: OperandDraft) => void;
}) {
  return (
    <Group gap="xs" align="flex-end" wrap="nowrap">
      <Select
        label={label}
        w={105}
        data={[
          { value: "column", label: "Column" },
          { value: "literal", label: "Literal" },
        ]}
        value={draft.kind}
        onChange={(v) => onChange({ ...draft, kind: (v as OperandDraft["kind"]) ?? "column" })}
      />
      {draft.kind === "column" ? (
        <ColumnPicker
          value={draft.column}
          options={options}
          onChange={(column) => onChange({ ...draft, column })}
        />
      ) : (
        <TextInput
          style={{ flex: 1 }}
          placeholder="value"
          value={draft.text}
          onChange={(e) => onChange({ ...draft, text: e.currentTarget.value })}
        />
      )}
    </Group>
  );
}

type ExprMode = "binary" | "cast" | "column" | "literal";

interface DerivedDraft {
  alias: string;
  mode: ExprMode;
  column: string;
  dtype: CastDtype;
  op: BinaryOp;
  left: OperandDraft;
  right: OperandDraft;
  literalText: string;
}

function derivedToDraft(column: DerivedColumn, fallbackCol: string): DerivedDraft {
  const base: DerivedDraft = {
    alias: column.alias,
    mode: "column",
    column: fallbackCol,
    dtype: "Float64",
    op: "add",
    left: { kind: "column", column: fallbackCol, text: "" },
    right: { kind: "literal", column: "", text: "1" },
    literalText: "",
  };
  switch (column.expr.kind) {
    case "column":
      return { ...base, mode: "column", column: column.expr.column };
    case "literal":
      return { ...base, mode: "literal", literalText: valueToText(column.expr.value) };
    case "cast":
      return { ...base, mode: "cast", column: column.expr.column, dtype: column.expr.dtype };
    case "binary":
      return {
        ...base,
        mode: "binary",
        op: column.expr.op,
        left: operandToDraft(column.expr.left),
        right: operandToDraft(column.expr.right),
      };
  }
}

function draftToDerived(draft: DerivedDraft): DerivedColumn {
  switch (draft.mode) {
    case "column":
      return { alias: draft.alias, expr: { kind: "column", column: draft.column } };
    case "literal":
      return {
        alias: draft.alias,
        expr: { kind: "literal", value: parseLiteral(draft.literalText) },
      };
    case "cast":
      return {
        alias: draft.alias,
        expr: { kind: "cast", column: draft.column, dtype: draft.dtype },
      };
    case "binary":
      return {
        alias: draft.alias,
        expr: {
          kind: "binary",
          op: draft.op,
          left: draftToOperand(draft.left),
          right: draftToOperand(draft.right),
        },
      };
  }
}

const CAST_OPTIONS: Array<{ value: CastDtype; label: string }> = [
  { value: "Int64", label: "Int64" },
  { value: "UInt64", label: "UInt64" },
  { value: "Float64", label: "Float64" },
  { value: "String", label: "String" },
  { value: "Bool", label: "Boolean" },
  { value: "Date", label: "Date" },
];

function WithColumnForm({
  initial,
  columnNames,
  onApply,
}: {
  initial: DataOf<"withColumn">;
  columnNames: string[];
  onApply: (data: Record<string, unknown>) => void;
}) {
  const [rows, setRows] = useState<DerivedDraft[]>(() =>
    initial.columns.map((c) => derivedToDraft(c, columnNames[0] ?? "")),
  );
  const update = (index: number, patch: Partial<DerivedDraft>) =>
    setRows((prev) => prev.map((r, i) => (i === index ? { ...r, ...patch } : r)));

  return (
    <Stack gap="sm">
      {rows.map((row, i) => (
        <Stack
          key={i}
          gap="xs"
          p="xs"
          style={{
            border: "1px solid var(--mantine-color-gray-3)",
            borderRadius: 8,
          }}
        >
          <Group justify="space-between" align="flex-end" wrap="nowrap">
            <TextInput
              label="New column"
              w={150}
              value={row.alias}
              onChange={(e) => update(i, { alias: e.currentTarget.value })}
            />
            <RemoveButton
              label="Remove derived column"
              onClick={() => setRows((prev) => prev.filter((_, j) => j !== i))}
            />
          </Group>
          <Select
            label="Expression"
            data={[
              { value: "binary", label: "Binary (a OP b)" },
              { value: "cast", label: "Cast column" },
              { value: "column", label: "Copy column" },
              { value: "literal", label: "Literal value" },
            ]}
            value={row.mode}
            onChange={(v) => update(i, { mode: (v as ExprMode) ?? "binary" })}
          />
          {row.mode === "binary" && (
            <Stack gap="xs">
              <OperandEditor
                label="Left"
                draft={row.left}
                options={columnNames}
                onChange={(left) => update(i, { left })}
              />
              <Select
                label="Operator"
                w={110}
                data={[
                  { value: "add", label: "+" },
                  { value: "sub", label: "−" },
                  { value: "mul", label: "×" },
                  { value: "div", label: "÷" },
                ]}
                value={row.op}
                onChange={(v) => update(i, { op: (v as BinaryOp) ?? "add" })}
              />
              <OperandEditor
                label="Right"
                draft={row.right}
                options={columnNames}
                onChange={(right) => update(i, { right })}
              />
            </Stack>
          )}
          {row.mode === "cast" && (
            <Stack gap="xs">
              <ColumnPicker
                label="Column"
                value={row.column}
                options={columnNames}
                onChange={(column) => update(i, { column })}
              />
              <Select
                label="Cast to"
                data={CAST_OPTIONS}
                value={row.dtype}
                onChange={(v) => update(i, { dtype: (v as CastDtype) ?? "Float64" })}
              />
            </Stack>
          )}
          {row.mode === "column" && (
            <ColumnPicker
              label="Column"
              value={row.column}
              options={columnNames}
              onChange={(column) => update(i, { column })}
            />
          )}
          {row.mode === "literal" && (
            <TextInput
              label="Literal value"
              placeholder="value"
              value={row.literalText}
              onChange={(e) => update(i, { literalText: e.currentTarget.value })}
            />
          )}
        </Stack>
      ))}
      <Button
        variant="light"
        onClick={() =>
          setRows((prev) => [
            ...prev,
            derivedToDraft(
              {
                alias: `derived${prev.length + 1}`,
                expr: {
                  kind: "binary",
                  op: "add",
                  left: { kind: "column", column: columnNames[0] ?? "" },
                  right: { kind: "literal", value: 1 },
                },
              },
              columnNames[0] ?? "",
            ),
          ])
        }
      >
        + Add derived column
      </Button>
      <ApplyButton onClick={() => onApply({ columns: rows.map(draftToDerived) })} />
    </Stack>
  );
}

function SortForm({
  initial,
  columnNames,
  onApply,
}: {
  initial: DataOf<"sort">;
  columnNames: string[];
  onApply: (data: Record<string, unknown>) => void;
}) {
  const [by, setBy] = useState(initial.by.map((k) => ({ ...k })));
  const update = (index: number, patch: Partial<{ column: string; descending: boolean }>) =>
    setBy((prev) => prev.map((k, i) => (i === index ? { ...k, ...patch } : k)));

  return (
    <Stack gap="sm">
      {by.map((key, i) => (
        <Group key={i} gap="xs" align="flex-end" wrap="nowrap">
          <ColumnPicker
            value={key.column}
            options={columnNames}
            onChange={(v) => update(i, { column: v })}
          />
          <Switch
            label="Desc"
            checked={key.descending}
            onChange={(e) => update(i, { descending: e.currentTarget.checked })}
          />
          <RemoveButton
            label="Remove sort key"
            onClick={() => setBy((prev) => prev.filter((_, j) => j !== i))}
          />
        </Group>
      ))}
      <Button
        variant="light"
        onClick={() => setBy((prev) => [...prev, { column: columnNames[0] ?? "", descending: false }])}
      >
        + Add sort key
      </Button>
      <ApplyButton onClick={() => onApply({ by })} />
    </Stack>
  );
}

const AGG_OPTIONS: Array<{ value: AggFn; label: string }> = [
  { value: "sum", label: "sum" },
  { value: "mean", label: "mean" },
  { value: "min", label: "min" },
  { value: "max", label: "max" },
  { value: "count", label: "count" },
  { value: "first", label: "first" },
  { value: "last", label: "last" },
];

interface AggDraft {
  column: string;
  fn: AggFn;
  alias: string;
}

function GroupByForm({
  initial,
  columnNames,
  onApply,
}: {
  initial: DataOf<"groupBy">;
  columnNames: string[];
  onApply: (data: Record<string, unknown>) => void;
}) {
  const [keys, setKeys] = useState<string[]>(initial.keys ?? []);
  const [aggs, setAggs] = useState<AggDraft[]>(
    initial.aggregations.map((a) => ({ column: a.column ?? "", fn: a.fn, alias: a.alias })),
  );
  const update = (index: number, patch: Partial<AggDraft>) =>
    setAggs((prev) => prev.map((a, i) => (i === index ? { ...a, ...patch } : a)));

  return (
    <Stack gap="sm">
      <MultiSelect
        label="Group keys"
        placeholder="Pick columns (empty = whole frame)"
        searchable
        data={columnNames}
        value={keys}
        onChange={setKeys}
      />
      <Text size="sm" fw={600}>
        Aggregations
      </Text>
      {aggs.map((agg, i) => (
        <Group key={i} gap="xs" align="flex-end" wrap="nowrap">
          <Select
            w={95}
            data={AGG_OPTIONS}
            value={agg.fn}
            onChange={(v) => update(i, { fn: (v as AggFn) ?? "count" })}
          />
          <ColumnPicker
            value={agg.column}
            options={columnNames}
            placeholder={agg.fn === "count" ? "count (*)" : "column"}
            onChange={(v) => update(i, { column: v })}
          />
          <TextInput
            style={{ flex: 1 }}
            placeholder="alias"
            value={agg.alias}
            onChange={(e) => update(i, { alias: e.currentTarget.value })}
          />
          <RemoveButton
            label="Remove aggregation"
            onClick={() => setAggs((prev) => prev.filter((_, j) => j !== i))}
          />
        </Group>
      ))}
      <Button
        variant="light"
        onClick={() =>
          setAggs((prev) => [...prev, { column: columnNames[0] ?? "", fn: "count", alias: "n" }])
        }
      >
        + Add aggregation
      </Button>
      <ApplyButton
        onClick={() =>
          onApply({
            keys,
            aggregations: aggs.map((a) => ({
              fn: a.fn,
              alias: a.alias,
              ...(a.column ? { column: a.column } : {}),
            })),
          })
        }
      />
    </Stack>
  );
}

function JoinForm({
  initial,
  columnNames,
  onApply,
}: {
  initial: DataOf<"join">;
  columnNames: string[];
  onApply: (data: Record<string, unknown>) => void;
}) {
  const [on, setOn] = useState<string[]>(initial.on ?? []);
  const [how, setHow] = useState<JoinHow>(initial.how ?? "left");
  return (
    <Stack gap="sm">
      <MultiSelect
        label="Join keys (same name both sides)"
        placeholder="Pick key columns"
        searchable
        data={columnNames}
        value={on}
        onChange={setOn}
      />
      <Select
        label="Join type"
        data={[
          { value: "inner", label: "inner" },
          { value: "left", label: "left" },
          { value: "right", label: "right" },
          { value: "full", label: "full (outer)" },
        ]}
        value={how}
        onChange={(v) => setHow((v as JoinHow) ?? "left")}
      />
      <Text size="xs" c="dimmed">
        Main input: left handle. Right input: bottom handle of the join node.
      </Text>
      <ApplyButton onClick={() => onApply({ on, how })} />
    </Stack>
  );
}

function LimitForm({
  initial,
  onApply,
}: {
  initial: DataOf<"limit">;
  onApply: (data: Record<string, unknown>) => void;
}) {
  const [n, setN] = useState<number>(initial.n ?? 100);
  return (
    <Stack gap="sm">
      <NumberInput
        label="Max rows"
        min={1}
        value={n}
        onChange={(v) => setN(typeof v === "number" ? v : Number(v) || 0)}
      />
      <ApplyButton onClick={() => onApply({ n })} />
    </Stack>
  );
}

function SourceForm({
  initial,
  uploads,
  connections,
  onApply,
}: {
  initial: DataOf<"source">;
  uploads: FileInfo[];
  connections: DbConnectionInfo[];
  onApply: (data: Record<string, unknown>) => void;
}) {
  const initialKey =
    "connectionId" in initial ? `pg:${initial.connectionId}` : `file:${initial.fileId}`;
  const [entryKey, setEntryKey] = useState(initialKey);
  const [query, setQuery] = useState(
    "connectionId" in initial ? initial.query : "SELECT * FROM my_table",
  );
  if (uploads.length === 0 && connections.length === 0) {
    return (
      <Text size="sm">
        Upload a file or add a database connection in the Sources vault (left
        panel) first.
      </Text>
    );
  }
  const known =
    uploads.some((u) => `file:${u.fileId}` === entryKey) ||
    connections.some((c) => `pg:${c.id}` === entryKey);
  const isPg = entryKey.startsWith("pg:");
  return (
    <Stack gap="sm">
      <Select
        label="Vault entry"
        placeholder="Pick a file or connection"
        data={[
          {
            group: "Files",
            items: uploads.map((u) => ({
              value: `file:${u.fileId}`,
              label: `${u.fileName} (${u.shape.rows}×${u.shape.columns})`,
            })),
          },
          {
            group: "Postgres",
            items: connections.map((c) => ({
              value: `pg:${c.id}`,
              label: `${c.name} (${c.user}@${c.host}:${c.port}/${c.database})`,
            })),
          },
        ]}
        value={known ? entryKey : null}
        onChange={(v) => setEntryKey(v ?? "")}
      />
      {isPg && (
        <Textarea
          label="SQL query"
          autosize
          minRows={3}
          value={query}
          onChange={(e) => setQuery(e.currentTarget.value)}
        />
      )}
      <ApplyButton
        onClick={() =>
          isPg
            ? onApply({ connectionId: entryKey.slice(3), query: query.trim() })
            : onApply({ fileId: entryKey.slice(5) })
        }
      />
    </Stack>
  );
}

export function NodeInspector({
  node,
  uploads,
  connections,
  columnNames,
  onApply,
  onPreview,
  onDelete,
  previewLoading,
}: NodeInspectorProps) {
  const kind = node.data.kind;
  const flowData = node.data.flowData;
  const apply = (data: Record<string, unknown>) => onApply(node.id, data);

  return (
    <Stack gap="sm">
      <Group justify="space-between">
        <Text fw={700}>{KIND_META[kind].label}</Text>
        <Text size="xs" c="dimmed">
          {node.id}
        </Text>
      </Group>

      {kind === "source" && (
        <SourceForm
          initial={flowData as DataOf<"source">}
          uploads={uploads}
          connections={connections}
          onApply={apply}
        />
      )}
      {kind === "filter" && (
        <FilterForm initial={flowData as DataOf<"filter">} columnNames={columnNames} onApply={apply} />
      )}
      {kind === "select" && (
        <SelectForm initial={flowData as DataOf<"select">} columnNames={columnNames} onApply={apply} />
      )}
      {kind === "withColumn" && (
        <WithColumnForm initial={flowData as DataOf<"withColumn">} columnNames={columnNames} onApply={apply} />
      )}
      {kind === "split" && (
        <SplitForm initial={flowData as DataOf<"split">} columnNames={columnNames} onApply={apply} />
      )}
      {kind === "union" && (
        <Text size="sm" c="dimmed">
          Concatenates both table inputs (left = main, lower-left = right).
          Schemas must match. Chain unions for more than two inputs.
        </Text>
      )}
      {(kind === "and" || kind === "or" || kind === "xor" || kind === "not") && (
        <Text size="sm" c="dimmed">
          Pure logic gate over dependency (green arrow) signals — no data
          frame.{" "}
          {kind === "and" && "Active only when every incoming signal is active."}
          {kind === "or" && "Active when at least one incoming signal is active."}
          {kind === "xor" && "Active when an odd number of incoming signals are active."}
          {kind === "not" && "Active when its single incoming signal is inactive."}{" "}
          {typeof node.data.signalOut === "boolean" && (
            <>
              Last run: <b>{node.data.signalOut ? "active" : "inactive"}</b>.
            </>
          )}
        </Text>
      )}
      {kind === "sort" && (
        <SortForm initial={flowData as DataOf<"sort">} columnNames={columnNames} onApply={apply} />
      )}
      {kind === "groupBy" && (
        <GroupByForm initial={flowData as DataOf<"groupBy">} columnNames={columnNames} onApply={apply} />
      )}
      {kind === "join" && (
        <JoinForm initial={flowData as DataOf<"join">} columnNames={columnNames} onApply={apply} />
      )}
      {kind === "limit" && <LimitForm initial={flowData as DataOf<"limit">} onApply={apply} />}
      {kind === "output" && (
        <Text size="sm" c="dimmed">
          Terminal node — running the flow previews its input here. Exactly one
          output node must exist.
        </Text>
      )}

      <Group grow>
        <Button variant="light" loading={previewLoading} onClick={() => onPreview(node.id)}>
          Preview node
        </Button>
        <Button variant="subtle" color="red" onClick={() => onDelete(node.id)}>
          Delete node
        </Button>
      </Group>
    </Stack>
  );
}
