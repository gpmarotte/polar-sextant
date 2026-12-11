import { Badge, Group, Text } from "@mantine/core";
import { Handle, Position } from "@xyflow/react";
import type { NodeProps } from "@xyflow/react";
import type { GraphNode } from "./flowGraph";
import { KIND_META, summarizeFlowData } from "./flowGraph";
import type { FileInfo } from "@polar-sextant/flow";


const EMPTY_UPLOADS = new Map<string, FileInfo>();

/** Canvas node card: kind badge, config summary, last-run schema chips. */
export function FlowNodeCard({ data, selected }: NodeProps<GraphNode>) {
  const meta = KIND_META[data.kind];
  const isJoin = data.kind === "join";
  const isSource = data.kind === "source";
  const isOutput = data.kind === "output";
  const borderColor = data.hasError
    ? "var(--mantine-color-red-6)"
    : selected
      ? `var(--mantine-color-${meta.color}-6)`
      : "var(--mantine-color-gray-4)";

  return (
    <div
      style={{
        width: 220,
        border: `2px solid ${borderColor}`,
        borderRadius: 8,
        padding: "8px 10px",
        background: "var(--mantine-color-body)",
        boxShadow: selected ? "0 4px 16px rgb(0 0 0 / 18%)" : "0 2px 8px rgb(0 0 0 / 10%)",
      }}
    >
      {!isSource && (
        <Handle type="target" position={Position.Left} id="main" isConnectable />
      )}
      {isJoin && (
        <Handle
          type="target"
          position={Position.Left}
          id="right"
          isConnectable
          style={{ top: "78%" }}
        />
      )}
      <Group gap="xs" wrap="nowrap">
        <Badge color={data.hasError ? "red" : meta.color} variant="filled" size="sm">
          {meta.label}
        </Badge>
        {data.hasError && (
          <Badge color="red" variant="light" size="sm">
            error
          </Badge>
        )}
      </Group>
      <Text size="xs" mt={6} lineClamp={3} style={{ wordBreak: "break-word" }}>
        {data.kind === "source" && data.fileLabel
          ? data.fileLabel
          : summarizeFlowData(data.kind, data.flowData, EMPTY_UPLOADS)}
      </Text>
      {data.schema && data.schema.length > 0 && (
        <Group gap={4} mt={6}>
          {data.schema.slice(0, 4).map((c) => (
            <Badge key={c.name} size="xs" variant="light" color="gray" title={`${c.name}: ${c.dtype}`}>
              {c.name}
            </Badge>
          ))}
          {data.schema.length > 4 && (
            <Text size="xs" c="dimmed">
              +{data.schema.length - 4}
            </Text>
          )}
        </Group>
      )}
      {!isOutput && <Handle type="source" position={Position.Right} isConnectable />}
    </div>
  );
}
