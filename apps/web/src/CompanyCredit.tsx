import { Anchor, Group, Text } from "@mantine/core";
import { IconMail } from "@tabler/icons-react";

export const CONTACT_EMAIL = "gpmarotte@yahoo.com";
export const CONTACT_MAILTO = `mailto:${CONTACT_EMAIL}`;

/** Company logo + Anta wordmark, shared by the project picker and Settings. */
export function GaloLabsWordmark({ logoSize = 22 }: { logoSize?: number }) {
  return (
    <Group gap={8} wrap="nowrap">
      <img
        src="/galo-labs.svg"
        alt="Galo Labs"
        width={logoSize}
        height={logoSize}
        draggable={false}
        style={{ display: "block", flexShrink: 0 }}
      />
      <Text component="span" className="galo-labs-wordmark" style={{ lineHeight: 1 }}>
        Galo Labs
      </Text>
    </Group>
  );
}

export function ContactLink() {
  return (
    <Anchor
      href={CONTACT_MAILTO}
      size="xs"
      style={{ display: "inline-flex", alignItems: "center", gap: 4, whiteSpace: "nowrap" }}
    >
      <IconMail size={14} stroke={1.75} />
      Contact support
    </Anchor>
  );
}
