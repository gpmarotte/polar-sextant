import {
  Group,
  Modal,
  NumberInput,
  Stack,
  Switch,
  Text,
  useComputedColorScheme,
  useMantineColorScheme,
} from "@mantine/core";
import { MAX_PREVIEW_ROWS } from "@polar-sextant/flow";

/**
 * App settings dialog, opened from the header Settings button.
 * The color-scheme choice persists via Mantine's localStorage manager;
 * until changed it follows the system preference (`auto` default).
 * The preview-rows limit (0 = no limit) persists via App state to
 * localStorage and is sent with every preview run.
 */
export function SettingsModal({
  opened,
  onClose,
  defaultPreviewRows,
  onDefaultPreviewRowsChange,
}: {
  opened: boolean;
  onClose: () => void;
  /** Rows per preview run; 0 means no limit (server caps at MAX_PREVIEW_ROWS). */
  defaultPreviewRows: number;
  onDefaultPreviewRowsChange: (value: number) => void;
}) {
  const { colorScheme, setColorScheme } = useMantineColorScheme();
  const computed = useComputedColorScheme("light");

  return (
    <Modal opened={opened} onClose={onClose} title="Settings" centered>
      <Stack gap="sm">
        <Group justify="space-between" wrap="nowrap">
          <Stack gap={0}>
            <Text size="sm" fw={600}>
              Dark theme
            </Text>
            <Text size="xs" c="dimmed">
              {colorScheme === "auto"
                ? "Currently following your system setting."
                : "Saved automatically."}
            </Text>
          </Stack>
          <Switch
            aria-label="Dark theme"
            checked={computed === "dark"}
            onChange={(e) =>
              setColorScheme(e.currentTarget.checked ? "dark" : "light")
            }
          />
        </Group>
        <Group justify="space-between" wrap="nowrap">
          <Stack gap={0}>
            <Text size="sm" fw={600}>
              Default preview rows
            </Text>
            <Text size="xs" c="dimmed">
              Rows returned by each preview run. Empty or 0 means no limit (max{" "}
              {MAX_PREVIEW_ROWS.toLocaleString()}). Saved automatically.
            </Text>
          </Stack>
          <NumberInput
            aria-label="Default preview rows"
            value={defaultPreviewRows === 0 ? "" : defaultPreviewRows}
            onChange={(v) => {
              const n = v === "" ? 0 : Math.floor(Number(v));
              if (Number.isFinite(n)) {
                onDefaultPreviewRowsChange(Math.min(Math.max(n, 0), MAX_PREVIEW_ROWS));
              }
            }}
            min={0}
            max={MAX_PREVIEW_ROWS}
            allowNegative={false}
            allowDecimal={false}
            clampBehavior="strict"
            placeholder="No limit"
            w={132}
            style={{ flexShrink: 0 }}
          />
        </Group>
      </Stack>
    </Modal>
  );
}
