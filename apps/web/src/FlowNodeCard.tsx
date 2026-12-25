import { Badge, Group, Text } from "@mantine/core";
import { Handle, Position } from "@xyflow/react";
import type { NodeProps } from "@xyflow/react";
import type { CSSProperties } from "react";
import { Icon123, IconArrowRight, IconChartLine, IconTable } from "@tabler/icons-react";
import type { TablerIcon } from "@tabler/icons-react";
import { PORTS } from "@polar-sextant/flow";
import type { FileInfo, PortDef, PortType } from "@polar-sextant/flow";
import type { GraphNode } from "./flowGraph";
import { KIND_META, PORT_TYPE_META, summarizeFlowData } from "./flowGraph";

const EMPTY_UPLOADS = new Map<string, FileInfo>();

const PORT_ICONS: Record<PortType, TablerIcon> = {
  table: IconTable,
  series: IconChartLine,
  scalar: Icon123,
  void: IconArrowRight,
};

/** Distinct port silhouettes: square table, hexagonal series, diamond scalar, circular dependency. */
const PORT_SHAPES: Record<PortType, CSSProperties> = {
  table: { borderRadius: 4 },
  series: {
    clipPath: "polygon(25% 0, 75% 0, 100% 50%, 75% 100%, 25% 100%, 0 50%)",
  },
  scalar: { borderRadius: 2, transform: "rotate(45deg)" },
  void: { borderRadius: "50%" },
};

/** Colored + shaped port token, reused by canvas handles and the port legend. */
export function PortGlyph({
  type,
  size = 18,
  inactive = false,
  withIcon = true,
}: {
  type: PortType;
  size?: number;
  inactive?: boolean;
  withIcon?: boolean;
}) {
  const meta = PORT_TYPE_META[type];
  const Icon = PORT_ICONS[type];
  const shapeSize = type === "scalar" ? Math.round(size * 0.78) : size;
  const shapeStyle: CSSProperties = {
    width: shapeSize,
    height: shapeSize,
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    background: inactive ? "var(--mantine-color-body)" : meta.color,
    color: inactive ? "var(--mantine-color-gray-5)" : "#fff",
    boxShadow: inactive ? "inset 0 0 0 2px var(--mantine-color-gray-5)" : undefined,
    ...PORT_SHAPES[type],
  };
  return (
    <span
      aria-hidden="true"
      style={{
        width: size,
        height: size,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        pointerEvents: "none",
      }}
    >
      <span style={shapeStyle}>
        {withIcon && (
          <span
            style={{
              display: "inline-flex",
              transform: type === "scalar" ? "rotate(-45deg)" : undefined,
            }}
          >
            <Icon size={Math.max(8, Math.round(size * 0.58))} stroke={2.25} />
          </span>
        )}
      </span>
    </span>
  );
}

function stackedTop(index: number, count: number): string {
  if (count <= 1) return "50%";
  if (count === 2) return index === 0 ? "35%" : "75%";
  return `${20 + index * (60 / (count - 1))}%`;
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
  const typeMeta = PORT_TYPE_META[port.type];
  const portName = port.id === "main" || port.id === "out" ? "" : ` (${port.id})`;
  const status =
    port.type === "void" && voidActive !== undefined
      ? ` — ${voidActive ? "active" : "inactive"}`
      : "";
  const label = `${typeMeta.label} ${side}${portName}${status}`;
  return (
    <Handle
      type={side === "input" ? "target" : "source"}
      position={side === "input" ? Position.Left : Position.Right}
      id={port.id}
      isConnectable
      title={label}
      aria-label={label}
      style={{
        top,
        width: 24,
        height: 24,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 0,
        borderRadius: 0,
        background: "transparent",
        border: "none",
        color: "inherit",
      }}
    >
      <PortGlyph type={port.type} size={18} inactive={port.type === "void" && voidActive === false} />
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
  const description = data.description?.trim();
  const flowId = (data.flowData as { flowId?: string }).flowId ?? "";
  const flowNamesById =
    (data.kind === "runFlow" || data.kind === "forEachRow") && data.flowLabel
      ? new Map([[flowId, data.flowLabel]])
      : undefined;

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
        {data.kind === "writeFile" && data.lastWritten && (
          <Badge
            color="orange"
            variant="light"
            size="sm"
            title={`Wrote ${data.lastWritten.fileName} to the Sources Vault`}
            style={{
              maxWidth: 110,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              display: "inline-block",
            }}
          >
            wrote {data.lastWritten.fileName}
          </Badge>
        )}
      </Group>
      <Text size="sm" mt={4} lineClamp={3} style={{ wordBreak: "break-word" }}>
        {(data.kind === "source" || data.kind === "excelSource" || data.kind === "dbQuery" || data.kind === "dbTable") && data.fileLabel
          ? data.fileLabel
          : summarizeFlowData(data.kind, data.flowData, EMPTY_UPLOADS, undefined, flowNamesById)}
      </Text>
      {description && (
        <Text
          size="xs"
          c="dimmed"
          mt={4}
          lineClamp={2}
          title={description}
          style={{ fontStyle: "italic", wordBreak: "break-word" }}
        >
          {description}
        </Text>
      )}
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
          voidActive={port.type === "void" ? (data.signalOuts?.[port.id] ?? data.signalOut) : undefined}
        />
      ))}
    </div>
  );
}
