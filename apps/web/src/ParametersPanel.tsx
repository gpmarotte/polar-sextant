import { useState } from "react";
import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  Group,
  Modal,
  Select,
  Stack,
  Text,
  TextInput,
} from "@mantine/core";
import { IconPencil, IconPlus, IconTrash, IconVariable } from "@tabler/icons-react";
import type { FlowParameter, FlowParameterType } from "@polar-sextant/flow";

const PARAM_TYPES: Array<{ value: FlowParameterType; label: string }> = [
  { value: "string", label: "string" },
  { value: "number", label: "number" },
  { value: "boolean", label: "boolean" },
  { value: "string[]", label: "string[]" },
  { value: "number[]", label: "number[]" },
];

interface ParamDraft {
  name: string;
  type: FlowParameterType;
  /** Unparsed default text (comma-separated for list types). */
  defaultText: string;
  description: string;
}

function valueToText(value: FlowParameter["defaultValue"]): string {
  if (Array.isArray(value)) return value.join(", ");
  return String(value);
}

function toDraft(param: FlowParameter): ParamDraft {
  return {
    name: param.name,
    type: param.type,
    defaultText: valueToText(param.defaultValue),
    description: param.description ?? "",
  };
}

const NUMBER_TEXT = /^-?\d+(\.\d+)?$/;

/** Parse a draft's default text under its type; null when it doesn't parse. */
function parseDefault(draft: ParamDraft): FlowParameter["defaultValue"] | null {
  const text = draft.defaultText;
  switch (draft.type) {
    case "string":
      return text;
    case "number": {
      const trimmed = text.trim();
      return NUMBER_TEXT.test(trimmed) ? Number(trimmed) : null;
    }
    case "boolean":
      return text.trim() === "true" ? true : text.trim() === "false" ? false : null;
    case "string[]":
      return text
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part !== "");
    case "number[]": {
      const parts = text
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part !== "");
      return parts.every((part) => NUMBER_TEXT.test(part))
        ? parts.map(Number)
        : null;
    }
  }
}

function draftError(draft: ParamDraft, otherNames: readonly string[]): string | null {
  const name = draft.name.trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    return "Name must be a valid identifier (letters, digits, underscore).";
  }
  if (otherNames.includes(name)) {
    return `A parameter named "$${name}" already exists.`;
  }
  if (parseDefault(draft) === null) {
    return `Default value does not match type "${draft.type}".`;
  }
  return null;
}

/** Best-effort default text when the declared type changes. */
function defaultTextForType(type: FlowParameterType, previousText: string): string {
  const probe: ParamDraft = { name: "x", type, defaultText: previousText, description: "" };
  if (parseDefault(probe) !== null) return previousText;
  switch (type) {
    case "number":
      return "0";
    case "boolean":
      return "true";
    default:
      return "";
  }
}

function draftToParameter(draft: ParamDraft): FlowParameter {
  return {
    name: draft.name.trim(),
    type: draft.type,
    // Caller validated with draftError, so this never parses to null.
    defaultValue: parseDefault(draft) ?? "",
    ...(draft.description.trim() ? { description: draft.description.trim() } : {}),
  };
}

function ParameterForm({
  editing,
  suggestedName,
  otherNames,
  inUse,
  onSave,
  onCancel,
}: {
  editing: FlowParameter | null;
  suggestedName: string;
  /** Names of the *other* parameters (duplicate check excludes self). */
  otherNames: string[];
  /** Whether the parameter being edited is referenced by a condition. */
  inUse: boolean;
  onSave: (param: FlowParameter) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState<ParamDraft>(() =>
    editing
      ? toDraft(editing)
      : { name: suggestedName, type: "string", defaultText: "", description: "" },
  );
  const update = (patch: Partial<ParamDraft>) =>
    setDraft((prev) => ({ ...prev, ...patch }));

  const error = draftError(draft, otherNames);
  const renamingInUse =
    editing !== null && inUse && draft.name.trim() !== editing.name;

  return (
    <Stack gap="xs">
      <TextInput
        label="Name"
        description="Referenced in filter/split conditions as $name"
        placeholder="minPrice"
        value={draft.name}
        onChange={(e) => update({ name: e.currentTarget.value })}
      />
      <Select
        label="Type"
        data={PARAM_TYPES}
        value={draft.type}
        onChange={(v) => {
          const type = (v as FlowParameterType) ?? "string";
          update({ type, defaultText: defaultTextForType(type, draft.defaultText) });
        }}
      />
      {draft.type === "boolean" ? (
        <Select
          label="Default value"
          data={[
            { value: "true", label: "true" },
            { value: "false", label: "false" },
          ]}
          value={draft.defaultText === "false" ? "false" : "true"}
          onChange={(v) => update({ defaultText: v ?? "true" })}
        />
      ) : (
        <TextInput
          label="Default value"
          placeholder={
            draft.type === "string[]"
              ? "a, b, c"
              : draft.type === "number[]"
                ? "1, 2, 3"
                : draft.type === "number"
                  ? "0"
                  : "default"
          }
          value={draft.defaultText}
          onChange={(e) => update({ defaultText: e.currentTarget.value })}
        />
      )}
      <TextInput
        label="Description (optional)"
        placeholder="What is this parameter for?"
        value={draft.description}
        onChange={(e) => update({ description: e.currentTarget.value })}
      />
      {renamingInUse && (
        <Alert color="yellow" variant="light">
          This parameter is in use — renaming it breaks conditions referencing{" "}
          <b>${editing.name}</b> until they are updated.
        </Alert>
      )}
      {error && (
        <Text size="xs" c="red">
          {error}
        </Text>
      )}
      <Group grow>
        <Button variant="light" onClick={onCancel}>
          Cancel
        </Button>
        <Button disabled={error !== null} onClick={() => onSave(draftToParameter(draft))}>
          Save
        </Button>
      </Group>
    </Stack>
  );
}

interface ParametersPanelProps {
  parameters: FlowParameter[];
  /** Names referenced by a filter/split condition (`$name`). */
  usedNames?: ReadonlySet<string>;
  onChange: (next: FlowParameter[]) => void;
  /** App-level delete request (scans all flows and confirms consequences). */
  onRequestDelete: (name: string) => void | Promise<void>;
}

/**
 * Left-panel vault for flow-global parameters, mirroring the database
 * connections list: a compact list here, add/edit in a modal dialog.
 */
export function ParametersPanel({
  parameters,
  usedNames,
  onChange,
  onRequestDelete,
}: ParametersPanelProps) {
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<FlowParameter | null>(null);

  const closeForm = () => {
    setFormOpen(false);
    setEditing(null);
  };

  const suggestedName = () => {
    const existing = new Set(parameters.map((p) => p.name));
    let n = parameters.length + 1;
    while (existing.has(`param${n}`)) n++;
    return `param${n}`;
  };

  const handleSave = (param: FlowParameter) => {
    if (editing) {
      onChange(parameters.map((p) => (p.name === editing.name ? param : p)));
    } else {
      onChange([...parameters, param]);
    }
    closeForm();
  };

  return (
    <Stack gap="xs" style={{ paddingRight: 14 }}>
      <Group gap="xs">
        <Text fw={600}>Parameters</Text>
        {parameters.length > 0 && (
          <Badge size="xs" variant="light" color="grape">
            {parameters.length}
          </Badge>
        )}
      </Group>
      <Text size="xs" c="dimmed">
        Named values referenced as <code>$name</code> in filter/split conditions. Define
        once, reuse everywhere.
      </Text>
      {parameters.length === 0 && (
        <Text size="xs" c="dimmed">
          No parameters yet.
        </Text>
      )}
      {parameters.length > 0 && (
        <Stack gap={4}>
          {parameters.map((param) => {
            const inUse = usedNames?.has(param.name) ?? false;
            const subtitle = [
              param.type,
              valueToText(param.defaultValue) || "∅",
              ...(param.description ? [param.description] : []),
              ...(inUse ? ["in use"] : []),
            ].join(" · ");
            return (
              <Group key={param.name} justify="space-between" wrap="nowrap" pr="sm">
                <Group gap="xs" wrap="nowrap" flex={1} miw={0}>
                  <IconVariable size={18} stroke={1.75} />
                  <Stack gap={0} flex={1} miw={0}>
                    <Text size="sm" lineClamp={1}>
                      ${param.name}
                    </Text>
                    <Text size="xs" c="dimmed" lineClamp={1}>
                      {subtitle}
                    </Text>
                  </Stack>
                </Group>
                <Group gap={2} wrap="nowrap">
                  <ActionIcon
                    variant="subtle"
                    color="gray"
                    title="Edit parameter"
                    aria-label={`Edit parameter ${param.name}`}
                    onClick={() => {
                      setEditing(param);
                      setFormOpen(true);
                    }}
                  >
                    <IconPencil size={16} stroke={1.75} />
                  </ActionIcon>
                  <ActionIcon
                    variant="subtle"
                    color="red"
                    title={
                      inUse
                        ? "In use by a filter/split condition — deleting it will break runs until the reference is changed"
                        : "Delete parameter"
                    }
                    aria-label={`Delete parameter ${param.name}`}
                    onClick={() => void onRequestDelete(param.name)}
                  >
                    <IconTrash size={16} stroke={1.75} />
                  </ActionIcon>
                </Group>
              </Group>
            );
          })}
        </Stack>
      )}

      <Button
        variant="light"
        leftSection={<IconPlus size={16} stroke={1.75} />}
        justify="flex-start"
        onClick={() => {
          setEditing(null);
          setFormOpen(true);
        }}
      >
        Add parameter
      </Button>

      <Modal
        opened={formOpen}
        onClose={closeForm}
        title={editing ? `Edit "$${editing.name}"` : "New parameter"}
        centered
        size="md"
        closeButtonProps={{ "aria-label": "Close" }}
      >
        {formOpen && (
          <ParameterForm
            key={editing ? `edit:${editing.name}` : "new"}
            editing={editing}
            suggestedName={suggestedName()}
            otherNames={parameters
              .filter((p) => p.name !== editing?.name)
              .map((p) => p.name)}
            inUse={editing !== null && (usedNames?.has(editing.name) ?? false)}
            onSave={handleSave}
            onCancel={closeForm}
          />
        )}
      </Modal>
    </Stack>
  );
}
