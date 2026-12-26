import { useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import {
  ActionIcon,
  Alert,
  Autocomplete,
  Button,
  Checkbox,
  Divider,
  Group,
  Loader,
  MultiSelect,
  NumberInput,
  SegmentedControl,
  Select,
  Stack,
  Switch,
  Text,
  Textarea,
  TextInput,
  TreeSelect,
} from "@mantine/core";
import type { TreeNodeData } from "@mantine/core";
import type {
  AggFn,
  BinaryOp,
  CastDtype,
  ColumnFilterCondition,
  ColumnFilterMode,
  ColumnFilterOp,
  ColumnSchema,
  DbConnectionInfo,
  DbObjectInfo,
  DbObjectType,
  DerivedColumn,
  ExportFormat,
  FilterCondition,
  FilterOp,
  Flow,
  FlowNode,
  FlowParameter,
  FlowParameterType,
  FlowParameterValue,
  ForEachRowBinding,
  ForEachRowData,
  IfQuantifier,
  JoinHow,
  FileInfo,
  Operand,
  PivotAggFn,
  RunFlowBinding,
  RunFlowData,
} from "@polar-sextant/flow";
import {
  extractSqlParameterRefs,
  normalizeFilterValue,
  sanitizeWriteFileName,
  writeFileNameWithExtension,
} from "@polar-sextant/flow";
import {
  IconCheck,
  IconChevronRight,
  IconEye,
  IconRefresh,
  IconSchema,
  IconTable,
} from "@tabler/icons-react";
import {
  InsertTableSchema,
  NODE_DESCRIPTION_MAX_LENGTH,
} from "@polar-sextant/flow";
import {
  fetchConnectionColumns,
  fetchConnectionObjects,
  fetchConnectionTables,
} from "./api";
import type { GraphNode } from "./flowGraph";
import {
  KIND_META,
  connectionDetail,
  connectionKindLabel,
  nodeDisplayName,
} from "./flowGraph";

export interface NodeInspectorProps {
  projectId: string;
  node: GraphNode;
  uploads: FileInfo[];
  connections: DbConnectionInfo[];
  /** Flow-global parameters available as filter, split, or column filter `$param` values. */
  parameters: FlowParameter[];
  /** Column names available at this node's input (for pickers). */
  columnNames: string[];
  /** Column names available at a join node's right input (for key mapping). */
  rightColumnNames?: string[];
  /** Input columns with dtypes (drives which filter operators are offered). */
  inputSchema: ColumnSchema[];
  onApply: (nodeId: string, flowData: Record<string, unknown>) => void;
  /** Update the node's optional short description. */
  onDescriptionChange: (nodeId: string, description: string) => void;
  onPreview: (nodeId: string) => void;
  onDelete: (nodeId: string) => void;
  previewLoading: boolean;
  /** Saved flows in the active project (picker for Run Flow nodes). */
  savedFlows?: Array<{ id: string; name: string; updatedAt: string }>;
  /** Saved flow definitions keyed by id (drives Run Flow binding editors). */
  flowDefinitions?: Readonly<Record<string, Flow>>;
}

type DataOf<K extends FlowNode["type"]> = Extract<FlowNode, { type: K }>["data"];

/**
 * Local editable buffer that commits every change immediately via `onApply`.
 * The buffer preserves transient text states (e.g. a trailing comma while
 * typing a list); it only re-syncs from props when the node data changed
 * externally (undo/redo, preview reset) rather than from our own apply.
 */
function useAutoAppliedState<T>(
  initial: T,
  toData: (draft: T) => Record<string, unknown>,
  onApply: (data: Record<string, unknown>) => void,
) {
  const [draft, setDraft] = useState<T>(initial);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const initialJsonRef = useRef(JSON.stringify(initial));
  const committedJsonRef = useRef<string | null>(null);
  useEffect(() => {
    const incoming = JSON.stringify(initial);
    if (incoming === initialJsonRef.current) return;
    initialJsonRef.current = incoming;
    if (incoming !== committedJsonRef.current) {
      draftRef.current = initial;
      setDraft(initial);
    }
  }, [initial]);
  const update = (next: T | ((prev: T) => T)) => {
    const value =
      typeof next === "function" ? (next as (prev: T) => T)(draftRef.current) : next;
    draftRef.current = value;
    setDraft(value);
    const data = toData(value);
    committedJsonRef.current = JSON.stringify(data);
    onApply(data);
  };
  return [draft, update] as const;
}

function RemoveButton({ onClick, label }: { onClick: () => void; label: string }) {
  return (
    <ActionIcon
      variant="light"
      color="red"
      onClick={onClick}
      aria-label={label}
      title={label}
    >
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
  ariaLabel,
  style,
}: {
  value: string;
  onChange: (value: string) => void;
  options: string[];
  label?: string;
  placeholder?: string;
  ariaLabel?: string;
  style?: CSSProperties;
}) {
  const accessibleName = ariaLabel ?? label ?? placeholder ?? "Column";
  if (options.length === 0) {
    return (
      <TextInput
        style={style}
        label={label}
        aria-label={accessibleName}
        placeholder={placeholder ?? "column"}
        value={value}
        onChange={(e) => onChange(e.currentTarget.value)}
      />
    );
  }
  return (
    <Select
      style={style}
      label={label}
      aria-label={accessibleName}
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
  { value: "contains", label: "contains" },
  { value: "notContains", label: "doesn't contain" },
  { value: "startsWith", label: "starts with" },
  { value: "endsWith", label: "ends with" },
  { value: "gt", label: "> greater than" },
  { value: "gte", label: "≥ greater or equal than" },
  { value: "lt", label: "< less than" },
  { value: "lte", label: "≤ less or equal than" },
  { value: "in", label: "in (list)" },
  { value: "isNull", label: "is null" },
  { value: "notNull", label: "is not null" },
];

type ColumnCategory = "string" | "numeric" | "temporal" | "boolean" | "other";

function columnCategory(dtype: string | undefined): ColumnCategory {
  if (!dtype) return "other";
  if (/^(String|Utf8)$/i.test(dtype)) return "string";
  if (/Bool/.test(dtype)) return "boolean";
  if (/Date|Time/.test(dtype)) return "temporal";
  if (/Int|UInt|Float|Decimal/.test(dtype)) return "numeric";
  return "other";
}

const COMPARISON_OPS: FilterOp[] = [
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
  "isNull",
  "notNull",
];

const OPS_BY_CATEGORY: Record<ColumnCategory, FilterOp[]> = {
  string: [
    "eq",
    "neq",
    "contains",
    "notContains",
    "startsWith",
    "endsWith",
    "gt",
    "gte",
    "lt",
    "lte",
    "in",
    "isNull",
    "notNull",
  ],
  numeric: COMPARISON_OPS,
  temporal: COMPARISON_OPS,
  boolean: ["eq", "neq", "isNull", "notNull"],
  other: COMPARISON_OPS,
};

/**
 * Operators offered for a column, by its dtype. Null when the column's
 * dtype is unknown (no schema yet) — callers then offer every operator and
 * keep whatever op is already saved.
 */
function opsForColumn(schema: ColumnSchema[], column: string): FilterOp[] | null {
  const entry = schema.find((c) => c.name === column);
  if (!entry) return null;
  return OPS_BY_CATEGORY[columnCategory(entry.dtype)];
}

interface ConditionDraft {
  column: string;
  op: FilterOp;
  /** Whether the comparison value is an inline literal or a `$param` ref. */
  source: "literal" | "param";
  paramName: string;
  valueText: string;
}

const STRING_ONLY_OPS: ReadonlySet<FilterOp> = new Set([
  "contains",
  "notContains",
  "startsWith",
  "endsWith",
]);

/** Parameters whose declared type fits a filter op (mirrors validateFlow). */
function compatibleParameters(
  parameters: FlowParameter[],
  op: FilterOp,
): FlowParameter[] {
  if (op === "isNull" || op === "notNull") return [];
  if (op === "in") return parameters.filter((p) => p.type.endsWith("[]"));
  if (STRING_ONLY_OPS.has(op)) return parameters.filter((p) => p.type === "string");
  return parameters.filter((p) => !p.type.endsWith("[]"));
}

function conditionsToDrafts(
  conditions: FilterCondition[],
  schema: ColumnSchema[] = [],
): ConditionDraft[] {
  return conditions.map((c) => {
    const allowed = opsForColumn(schema, c.column);
    const op = allowed === null || allowed.includes(c.op) ? c.op : "eq";
    const normalized = normalizeFilterValue(c.value);
    if (normalized?.kind === "param") {
      return {
        column: c.column,
        op,
        source: "param" as const,
        paramName: normalized.name,
        valueText: "",
      };
    }
    return {
      column: c.column,
      // Fall back to eq when the saved op doesn't apply to the column type.
      op,
      source: "literal" as const,
      paramName: "",
      valueText: valueToText(normalized?.value),
    };
  });
}

function draftsToConditions(drafts: ConditionDraft[]): FilterCondition[] {
  return drafts.map((c) => {
    if (c.op === "isNull" || c.op === "notNull") return { column: c.column, op: c.op };
    if (c.source === "param" && c.paramName.trim()) {
      return {
        column: c.column,
        op: c.op,
        value: { kind: "param", name: c.paramName.trim() },
      };
    }
    if (c.op === "in") {
      return {
        column: c.column,
        op: c.op,
        value: {
          kind: "literal",
          value: c.valueText
            .split(",")
            .map((part) => parseLiteral(part))
            .filter((v) => v !== ""),
        },
      };
    }
    return {
      column: c.column,
      op: c.op,
      value: { kind: "literal", value: parseLiteral(c.valueText) },
    };
  });
}

function ConditionsEditor({
  drafts,
  onChange,
  columnNames,
  inputSchema,
  parameters,
}: {
  drafts: ConditionDraft[];
  onChange: (drafts: ConditionDraft[]) => void;
  columnNames: string[];
  inputSchema: ColumnSchema[];
  parameters: FlowParameter[];
}) {
  const update = (index: number, patch: Partial<ConditionDraft>) =>
    onChange(drafts.map((c, i) => (i === index ? { ...c, ...patch } : c)));

  return (
    <Stack gap="xs">
      {drafts.map((condition, i) => {
        const allowedOps = opsForColumn(inputSchema, condition.column);
        const effectiveOp =
          allowedOps && !allowedOps.includes(condition.op) ? "eq" : condition.op;
        const noValue = effectiveOp === "isNull" || effectiveOp === "notNull";
        const compatible = compatibleParameters(parameters, effectiveOp);
        const paramStillCompatible =
          condition.source !== "param" ||
          condition.paramName === "" ||
          compatible.some((p) => p.name === condition.paramName);
        const conditionNumber = i + 1;
        return (
          <Stack key={i} gap={6}>
            {i > 0 && (
              <Group gap="xs" wrap="nowrap" aria-hidden="true">
                <Divider style={{ flex: 1 }} />
                <Text size="xs" fw={600} c="dimmed">
                  AND
                </Text>
                <Divider style={{ flex: 1 }} />
              </Group>
            )}
            <Stack
              gap="xs"
              p="xs"
              role="group"
              aria-label={`Condition ${conditionNumber}${
                i > 0 ? ", combined with previous condition using AND" : ""
              }`}
              style={{
                border: "1px solid var(--mantine-color-default-border)",
                borderRadius: "var(--mantine-radius-sm)",
              }}
            >
              <Group justify="space-between" align="center" wrap="nowrap">
                <Text size="xs" fw={600} c="dimmed">
                  Condition {conditionNumber}
                </Text>
                <RemoveButton
                  label={`Remove condition ${conditionNumber}`}
                  onClick={() => onChange(drafts.filter((_, j) => j !== i))}
                />
              </Group>
              <Group gap="xs" align="flex-end" wrap="nowrap">
                <ColumnPicker
                  label="Column"
                  ariaLabel={`Condition ${conditionNumber} column`}
                  style={{ flex: 1, minWidth: 0 }}
                  value={condition.column}
                  options={columnNames}
                  onChange={(v) => {
                    const allowed = opsForColumn(inputSchema, v);
                    update(i, {
                      column: v,
                      op:
                        allowed === null || allowed.includes(condition.op)
                          ? condition.op
                          : "eq",
                    });
                  }}
                />
                <Select
                  label="Operator"
                  aria-label={`Condition ${conditionNumber} operator`}
                  w={130}
                  data={
                    allowedOps
                      ? OP_OPTIONS.filter((o) => allowedOps.includes(o.value))
                      : OP_OPTIONS
                  }
                  value={effectiveOp}
                  onChange={(v) => {
                    const op = (v as FilterOp) ?? "eq";
                    const fits =
                      condition.source !== "param" ||
                      compatibleParameters(parameters, op).some(
                        (p) => p.name === condition.paramName,
                      );
                    update(i, { op, ...(fits ? {} : { paramName: "" }) });
                  }}
                />
              </Group>
              {!noValue && (
                <Group gap="xs" align="flex-end" wrap="nowrap">
                  <Select
                    label="Value source"
                    aria-label={`Condition ${conditionNumber} value source`}
                    w={105}
                    data={[
                      { value: "literal", label: "Literal" },
                      { value: "param", label: "Parameter" },
                    ]}
                    value={condition.source}
                    onChange={(v) => {
                      const source = (v as ConditionDraft["source"]) ?? "literal";
                      update(i, {
                        source,
                        paramName:
                          source === "param" && !paramStillCompatible
                            ? (compatible[0]?.name ?? "")
                            : condition.paramName,
                      });
                    }}
                  />
                  {condition.source === "param" ? (
                    compatible.length > 0 ? (
                      <Select
                        style={{ flex: 1, minWidth: 0 }}
                        label="Parameter"
                        aria-label={`Condition ${conditionNumber} parameter`}
                        searchable
                        placeholder="Pick a parameter"
                        data={compatible.map((p) => ({
                          value: p.name,
                          label: `$${p.name} · ${p.type}`,
                        }))}
                        value={condition.paramName || null}
                        onChange={(v) => update(i, { paramName: v ?? "" })}
                      />
                    ) : (
                      <Text size="xs" c="dimmed" style={{ flex: 1, paddingBottom: 6 }}>
                        {parameters.length === 0
                          ? "No parameters defined — add one in the Parameters tab."
                          : `No ${effectiveOp === "in" ? "list" : effectiveOp === "contains" || STRING_ONLY_OPS.has(effectiveOp) ? "string" : "scalar"} parameter available for this operator.`}
                      </Text>
                    )
                  ) : (
                    <TextInput
                      style={{ flex: 1, minWidth: 0 }}
                      label="Value"
                      aria-label={`Condition ${conditionNumber} value`}
                      placeholder={effectiveOp === "in" ? "a, b, c" : "value"}
                      value={condition.valueText}
                      onChange={(e) => update(i, { valueText: e.currentTarget.value })}
                    />
                  )}
                </Group>
              )}
            </Stack>
          </Stack>
        );
      })}
      {drafts.length === 0 && (
        <Text size="sm" c="dimmed">
          No conditions yet. Add a condition below to filter rows.
        </Text>
      )}
      <Button
        variant="light"
        onClick={() =>
          onChange([
            ...drafts,
            {
              column: columnNames[0] ?? "",
              op: "eq",
              source: "literal",
              paramName: "",
              valueText: "",
            },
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
  inputSchema,
  parameters,
  onApply,
}: {
  initial: DataOf<"filter">;
  columnNames: string[];
  inputSchema: ColumnSchema[];
  parameters: FlowParameter[];
  onApply: (data: Record<string, unknown>) => void;
}) {
  const [drafts, setDrafts] = useAutoAppliedState<ConditionDraft[]>(
    conditionsToDrafts(initial.conditions, inputSchema),
    (next) => ({ conditions: draftsToConditions(next) }),
    onApply,
  );
  return (
    <ConditionsEditor
      drafts={drafts}
      onChange={setDrafts}
      columnNames={columnNames}
      inputSchema={inputSchema}
      parameters={parameters}
    />
  );
}

const COLUMN_FILTER_OP_OPTIONS: Array<{ value: ColumnFilterOp; label: string }> = [
  { value: "eq", label: "= equals" },
  { value: "neq", label: "≠ not equals" },
  { value: "contains", label: "contains" },
  { value: "notContains", label: "doesn't contain" },
  { value: "startsWith", label: "starts with" },
  { value: "endsWith", label: "ends with" },
];

interface ColumnFilterDraft {
  op: ColumnFilterOp;
  source: "literal" | "param";
  paramName: string;
  valueText: string;
}

function columnConditionsToDrafts(
  conditions: ColumnFilterCondition[],
): ColumnFilterDraft[] {
  return conditions.map((condition) => {
    const normalized = normalizeFilterValue(condition.value);
    if (normalized?.kind === "param") {
      return {
        op: condition.op,
        source: "param" as const,
        paramName: normalized.name,
        valueText: "",
      };
    }
    return {
      op: condition.op,
      source: "literal" as const,
      paramName: "",
      valueText: valueToText(normalized?.value),
    };
  });
}

function columnDraftsToConditions(drafts: ColumnFilterDraft[]): ColumnFilterCondition[] {
  return drafts.map((draft) => {
    if (draft.source === "param" && draft.paramName.trim()) {
      return {
        op: draft.op,
        value: { kind: "param", name: draft.paramName.trim() },
      };
    }
    return {
      op: draft.op,
      value: { kind: "literal", value: draft.valueText },
    };
  });
}

function ColumnFilterConditionsEditor({
  drafts,
  onChange,
  parameters,
}: {
  drafts: ColumnFilterDraft[];
  onChange: (drafts: ColumnFilterDraft[]) => void;
  parameters: FlowParameter[];
}) {
  const update = (index: number, patch: Partial<ColumnFilterDraft>) =>
    onChange(drafts.map((c, i) => (i === index ? { ...c, ...patch } : c)));
  const stringParams = parameters.filter((param) => param.type === "string");

  return (
    <Stack gap="xs">
      {drafts.map((condition, i) => {
        const ruleNumber = i + 1;
        const paramFits =
          condition.source !== "param" ||
          condition.paramName === "" ||
          stringParams.some((param) => param.name === condition.paramName);
        return (
          <Stack key={i} gap={6}>
            {i > 0 && (
              <Group gap="xs" wrap="nowrap" aria-hidden="true">
                <Divider style={{ flex: 1 }} />
                <Text size="xs" fw={600} c="dimmed">
                  AND
                </Text>
                <Divider style={{ flex: 1 }} />
              </Group>
            )}
            <Stack
              gap="xs"
              p="xs"
              role="group"
              aria-label={`Rule ${ruleNumber}${
                i > 0 ? ", combined with previous rule using AND" : ""
              }`}
              style={{
                border: "1px solid var(--mantine-color-default-border)",
                borderRadius: "var(--mantine-radius-sm)",
              }}
            >
              <Group justify="space-between" align="center" wrap="nowrap">
                <Text size="xs" fw={600} c="dimmed">
                  Rule {ruleNumber}
                </Text>
                <RemoveButton
                  label={`Remove rule ${ruleNumber}`}
                  onClick={() => onChange(drafts.filter((_, j) => j !== i))}
                />
              </Group>
              <Select
                label="Operator"
                aria-label={`Rule ${ruleNumber} operator`}
                data={COLUMN_FILTER_OP_OPTIONS}
                value={condition.op}
                onChange={(value) =>
                  update(i, { op: (value as ColumnFilterOp) ?? "contains" })
                }
              />
              <Group gap="xs" align="flex-end" wrap="nowrap">
                <Select
                  label="Value source"
                  aria-label={`Rule ${ruleNumber} value source`}
                  w={105}
                  data={[
                    { value: "literal", label: "Literal" },
                    { value: "param", label: "Parameter" },
                  ]}
                  value={condition.source}
                  onChange={(value) => {
                    const source = (value as ColumnFilterDraft["source"]) ?? "literal";
                    update(i, {
                      source,
                      paramName:
                        source === "param" && !paramFits
                          ? (stringParams[0]?.name ?? "")
                          : condition.paramName,
                    });
                  }}
                />
                {condition.source === "param" ? (
                  stringParams.length > 0 ? (
                    <Select
                      style={{ flex: 1, minWidth: 0 }}
                      label="Parameter"
                      aria-label={`Rule ${ruleNumber} parameter`}
                      searchable
                      placeholder="Pick a string parameter"
                      data={stringParams.map((param) => ({
                        value: param.name,
                        label: `$${param.name} · ${param.type}`,
                      }))}
                      value={condition.paramName || null}
                      onChange={(value) => update(i, { paramName: value ?? "" })}
                    />
                  ) : (
                    <Text size="xs" c="dimmed" style={{ flex: 1, paddingBottom: 6 }}>
                      No string parameters defined — add one in the Parameters tab.
                    </Text>
                  )
                ) : (
                  <TextInput
                    style={{ flex: 1, minWidth: 0 }}
                    label="Value"
                    aria-label={`Rule ${ruleNumber} value`}
                    placeholder="column name text"
                    value={condition.valueText}
                    onChange={(event) =>
                      update(i, { valueText: event.currentTarget.value })
                    }
                  />
                )}
              </Group>
            </Stack>
          </Stack>
        );
      })}
      {drafts.length === 0 && (
        <Text size="sm" c="dimmed">
          No rules yet. Add a rule below to filter columns.
        </Text>
      )}
      <Button
        variant="light"
        onClick={() =>
          onChange([
            ...drafts,
            {
              op: "contains",
              source: "literal",
              paramName: "",
              valueText: "",
            },
          ])
        }
      >
        + Add rule (AND)
      </Button>
    </Stack>
  );
}

function ColumnFilterForm({
  initial,
  parameters,
  onApply,
}: {
  initial: DataOf<"columnFilter">;
  parameters: FlowParameter[];
  onApply: (data: Record<string, unknown>) => void;
}) {
  const [draft, setDraft] = useAutoAppliedState<{
    mode: ColumnFilterMode;
    conditions: ColumnFilterDraft[];
  }>(
    {
      mode: initial.mode ?? "keep",
      conditions: columnConditionsToDrafts(initial.conditions),
    },
    (next) => ({
      mode: next.mode,
      conditions: columnDraftsToConditions(next.conditions),
    }),
    onApply,
  );

  return (
    <Stack gap="sm">
      <SegmentedControl
        aria-label="Column filter mode"
        fullWidth
        data={[
          { value: "keep", label: "Keep matching" },
          { value: "drop", label: "Drop matching" },
        ]}
        value={draft.mode}
        onChange={(value) =>
          setDraft((prev) => ({
            ...prev,
            mode: (value as ColumnFilterMode) ?? "keep",
          }))
        }
      />
      <Text size="xs" c="dimmed">
        {draft.mode === "drop"
          ? "Columns whose names match every rule are removed from the output."
          : "Columns whose names match every rule are kept in the output."}
      </Text>
      <ColumnFilterConditionsEditor
        drafts={draft.conditions}
        onChange={(conditions) =>
          setDraft((prev) => ({ ...prev, conditions }))
        }
        parameters={parameters}
      />
    </Stack>
  );
}

function SplitForm({
  initial,
  columnNames,
  inputSchema,
  parameters,
  onApply,
}: {
  initial: DataOf<"split">;
  columnNames: string[];
  inputSchema: ColumnSchema[];
  parameters: FlowParameter[];
  onApply: (data: Record<string, unknown>) => void;
}) {
  const [drafts, setDrafts] = useAutoAppliedState<ConditionDraft[]>(
    conditionsToDrafts(initial.conditions, inputSchema),
    (next) => ({ conditions: draftsToConditions(next) }),
    onApply,
  );
  return (
    <Stack gap="sm">
      <Text size="xs" c="dimmed">
        Rows matching all conditions go to the <b>matching</b> output (top
        table handle on the right); the rest go to <b>rest</b> (bottom table
        handle on the right).
      </Text>
      <ConditionsEditor
        drafts={drafts}
        onChange={setDrafts}
        columnNames={columnNames}
        inputSchema={inputSchema}
        parameters={parameters}
      />
    </Stack>
  );
}

function IfForm({
  initial,
  columnNames,
  inputSchema,
  parameters,
  onApply,
}: {
  initial: DataOf<"if">;
  columnNames: string[];
  inputSchema: ColumnSchema[];
  parameters: FlowParameter[];
  onApply: (data: Record<string, unknown>) => void;
}) {
  const [draft, setDraft] = useAutoAppliedState<{
    quantifier: IfQuantifier;
    conditions: ConditionDraft[];
  }>(
    {
      quantifier: initial.quantifier ?? "any",
      conditions: conditionsToDrafts(initial.conditions, inputSchema),
    },
    (next) => ({
      quantifier: next.quantifier,
      conditions: draftsToConditions(next.conditions),
    }),
    onApply,
  );
  return (
    <Stack gap="sm">
      <Text size="xs" c="dimmed">
        Evaluates the conditions over the input table and activates either the{" "}
        <b>true</b> (top) or <b>false</b> (bottom) dependency output. Null
        predicate results never count as matches; an empty input makes{" "}
        <b>any</b> false and <b>all</b> / <b>no row</b> true.
      </Text>
      <SegmentedControl
        aria-label="If quantifier"
        fullWidth
        data={[
          { value: "any", label: "Any row" },
          { value: "all", label: "All rows" },
          { value: "none", label: "No row" },
        ]}
        value={draft.quantifier}
        onChange={(value) =>
          setDraft((prev) => ({
            ...prev,
            quantifier: (value as IfQuantifier) ?? "any",
          }))
        }
      />
      <ConditionsEditor
        drafts={draft.conditions}
        onChange={(conditions) => setDraft((prev) => ({ ...prev, conditions }))}
        columnNames={columnNames}
        inputSchema={inputSchema}
        parameters={parameters}
      />
    </Stack>
  );
}

function ColumnPickForm({
  initial,
  columnNames,
  onApply,
}: {
  initial: DataOf<"columnPick">;
  columnNames: string[];
  onApply: (data: Record<string, unknown>) => void;
}) {
  const [columns, setColumns] = useAutoAppliedState<string[]>(
    initial.columns ?? [],
    (next) => ({ columns: next }),
    onApply,
  );
  const options = [...new Set([...columnNames, ...columns])];
  const selected = new Set(columns);
  const allSelected = options.length > 0 && options.every((name) => selected.has(name));
  const toggleColumn = (name: string, checked: boolean) => {
    const next = new Set(selected);
    if (checked) next.add(name);
    else next.delete(name);
    setColumns(options.filter((option) => next.has(option)));
  };
  return (
    <Stack gap="xs">
      <Group justify="space-between" align="center" wrap="nowrap">
        <Text size="sm" fw={600}>
          Columns to keep
        </Text>
        <Group gap={4} wrap="nowrap">
          <Button
            size="xs"
            variant="subtle"
            disabled={options.length === 0 || allSelected}
            onClick={() => setColumns(options)}
          >
            Select all
          </Button>
          <Button
            size="xs"
            variant="subtle"
            disabled={columns.length === 0}
            onClick={() => setColumns([])}
          >
            Clear all
          </Button>
        </Group>
      </Group>
      <Text size="xs" c="dimmed">
        Check the columns to keep from the main input table. No selection returns an empty
        dataframe.
      </Text>
      {options.length === 0 ? (
        <Text size="xs" c="dimmed">
          Connect an input table and preview it upstream to populate the column list.
        </Text>
      ) : (
        <div
          role="group"
          aria-label="Columns to keep"
          style={{
            maxHeight: 240,
            overflowY: "auto",
            border: "1px solid var(--mantine-color-default-border)",
            borderRadius: "var(--mantine-radius-sm)",
            padding: "6px 8px",
          }}
        >
          <Stack gap={4}>
            {options.map((name) => (
              <Checkbox
                key={name}
                label={name}
                checked={selected.has(name)}
                onChange={(event) => toggleColumn(name, event.currentTarget.checked)}
              />
            ))}
          </Stack>
        </div>
      )}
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
  const [columns, setColumns] = useAutoAppliedState<
    Array<{ name: string; alias: string }>
  >(
    initial.columns.map((c) => ({ ...c, alias: c.alias ?? "" })),
    (next) => ({
      columns: next.map((c) =>
        c.alias.trim() ? { name: c.name, alias: c.alias.trim() } : { name: c.name },
      ),
    }),
    onApply,
  );
  const update = (index: number, patch: Partial<{ name: string; alias: string }>) =>
    setColumns((prev) => prev.map((c, i) => (i === index ? { ...c, ...patch } : c)));

  return (
    <Stack gap="sm">
      {columns.map((column, i) => (
        <Group key={i} gap="xs" align="flex-end" wrap="nowrap">
          <ColumnPicker
            label="Column"
            ariaLabel={`Selected column ${i + 1}`}
            style={{ flex: 1, minWidth: 0 }}
            value={column.name}
            options={columnNames}
            onChange={(v) => update(i, { name: v })}
          />
          <TextInput
            style={{ flex: 1, minWidth: 0 }}
            label="Alias (optional)"
            aria-label={`Alias for selected column ${i + 1}`}
            placeholder="alias (optional)"
            value={column.alias}
            onChange={(e) => update(i, { alias: e.currentTarget.value })}
          />
          <RemoveButton
            label={`Remove column ${i + 1}`}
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
          label="Column"
          ariaLabel={`${label} column`}
          style={{ flex: 1, minWidth: 0 }}
          value={draft.column}
          options={options}
          onChange={(column) => onChange({ ...draft, column })}
        />
      ) : (
        <TextInput
          style={{ flex: 1, minWidth: 0 }}
          label="Value"
          aria-label={`${label} literal value`}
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
  const [rows, setRows] = useAutoAppliedState<DerivedDraft[]>(
    initial.columns.map((c) => derivedToDraft(c, columnNames[0] ?? "")),
    (next) => ({ columns: next.map(draftToDerived) }),
    onApply,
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
  const [by, setBy] = useAutoAppliedState<Array<{ column: string; descending: boolean }>>(
    initial.by.map((k) => ({ ...k })),
    (next) => ({ by: next }),
    onApply,
  );
  const update = (index: number, patch: Partial<{ column: string; descending: boolean }>) =>
    setBy((prev) => prev.map((k, i) => (i === index ? { ...k, ...patch } : k)));

  return (
    <Stack gap="sm">
      {by.map((key, i) => (
        <Group key={i} gap="xs" align="flex-end" wrap="nowrap">
          <ColumnPicker
            label="Column"
            ariaLabel={`Sort column ${i + 1}`}
            style={{ flex: 1, minWidth: 0 }}
            value={key.column}
            options={columnNames}
            onChange={(v) => update(i, { column: v })}
          />
          <Switch
            label="Desc"
            aria-label={`Sort column ${i + 1} descending`}
            checked={key.descending}
            onChange={(e) => update(i, { descending: e.currentTarget.checked })}
          />
          <RemoveButton
            label={`Remove sort key ${i + 1}`}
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
  const [state, setState] = useAutoAppliedState<{ keys: string[]; aggs: AggDraft[] }>(
    {
      keys: initial.keys ?? [],
      aggs: initial.aggregations.map((a) => ({
        column: a.column ?? "",
        fn: a.fn,
        alias: a.alias,
      })),
    },
    (next) => ({
      keys: next.keys,
      aggregations: next.aggs.map((a) => ({
        fn: a.fn,
        alias: a.alias,
        ...(a.column ? { column: a.column } : {}),
      })),
    }),
    onApply,
  );
  const { keys, aggs } = state;
  const update = (index: number, patch: Partial<AggDraft>) =>
    setState((prev) => ({
      ...prev,
      aggs: prev.aggs.map((a, i) => (i === index ? { ...a, ...patch } : a)),
    }));

  return (
    <Stack gap="sm">
      <MultiSelect
        label="Group keys"
        placeholder="Pick columns (empty = whole frame)"
        searchable
        data={columnNames}
        value={keys}
        onChange={(v) => setState((prev) => ({ ...prev, keys: v }))}
      />
      <Text size="sm" fw={600}>
        Aggregations
      </Text>
      {aggs.map((agg, i) => {
        const aggregationNumber = i + 1;
        return (
          <Stack
            key={i}
            gap="xs"
            p="xs"
            role="group"
            aria-label={`Aggregation ${aggregationNumber}`}
            style={{
              border: "1px solid var(--mantine-color-default-border)",
              borderRadius: "var(--mantine-radius-sm)",
            }}
          >
            <Group justify="space-between" align="center" wrap="nowrap">
              <Text size="xs" fw={600} c="dimmed">
                Aggregation {aggregationNumber}
              </Text>
              <RemoveButton
                label={`Remove aggregation ${aggregationNumber}`}
                onClick={() =>
                  setState((prev) => ({
                    ...prev,
                    aggs: prev.aggs.filter((_, j) => j !== i),
                  }))
                }
              />
            </Group>
            <Group gap="xs" align="flex-end" wrap="nowrap">
              <Select
                label="Function"
                aria-label={`Aggregation ${aggregationNumber} function`}
                w={100}
                data={AGG_OPTIONS}
                value={agg.fn}
                onChange={(v) => update(i, { fn: (v as AggFn) ?? "count" })}
              />
              <ColumnPicker
                label="Column"
                ariaLabel={`Aggregation ${aggregationNumber} column`}
                style={{ flex: 1, minWidth: 0 }}
                value={agg.column}
                options={columnNames}
                placeholder={agg.fn === "count" ? "count (*)" : "column"}
                onChange={(v) => update(i, { column: v })}
              />
            </Group>
            <TextInput
              label="Alias"
              aria-label={`Aggregation ${aggregationNumber} alias`}
              placeholder="alias"
              value={agg.alias}
              onChange={(e) => update(i, { alias: e.currentTarget.value })}
            />
          </Stack>
        );
      })}
      <Button
        variant="light"
        onClick={() =>
          setState((prev) => ({
            ...prev,
            aggs: [...prev.aggs, { column: columnNames[0] ?? "", fn: "count", alias: "n" }],
          }))
        }
      >
        + Add aggregation
      </Button>
    </Stack>
  );
}

const PIVOT_AGG_OPTIONS: Array<{ value: PivotAggFn; label: string }> = [
  { value: "first", label: "first" },
  { value: "sum", label: "sum" },
  { value: "mean", label: "mean" },
  { value: "median", label: "median" },
  { value: "min", label: "min" },
  { value: "max", label: "max" },
  { value: "last", label: "last" },
  { value: "count", label: "count" },
];

function PivotForm({
  initial,
  columnNames,
  onApply,
}: {
  initial: DataOf<"pivot">;
  columnNames: string[];
  onApply: (data: Record<string, unknown>) => void;
}) {
  const [draft, setDraft] = useAutoAppliedState<{
    index: string[];
    on: string[];
    values: string[];
    aggregateFn: PivotAggFn;
    maintainOrder: boolean;
    sortColumns: boolean;
  }>(
    {
      index: initial.index ?? [],
      on: initial.on ?? [],
      values: initial.values ?? [],
      aggregateFn: initial.aggregateFn ?? "first",
      maintainOrder: initial.maintainOrder ?? false,
      sortColumns: initial.sortColumns ?? false,
    },
    (next) => ({ ...next }),
    onApply,
  );
  const { index, on, values, aggregateFn, maintainOrder, sortColumns } = draft;
  const patch = (next: Partial<typeof draft>) =>
    setDraft((prev) => ({ ...prev, ...next }));
  return (
    <Stack gap="sm">
      <MultiSelect
        label="Index columns (rows)"
        placeholder="Empty = one row"
        description="Columns kept as row identifiers"
        searchable
        data={columnNames}
        value={index}
        onChange={(v) => patch({ index: v })}
      />
      <MultiSelect
        label="Pivot columns (values become columns)"
        placeholder="Pick column(s)"
        searchable
        data={columnNames}
        value={on}
        onChange={(v) => patch({ on: v })}
      />
      <MultiSelect
        label="Value columns"
        placeholder="Pick value column(s)"
        searchable
        data={columnNames}
        value={values}
        onChange={(v) => patch({ values: v })}
      />
      <Select
        label="Aggregation (duplicate combinations)"
        data={PIVOT_AGG_OPTIONS}
        value={aggregateFn}
        onChange={(v) => patch({ aggregateFn: (v as PivotAggFn) ?? "first" })}
      />
      <Switch
        label="Sort new columns by name"
        checked={sortColumns}
        onChange={(e) => patch({ sortColumns: e.currentTarget.checked })}
      />
      <Switch
        label="Maintain discovery order"
        checked={maintainOrder}
        onChange={(e) => patch({ maintainOrder: e.currentTarget.checked })}
      />
      <Text size="xs" c="dimmed">
        Several value columns produce <code>value_column</code> names (e.g.{" "}
        <code>price_2024</code>).
      </Text>
    </Stack>
  );
}

function UnpivotForm({
  initial,
  columnNames,
  onApply,
}: {
  initial: DataOf<"unpivot">;
  columnNames: string[];
  onApply: (data: Record<string, unknown>) => void;
}) {
  const [draft, setDraft] = useAutoAppliedState<{
    index: string[];
    values: string[];
    variableName: string;
    valueName: string;
  }>(
    {
      index: initial.index ?? [],
      values: initial.values ?? [],
      variableName: initial.variableName ?? "variable",
      valueName: initial.valueName ?? "value",
    },
    (next) => ({
      index: next.index,
      values: next.values,
      variableName: next.variableName.trim() || "variable",
      valueName: next.valueName.trim() || "value",
    }),
    onApply,
  );
  const { index, values, variableName, valueName } = draft;
  const patch = (next: Partial<typeof draft>) =>
    setDraft((prev) => ({ ...prev, ...next }));
  return (
    <Stack gap="sm">
      <MultiSelect
        label="Index columns (identifiers)"
        placeholder="Empty = no identifiers"
        searchable
        data={columnNames}
        value={index}
        onChange={(v) => patch({ index: v })}
      />
      <MultiSelect
        label="Value columns (melt to rows)"
        placeholder="Empty = all except index"
        searchable
        data={columnNames}
        value={values}
        onChange={(v) => patch({ values: v })}
      />
      <Group grow>
        <TextInput
          label="Variable column name"
          value={variableName}
          onChange={(e) => patch({ variableName: e.currentTarget.value })}
        />
        <TextInput
          label="Value column name"
          value={valueName}
          onChange={(e) => patch({ valueName: e.currentTarget.value })}
        />
      </Group>
      <Text size="xs" c="dimmed">
        Wide to long: each value column becomes rows carrying its name in the
        variable column.
      </Text>
    </Stack>
  );
}

function JoinForm({
  initial,
  columnNames,
  rightColumnNames,
  onApply,
}: {
  initial: DataOf<"join">;
  columnNames: string[];
  rightColumnNames: string[];
  onApply: (data: Record<string, unknown>) => void;
}) {
  type KeyPair = { left: string; right: string };
  const [draft, setDraft] = useAutoAppliedState<{
    on: string[];
    pairs: KeyPair[];
    how: JoinHow;
  }>(
    {
      on: initial.on ?? [],
      pairs: (initial.leftOn ?? []).map((left, i) => ({
        left,
        right: initial.rightOn?.[i] ?? "",
      })),
      how: initial.how ?? "left",
    },
    (next) => {
      // Only complete pairs are committed; a half-filled row stays local
      // until both sides have a column name.
      const complete = next.pairs.filter((pair) => pair.left && pair.right);
      const data: Record<string, unknown> = { on: next.on, how: next.how };
      if (complete.length > 0) {
        data.leftOn = complete.map((pair) => pair.left);
        data.rightOn = complete.map((pair) => pair.right);
      }
      return data;
    },
    onApply,
  );
  const { on, pairs, how } = draft;
  const patch = (next: Partial<typeof draft>) =>
    setDraft((prev) => ({ ...prev, ...next }));
  const patchPair = (index: number, next: Partial<KeyPair>) =>
    patch({
      pairs: pairs.map((pair, i) => (i === index ? { ...pair, ...next } : pair)),
    });
  // Keep currently selected columns in the option lists when the connected
  // schema is unavailable (e.g. before a preview) so existing pairs still show.
  const leftOptions = [
    ...new Set([...columnNames, ...pairs.map((pair) => pair.left).filter(Boolean)]),
  ];
  const rightOptions = [
    ...new Set([...rightColumnNames, ...pairs.map((pair) => pair.right).filter(Boolean)]),
  ];
  return (
    <Stack gap="sm">
      <MultiSelect
        label="Join keys (same name on both sides)"
        placeholder="Pick key columns"
        searchable
        data={columnNames}
        value={on}
        onChange={(v) => patch({ on: v })}
      />
      <Stack gap="xs">
        <Text size="xs" fw={600}>
          Different column names
        </Text>
        {pairs.map((pair, i) => (
          <Group key={i} gap="xs" wrap="nowrap" align="flex-end">
            <Select
              style={{ flex: 1 }}
              label={i === 0 ? "Main column" : undefined}
              aria-label={`Main key column ${i + 1}`}
              placeholder="Select column"
              searchable
              data={leftOptions}
              value={pair.left || null}
              onChange={(v) => patchPair(i, { left: v ?? "" })}
              nothingFoundMessage={
                columnNames.length === 0 ? "Connect or preview main input" : "No columns"
              }
            />
            <Select
              style={{ flex: 1 }}
              label={i === 0 ? "Right column" : undefined}
              aria-label={`Right key column ${i + 1}`}
              placeholder="Select column"
              searchable
              data={rightOptions}
              value={pair.right || null}
              onChange={(v) => patchPair(i, { right: v ?? "" })}
              nothingFoundMessage={
                rightColumnNames.length === 0 ? "Connect or preview right input" : "No columns"
              }
            />
            <RemoveButton
              label={`Remove key pair ${i + 1}`}
              onClick={() => patch({ pairs: pairs.filter((_, j) => j !== i) })}
            />
          </Group>
        ))}
        <Button
          variant="light"
          size="xs"
          onClick={() =>
            patch({
              pairs: [...pairs, { left: "", right: "" }],
            })
          }
        >
          + Add key pair
        </Button>
        <Text size="xs" c="dimmed">
          Pair a main-input column with a differently named right-input column. Pairs can be
          combined with same-name keys above.
        </Text>
      </Stack>
      <Select
        label="Join type"
        data={[
          { value: "inner", label: "inner" },
          { value: "left", label: "left" },
          { value: "right", label: "right" },
          { value: "full", label: "full (outer)" },
        ]}
        value={how}
        onChange={(v) => patch({ how: (v as JoinHow) ?? "left" })}
      />
      <Text size="xs" c="dimmed">
        Main input: left handle. Right input: bottom handle of the join node.
        {columnNames.length === 0 || rightColumnNames.length === 0
          ? " Connect the inputs and preview upstream Source Query nodes to populate column lists."
          : ""}
      </Text>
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
  const [n, setN] = useAutoAppliedState<number | "">(
    initial.n ?? 100,
    (next) => ({ n: next === "" ? (initial.n ?? 100) : Math.max(1, Math.floor(next)) }),
    onApply,
  );
  return (
    <Stack gap="sm">
      <NumberInput
        label="Max rows"
        min={1}
        value={n}
        onChange={(v) => setN(typeof v === "number" ? v : v === "" ? "" : Number(v) || "")}
      />
    </Stack>
  );
}

function SourceFileForm({
  initial,
  uploads,
  onApply,
}: {
  initial: DataOf<"source">;
  uploads: FileInfo[];
  onApply: (data: Record<string, unknown>) => void;
}) {
  const [entryKey, setEntryKey] = useAutoAppliedState(
    `file:${initial.fileId}`,
    (next) => ({ fileId: next.slice(5) }),
    onApply,
  );
  if (uploads.length === 0) {
    return (
      <Text size="sm">
        Upload a data file in the Sources tab first.
      </Text>
    );
  }
  const known = uploads.some((u) => `file:${u.fileId}` === entryKey);
  return (
    <Stack gap="sm">
      <Select
        label="File"
        placeholder="Pick an uploaded file"
        data={uploads.map((u) => ({
          value: `file:${u.fileId}`,
          label: `${u.fileName} (${u.shape.rows}×${u.shape.columns})`,
        }))}
        value={known ? entryKey : null}
        onChange={(v) => {
          if (v) setEntryKey(v);
        }}
      />
    </Stack>
  );
}

function ExcelSourceForm({
  initial,
  uploads,
  onApply,
}: {
  initial: DataOf<"excelSource">;
  uploads: FileInfo[];
  onApply: (data: Record<string, unknown>) => void;
}) {
  const excelUploads = uploads.filter((u) => u.format === "xlsx");
  const [draft, setDraft] = useAutoAppliedState<{
    entryKey: string;
    sheet: string;
    hasHeader: boolean;
    skipRows: number;
    nRows: number | "";
    dropEmptyRows: boolean;
    dropEmptyCols: boolean;
  }>(
    {
      entryKey: `file:${initial.fileId}`,
      sheet: initial.sheet ?? "",
      hasHeader: initial.hasHeader ?? true,
      skipRows: initial.skipRows ?? 0,
      nRows: initial.nRows ?? "",
      dropEmptyRows: initial.dropEmptyRows ?? true,
      dropEmptyCols: initial.dropEmptyCols ?? true,
    },
    (next) => ({
      fileId: next.entryKey.slice(5),
      ...(next.sheet.trim() ? { sheet: next.sheet.trim() } : {}),
      hasHeader: next.hasHeader,
      skipRows: next.skipRows,
      ...(next.nRows !== "" ? { nRows: next.nRows } : {}),
      dropEmptyRows: next.dropEmptyRows,
      dropEmptyCols: next.dropEmptyCols,
    }),
    onApply,
  );
  const { entryKey, sheet, hasHeader, skipRows, nRows, dropEmptyRows, dropEmptyCols } = draft;
  const patch = (next: Partial<typeof draft>) =>
    setDraft((prev) => ({ ...prev, ...next }));
  if (excelUploads.length === 0) {
    return (
      <Text size="sm">
        Upload an Excel (.xlsx) file in the Sources tab first.
      </Text>
    );
  }
  const selectedId = entryKey.slice(5);
  const selected = excelUploads.find((u) => u.fileId === selectedId);
  const known = selected !== undefined;
  const sheetNames = selected?.sheets ?? [];
  return (
    <Stack gap="sm">
      <Select
        label="File"
        placeholder="Pick an uploaded Excel file"
        data={excelUploads.map((u) => ({
          value: `file:${u.fileId}`,
          label: `${u.fileName} (${u.shape.rows}×${u.shape.columns})`,
        }))}
        value={known ? entryKey : null}
        onChange={(v) => {
          // sheet names belong to the previously selected workbook
          if (v) patch({ entryKey: v, sheet: "" });
        }}
      />
      {sheetNames.length > 0 ? (
        <Select
          label="Sheet"
          placeholder="First sheet"
          description="Leave empty for the first worksheet"
          clearable
          searchable
          data={sheetNames}
          value={sheet || null}
          onChange={(v) => patch({ sheet: v ?? "" })}
        />
      ) : (
        <TextInput
          label="Sheet"
          placeholder="First sheet"
          description="Leave empty for the first worksheet"
          value={sheet}
          onChange={(e) => patch({ sheet: e.currentTarget.value })}
        />
      )}
      <Switch
        label="First row is a header"
        checked={hasHeader}
        onChange={(e) => patch({ hasHeader: e.currentTarget.checked })}
      />
      <NumberInput
        label="Skip rows (before header)"
        min={0}
        value={skipRows}
        onChange={(v) =>
          patch({ skipRows: typeof v === "number" ? v : Math.max(0, Number(v) || 0) })
        }
      />
      <NumberInput
        label="Max rows (optional)"
        description="Leave empty to read all rows"
        min={1}
        value={nRows}
        onChange={(v) =>
          patch({ nRows: typeof v === "number" ? v : v === "" ? "" : Number(v) || "" })
        }
      />
      <Switch
        label="Drop empty rows"
        checked={dropEmptyRows}
        onChange={(e) => patch({ dropEmptyRows: e.currentTarget.checked })}
      />
      <Switch
        label="Drop empty columns"
        checked={dropEmptyCols}
        onChange={(e) => patch({ dropEmptyCols: e.currentTarget.checked })}
      />
    </Stack>
  );
}

/** Names referenced by `{{name}}` placeholders in SQL text with no matching parameter. */
function undefinedSqlParams(text: string, parameters: FlowParameter[]): string[] {
  const known = new Set(parameters.map((p) => p.name));
  return extractSqlParameterRefs(text).filter((name) => !known.has(name));
}

/**
 * Hint row under a SQL textarea: explains `{{name}}` placeholders and offers
 * clickable chips that insert a placeholder at the textarea cursor.
 */
function SqlParameterHint({
  parameters,
  undefinedNames,
  onInsert,
}: {
  parameters: FlowParameter[];
  undefinedNames: string[];
  onInsert: (name: string) => void;
}) {
  return (
    <Stack gap={4}>
      <Text size="xs" c="dimmed">
        {"Use {{name}} to insert a parameter value (unquoted) — it is rendered per type when the SQL runs."}
      </Text>
      {parameters.length > 0 && (
        <Group gap={4}>
          {parameters.map((param) => (
            <Button
              key={param.name}
              size="compact-xs"
              variant="light"
              color="grape"
              onClick={() => onInsert(param.name)}
            >
              {`{{${param.name}}}`}
            </Button>
          ))}
        </Group>
      )}
      {undefinedNames.length > 0 && (
        <Text size="xs" c="red">
          {`Unknown parameter(s): ${undefinedNames.map((n) => `{{${n}}}`).join(", ")} — define them in the Parameters tab.`}
        </Text>
      )}
    </Stack>
  );
}

/** Insert `{{name}}` at the textarea cursor, then restore focus/caret after it. */
function insertSqlParam(
  textarea: HTMLTextAreaElement | null,
  text: string,
  setText: (next: string) => void,
  name: string,
) {
  const insertion = `{{${name}}}`;
  if (!textarea) {
    setText(text + insertion);
    return;
  }
  const start = textarea.selectionStart ?? text.length;
  const end = textarea.selectionEnd ?? start;
  setText(text.slice(0, start) + insertion + text.slice(end));
  requestAnimationFrame(() => {
    textarea.focus();
    const pos = start + insertion.length;
    textarea.setSelectionRange(pos, pos);
  });
}

function DbQueryForm({
  initial,
  connections,
  parameters,
  onApply,
}: {
  initial: DataOf<"dbQuery">;
  connections: DbConnectionInfo[];
  parameters: FlowParameter[];
  onApply: (data: Record<string, unknown>) => void;
}) {
  const [draft, setDraft] = useAutoAppliedState<{ entryKey: string; query: string }>(
    { entryKey: `db:${initial.connectionId}`, query: initial.query },
    (next) => ({ connectionId: next.entryKey.slice(3), query: next.query.trim() }),
    onApply,
  );
  const { entryKey, query } = draft;
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  if (connections.length === 0) {
    return (
      <Text size="sm">
        Add a database connection in the Sources tab first.
      </Text>
    );
  }
  const known = connections.some((c) => `db:${c.id}` === entryKey);
  return (
    <Stack gap="sm">
      <Select
        label="Connection"
        placeholder="Pick a connection"
        data={connections.map((c) => ({
          value: `db:${c.id}`,
          label: `${c.name} · ${connectionKindLabel(c.kind)} (${connectionDetail(c)})`,
        }))}
        value={known ? entryKey : null}
        onChange={(v) => {
          if (v) setDraft((prev) => ({ ...prev, entryKey: v }));
        }}
      />
      <Textarea
        ref={textareaRef}
        label="SQL query"
        autosize
        minRows={3}
        value={query}
        onChange={(e) => setDraft((prev) => ({ ...prev, query: e.currentTarget.value }))}
      />
      <SqlParameterHint
        parameters={parameters}
        undefinedNames={undefinedSqlParams(query, parameters)}
        onInsert={(name) =>
          insertSqlParam(textareaRef.current, query, (next) =>
            setDraft((prev) => ({ ...prev, query: next })), name)
        }
      />
    </Stack>
  );
}

function dbObjectValue(object: {
  objectType: DbObjectType;
  schema: string;
  name: string;
}): string {
  return `dbobj:${object.objectType}:${object.schema}:${object.name}`;
}

function parseDbObjectValue(
  value: string,
): { objectType: DbObjectType; schema: string; name: string } | null {
  const match = /^dbobj:(table|view):([^:]+):([^:]+)$/.exec(value);
  if (!match) return null;
  return {
    objectType: match[1] as DbObjectType,
    schema: match[2]!,
    name: match[3]!,
  };
}

function dbObjectTreeNodeIcon(value: string) {
  if (value.startsWith("dbschema:")) return IconSchema;
  if (value.startsWith("dbtype:")) {
    return value.endsWith(":view") ? IconEye : IconTable;
  }
  return parseDbObjectValue(value)?.objectType === "view" ? IconEye : IconTable;
}

function renderDbObjectTreeNode({
  node,
  expanded,
  hasChildren,
  selected,
  expand,
}: {
  node: TreeNodeData;
  expanded: boolean;
  hasChildren: boolean;
  selected: boolean;
  expand: (event?: React.MouseEvent) => void;
}) {
  const Icon = dbObjectTreeNodeIcon(node.value);
  return (
    <span
      style={{
        display: "flex",
        alignItems: "center",
        gap: 6,
        flex: 1,
        minWidth: 0,
      }}
    >
      {hasChildren && (
        <span
          role="button"
          tabIndex={-1}
          aria-label={expanded ? "Collapse" : "Expand"}
          onClick={expand}
          onMouseDown={(event) => event.preventDefault()}
          style={{
            display: "inline-flex",
            alignItems: "center",
            flexShrink: 0,
            opacity: 0.75,
            transform: expanded ? "rotate(90deg)" : undefined,
            transition: "transform 100ms ease",
          }}
        >
          <IconChevronRight size={14} stroke={1.75} />
        </span>
      )}
      <Icon size={16} stroke={1.75} style={{ flexShrink: 0, opacity: 0.75 }} />
      <span
        style={{
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
        }}
      >
        {node.label}
      </span>
      {selected && !hasChildren && (
        <IconCheck
          size={14}
          stroke={1.75}
          style={{ flexShrink: 0, marginInlineStart: "auto" }}
        />
      )}
    </span>
  );
}

function buildDbObjectTree(objects: DbObjectInfo[]): TreeNodeData[] {
  const schemas = new Map<string, { tables: string[]; views: string[] }>();
  for (const object of objects) {
    let group = schemas.get(object.schema);
    if (!group) {
      group = { tables: [], views: [] };
      schemas.set(object.schema, group);
    }
    (object.objectType === "view" ? group.views : group.tables).push(object.name);
  }
  return [...schemas.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([schema, group]) => {
      const children: TreeNodeData[] = [];
      for (const [objectType, names] of [
        ["table", group.tables],
        ["view", group.views],
      ] as const) {
        if (names.length === 0) continue;
        children.push({
          value: `dbtype:${schema}:${objectType}`,
          label: objectType === "table" ? "Table" : "View",
          children: [...names].sort((a, b) => a.localeCompare(b)).map((name) => ({
            value: dbObjectValue({ objectType, schema, name }),
            label: name,
          })),
        });
      }
      return { value: `dbschema:${schema}`, label: schema, children };
    });
}

function DbTableForm({
  projectId,
  initial,
  connections,
  onApply,
}: {
  projectId: string;
  initial: DataOf<"dbTable">;
  connections: DbConnectionInfo[];
  onApply: (data: Record<string, unknown>) => void;
}) {
  const [draft, setDraft] = useAutoAppliedState<{
    connectionId: string;
    schema: string;
    name: string;
    objectType: DbObjectType;
  }>(
    {
      connectionId: initial.connectionId,
      schema: initial.schema,
      name: initial.name,
      objectType: initial.objectType,
    },
    (next) => ({
      connectionId: next.connectionId,
      schema: next.schema,
      name: next.name,
      objectType: next.objectType,
    }),
    onApply,
  );
  const selectedConnectionId = draft.connectionId;
  const connectionKnown = connections.some((c) => c.id === selectedConnectionId);
  const [objects, setObjects] = useState<DbObjectInfo[] | null>(null);
  const [objectsLoading, setObjectsLoading] = useState(false);
  const [objectsError, setObjectsError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  useEffect(() => {
    if (!selectedConnectionId || !connections.some((c) => c.id === selectedConnectionId)) {
      setObjects(null);
      setObjectsError(null);
      setObjectsLoading(false);
      return;
    }
    let cancelled = false;
    setObjects(null);
    setObjectsLoading(true);
    setObjectsError(null);
    fetchConnectionObjects(projectId, selectedConnectionId)
      .then((next) => {
        if (!cancelled) setObjects(next);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setObjects(null);
          setObjectsError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setObjectsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, selectedConnectionId, retryNonce, connections]);
  const treeData = useMemo(() => buildDbObjectTree(objects ?? []), [objects]);
  if (connections.length === 0) {
    return (
      <Text size="sm">
        Add a database connection in the Sources tab first.
      </Text>
    );
  }
  const selectedValue = objects?.some(
    (object) =>
      object.schema === draft.schema &&
      object.name === draft.name &&
      object.objectType === draft.objectType,
  )
    ? dbObjectValue(draft)
    : null;
  return (
    <Stack gap="sm">
      <Select
        label="Connection"
        placeholder="Pick a connection"
        data={connections.map((c) => ({
          value: c.id,
          label: `${c.name} · ${connectionKindLabel(c.kind)} (${connectionDetail(c)})`,
        }))}
        value={connectionKnown ? selectedConnectionId : null}
        onChange={(v) => {
          if (v) setDraft((prev) => ({ ...prev, connectionId: v }));
        }}
      />
      <TreeSelect
        label="Table or view"
        description="Pick a schema, then Table or View, then the object name. Reads its full contents (SELECT *)."
        placeholder={
          objectsLoading
            ? "Loading tables and views…"
            : connectionKnown
              ? objects && objects.length > 0
                ? "Pick schema → Table/View → name"
                : "No tables or views found"
              : "Pick a connection first"
        }
        data={treeData}
        value={selectedValue}
        renderNode={renderDbObjectTreeNode}
        onChange={(v) => {
          const parsed = v ? parseDbObjectValue(v) : null;
          if (parsed) setDraft((prev) => ({ ...prev, ...parsed }));
        }}
        searchable
        allowDeselect={false}
        expandOnClick
        defaultExpandAll
        maxDropdownHeight={320}
        disabled={!connectionKnown || objectsLoading || !objects || objects.length === 0}
        nothingFoundMessage={
          objectsLoading
            ? "Loading tables and views…"
            : objectsError
              ? "Could not load tables and views"
              : "No tables or views"
        }
        error={
          objectsError ? (
            <span title={objectsError}>Could not load tables and views.</span>
          ) : undefined
        }
        rightSection={
          objectsLoading ? (
            <Loader size="xs" />
          ) : connectionKnown ? (
            <ActionIcon
              variant="transparent"
              aria-label="Refresh tables and views"
              title="Refresh tables and views"
              onClick={() => setRetryNonce((n) => n + 1)}
            >
              <IconRefresh size={16} />
            </ActionIcon>
          ) : undefined
        }
        rightSectionPointerEvents={objectsLoading ? "none" : "auto"}
      />
      {draft.schema && draft.name && (
        <Text size="xs" c="dimmed">
          Reading {draft.objectType === "view" ? "view" : "table"}{" "}
          <b>
            {draft.schema}.{draft.name}
          </b>{" "}
          — full contents (SELECT *).
        </Text>
      )}
    </Stack>
  );
}

const WRITE_FORMAT_OPTIONS: Array<{ value: ExportFormat; label: string }> = [
  { value: "csv", label: "CSV (.csv)" },
  { value: "json", label: "JSON (.json)" },
  { value: "ndjson", label: "NDJSON (.ndjson)" },
  { value: "parquet", label: "Parquet (.parquet)" },
];

interface WriteFileDraft {
  nameKind: "literal" | "param";
  literal: string;
  paramName: string;
  format: ExportFormat;
}

function WriteFileForm({
  initial,
  parameters,
  lastWritten,
  onApply,
}: {
  initial: DataOf<"writeFile">;
  parameters: FlowParameter[];
  lastWritten?: { fileId: string; fileName: string; format: string };
  onApply: (data: Record<string, unknown>) => void;
}) {
  const [draft, setDraft] = useAutoAppliedState<WriteFileDraft>(
    {
      nameKind: initial.name.kind,
      literal: initial.name.kind === "literal" ? initial.name.value : "",
      paramName: initial.name.kind === "param" ? initial.name.name : "",
      format: initial.format,
    },
    (next) => ({
      name:
        next.nameKind === "literal"
          ? { kind: "literal", value: next.literal }
          : { kind: "param", name: next.paramName },
      format: next.format,
    }),
    onApply,
  );
  const stringParams = parameters.filter((param) => param.type === "string");
  const paramKnown = stringParams.some((param) => param.name === draft.paramName);
  const paramDefault = stringParams.find((param) => param.name === draft.paramName)?.defaultValue;
  const previewBase =
    draft.nameKind === "literal"
      ? sanitizeWriteFileName(draft.literal)
      : paramKnown && typeof paramDefault === "string"
        ? sanitizeWriteFileName(paramDefault)
        : "";
  const emptyLiteral = draft.nameKind === "literal" && draft.literal.trim().length > 0 && !previewBase;
  return (
    <Stack gap="sm">
      <Alert color="yellow" variant="light">
        Terminal sink: runs this node <b>only on a full flow run</b>, adding
        its input DataFrame to this project's Sources Vault as a new file.
        Previews and downloads never write.
        {lastWritten && (
          <>
            {" "}
            Last full run wrote <b>{lastWritten.fileName}</b>.
          </>
        )}
      </Alert>
      <Select
        label="Output format"
        description={`The .${draft.format} extension is applied automatically.`}
        data={WRITE_FORMAT_OPTIONS}
        value={draft.format}
        allowDeselect={false}
        onChange={(v) => {
          if (v === "csv" || v === "json" || v === "ndjson" || v === "parquet") {
            setDraft((prev) => ({ ...prev, format: v }));
          }
        }}
      />
      <SegmentedControl
        size="xs"
        data={[
          { label: "Filename", value: "literal" },
          { label: "Parameter", value: "param" },
        ]}
        value={draft.nameKind}
        onChange={(v) => {
          const kind = v === "param" ? "param" : "literal";
          setDraft((prev) => ({
            ...prev,
            nameKind: kind,
            paramName:
              kind === "param" && !prev.paramName && stringParams[0]
                ? stringParams[0].name
                : prev.paramName,
          }));
        }}
      />
      {draft.nameKind === "literal" ? (
        <TextInput
          label="Filename"
          placeholder="output"
          description="Path separators and illegal characters are removed; a trailing data extension is replaced by the chosen format."
          maxLength={200}
          value={draft.literal}
          error={
            emptyLiteral
              ? "Filename is empty after removing path and illegal characters."
              : undefined
          }
          onChange={(e) =>
            setDraft((prev) => ({ ...prev, literal: e.currentTarget.value }))
          }
        />
      ) : stringParams.length === 0 ? (
        <Text size="sm" c="dimmed">
          Add a string parameter in the Parameters panel to use a parameter
          filename.
        </Text>
      ) : (
        <Select
          label="Filename parameter"
          placeholder="Pick a string parameter"
          data={stringParams.map((param) => ({
            value: param.name,
            label: `$${param.name}`,
          }))}
          value={paramKnown ? draft.paramName : null}
          onChange={(v) => {
            if (v) setDraft((prev) => ({ ...prev, paramName: v }));
          }}
        />
      )}
      <Text size="xs" c={emptyLiteral ? "red" : "dimmed"}>
        {previewBase ? (
          <>
            Will be saved as <b>{writeFileNameWithExtension(previewBase, draft.format)}</b>
            {draft.nameKind === "param" ? " (using the parameter's default value)" : ""}.
          </>
        ) : emptyLiteral ? (
          `The filename gets the .${draft.format} extension automatically once a valid name is entered.`
        ) : draft.nameKind === "param" && !paramKnown ? (
          `Pick a string parameter; its value is saved with the .${draft.format} extension added automatically.`
        ) : (
          `The filename gets the .${draft.format} extension automatically.`
        )}
      </Text>
    </Stack>
  );
}

function DbInsertForm({
  projectId,
  initial,
  connections,
  columnNames,
  lastInserted,
  onApply,
}: {
  projectId: string;
  initial: DataOf<"insert">;
  connections: DbConnectionInfo[];
  columnNames: string[];
  lastInserted?: number;
  onApply: (data: Record<string, unknown>) => void;
}) {
  const initialFingerprint = (data: {
    connectionId: string;
    table: string;
    columns?: Array<{ source: string; target: string }>;
  }) =>
    JSON.stringify({
      connectionId: data.connectionId,
      table: data.table,
      columns: data.columns ?? null,
    });
  const [entryKey, setEntryKey] = useState(`db:${initial.connectionId}`);
  const [table, setTable] = useState(initial.table);
  const [committedTable, setCommittedTable] = useState(initial.table);
  const [rows, setRows] = useState<Array<{ source: string; target: string }>>(() =>
    initial.columns
      ? initial.columns.map((c) => ({ ...c }))
      : columnNames.map((c) => ({ source: c, target: c })),
  );
  const [addSource, setAddSource] = useState("");
  const initialJsonRef = useRef(initialFingerprint(initial));
  const committedJsonRef = useRef<string | null>(null);
  useEffect(() => {
    const incoming = JSON.stringify({
      connectionId: initial.connectionId,
      table: initial.table,
      columns: initial.columns ?? null,
    });
    if (incoming === initialJsonRef.current) return;
    initialJsonRef.current = incoming;
    if (incoming !== committedJsonRef.current) {
      setEntryKey(`db:${initial.connectionId}`);
      setTable(initial.table);
      setCommittedTable(initial.table);
      setRows(
        initial.columns
          ? initial.columns.map((c) => ({ ...c }))
          : columnNames.map((c) => ({ source: c, target: c })),
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- columnNames is only read on external reset
  }, [initial]);
  const selectedConnectionId = entryKey.startsWith("db:") ? entryKey.slice(3) : "";
  const [tables, setTables] = useState<string[] | null>(null);
  const [tablesLoading, setTablesLoading] = useState(false);
  const [tablesError, setTablesError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  useEffect(() => {
    if (!selectedConnectionId || !connections.some((c) => c.id === selectedConnectionId)) {
      setTables(null);
      setTablesError(null);
      return;
    }
    let cancelled = false;
    setTablesLoading(true);
    setTablesError(null);
    fetchConnectionTables(projectId, selectedConnectionId)
      .then((t) => {
        if (!cancelled) setTables(t);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setTables(null);
          setTablesError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setTablesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, selectedConnectionId, retryNonce, connections]);
  const [tableColumns, setTableColumns] = useState<string[] | null>(null);
  const [columnsLoading, setColumnsLoading] = useState(false);
  const [columnsError, setColumnsError] = useState<string | null>(null);
  useEffect(() => {
    const tbl = committedTable.trim();
    if (
      !selectedConnectionId ||
      !InsertTableSchema.safeParse(tbl).success ||
      !connections.some((c) => c.id === selectedConnectionId)
    ) {
      setTableColumns(null);
      setColumnsError(null);
      return;
    }
    let cancelled = false;
    setColumnsLoading(true);
    fetchConnectionColumns(projectId, selectedConnectionId, tbl)
      .then((cols) => {
        if (!cancelled) {
          setTableColumns(cols);
          setColumnsError(null);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setTableColumns(null);
          setColumnsError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setColumnsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, committedTable, selectedConnectionId, connections]);
  if (connections.length === 0) {
    return (
      <Text size="sm">
        Add a database connection in the Sources tab first.
      </Text>
    );
  }
  const known = connections.some((c) => `db:${c.id}` === entryKey);
  const commit = (
    connectionKey: string,
    tableValue: string,
    rowsValue: Array<{ source: string; target: string }>,
  ) => {
    const connectionId = connectionKey.startsWith("db:") ? connectionKey.slice(3) : "";
    const cleaned = rowsValue
      .map((r) => ({ source: r.source.trim(), target: r.target.trim() }))
      .filter((r) => r.source.length > 0 && r.target.length > 0);
    const isIdentity =
      cleaned.length > 0 &&
      columnNames.length > 0 &&
      cleaned.length === columnNames.length &&
      cleaned.every((r, i) => r.source === columnNames[i] && r.target === r.source);
    const data = {
      connectionId,
      table: tableValue.trim(),
      ...(cleaned.length > 0 && !isIdentity ? { columns: cleaned } : {}),
    };
    committedJsonRef.current = initialFingerprint(data);
    onApply(data);
  };
  const updateRows = (next: Array<{ source: string; target: string }>) => {
    setRows(next);
    commit(entryKey, committedTable, next);
  };
  // Table edits persist immediately (lookup pick / leaving the field), so an
  // incomplete table name never overwrites the last valid one.
  const commitTable = (tableValue: string) => {
    const trimmed = tableValue.trim();
    if (!InsertTableSchema.safeParse(trimmed).success) return;
    if (trimmed === committedTable) return;
    setCommittedTable(trimmed);
    setTable(trimmed);
    commit(entryKey, trimmed, rows);
  };
  const mappedSources = new Set(rows.map((r) => r.source));
  const unmappedColumns = columnNames.filter((c) => !mappedSources.has(c));
  const addRow = (sourceValue: string = addSource) => {
    const src = sourceValue.trim();
    if (!src || mappedSources.has(src)) return;
    updateRows([...rows, { source: src, target: src }]);
    setAddSource("");
  };
  return (
    <Stack gap="sm">
      <Alert color="yellow" variant="light">
        Terminal sink: <b>running the flow</b> appends these rows to the table
        in one transaction. Previewing this node shows the rows that would be
        inserted — with the column mapping below applied — and writes
        nothing. Changes apply immediately. Connections and table changes are
        saved once a valid table name is picked (or on blur).
        {typeof lastInserted === "number" && (
          <>
            {" "}
            Last full run inserted <b>{lastInserted}</b> row(s).
          </>
        )}
      </Alert>
      <Select
        label="Connection"
        placeholder="Pick a connection"
        data={connections.map((c) => ({
          value: `db:${c.id}`,
          label: `${c.name} · ${connectionKindLabel(c.kind)} (${connectionDetail(c)})`,
        }))}
        value={known ? entryKey : null}
        onChange={(v) => {
          if (!v) return;
          setEntryKey(v);
          commit(v, committedTable, rows);
        }}
      />
      <Autocomplete
        label="Table (name or schema.name)"
        description={
          tables && tables.length > 0
            ? "Type to search this connection's tables, or type a name directly."
            : undefined
        }
        placeholder={
          tablesLoading
            ? "Loading tables…"
            : tables && tables.length > 0
              ? "Type or pick a table"
              : "my_table or public.my_table"
        }
        data={tables ?? []}
        value={table}
        onChange={setTable}
        onOptionSubmit={(v) => {
          setTable(v);
          commitTable(v);
        }}
        onBlur={() => commitTable(table)}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
        }}
        error={
          tablesError ? (
            <span title={tablesError}>
              Could not load tables — type a table name instead.
            </span>
          ) : undefined
        }
        limit={100}
        rightSection={
          tablesLoading ? (
            <Loader size="xs" />
          ) : known && selectedConnectionId ? (
            <ActionIcon
              variant="transparent"
              aria-label="Refresh table list"
              title="Refresh table list"
              onClick={() => setRetryNonce((n) => n + 1)}
            >
              <IconRefresh size={16} />
            </ActionIcon>
          ) : undefined
        }
        rightSectionPointerEvents={tablesLoading ? "none" : "auto"}
      />
      {rows.length > 0 ? (
        <Stack gap={4}>
          <Text
            size="xs"
            c="dimmed"
            title={columnsError ?? undefined}
          >
            Column mapping (input → target); remove a row to skip that column.
            Identity mapping over all input columns is saved implicit.
            {tableColumns && tableColumns.length > 0
              ? ` Target suggestions loaded from ${committedTable.trim()}.`
              : columnsError
                ? ` Could not load columns for ${committedTable.trim()} — type targets below.`
                : ""}
          </Text>
          {rows.map((row, i) => (
            <Group key={i} gap="xs" wrap="nowrap">
              <Text size="sm" style={{ width: 110, flexShrink: 0 }}>
                {row.source}
              </Text>
              <Text size="sm">→</Text>
              <Autocomplete
                aria-label={`Target column for ${row.source}`}
                value={row.target}
                onChange={(v) =>
                  updateRows(rows.map((r, j) => (j === i ? { ...r, target: v } : r)))
                }
                data={tableColumns ?? []}
                placeholder={columnsLoading ? "Loading columns…" : "target column"}
                limit={100}
                style={{ flex: 1 }}
              />
              <RemoveButton
                label={`Remove mapping for ${row.source}`}
                onClick={() => updateRows(rows.filter((_, j) => j !== i))}
              />
            </Group>
          ))}
        </Stack>
      ) : unmappedColumns.length === 0 ? (
        <Text size="xs" c="dimmed">
          No input columns known yet — all input columns will be inserted
          as-is. Connect an upstream node, then reopen to map/rename columns.
        </Text>
      ) : null}
      <Group align="flex-end" gap="xs" wrap="nowrap">
        <Autocomplete
          label="Add mapping for field"
          placeholder={
            unmappedColumns.length > 0 ? "Pick an unmapped field" : "Type a field name"
          }
          data={unmappedColumns}
          value={addSource}
          onChange={setAddSource}
          onOptionSubmit={(v) => addRow(v)}
          onKeyDown={(e) => {
            if (e.key === "Enter") addRow();
          }}
          limit={100}
          style={{ flex: 1 }}
        />
        <Button
          variant="light"
          disabled={!addSource.trim() || mappedSources.has(addSource.trim())}
          onClick={() => addRow()}
        >
          Add
        </Button>
      </Group>
      {columnNames.length > 0 && unmappedColumns.length === 0 && rows.length > 0 && (
        <Text size="xs" c="dimmed">
          All input columns are mapped.
        </Text>
      )}
    </Stack>
  );
}

function DbExecuteForm({
  initial,
  connections,
  parameters,
  lastExecuted,
  lastRowsAffected,
  onApply,
}: {
  initial: DataOf<"executeSql">;
  connections: DbConnectionInfo[];
  parameters: FlowParameter[];
  lastExecuted?: boolean;
  lastRowsAffected?: number;
  onApply: (data: Record<string, unknown>) => void;
}) {
  const [draft, setDraft] = useAutoAppliedState<{ entryKey: string; sql: string }>(
    { entryKey: `db:${initial.connectionId}`, sql: initial.sql },
    (next) => ({ connectionId: next.entryKey.slice(3), sql: next.sql.trim() }),
    onApply,
  );
  const { entryKey, sql } = draft;
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  if (connections.length === 0) {
    return (
      <Text size="sm">
        Add a database connection in the Sources tab first.
      </Text>
    );
  }
  const known = connections.some((c) => `db:${c.id}` === entryKey);
  return (
    <Stack gap="sm">
      <Alert color="yellow" variant="light">
        Runs this SQL command <b>only on a full flow run</b> (never on
        preview or download). Dependency links only — no data in or out.
        {lastExecuted && (
          <>
            {" "}
            Last full run executed it
            {typeof lastRowsAffected === "number"
              ? ` (${lastRowsAffected} row(s) affected)`
              : ""}
            .
          </>
        )}
      </Alert>
      <Select
        label="Connection"
        placeholder="Pick a connection"
        data={connections.map((c) => ({
          value: `db:${c.id}`,
          label: `${c.name} · ${connectionKindLabel(c.kind)} (${connectionDetail(c)})`,
        }))}
        value={known ? entryKey : null}
        onChange={(v) => {
          if (v) setDraft((prev) => ({ ...prev, entryKey: v }));
        }}
      />
      <Textarea
        ref={textareaRef}
        label="SQL command"
        autosize
        minRows={4}
        value={sql}
        onChange={(e) => setDraft((prev) => ({ ...prev, sql: e.currentTarget.value }))}
      />
      <SqlParameterHint
        parameters={parameters}
        undefinedNames={undefinedSqlParams(sql, parameters)}
        onInsert={(name) =>
          insertSqlParam(textareaRef.current, sql, (next) =>
            setDraft((prev) => ({ ...prev, sql: next })), name)
        }
      />
    </Stack>
  );
}


interface RunFlowBindingDraft {
  source: "literal" | "param";
  paramName: string;
  valueText: string;
}

interface RunFlowDraft {
  flowId: string;
  bindings: Record<string, RunFlowBindingDraft>;
}

function runFlowValueText(value: FlowParameterValue): string {
  if (Array.isArray(value)) return value.join(", ");
  return String(value);
}

function runFlowLiteral(type: FlowParameterType, text: string): FlowParameterValue {
  switch (type) {
    case "string":
      return text;
    case "number": {
      const parsed = Number(text.trim());
      return Number.isFinite(parsed) ? parsed : 0;
    }
    case "boolean":
      return text.trim() === "true";
    case "string[]":
      return text
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean);
    case "number[]":
      return text
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean)
        .map(Number)
        .filter(Number.isFinite);
  }
}

function runFlowDraftFromData(data: RunFlowData): RunFlowDraft {
  const bindings: Record<string, RunFlowBindingDraft> = {};
  for (const [name, binding] of Object.entries(data.bindings ?? {})) {
    bindings[name] =
      binding.kind === "param"
        ? { source: "param", paramName: binding.name, valueText: "" }
        : {
            source: "literal",
            paramName: "",
            valueText: runFlowValueText(binding.value),
          };
  }
  return { flowId: data.flowId ?? "", bindings };
}

function RunFlowForm({
  initial,
  savedFlows,
  flowDefinitions,
  parameters,
  onApply,
}: {
  initial: DataOf<"runFlow">;
  savedFlows: Array<{ id: string; name: string; updatedAt: string }>;
  flowDefinitions: Readonly<Record<string, Flow>>;
  parameters: FlowParameter[];
  onApply: (data: Record<string, unknown>) => void;
}) {
  const [draft, update] = useAutoAppliedState<RunFlowDraft>(
    runFlowDraftFromData(initial),
    (next) => {
      const callee = flowDefinitions[next.flowId];
      const inputParams = (callee?.parameters ?? []).filter((p) => p.input === true);
      const bindings: Record<string, RunFlowBinding> = {};
      for (const param of inputParams) {
        const binding = next.bindings[param.name] ?? {
          source: "literal" as const,
          paramName: "",
          valueText: runFlowValueText(param.defaultValue),
        };
        if (binding.source === "param") {
          const name = binding.paramName.trim();
          if (name) bindings[param.name] = { kind: "param", name };
        } else {
          bindings[param.name] = {
            kind: "literal",
            value: runFlowLiteral(param.type, binding.valueText),
          };
        }
      }
      return { flowId: next.flowId, bindings };
    },
    onApply,
  );

  const callee = flowDefinitions[draft.flowId];
  const inputParams = (callee?.parameters ?? []).filter((param) => param.input === true);
  const flowOptions = savedFlows.map((flow) => ({ value: flow.id, label: flow.name }));
  if (draft.flowId && !flowOptions.some((option) => option.value === draft.flowId)) {
    flowOptions.push({ value: draft.flowId, label: `${draft.flowId} (missing flow)` });
  }

  const updateBinding = (name: string, next: RunFlowBindingDraft) =>
    update((prev) => ({
      ...prev,
      bindings: { ...prev.bindings, [name]: next },
    }));

  return (
    <Stack gap="sm">
      <Select
        label="Saved flow"
        placeholder="Pick a saved flow"
        clearable
        searchable={flowOptions.length > 5}
        data={flowOptions}
        value={draft.flowId || null}
        onChange={(value) => {
          const flowId = value ?? "";
          const nextCallee = flowDefinitions[flowId];
          const bindings: Record<string, RunFlowBindingDraft> = {};
          for (const param of nextCallee?.parameters ?? []) {
            if (param.input !== true) continue;
            bindings[param.name] = {
              source: "literal",
              paramName: "",
              valueText: runFlowValueText(param.defaultValue),
            };
          }
          update({ flowId, bindings });
        }}
      />
      {savedFlows.length === 0 && (
        <Text size="xs" c="dimmed">
          No saved flows in this project yet — save a flow first, then pick it here.
        </Text>
      )}
      {draft.flowId && !callee && (
        <Text size="xs" c="red">
          Flow definition unavailable — the referenced saved flow may have been deleted.
        </Text>
      )}
      {callee && inputParams.length === 0 && (
        <Text size="xs" c="dimmed">
          This flow has no input parameters (parameters marked as inputs). It runs with
          its declared defaults.
        </Text>
      )}
      {inputParams.map((param) => {
        const binding = draft.bindings[param.name] ?? {
          source: "literal" as const,
          paramName: "",
          valueText: runFlowValueText(param.defaultValue),
        };
        const compatible = parameters.filter((caller) => caller.type === param.type);
        const callerOptions = compatible.map((caller) => ({
          value: caller.name,
          label: `$${caller.name} · ${caller.type}`,
        }));
        if (
          binding.source === "param" &&
          binding.paramName &&
          !callerOptions.some((option) => option.value === binding.paramName)
        ) {
          callerOptions.push({
            value: binding.paramName,
            label: `$${binding.paramName} (missing)`,
          });
        }
        return (
          <Stack
            key={param.name}
            gap={6}
            p="xs"
            style={{
              border: "1px solid var(--mantine-color-default-border)",
              borderRadius: "var(--mantine-radius-sm)",
            }}
          >
            <Group justify="space-between" gap="xs" wrap="nowrap">
              <Text size="xs" fw={600}>
                {param.name}
              </Text>
              <Text size="xs" c="dimmed">
                {param.type}
              </Text>
            </Group>
            {param.description && (
              <Text size="xs" c="dimmed">
                {param.description}
              </Text>
            )}
            <Group gap="xs" align="flex-end" wrap="nowrap">
              <Select
                label="Source"
                aria-label={`Binding source for ${param.name}`}
                w={110}
                data={[
                  { value: "literal", label: "Literal" },
                  { value: "param", label: "Parameter" },
                ]}
                value={binding.source}
                onChange={(value) => {
                  const source = (value as RunFlowBindingDraft["source"]) ?? "literal";
                  updateBinding(param.name, {
                    source,
                    paramName:
                      source === "param" ? (compatible[0]?.name ?? "") : binding.paramName,
                    valueText:
                      source === "literal" && !binding.valueText
                        ? runFlowValueText(param.defaultValue)
                        : binding.valueText,
                  });
                }}
              />
              {binding.source === "param" ? (
                compatible.length > 0 ? (
                  <Select
                    style={{ flex: 1, minWidth: 0 }}
                    label="Caller parameter"
                    aria-label={`Caller parameter for ${param.name}`}
                    searchable
                    placeholder="Pick a parameter"
                    data={callerOptions}
                    value={binding.paramName || null}
                    onChange={(value) =>
                      updateBinding(param.name, {
                        ...binding,
                        paramName: value ?? "",
                      })
                    }
                  />
                ) : (
                  <Text size="xs" c="dimmed" style={{ flex: 1, paddingBottom: 6 }}>
                    No caller parameter of type "{param.type}" — define one in the Parameters
                    tab.
                  </Text>
                )
              ) : param.type === "boolean" ? (
                <Select
                  style={{ flex: 1, minWidth: 0 }}
                  label="Value"
                  aria-label={`Value for ${param.name}`}
                  data={[
                    { value: "true", label: "true" },
                    { value: "false", label: "false" },
                  ]}
                  value={binding.valueText === "false" ? "false" : "true"}
                  onChange={(value) =>
                    updateBinding(param.name, {
                      ...binding,
                      valueText: value ?? "true",
                    })
                  }
                />
              ) : (
                <TextInput
                  style={{ flex: 1, minWidth: 0 }}
                  label="Value"
                  aria-label={`Value for ${param.name}`}
                  placeholder={
                    param.type === "string[]" || param.type === "number[]"
                      ? "comma-separated"
                      : param.type === "number"
                        ? "number"
                        : "text"
                  }
                  value={binding.valueText}
                  onChange={(event) =>
                    updateBinding(param.name, {
                      ...binding,
                      valueText: event.currentTarget.value,
                    })
                  }
                />
              )}
            </Group>
          </Stack>
        );
      })}
    </Stack>
  );
}

interface ForEachRowBindingDraft {
  source: "literal" | "param" | "column";
  paramName: string;
  column: string;
  valueText: string;
}

interface ForEachRowDraft {
  flowId: string;
  bindings: Record<string, ForEachRowBindingDraft>;
}

function forEachRowDraftFromData(data: ForEachRowData): ForEachRowDraft {
  const bindings: Record<string, ForEachRowBindingDraft> = {};
  for (const [name, binding] of Object.entries(data.bindings ?? {})) {
    bindings[name] =
      binding.kind === "param"
        ? { source: "param", paramName: binding.name, column: "", valueText: "" }
        : binding.kind === "column"
          ? { source: "column", paramName: "", column: binding.column, valueText: "" }
          : {
              source: "literal",
              paramName: "",
              column: "",
              valueText: runFlowValueText(binding.value),
            };
  }
  return { flowId: data.flowId ?? "", bindings };
}

function isScalarParameterType(type: FlowParameterType): boolean {
  return type === "string" || type === "number" || type === "boolean";
}

/** Whether an input column dtype can supply a scalar parameter type (mirrors engine). */
function columnMatchesParameter(dtype: string, type: FlowParameterType): boolean {
  switch (type) {
    case "string":
      return /^(String|Utf8|Categorical|Enum)/i.test(dtype);
    case "number":
      return /^(Int|UInt|Float|Decimal)/i.test(dtype);
    case "boolean":
      return /^(Bool|Boolean)$/i.test(dtype);
    default:
      return false;
  }
}

function ForEachRowForm({
  initial,
  savedFlows,
  flowDefinitions,
  parameters,
  inputSchema,
  onApply,
}: {
  initial: DataOf<"forEachRow">;
  savedFlows: Array<{ id: string; name: string; updatedAt: string }>;
  flowDefinitions: Readonly<Record<string, Flow>>;
  parameters: FlowParameter[];
  inputSchema: ColumnSchema[];
  onApply: (data: Record<string, unknown>) => void;
}) {
  const [draft, update] = useAutoAppliedState<ForEachRowDraft>(
    forEachRowDraftFromData(initial),
    (next) => {
      const callee = flowDefinitions[next.flowId];
      const inputParams = (callee?.parameters ?? []).filter((p) => p.input === true);
      const bindings: Record<string, ForEachRowBinding> = {};
      for (const param of inputParams) {
        const binding = next.bindings[param.name] ?? {
          source: "literal" as const,
          paramName: "",
          column: "",
          valueText: runFlowValueText(param.defaultValue),
        };
        if (binding.source === "param") {
          const name = binding.paramName.trim();
          if (name) bindings[param.name] = { kind: "param", name };
        } else if (binding.source === "column" && isScalarParameterType(param.type)) {
          const column = binding.column.trim();
          if (column) bindings[param.name] = { kind: "column", column };
        } else {
          bindings[param.name] = {
            kind: "literal",
            value: runFlowLiteral(param.type, binding.valueText),
          };
        }
      }
      return { flowId: next.flowId, bindings };
    },
    onApply,
  );

  const callee = flowDefinitions[draft.flowId];
  const inputParams = (callee?.parameters ?? []).filter((param) => param.input === true);
  const flowOptions = savedFlows.map((flow) => ({ value: flow.id, label: flow.name }));
  if (draft.flowId && !flowOptions.some((option) => option.value === draft.flowId)) {
    flowOptions.push({ value: draft.flowId, label: `${draft.flowId} (missing flow)` });
  }

  const updateBinding = (name: string, next: ForEachRowBindingDraft) =>
    update((prev) => ({
      ...prev,
      bindings: { ...prev.bindings, [name]: next },
    }));

  return (
    <Stack gap="sm">
      <Select
        label="Saved flow"
        placeholder="Pick a saved flow"
        clearable
        searchable={flowOptions.length > 5}
        data={flowOptions}
        value={draft.flowId || null}
        onChange={(value) => {
          const flowId = value ?? "";
          const nextCallee = flowDefinitions[flowId];
          const bindings: Record<string, ForEachRowBindingDraft> = {};
          for (const param of nextCallee?.parameters ?? []) {
            if (param.input !== true) continue;
            bindings[param.name] = {
              source: "literal",
              paramName: "",
              column: "",
              valueText: runFlowValueText(param.defaultValue),
            };
          }
          update({ flowId, bindings });
        }}
      />
      {savedFlows.length === 0 && (
        <Text size="xs" c="dimmed">
          No saved flows in this project yet — save a flow first, then pick it here.
        </Text>
      )}
      {draft.flowId && !callee && (
        <Text size="xs" c="red">
          Flow definition unavailable — the referenced saved flow may have been deleted.
        </Text>
      )}
      {callee && inputParams.length === 0 && (
        <Text size="xs" c="dimmed">
          This flow has no input parameters (parameters marked as inputs). It runs with
          its declared defaults once per input row.
        </Text>
      )}
      {inputParams.map((param) => {
        const binding = draft.bindings[param.name] ?? {
          source: "literal" as const,
          paramName: "",
          column: "",
          valueText: runFlowValueText(param.defaultValue),
        };
        const scalar = isScalarParameterType(param.type);
        const source =
          !scalar && binding.source === "column" ? "literal" : binding.source;
        const compatible = parameters.filter((caller) => caller.type === param.type);
        const callerOptions = compatible.map((caller) => ({
          value: caller.name,
          label: `$${caller.name} · ${caller.type}`,
        }));
        if (
          source === "param" &&
          binding.paramName &&
          !callerOptions.some((option) => option.value === binding.paramName)
        ) {
          callerOptions.push({
            value: binding.paramName,
            label: `$${binding.paramName} (missing)`,
          });
        }
        const compatibleColumns = inputSchema
          .filter((column) => columnMatchesParameter(column.dtype, param.type))
          .map((column) => column.name);
        return (
          <Stack
            key={param.name}
            gap={6}
            p="xs"
            style={{
              border: "1px solid var(--mantine-color-default-border)",
              borderRadius: "var(--mantine-radius-sm)",
            }}
          >
            <Group justify="space-between" gap="xs" wrap="nowrap">
              <Text size="xs" fw={600}>
                {param.name}
              </Text>
              <Text size="xs" c="dimmed">
                {param.type}
              </Text>
            </Group>
            {param.description && (
              <Text size="xs" c="dimmed">
                {param.description}
              </Text>
            )}
            <Group gap="xs" align="flex-end" wrap="nowrap">
              <Select
                label="Source"
                aria-label={`Binding source for ${param.name}`}
                w={110}
                data={[
                  { value: "literal", label: "Literal" },
                  { value: "param", label: "Parameter" },
                  ...(scalar ? [{ value: "column", label: "Row column" }] : []),
                ]}
                value={source}
                onChange={(value) => {
                  const nextSource = (value as ForEachRowBindingDraft["source"]) ?? "literal";
                  updateBinding(param.name, {
                    source: nextSource,
                    paramName:
                      nextSource === "param"
                        ? (compatible[0]?.name ?? "")
                        : binding.paramName,
                    column:
                      nextSource === "column"
                        ? binding.column || compatibleColumns[0] || ""
                        : binding.column,
                    valueText:
                      nextSource === "literal" && !binding.valueText
                        ? runFlowValueText(param.defaultValue)
                        : binding.valueText,
                  });
                }}
              />
              {source === "param" ? (
                compatible.length > 0 ? (
                  <Select
                    style={{ flex: 1, minWidth: 0 }}
                    label="Caller parameter"
                    aria-label={`Caller parameter for ${param.name}`}
                    searchable
                    placeholder="Pick a parameter"
                    data={callerOptions}
                    value={binding.paramName || null}
                    onChange={(value) =>
                      updateBinding(param.name, {
                        ...binding,
                        source: "param",
                        paramName: value ?? "",
                      })
                    }
                  />
                ) : (
                  <Text size="xs" c="dimmed" style={{ flex: 1, paddingBottom: 6 }}>
                    No caller parameter of type "{param.type}" — define one in the
                    Parameters tab.
                  </Text>
                )
              ) : source === "column" ? (
                <Autocomplete
                  style={{ flex: 1, minWidth: 0 }}
                  label="Row column"
                  aria-label={`Row column for ${param.name}`}
                  data={compatibleColumns}
                  limit={100}
                  value={binding.column}
                  placeholder={
                    inputSchema.length > 0 && compatibleColumns.length === 0
                      ? "no compatible input column"
                      : "Pick an input column"
                  }
                  onChange={(value) =>
                    updateBinding(param.name, {
                      ...binding,
                      source: "column",
                      column: value,
                    })
                  }
                />
              ) : param.type === "boolean" ? (
                <Select
                  style={{ flex: 1, minWidth: 0 }}
                  label="Value"
                  aria-label={`Value for ${param.name}`}
                  data={[
                    { value: "true", label: "true" },
                    { value: "false", label: "false" },
                  ]}
                  value={binding.valueText === "false" ? "false" : "true"}
                  onChange={(value) =>
                    updateBinding(param.name, {
                      ...binding,
                      source: "literal",
                      valueText: value ?? "true",
                    })
                  }
                />
              ) : (
                <TextInput
                  style={{ flex: 1, minWidth: 0 }}
                  label="Value"
                  aria-label={`Value for ${param.name}`}
                  placeholder={
                    param.type === "string[]" || param.type === "number[]"
                      ? "comma-separated"
                      : param.type === "number"
                        ? "number"
                        : "text"
                  }
                  value={binding.valueText}
                  onChange={(event) =>
                    updateBinding(param.name, {
                      ...binding,
                      source: "literal",
                      valueText: event.currentTarget.value,
                    })
                  }
                />
              )}
            </Group>
            {source === "column" && inputSchema.length > 0 && compatibleColumns.length === 0 && (
              <Text size="xs" c="dimmed">
                No "{param.type}" column exists in this node's input table.
              </Text>
            )}
          </Stack>
        );
      })}
    </Stack>
  );
}

export function NodeInspector({
  projectId,
  node,
  uploads,
  connections,
  parameters,
  columnNames,
  rightColumnNames = [],
  inputSchema,
  onApply,
  onDescriptionChange,
  onPreview,
  onDelete,
  previewLoading,
  savedFlows = [],
  flowDefinitions = {},
}: NodeInspectorProps) {
  const kind = node.data.kind;
  const flowData = node.data.flowData;
  const apply = (data: Record<string, unknown>) => onApply(node.id, data);

  return (
    <Stack gap="sm">
      <Group justify="space-between">
        <Text fw={700}>{KIND_META[kind].label}</Text>
        <Text size="xs" c="dimmed">
          {nodeDisplayName(node.id, [{ id: node.id, data: { kind } }])}
        </Text>
      </Group>
      <Text size="xs" c="dimmed">
        Changes apply immediately — press Ctrl+Z (Cmd+Z on macOS) to undo.
      </Text>
      <TextInput
        label="Description"
        aria-label="Node description"
        description="Optional note shown on the card and in code comments."
        placeholder="Add a short note for this node…"
        maxLength={NODE_DESCRIPTION_MAX_LENGTH}
        value={node.data.description ?? ""}
        onChange={(event) =>
          onDescriptionChange(node.id, event.currentTarget.value)
        }
      />

      {kind === "source" && (
        <SourceFileForm initial={flowData as DataOf<"source">} uploads={uploads} onApply={apply} />
      )}
      {kind === "excelSource" && (
        <ExcelSourceForm
          initial={flowData as DataOf<"excelSource">}
          uploads={uploads}
          onApply={apply}
        />
      )}
      {kind === "dbQuery" && (
        <DbQueryForm
          initial={flowData as DataOf<"dbQuery">}
          connections={connections}
          parameters={parameters}
          onApply={apply}
        />
      )}
      {kind === "dbTable" && (
        <DbTableForm
          projectId={projectId}
          initial={flowData as DataOf<"dbTable">}
          connections={connections}
          onApply={apply}
        />
      )}
      {kind === "insert" && (
        <DbInsertForm
          projectId={projectId}
          initial={flowData as DataOf<"insert">}
          connections={connections}
          columnNames={columnNames}
          lastInserted={node.data.lastInserted}
          onApply={apply}
        />
      )}
      {kind === "executeSql" && (
        <DbExecuteForm
          initial={flowData as DataOf<"executeSql">}
          connections={connections}
          parameters={parameters}
          lastExecuted={node.data.lastExecuted}
          lastRowsAffected={node.data.lastRowsAffected}
          onApply={apply}
        />
      )}
      {kind === "writeFile" && (
        <WriteFileForm
          initial={flowData as DataOf<"writeFile">}
          parameters={parameters}
          lastWritten={node.data.lastWritten}
          onApply={apply}
        />
      )}
      {kind === "filter" && (
        <FilterForm
          initial={flowData as DataOf<"filter">}
          columnNames={columnNames}
          inputSchema={inputSchema}
          parameters={parameters}
          onApply={apply}
        />
      )}
      {kind === "columnFilter" && (
        <ColumnFilterForm
          initial={flowData as DataOf<"columnFilter">}
          parameters={parameters}
          onApply={apply}
        />
      )}
      {kind === "select" && (
        <SelectForm initial={flowData as DataOf<"select">} columnNames={columnNames} onApply={apply} />
      )}
      {kind === "columnPick" && (
        <ColumnPickForm
          initial={flowData as DataOf<"columnPick">}
          columnNames={columnNames}
          onApply={apply}
        />
      )}
      {kind === "withColumn" && (
        <WithColumnForm initial={flowData as DataOf<"withColumn">} columnNames={columnNames} onApply={apply} />
      )}
      {kind === "split" && (
        <SplitForm
          initial={flowData as DataOf<"split">}
          columnNames={columnNames}
          inputSchema={inputSchema}
          parameters={parameters}
          onApply={apply}
        />
      )}
      {kind === "if" && (
        <IfForm
          initial={flowData as DataOf<"if">}
          columnNames={columnNames}
          inputSchema={inputSchema}
          parameters={parameters}
          onApply={apply}
        />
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
      {kind === "pivot" && (
        <PivotForm initial={flowData as DataOf<"pivot">} columnNames={columnNames} onApply={apply} />
      )}
      {kind === "unpivot" && (
        <UnpivotForm
          initial={flowData as DataOf<"unpivot">}
          columnNames={columnNames}
          onApply={apply}
        />
      )}
      {kind === "join" && (
        <JoinForm
          initial={flowData as DataOf<"join">}
          columnNames={columnNames}
          rightColumnNames={rightColumnNames}
          onApply={apply}
        />
      )}
      {kind === "limit" && <LimitForm initial={flowData as DataOf<"limit">} onApply={apply} />}
      {kind === "runFlow" && (
        <RunFlowForm
          initial={flowData as DataOf<"runFlow">}
          savedFlows={savedFlows}
          flowDefinitions={flowDefinitions}
          parameters={parameters}
          onApply={apply}
        />
      )}
      {kind === "forEachRow" && (
        <ForEachRowForm
          initial={flowData as DataOf<"forEachRow">}
          savedFlows={savedFlows}
          flowDefinitions={flowDefinitions}
          parameters={parameters}
          inputSchema={inputSchema}
          onApply={apply}
        />
      )}
      {kind === "output" && (
        <Text size="sm" c="dimmed">
          Optional terminal node — when present, full runs, exports, and
          subflow calls use its input as the flow result. Without one, they
          use the last table-producing node in the flow instead.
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
