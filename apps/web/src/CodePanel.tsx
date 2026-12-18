import { useMemo, useState } from "react";
import { Alert, Box, Button, Group, SegmentedControl, Stack, Text } from "@mantine/core";
import type {
  CodegenSourceInfo,
  DbConnectionInfo,
  FileInfo,
  Flow,
  ParameterValues,
} from "@polar-sextant/flow";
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
  parameterValues,
  flowDefinitions,
}: {
  flow: Flow;
  uploads: FileInfo[];
  connections: DbConnectionInfo[];
  /** Current run-input values baked as the generated PARAMS defaults. */
  parameterValues?: ParameterValues;
  /** Saved flow definitions for resolving Run Flow calls. */
  flowDefinitions?: Readonly<Record<string, Flow>>;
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
  const generated = useMemo(() => {
    try {
      return {
        code:
          lang === "ts"
            ? generateTypeScriptCode(flow, sources, parameterValues, flowDefinitions)
            : generatePythonCode(flow, sources, parameterValues, flowDefinitions),
        error: null as string | null,
      };
    } catch (err) {
      return {
        code: "",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }, [flow, sources, parameterValues, flowDefinitions, lang]);
  const code = generated.code;
  const error = generated.error;

  async function copy() {
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }

  function download() {
    if (!code) return;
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
          <Button variant="light" size="xs" disabled={!!error} onClick={() => void copy()}>
            {copied ? "Copied" : "Copy"}
          </Button>
          <Button variant="light" size="xs" disabled={!!error} onClick={download}>
            Download .{lang === "ts" ? "ts" : "py"}
          </Button>
        </Group>
      </Group>
      {error && (
        <Alert color="red" variant="light" p="xs" title="Code generation failed">
          <Text size="xs">{error}</Text>
        </Alert>
      )}
      <Box
        component="pre"
        m={0}
        p="md"
        style={{
          flex: 1,
          minHeight: 0,
          overflow: "auto",
          fontFamily: "var(--mantine-font-family-monospace)",
          fontSize: 12,
          lineHeight: 1.5,
          background: "var(--mantine-color-gray-light)",
          borderRadius: 8,
          whiteSpace: "pre",
        }}
      >
        <code>{code}</code>
      </Box>
    </Stack>
  );
}
