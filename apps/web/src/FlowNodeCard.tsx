import { Badge, Group, Text } from "@mantine/core";
import { Handle, Position } from "@xyflow/react";
import type { NodeProps } from "@xyflow/react";
import { Icon123, IconArrowRight, IconChartLine, IconTable } from "@tabler/icons-react";
import type { TablerIcon } from "@tabler/icons-react";
import { PORTS } from "@polar-sextant/flow";
import type { FileInfo, PortDef, PortType } from "@polar-sextant/flow";
import type { GraphNode } from "./flowGraph";
import { KIND_META, summarizeFlowData } from "./flowGraph";

const EMPTY_UPLOADS = new Map<string, FileInfo>();

const PORT_COLORS: Record<PortType, string> = {
  table: "#228be6",
  series: "#7048e8",
  scalar: "#f08c00",
  void: "#2f9e44",
};

const PORT_ICONS: Record<PortType, TablerIcon> = {
  table: IconTable,
  series: IconChartLine,
  scalar: Icon123,
  void: IconArrowRight,
};

function stackedTop(index: number, count: number): string {
  if (count <= 1) return "50%";
  if (count === 2) return index === 0 ? "35%" : "75%";
  return `${20 + index * (60 / (count - 1))}%`;
}

function handleStyle(
  port: PortDef,
  top: string,
  voidActive?: boolean,
): React.CSSProperties {
  const inactiveVoid = port.type === "void" && voidActive === false;
  return {
    top,
    width: 18,
    height: 18,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    borderRadius: "50%",
    background: inactiveVoid ? "var(--mantine-color-body)" : PORT_COLORS[port.type],
    border: `2px solid ${inactiveVoid ? "var(--mantine-color-gray-5)" : "var(--mantine-color-body)"}`,
    color: inactiveVoid ? "var(--mantine-color-gray-5)" : "#fff",
  };
}

function PortHandle({
  port,
  side,
  top,
  voidActive,
}: {
  port: PortDef;
  side: "input" | "output";
  top: string;
  /** Last-run dependency signal for this port (void ports only). */
  voidActive?: boolean;
}) {
  const Icon = PORT_ICONS[port.type];
  const title =
    port.type === "void" && voidActive !== undefined
      ? `${port.id}: ${port.type} (${voidActive ? "active" : "inactive"})`
      : `${port.id}: ${port.type}`;
  return (
    <Handle
      type={side === "input" ? "target" : "source"}
      position={side === "input" ? Position.Left : Position.Right}
      id={port.id}
      isConnectable
      title={title}
      style={handleStyle(port, top, voidActive)}
    >
      <Icon size={11} stroke={2.5} />
    </Handle>
  );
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
      {defs.inputs.map((port, i) => (
        <PortHandle
          key={port.id}
          port={port}
          side="input"
          top={stackedTop(i, defs.inputs.length)}
          voidActive={port.type === "void" ? data.signalIn : undefined}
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
        {data.kind === "insert" && typeof data.lastInserted === "number" && (
          <Badge color="red" variant="light" size="sm">
            inserted {data.lastInserted}
          </Badge>
        )}
        {data.kind === "executeSql" && data.lastExecuted && (
          <Badge color="orange" variant="light" size="sm">
            {typeof data.lastRowsAffected === "number"
              ? `executed (${data.lastRowsAffected})`
              : "executed"}
          </Badge>
        )}
      </Group>
      <Text size="sm" mt={4} lineClamp={3} style={{ wordBreak: "break-word" }}>
        {(data.kind === "source" || data.kind === "excelSource" || data.kind === "dbQuery") && data.fileLabel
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
      {defs.outputs.map((port, i) => (
        <PortHandle
          key={port.id}
          port={port}
          side="output"
          top={stackedTop(i, defs.outputs.length)}
          voidActive={port.type === "void" ? data.signalOut : undefined}
        />
      ))}
    </div>
  );
}
