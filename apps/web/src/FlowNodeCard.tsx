import { Badge, Group, Text } from "@mantine/core";
import { Handle, Position } from "@xyflow/react";
import type { NodeProps } from "@xyflow/react";
import { PORTS } from "@polar-sextant/flow";
import type { FileInfo, PortDef, PortType } from "@polar-sextant/flow";
import type { GraphNode } from "./flowGraph";
import { KIND_META, summarizeFlowData } from "./flowGraph";

const EMPTY_UPLOADS = new Map<string, FileInfo>();

const PORT_COLORS: Record<PortType, string> = {
  table: "#228be6",
  series: "#40c233",
  scalar: "#fab005",
  void: "transparent",
};

function stackedTop(index: number, count: number): string {
  if (count <= 1) return "50%";
  if (count === 2) return index === 0 ? "35%" : "75%";
  return `${20 + index * (60 / (count - 1))}%`;
}

function handleStyle(port: PortDef, top: string): React.CSSProperties {
  return {
    top,
    width: 9,
    height: 9,
    background: PORT_COLORS[port.type],
    border: `2px solid ${port.type === "void" ? "var(--mantine-color-gray-5)" : "var(--mantine-color-body)"}`,
  };
}

/** Canvas node card: kind badge, config summary, port handles, last-run schema chips. */
export function FlowNodeCard({ data, selected }: NodeProps<GraphNode>) {
  const meta = KIND_META[data.kind];
  const borderColor = data.hasError
    ? "var(--mantine-color-red-6)"
    : selected
      ? `var(--mantine-color-${meta.color}-6)`
      : "var(--mantine-color-gray-4)";

  const defs = PORTS[data.kind];
  const dataInputs = defs.inputs.filter((p) => p.type !== "void");
  const dataOutputs = defs.outputs.filter((p) => p.type !== "void");
  const voidIn = defs.inputs.find((p) => p.id === "voidIn");
  const voidOut = defs.outputs.find((p) => p.id === "voidOut");

  return (
    <div
      style={{
        width: 190,
        border: `2px solid ${borderColor}`,
        borderRadius: 8,
        padding: "6px 8px",
        background: "var(--mantine-color-body)",
        boxShadow: selected ? "0 4px 16px rgb(0 0 0 / 18%)" : "0 2px 8px rgb(0 0 0 / 10%)",
      }}
    >
      {voidIn && (
        <Handle
          type="target"
          position={Position.Top}
          id={voidIn.id}
          isConnectable
          title={`${voidIn.id}: ${voidIn.type}`}
          style={handleStyle(voidIn, "50%")}
        />
      )}
      {dataInputs.map((port, i) => (
        <Handle
          key={port.id}
          type="target"
          position={Position.Left}
          id={port.id}
          isConnectable
          title={`${port.id}: ${port.type}`}
          style={handleStyle(port, stackedTop(i, dataInputs.length))}
        />
      ))}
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
      <Text size="sm" mt={4} lineClamp={3} style={{ wordBreak: "break-word" }}>
        {data.kind === "source" && data.fileLabel
          ? data.fileLabel
          : summarizeFlowData(data.kind, data.flowData, EMPTY_UPLOADS)}
      </Text>
      {data.schema && data.schema.length > 0 && (
        <Group gap={4} mt={4}>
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
      {dataOutputs.map((port, i) => (
        <Handle
          key={port.id}
          type="source"
          position={Position.Right}
          id={port.id}
          isConnectable
          title={`${port.id}: ${port.type}`}
          style={handleStyle(port, stackedTop(i, dataOutputs.length))}
        />
      ))}
      {voidOut && (
        <Handle
          type="source"
          position={Position.Bottom}
          id={voidOut.id}
          isConnectable
          title={`${voidOut.id}: ${voidOut.type}`}
          style={handleStyle(voidOut, "50%")}
        />
      )}
    </div>
  );
}
