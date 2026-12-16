import { Button, Group, Modal, ScrollArea, Stack, Text } from "@mantine/core";
import { IconFileUpload } from "@tabler/icons-react";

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
  return (
    <Modal opened={opened} onClose={onClose} title="Open flow" centered size="lg">
      <Stack gap="md">
        <Group justify="space-between" wrap="nowrap">
          <Text fw={600}>Saved flows</Text>
          <Button
            leftSection={<IconFileUpload size={16} stroke={1.75} />}
            onClick={onNew}
          >
            New flow
          </Button>
        </Group>

        <ScrollArea.Autosize mah="50vh" type="auto">
          <Stack gap="xs">
            {flows.length === 0 ? (
              <Text size="sm" c="dimmed">
                No saved flows in this project yet.
              </Text>
            ) : (
              flows.map((flow) => (
                <div
                  key={flow.id}
                  style={{
                    border: "1px solid var(--mantine-color-default-border)",
                    borderRadius: "var(--mantine-radius-sm)",
                    padding: "var(--mantine-spacing-sm)",
                  }}
                >
                  <Group justify="space-between" wrap="nowrap">
                    <Stack
                      gap={0}
                      style={{ minWidth: 0, cursor: "pointer" }}
                      onClick={() => onOpen(flow.id)}
                    >
                      <Text fw={600} truncate>
                        {flow.name}
                      </Text>
                      <Text size="xs" c="dimmed">
                        Updated {new Date(flow.updatedAt).toLocaleString()}
                      </Text>
                    </Stack>
                    <Group gap="xs" wrap="nowrap">
                      <Button size="xs" variant="light" onClick={() => onOpen(flow.id)}>
                        Open
                      </Button>
                      <Button
                        size="xs"
                        variant="subtle"
                        color="red"
                        onClick={() => onDelete(flow.id)}
                      >
                        Delete
                      </Button>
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
