import { useMemo, useState } from "react";
import { Box, Button, Group, ScrollArea, SegmentedControl, Stack } from "@mantine/core";
import type { CodegenSourceInfo, DbConnectionInfo, FileInfo, Flow } from "@polar-sextant/flow";
import { generatePythonCode, generateTypeScriptCode } from "@polar-sextant/flow";

type Lang = "ts" | "py";

/**
 * Live-generated export code for the current graph. Generation is pure
 * string building from the flow IR (see @polar-sextant/flow codegen), so
 * it updates as the graph changes and needs no server round-trip.
 */
export function CodePanel({
  flow,
  uploads,
  connections,
}: {
  flow: Flow;
  uploads: FileInfo[];
  connections: DbConnectionInfo[];
}) {
  const [lang, setLang] = useState<Lang>("ts");
  const [copied, setCopied] = useState(false);

  const sources = useMemo(() => {
    const map = new Map<string, CodegenSourceInfo>(
      uploads.map((u) => [u.fileId, { fileName: u.fileName, format: u.format }]),
    );
    for (const c of connections) {
      map.set(c.id, { fileName: c.name, connectionName: c.name, connectionKind: c.kind });
    }
    return map;
  }, [uploads, connections]);
  const tsCode = useMemo(
    () => generateTypeScriptCode(flow, sources),
    [flow, sources],
  );
  const pyCode = useMemo(() => generatePythonCode(flow, sources), [flow, sources]);
  const code = lang === "ts" ? tsCode : pyCode;

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }

  function download() {
    const blob = new Blob([code], {
      type: lang === "ts" ? "text/typescript" : "text/x-python",
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = lang === "ts" ? "polar-sextant-flow.ts" : "polar-sextant-flow.py";
    anchor.click();
    URL.revokeObjectURL(url);
  }

  return (
    <Stack gap="xs" h="100%" p="sm">
      <Group justify="space-between" wrap="nowrap">
        <SegmentedControl
          value={lang}
          onChange={(v) => setLang(v as Lang)}
          data={[
            { label: "TypeScript (nodejs-polars)", value: "ts" },
            { label: "Python (PyPolars)", value: "py" },
          ]}
        />
        <Group gap="xs" wrap="nowrap">
          <Button variant="light" size="xs" onClick={() => void copy()}>
            {copied ? "Copied" : "Copy"}
          </Button>
          <Button variant="light" size="xs" onClick={download}>
            Download .{lang === "ts" ? "ts" : "py"}
          </Button>
        </Group>
      </Group>
      <ScrollArea style={{ flex: 1, minHeight: 0 }}>
        <Box
          component="pre"
          m={0}
          p="md"
          style={{
            fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
            fontSize: 12,
            lineHeight: 1.5,
            background: "var(--mantine-color-gray-light)",
            borderRadius: 8,
            whiteSpace: "pre",
          }}
        >
          <code>{code}</code>
        </Box>
      </ScrollArea>
    </Stack>
  );
}
