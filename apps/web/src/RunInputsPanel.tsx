import { ActionIcon, Badge, Group, Select, Stack, Text, TextInput } from "@mantine/core";
import { IconRestore, IconVariable } from "@tabler/icons-react";
import type { FlowParameter } from "@polar-sextant/flow";
import { formatParameterValue } from "./runInputs";
import type { RunInputDrafts } from "./runInputs";

interface RunInputsPanelProps {
  parameters: FlowParameter[];
  /** Raw overrides keyed by parameter name; absent name = use default. */
  drafts: RunInputDrafts;
  /** Parse errors from `resolveRunInputs` keyed by parameter name. */
  errors: Record<string, string>;
  onChange: (next: RunInputDrafts) => void;
}

/**
 * Values supplied to the next run/export for parameters marked `input`.
 * Overrides live with the open flow tab and are not saved into the flow.
 */
export function RunInputsPanel({
  parameters,
  drafts,
  errors,
  onChange,
}: RunInputsPanelProps) {
  const inputs = parameters.filter((param) => param.input === true);

  const setDraft = (name: string, text: string) => {
    onChange({ ...drafts, [name]: text });
  };
  const resetDraft = (name: string) => {
    const { [name]: _removed, ...rest } = drafts;
    onChange(rest);
  };

  return (
    <Stack gap="xs" style={{ paddingRight: 14 }}>
      <Group gap="xs">
        <Text fw={600}>Run inputs</Text>
        {inputs.length > 0 && (
          <Badge size="xs" variant="light" color="blue">
            {inputs.length}
          </Badge>
        )}
      </Group>
      <Text size="xs" c="dimmed">
        Values for parameters marked as inputs. Overrides apply to runs and exports of
        this flow without changing its saved defaults.
      </Text>
      {inputs.length === 0 ? (
        <Text size="xs" c="dimmed">
          No input parameters. Edit a parameter and enable “Expose as run input” to
          override it per run.
        </Text>
      ) : (
        <Stack gap="sm">
          {inputs.map((param) => {
            const draft = drafts[param.name];
            const defaultValue = formatParameterValue(param.defaultValue);
            const value = draft ?? defaultValue;
            const error = errors[param.name];
            return (
              <Stack key={param.name} gap={4}>
                <Group gap={6} wrap="nowrap">
                  <IconVariable size={16} stroke={1.75} style={{ flexShrink: 0 }} />
                  <Text size="sm" fw={500} lineClamp={1} flex={1} miw={0}>
                    ${param.name}
                  </Text>
                  <Badge size="xs" variant="light" color="gray">
                    {param.type}
                  </Badge>
                  {draft !== undefined && (
                    <ActionIcon
                      variant="subtle"
                      color="gray"
                      size="sm"
                      title={`Reset to default (${defaultValue || "∅"})`}
                      aria-label={`Reset input ${param.name} to default`}
                      onClick={() => resetDraft(param.name)}
                    >
                      <IconRestore size={14} stroke={1.75} />
                    </ActionIcon>
                  )}
                </Group>
                {param.type === "boolean" ? (
                  <Select
                    aria-label={`Input ${param.name}`}
                    data={[
                      { value: "true", label: "true" },
                      { value: "false", label: "false" },
                    ]}
                    value={draft === "false" || (draft === undefined && value === "false") ? "false" : "true"}
                    onChange={(next) => setDraft(param.name, next ?? "true")}
                    size="xs"
                    allowDeselect={false}
                  />
                ) : (
                  <TextInput
                    aria-label={`Input ${param.name}`}
                    value={value}
                    placeholder={
                      param.type === "string[]"
                        ? "a, b, c"
                        : param.type === "number[]"
                          ? "1, 2, 3"
                          : param.type === "number"
                            ? "0"
                            : "default"
                    }
                    onChange={(e) => {
                      const text = e.currentTarget.value;
                      // Typing a value equal to the default just clears the
                      // override, so the reset affordance tracks real edits.
                      if (text === defaultValue) resetDraft(param.name);
                      else setDraft(param.name, text);
                    }}
                    size="xs"
                    error={error}
                  />
                )}
                {param.type === "boolean" && error && (
                  <Text size="xs" c="red">
                    {error}
                  </Text>
                )}
                {param.description && (
                  <Text size="xs" c="dimmed">
                    {param.description}
                  </Text>
                )}
              </Stack>
            );
          })}
        </Stack>
      )}
    </Stack>
  );
}
