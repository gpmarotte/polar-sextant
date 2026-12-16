import { Alert, Button, Group, Modal, ScrollArea, Stack, Text } from "@mantine/core";
import { IconFolderOpen } from "@tabler/icons-react";
import type { Project } from "@polar-sextant/flow";

interface ProjectPickerDialogProps {
  opened: boolean;
  onClose: () => void;
  projects: Project[];
  apiOnline: boolean | null;
  error: string | null;
  creating: boolean;
  /** False on first launch, when a project must be chosen or created. */
  closable: boolean;
  onCreate: () => void;
  onOpen: (id: string) => void;
  onDelete: (id: string) => void;
}

/** Project selection dialog, used at launch and from Project → Open Project. */
export function ProjectPickerDialog({
  opened,
  onClose,
  projects,
  apiOnline,
  error,
  creating,
  closable,
  onCreate,
  onOpen,
  onDelete,
}: ProjectPickerDialogProps) {
  return (
    <Modal
      opened={opened}
      onClose={onClose}
      title="Open project"
      centered
      withCloseButton={closable}
      closeOnClickOutside={closable}
      closeOnEscape={closable}
      size="lg"
    >
      <Stack gap="md">
        {apiOnline === false && (
          <Alert color="yellow" variant="light" title="API server offline">
            <Text size="sm">
              Start it with <code>npm run dev</code> (both servers) or{" "}
              <code>npm run dev:api</code>.
            </Text>
          </Alert>
        )}
        {error && (
          <Alert color="red" variant="light" title="Project error">
            <Text size="sm">{error}</Text>
          </Alert>
        )}

        <Group justify="space-between" wrap="nowrap">
          <Text fw={600}>Projects</Text>
          <Button
            leftSection={<IconFolderOpen size={16} stroke={1.75} />}
            loading={creating}
            disabled={apiOnline === false}
            onClick={onCreate}
          >
            New project
          </Button>
        </Group>

        <ScrollArea.Autosize mah="50vh" type="auto">
          <Stack gap="xs">
            {projects.length === 0 ? (
              <Text size="sm" c="dimmed">
                No projects yet. Create one to get started.
              </Text>
            ) : (
              projects.map((project) => (
                <div
                  key={project.id}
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
                      onClick={() => onOpen(project.id)}
                    >
                      <Text fw={600} truncate>
                        {project.name}
                      </Text>
                      <Text size="xs" c="dimmed">
                        Updated {new Date(project.updatedAt).toLocaleString()}
                      </Text>
                    </Stack>
                    <Group gap="xs" wrap="nowrap">
                      <Button size="xs" variant="light" onClick={() => onOpen(project.id)}>
                        Open
                      </Button>
                      <Button
                        size="xs"
                        variant="subtle"
                        color="red"
                        onClick={() => onDelete(project.id)}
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
