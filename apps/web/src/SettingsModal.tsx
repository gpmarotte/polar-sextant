import { Group, Modal, Stack, Switch, Text, useComputedColorScheme, useMantineColorScheme } from "@mantine/core";

/**
 * App settings dialog, opened from the header Settings button.
 * The color-scheme choice persists via Mantine's localStorage manager;
 * until changed it follows the system preference (`auto` default).
 */
export function SettingsModal({ opened, onClose }: { opened: boolean; onClose: () => void }) {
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
      </Stack>
    </Modal>
  );
}
