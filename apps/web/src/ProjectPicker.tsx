import {
  ActionIcon,
  Alert,
  Button,
  Group,
  Modal,
  ScrollArea,
  Stack,
  Text,
  TextInput,
  UnstyledButton,
} from "@mantine/core";
import { IconFolderPlus, IconSearch, IconTrash } from "@tabler/icons-react";
import { useState } from "react";
import type { Project } from "@polar-sextant/flow";
import { ContactLink, GaloLabsWordmark } from "./CompanyCredit";

function formatTimestamp(iso: string): string {
  return new Date(iso).toLocaleString();
}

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
  const [query, setQuery] = useState("");
  const trimmedQuery = query.trim().toLowerCase();
  const visibleProjects = trimmedQuery
    ? projects.filter((project) => project.name.toLowerCase().includes(trimmedQuery))
    : projects;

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
      closeButtonProps={{ "aria-label": "Close" }}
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
            leftSection={<IconFolderPlus size={16} stroke={1.75} />}
            loading={creating}
            disabled={apiOnline === false}
            onClick={onCreate}
          >
            New project
          </Button>
        </Group>

        {projects.length > 0 && (
          <TextInput
            aria-label="Search projects"
            placeholder="Search projects…"
            leftSection={<IconSearch size={14} stroke={1.75} />}
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
        )}

        <ScrollArea.Autosize mah="50vh" type="auto">
          <Stack gap="xs">
            {projects.length === 0 ? (
              <Text size="sm" c="dimmed">
                No projects yet. Create one to get started.
              </Text>
            ) : visibleProjects.length === 0 ? (
              <Text size="sm" c="dimmed">
                No projects match “{query.trim()}”.
              </Text>
            ) : (
              visibleProjects.map((project) => {
                const created = formatTimestamp(project.createdAt);
                const updated = formatTimestamp(project.updatedAt);
                return (
                  <div
                    key={project.id}
                    style={{
                      border: "1px solid var(--mantine-color-default-border)",
                      borderRadius: "var(--mantine-radius-sm)",
                      padding: "var(--mantine-spacing-sm)",
                    }}
                  >
                    <Group justify="space-between" wrap="nowrap">
                      <UnstyledButton
                        aria-label={`Open project ${project.name}`}
                        title={`Open project ${project.name}`}
                        onClick={() => onOpen(project.id)}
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
                            {project.name}
                          </Text>
                          <Text size="xs" c="dimmed" truncate title={`Created ${created} · Updated ${updated}`}>
                            Updated {updated} · Created {created}
                          </Text>
                        </Stack>
                      </UnstyledButton>
                      <Group gap="xs" wrap="nowrap">
                        <Button size="xs" variant="light" onClick={() => onOpen(project.id)}>
                          Open
                        </Button>
                        <ActionIcon
                          variant="subtle"
                          color="red"
                          aria-label={`Delete project ${project.name}`}
                          title="Delete project"
                          onClick={() => onDelete(project.id)}
                        >
                          <IconTrash size={16} stroke={1.75} />
                        </ActionIcon>
                      </Group>
                    </Group>
                  </div>
                );
              })
            )}
          </Stack>
        </ScrollArea.Autosize>
        <Group
          justify="space-between"
          wrap="nowrap"
          pt="xs"
          style={{ borderTop: "1px solid var(--mantine-color-default-border)" }}
        >
          <GaloLabsWordmark logoSize={22} />
          <ContactLink />
        </Group>
      </Stack>
    </Modal>
  );
}
