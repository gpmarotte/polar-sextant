import {
  Divider,
  Group,
  Modal,
  NumberInput,
  SegmentedControl,
  Stack,
  Text,
  useMantineColorScheme,
} from "@mantine/core";
import { MAX_PREVIEW_ROWS } from "@polar-sextant/flow";
import { ContactLink, GaloLabsWordmark } from "./CompanyCredit";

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

  return (
    <Modal
      opened={opened}
      onClose={onClose}
      title="Settings"
      centered
      closeButtonProps={{ "aria-label": "Close" }}
    >
      <Stack gap="md">
        <Stack gap={6}>
          <Group justify="space-between" wrap="nowrap" align="flex-start">
            <Stack gap={0}>
              <Text size="sm" fw={600}>
                Appearance
              </Text>
              <Text size="xs" c="dimmed">
                {colorScheme === "auto"
                  ? "Following your system setting."
                  : colorScheme === "dark"
                    ? "Always dark."
                    : "Always light."}
              </Text>
            </Stack>
            <SegmentedControl
              aria-label="Appearance"
              data={[
                { label: "System", value: "auto" },
                { label: "Light", value: "light" },
                { label: "Dark", value: "dark" },
              ]}
              value={colorScheme}
              onChange={(value) => setColorScheme(value as "auto" | "light" | "dark")}
              style={{ flexShrink: 0 }}
            />
          </Group>
        </Stack>
        <Stack gap={6}>
          <Text size="sm" fw={600}>
            Default preview rows
          </Text>
          <Text size="xs" c="dimmed">
            Rows shown by each preview run. 0 removes the preview cap; the server still limits
            previews to {MAX_PREVIEW_ROWS.toLocaleString()} rows. Saved automatically.
          </Text>
          <NumberInput
            aria-label="Default preview rows"
            value={defaultPreviewRows}
            onChange={(v) => {
              if (v === "") return;
              const n = Math.floor(Number(v));
              if (Number.isFinite(n)) {
                onDefaultPreviewRowsChange(Math.min(Math.max(n, 0), MAX_PREVIEW_ROWS));
              }
            }}
            min={0}
            max={MAX_PREVIEW_ROWS}
            allowNegative={false}
            allowDecimal={false}
            clampBehavior="strict"
            w={132}
          />
        </Stack>
        <Divider />
        <Stack gap={6}>
          <Text size="sm" fw={600}>
            About
          </Text>
          <Group justify="space-between" wrap="nowrap">
            <Group gap="sm" wrap="nowrap">
              <GaloLabsWordmark logoSize={28} />
              <Text size="xs" c="dimmed">
                Polar Sextant
              </Text>
            </Group>
            <ContactLink />
          </Group>
        </Stack>
      </Stack>
    </Modal>
  );
}
