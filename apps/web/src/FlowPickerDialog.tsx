import {
  ActionIcon,
  Button,
  Group,
  Modal,
  ScrollArea,
  Stack,
  Text,
  TextInput,
  UnstyledButton,
} from "@mantine/core";
import { IconFilePlus, IconSearch, IconTrash } from "@tabler/icons-react";
import { useState } from "react";

interface FlowPickerDialogProps {
  opened: boolean;
  onClose: () => void;
  flows: Array<{ id: string; name: string; updatedAt: string }>;
  onNew: () => void;
  onOpen: (id: string) => void;
  onDelete: (id: string) => void;
}

/** Saved-flow selection dialog, matching the project picker pattern. */
export function FlowPickerDialog({
  opened,
  onClose,
  flows,
  onNew,
  onOpen,
  onDelete,
}: FlowPickerDialogProps) {
  const [query, setQuery] = useState("");
  const trimmedQuery = query.trim().toLowerCase();
  const visibleFlows = trimmedQuery
    ? flows.filter((flow) => flow.name.toLowerCase().includes(trimmedQuery))
    : flows;

  return (
    <Modal
      opened={opened}
      onClose={onClose}
      title="Open flow"
      centered
      size="lg"
      closeButtonProps={{ "aria-label": "Close" }}
    >
      <Stack gap="md">
        <Group justify="space-between" wrap="nowrap">
          <Text fw={600}>Saved flows</Text>
          <Button leftSection={<IconFilePlus size={16} stroke={1.75} />} onClick={onNew}>
            New flow
          </Button>
        </Group>

        {flows.length > 0 && (
          <TextInput
            aria-label="Search saved flows"
            placeholder="Search saved flows…"
            leftSection={<IconSearch size={14} stroke={1.75} />}
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
        )}

        <ScrollArea.Autosize mah="50vh" type="auto">
          <Stack gap="xs">
            {flows.length === 0 ? (
              <Text size="sm" c="dimmed">
                No saved flows in this project yet.
              </Text>
            ) : visibleFlows.length === 0 ? (
              <Text size="sm" c="dimmed">
                No flows match “{query.trim()}”.
              </Text>
            ) : (
              visibleFlows.map((flow) => (
                <div
                  key={flow.id}
                  style={{
                    border: "1px solid var(--mantine-color-default-border)",
                    borderRadius: "var(--mantine-radius-sm)",
                    padding: "var(--mantine-spacing-sm)",
                  }}
                >
                  <Group justify="space-between" wrap="nowrap">
                    <UnstyledButton
                      aria-label={`Open flow ${flow.name}`}
                      title={`Open flow ${flow.name}`}
                      onClick={() => onOpen(flow.id)}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        textAlign: "left",
                        borderRadius: "var(--mantine-radius-xs)",
                        paddingBlock: 2,
                      }}
                    >
                      <Stack gap={0} style={{ minWidth: 0 }}>
                        <Text fw={600} truncate>
                          {flow.name}
                        </Text>
                        <Text size="xs" c="dimmed">
                          Updated {new Date(flow.updatedAt).toLocaleString()}
                        </Text>
                      </Stack>
                    </UnstyledButton>
                    <Group gap="xs" wrap="nowrap">
                      <Button size="xs" variant="light" onClick={() => onOpen(flow.id)}>
                        Open
                      </Button>
                      <ActionIcon
                        variant="subtle"
                        color="red"
                        aria-label={`Delete flow ${flow.name}`}
                        title="Delete flow"
                        onClick={() => onDelete(flow.id)}
                      >
                        <IconTrash size={16} stroke={1.75} />
                      </ActionIcon>
                    </Group>
                  </Group>
                </div>
              ))
            )}
          </Stack>
        </ScrollArea.Autosize>
      </Stack>
    </Modal>
  );
}
