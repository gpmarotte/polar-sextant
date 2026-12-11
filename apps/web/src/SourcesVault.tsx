import { useState } from "react";
import {
  ActionIcon,
  Button,
  Group,
  Modal,
  NumberInput,
  PasswordInput,
  Stack,
  Switch,
  Text,
  TextInput,
} from "@mantine/core";
import { Dropzone } from "@mantine/dropzone";
import {
  IconDatabase,
  IconFileCode2,
  IconFileSpreadsheet,
  IconFileTypeCsv,
  IconJson,
  IconPencil,
  IconPlugConnected,
  IconPlus,
  IconTrash,
} from "@tabler/icons-react";
import type { TablerIcon } from "@tabler/icons-react";
import type {
  DbConnectionInfo,
  DbConnectionInput,
  FileFormat,
  FileInfo,
} from "@polar-sextant/flow";

const ACCEPT = [
  "text/csv",
  "application/json",
  "text/x-ndjson",
  "application/vnd.apache.parquet",
  "application/octet-stream",
];

const MAX_FILE_BYTES = 50 * 1024 * 1024;

const FILE_ICONS: Record<FileFormat, TablerIcon> = {
  csv: IconFileTypeCsv,
  json: IconJson,
  ndjson: IconFileCode2,
  parquet: IconFileSpreadsheet,
};

interface SourcesVaultProps {
  uploads: FileInfo[];
  connections: DbConnectionInfo[];
  uploading: boolean;
  uploadError: string | null;
  onDropFiles: (files: File[]) => void;
  onRejectFile: () => void;
  onDeleteFile: (fileId: string) => Promise<void>;
  onCreateConnection: (input: DbConnectionInput) => Promise<void>;
  onUpdateConnection: (id: string, input: DbConnectionInput) => Promise<void>;
  onDeleteConnection: (id: string) => Promise<void>;
  onTestDraft: (input: DbConnectionInput) => Promise<void>;
  onTestStored: (id: string) => Promise<void>;
}

function ConnectionForm({
  editing,
  onSave,
  onCancel,
  onTest,
}: {
  editing: DbConnectionInfo | null;
  onSave: (input: DbConnectionInput) => Promise<void>;
  onCancel: () => void;
  onTest: (input: DbConnectionInput) => Promise<void>;
}) {
  const [name, setName] = useState(editing?.name ?? "");
  const [host, setHost] = useState(editing?.host ?? "localhost");
  const [port, setPort] = useState<number>(editing?.port ?? 5432);
  const [database, setDatabase] = useState(editing?.database ?? "");
  const [user, setUser] = useState(editing?.user ?? "");
  const [password, setPassword] = useState("");
  const [ssl, setSsl] = useState(editing?.ssl ?? false);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  const draft = (): DbConnectionInput => ({
    name: name.trim(),
    host: host.trim(),
    port,
    database: database.trim(),
    user: user.trim(),
    password,
    ssl,
  });

  async function handleTest() {
    setTesting(true);
    setMessage(null);
    try {
      await onTest(draft());
      setMessage({ ok: true, text: "Connection OK" });
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : "Connection failed" });
    } finally {
      setTesting(false);
    }
  }

  async function handleSave() {
    setSaving(true);
    setMessage(null);
    try {
      await onSave(draft());
      onCancel();
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : "Save failed" });
      setSaving(false);
    }
  }

  return (
    <Stack gap="xs">
      <TextInput label="Name" value={name} onChange={(e) => setName(e.currentTarget.value)} />
      <Group grow>
        <TextInput label="Host" value={host} onChange={(e) => setHost(e.currentTarget.value)} />
        <NumberInput
          label="Port"
          min={1}
          max={65535}
          value={port}
          onChange={(v) => setPort(typeof v === "number" ? v : Number(v) || 5432)}
        />
      </Group>
      <TextInput
        label="Database"
        value={database}
        onChange={(e) => setDatabase(e.currentTarget.value)}
      />
      <TextInput label="Username" value={user} onChange={(e) => setUser(e.currentTarget.value)} />
      <PasswordInput
        label={editing?.hasPassword ? "Password (leave blank to keep)" : "Password"}
        value={password}
        onChange={(e) => setPassword(e.currentTarget.value)}
      />
      <Switch label="SSL" checked={ssl} onChange={(e) => setSsl(e.currentTarget.checked)} />
      {message && (
        <Text size="xs" c={message.ok ? "green" : "red"}>
          {message.text}
        </Text>
      )}
      <Group grow>
        <Button variant="light" loading={testing} onClick={() => void handleTest()}>
          Test connection
        </Button>
        <Button loading={saving} onClick={() => void handleSave()}>
          Save
        </Button>
      </Group>
      <Button variant="subtle" color="gray" onClick={onCancel}>
        Cancel
      </Button>
    </Stack>
  );
}

/** Left-panel vault: uploaded files plus database connections source nodes can reference. */
export function SourcesVault({
  uploads,
  connections,
  uploading,
  uploadError,
  onDropFiles,
  onRejectFile,
  onDeleteFile,
  onCreateConnection,
  onUpdateConnection,
  onDeleteConnection,
  onTestDraft,
  onTestStored,
}: SourcesVaultProps) {
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<DbConnectionInfo | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  async function handleTestStored(id: string) {
    setTestingId(id);
    setMessage(null);
    try {
      await onTestStored(id);
      setMessage({ ok: true, text: "Connection OK" });
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : "Connection failed" });
    } finally {
      setTestingId(null);
    }
  }

  async function handleDelete(id: string) {
    setMessage(null);
    try {
      await onDeleteConnection(id);
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : "Delete failed" });
    }
  }

  async function handleDeleteFile(fileId: string) {
    setMessage(null);
    try {
      await onDeleteFile(fileId);
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : "Delete failed" });
    }
  }

  function closeForm() {
    setFormOpen(false);
    setEditing(null);
  }

  return (
    <Stack gap="xs" style={{ paddingRight: 14 }}>
      <Text fw={600}>Sources vault</Text>
      <Dropzone
        onDrop={onDropFiles}
        onReject={onRejectFile}
        accept={ACCEPT}
        maxSize={MAX_FILE_BYTES}
        multiple={false}
        loading={uploading}
        p="xs"
      >
        <Stack align="center" gap={2}>
          <Text size="sm" fw={600} ta="center">
            Drop a data file, or click to browse
          </Text>
          <Text size="xs" c="dimmed" ta="center">
            CSV · JSON · NDJSON · Parquet — up to 50 MB
          </Text>
        </Stack>
      </Dropzone>
      {uploadError && (
        <Text size="xs" c="red">
          {uploadError}
        </Text>
      )}
      {uploads.length > 0 && (
        <Stack gap={4}>
          <Text size="xs" fw={600} c="dimmed">
            FILES
          </Text>
          {uploads.map((u) => {
            const FileIcon = FILE_ICONS[u.format];
            return (
            <Group key={u.fileId} justify="space-between" wrap="nowrap" pr="sm">
              <Group gap="xs" wrap="nowrap" flex={1} miw={0}>
                <FileIcon size={18} stroke={1.75} />
                <Stack gap={0} flex={1} miw={0}>
                  <Text size="sm" lineClamp={1}>
                    {u.fileName}
                  </Text>
                  <Text size="xs" c="dimmed" lineClamp={1}>
                    {u.format} · {u.shape.rows}×{u.shape.columns}
                  </Text>
                </Stack>
              </Group>
              <ActionIcon
                variant="subtle"
                color="red"
                title="Delete file"
                onClick={() => void handleDeleteFile(u.fileId)}
              >
                <IconTrash size={16} stroke={1.75} />
              </ActionIcon>
            </Group>
            );
          })}
        </Stack>
      )}

      <Text size="xs" fw={600} c="dimmed" mt="xs">
        DATABASES
      </Text>
      {connections.length === 0 && (
        <Text size="xs" c="dimmed">
          No database connections yet.
        </Text>
      )}
      {connections.map((c) => (
        <Group key={c.id} justify="space-between" wrap="nowrap">
          <Group gap="xs" wrap="nowrap" flex={1} miw={0}>
            <IconDatabase size={16} stroke={1.75} />
            <Stack gap={0} flex={1} miw={0}>
              <Text size="sm" lineClamp={1}>{c.name}</Text>
              <Text size="xs" c="dimmed" lineClamp={1}>
                {c.user}@{c.host}:{c.port}/{c.database}
                {c.ssl ? " · SSL" : ""}
              </Text>
            </Stack>
          </Group>
          <Group gap={2} wrap="nowrap">
            <ActionIcon
              variant="subtle"
              color="gray"
              title="Test connection"
              loading={testingId === c.id}
              onClick={() => void handleTestStored(c.id)}
            >
              <IconPlugConnected size={16} stroke={1.75} />
            </ActionIcon>
            <ActionIcon
              variant="subtle"
              color="gray"
              title="Edit connection"
              onClick={() => {
                setEditing(c);
                setFormOpen(true);
              }}
            >
              <IconPencil size={16} stroke={1.75} />
            </ActionIcon>
            <ActionIcon
              variant="subtle"
              color="red"
              title="Delete connection"
              onClick={() => void handleDelete(c.id)}
            >
              <IconTrash size={16} stroke={1.75} />
            </ActionIcon>
          </Group>
        </Group>
      ))}
      {message && (
        <Text size="xs" c={message.ok ? "green" : "red"}>
          {message.text}
        </Text>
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
        Add database connection
      </Button>

      <Modal
        opened={formOpen}
        onClose={closeForm}
        title={editing ? `Edit "${editing.name}"` : "New Postgres connection"}
        size="md"
      >
        <ConnectionForm
          editing={editing}
          onTest={onTestDraft}
          onCancel={closeForm}
          onSave={async (input) => {
            if (editing) await onUpdateConnection(editing.id, input);
            else await onCreateConnection(input);
          }}
        />
      </Modal>
    </Stack>
  );
}
