import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Accordion,
  Alert,
  AppShell,
  Badge,
  Button,
  Divider,
  Group,
  Modal,
  ScrollArea,
  Select,
  Stack,
  Tabs,
  Text,
  TextInput,
  Title,
} from "@mantine/core";
import {
  Background,
  Controls,
  ReactFlow,
  addEdge,
  useEdgesState,
  useNodesState,
} from "@xyflow/react";
import type { Connection, Edge, ReactFlowInstance } from "@xyflow/react";
import type {
  ColumnSchema,
  DbConnectionInfo,
  ExportFormat,
  FileInfo,
  Flow,
  FlowNodeKind,
  RunResponse,
} from "@polar-sextant/flow";
import {
  IconArrowMerge,
  IconArrowsSort,
  IconArrowsSplit,
  IconColumnInsertRight,
  IconColumns3,
  IconFileUpload,
  IconFilter,
  IconFlag,
  IconGitMerge,
  IconListNumbers,
  IconLogicAnd,
  IconLogicNot,
  IconLogicOr,
  IconLogicXor,
  IconSum,
} from "@tabler/icons-react";
import type { TablerIcon } from "@tabler/icons-react";
import { FlowFileSchema, FlowSchema, PORTS, defaultSourcePort } from "@polar-sextant/flow";
import {
  checkApiHealth,
  createConnectionRequest,
  deleteConnectionRequest,
  deleteFileRequest,
  deleteSavedFlow,
  exportFlowRequest,
  fetchConnections,
  fetchFiles,
  fetchSavedFlow,
  listSavedFlows,
  runFlowRequest,
  saveFlowRequest,
  testConnectionRequest,
  testStoredConnectionRequest,
  updateConnectionRequest,
  uploadFile,
} from "./api";
import type { RunError } from "./api";
import { CodePanel } from "./CodePanel";
import { SourcesVault } from "./SourcesVault";
import { SettingsModal } from "./SettingsModal";
import { FlowNodeCard } from "./FlowNodeCard";
import { NodeInspector } from "./NodeInspector";
import { ResultPreview } from "./ResultPreview";
import type { GraphNode } from "./flowGraph";
import { KIND_META, defaultFlowData, makeNodeId } from "./flowGraph";

/** Palette categories, rendered as collapsible Accordion sections. */
const PALETTE_CATEGORIES: { id: string; label: string; kinds: FlowNodeKind[] }[] = [
  { id: "io", label: "Input & output", kinds: ["source", "output"] },
  {
    id: "transform",
    label: "Transform",
    kinds: ["filter", "split", "select", "withColumn", "sort", "groupBy", "limit"],
  },
  { id: "combine", label: "Combine", kinds: ["join", "union"] },
  { id: "logic", label: "Logic & control", kinds: ["and", "or", "xor", "not"] },
];

const PALETTE_KINDS: FlowNodeKind[] = PALETTE_CATEGORIES.flatMap((c) => c.kinds);

const nodeTypes = { flowNode: FlowNodeCard };

/** Representative Tabler icon per node kind, shown in the left palette. */
const KIND_ICONS: Record<FlowNodeKind, TablerIcon> = {
  source: IconFileUpload,
  filter: IconFilter,
  select: IconColumns3,
  withColumn: IconColumnInsertRight,
  sort: IconArrowsSort,
  groupBy: IconSum,
  join: IconGitMerge,
  union: IconArrowMerge,
  split: IconArrowsSplit,
  and: IconLogicAnd,
  or: IconLogicOr,
  xor: IconLogicXor,
  not: IconLogicNot,
  limit: IconListNumbers,
  output: IconFlag,
};

function seedOutputNode(): GraphNode {
  return {
    id: "output-1",
    type: "flowNode",
    position: { x: 420, y: 180 },
    data: { kind: "output", flowData: {} },
  };
}

interface RunErrorState {
  message: string;
  nodeId?: string;
}

export function App() {
  const [nodes, setNodes, onNodesChange] = useNodesState<GraphNode>([seedOutputNode()]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const [uploads, setUploads] = useState<FileInfo[]>([]);
  const [connections, setConnections] = useState<DbConnectionInfo[]>([]);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [apiOnline, setApiOnline] = useState<boolean | null>(null);

  const [lastRun, setLastRun] = useState<RunResponse | null>(null);
  const [runError, setRunError] = useState<RunErrorState | null>(null);
  const [running, setRunning] = useState(false);
  const [showResults, setShowResults] = useState(false);
  const [resultsTab, setResultsTab] = useState<string>("preview");
  const [exportFormat, setExportFormat] = useState<ExportFormat>("csv");
  const [exporting, setExporting] = useState(false);

  const [flowName, setFlowName] = useState("Untitled flow");
  const [savedId, setSavedId] = useState<string | null>(null);
  const [savedSnapshot, setSavedSnapshot] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [savedFlows, setSavedFlows] = useState<
    Array<{ id: string; name: string; updatedAt: string }>
  >([]);

  // Latest graph snapshot for callbacks that React Flow invokes internally.
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const uploadsRef = useRef(uploads);
  uploadsRef.current = uploads;
  const importRef = useRef<HTMLInputElement>(null);
  const edgesRef = useRef(edges);
  edgesRef.current = edges;
  const rfRef = useRef<ReactFlowInstance<GraphNode, Edge> | null>(null);
  const canvasWrapRef = useRef<HTMLDivElement>(null);

  /**
   * Bring a newly added node into view by panning at the current zoom
   * (fitView on a single node would zoom in far too much).
   */
  const focusNode = useCallback((nodeId: string) => {
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        const instance = rfRef.current;
        const node = instance?.getNode(nodeId);
        const rect = canvasWrapRef.current?.getBoundingClientRect();
        if (!instance || !node || !rect) return;
        const center = { x: node.position.x + 95, y: node.position.y + 45 };
        const screen = instance.flowToScreenPosition(center);
        const margin = 40;
        const visible =
          screen.x > rect.left + margin &&
          screen.x < rect.right - margin &&
          screen.y > rect.top + margin &&
          screen.y < rect.bottom - margin;
        if (visible) return;
        const viewport = instance.getViewport();
        instance.setViewport(
          {
            x: viewport.x + (rect.left + rect.width / 2 - screen.x),
            y: viewport.y + (rect.top + rect.height / 2 - screen.y),
            zoom: viewport.zoom,
          },
          { duration: 300 },
        );
      }),
    );
  }, []);

  useEffect(() => {
    let cancelled = false;
    const check = async () => {
      const online = await checkApiHealth();
      if (cancelled) return;
      setApiOnline(online);
      if (online && uploadsRef.current.length === 0) {
        const files = await fetchFiles();
        if (!cancelled && files.length > 0) setUploads(files);
      }
      if (online) {
        const conns = await fetchConnections();
        if (!cancelled && conns.length > 0) setConnections(conns);
      }
    };
    void check();
    const timer = setInterval(() => void check(), 10_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  const uploadsById = useMemo(
    () => new Map(uploads.map((u) => [u.fileId, u])),
    [uploads],
  );

  const connectionsById = useMemo(
    () => new Map(connections.map((c) => [c.id, c])),
    [connections],
  );

  const selectedNode = nodes.find((n) => n.id === selectedId) ?? null;
  const hasOutput = nodes.some((n) => n.data.kind === "output");

  /** Output column names of a node (last run schema, else its source file), recursively. */
  const schemaOfNode = useCallback(
    (nodeId: string, seen = new Set<string>()): ColumnSchema[] => {
      if (seen.has(nodeId)) return [];
      seen.add(nodeId);
      const fromRun = lastRun?.nodeSchemas[nodeId];
      if (fromRun) return fromRun;
      const node = nodesRef.current.find((n) => n.id === nodeId);
      if (!node) return [];
      if (node.data.kind === "source") {
        const fileId = (node.data.flowData as { fileId?: string }).fileId;
        return fileId ? (uploadsById.get(fileId)?.schema ?? []) : [];
      }
      const incomingEdges = edgesRef.current.filter((e) => e.target === nodeId);
      const main = incomingEdges.find((e) => (e.targetHandle ?? "main") === "main");
      const base = main ? schemaOfNode(main.source, seen) : [];
      if (node.data.kind === "join") {
        const right = incomingEdges.find((e) => e.targetHandle === "right");
        const rightSchema = right ? schemaOfNode(right.source, seen) : [];
        const merged = new Map(base.map((c) => [c.name, c]));
        for (const column of rightSchema) {
          if (!merged.has(column.name)) merged.set(column.name, column);
        }
        return [...merged.values()];
      }
      return base;
    },
    [lastRun, uploadsById],
  );

  const inputColumnsFor = useCallback(
    (nodeId: string): string[] => {
      const main = edgesRef.current.find(
        (e) => e.target === nodeId && (e.targetHandle ?? "main") === "main",
      );
      return schemaOfNode(main?.source ?? nodeId).map((c) => c.name);
    },
    [schemaOfNode],
  );

  function addNode(
    kind: FlowNodeKind,
    opts?: { position?: { x: number; y: number }; fileLabel?: string },
  ) {
    const existing = new Set(nodes.map((n) => n.id));
    const id = makeNodeId(kind, existing);
    const count = nodes.length;
    const label =
      opts?.fileLabel ??
      (kind === "source"
        ? (uploads.at(-1)?.fileName ??
          (connections[0] ? `Postgres · ${connections[0].name}` : undefined))
        : undefined);
    const node: GraphNode = {
      id,
      type: "flowNode",
      // Spaced grid so cards never spawn on top of each other (unless
      // dropped at an explicit position from the palette).
      position: opts?.position ?? {
        x: 60 + (count % 4) * 270,
        y: 60 + Math.floor(count / 4) * 170,
      },
      selected: true,
      data: {
        kind,
        flowData: defaultFlowData(kind, uploads, connections),
        ...(label ? { fileLabel: label } : {}),
      },
    };
    setNodes((prev) => [...prev.map((n) => ({ ...n, selected: false })), node]);
    setSelectedId(id);
    if (!opts?.position) focusNode(id);
    return id;
  }

  function onPaletteDragStart(event: React.DragEvent, kind: FlowNodeKind) {
    event.dataTransfer.setData("application/polar-sextant-node", kind);
    event.dataTransfer.setData("text/plain", kind);
    event.dataTransfer.effectAllowed = "move";
  }

  function onCanvasDragOver(event: React.DragEvent) {
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
  }

  function onCanvasDrop(event: React.DragEvent) {
    event.preventDefault();
    const kind = (event.dataTransfer.getData("application/polar-sextant-node") ||
      event.dataTransfer.getData("text/plain")) as FlowNodeKind;
    if (!PALETTE_KINDS.includes(kind)) return;
    if (kind === "source" && uploads.length === 0) return;
    if (kind === "output" && nodes.some((n) => n.data.kind === "output")) return;
    const position = rfRef.current?.screenToFlowPosition({
      x: event.clientX,
      y: event.clientY,
    });
    if (position) addNode(kind, { position });
  }

  function deleteNode(nodeId: string) {
    setNodes((prev) => prev.filter((n) => n.id !== nodeId));
    setEdges((prev) => prev.filter((e) => e.source !== nodeId && e.target !== nodeId));
    if (selectedId === nodeId) setSelectedId(null);
  }

  function clearGraph() {
    setNodes([seedOutputNode()]);
    setEdges([]);
    setSelectedId(null);
    setLastRun(null);
    setRunError(null);
  }

  function applyNodeData(nodeId: string, flowData: Record<string, unknown>) {
    setNodes((prev) =>
      prev.map((n) => {
        if (n.id !== nodeId) return n;
        const fd = flowData as { fileId?: string; connectionId?: string };
        const fileLabel =
          n.data.kind === "source"
            ? fd.fileId
              ? uploadsById.get(fd.fileId)?.fileName
              : fd.connectionId
                ? `Postgres · ${connectionsById.get(fd.connectionId)?.name ?? "missing connection"}`
                : n.data.fileLabel
            : n.data.fileLabel;
        return {
          ...n,
          data: { ...n.data, flowData, hasError: false, ...(fileLabel ? { fileLabel } : {}) },
        };
      }),
    );
  }

  const isValidConnection = useCallback((connection: Connection | Edge) => {
    const { source, target, sourceHandle, targetHandle } = connection;
    if (!source || !target || source === target) return false;
    const sourceNode = nodesRef.current.find((n) => n.id === source);
    const targetNode = nodesRef.current.find((n) => n.id === target);
    if (!sourceNode || !targetNode) return false;
    const sourcePort = PORTS[sourceNode.data.kind].outputs.find(
      (p) => p.id === (sourceHandle ?? defaultSourcePort(sourceNode.data.kind)?.id),
    );
    const targetPort = PORTS[targetNode.data.kind].inputs.find(
      (p) => p.id === (targetHandle ?? "main"),
    );
    if (!sourcePort || !targetPort) return false;
    if (sourcePort.type !== targetPort.type) return false;
    if (targetPort.type === "void") return true; // dependencies may fan in
    const occupied = edgesRef.current.some(
      (e) => e.target === target && (e.targetHandle ?? "main") === targetPort.id,
    );
    return !occupied;
  }, []);

  const onConnect = useCallback(
    (connection: Connection) => {
      setEdges((eds) => addEdge(connection, eds));
    },
    [setEdges],
  );

  async function handleDrop(files: File[]) {
    const file = files[0];
    if (!file) return;
    setUploading(true);
    setUploadError(null);
    try {
      const result = await uploadFile(file);
      setUploads((prev) => [...prev, result]);

      const alreadySource = nodes.some(
        (n) =>
          n.data.kind === "source" &&
          String((n.data.flowData as { fileId?: string }).fileId) === result.fileId,
      );
      if (!alreadySource) {
        const existing = new Set(nodes.map((n) => n.id));
        const id = makeNodeId("source", existing);
        const sourceCount = nodes.filter((n) => n.data.kind === "source").length;
        const sourceNode: GraphNode = {
          id,
          type: "flowNode",
          position: { x: 40, y: 180 + sourceCount * 90 },
          data: { kind: "source", flowData: { fileId: result.fileId }, fileLabel: result.fileName },
        };
        setNodes((prev) => [...prev.map((n) => ({ ...n, selected: false })), sourceNode]);
        setSelectedId(id);
        focusNode(id);

        const output = nodes.find((n) => n.data.kind === "output");
        if (output && !edges.some((e) => e.target === output.id)) {
          setEdges((prev) => [
            ...prev,
            { id: `e-${id}-${output.id}`, source: id, target: output.id },
          ]);
        }
      }
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : "Upload failed");
    } finally {
      setUploading(false);
    }
  }

  function buildFlow(): Flow {
    return {
      version: 1,
      nodes: nodes.map((n) => ({
        id: n.id,
        type: n.data.kind,
        data: n.data.flowData,
      })) as Flow["nodes"],
      edges: edges.map((e) => ({
        source: e.source,
        target: e.target,
        ...(e.sourceHandle ? { sourceHandle: e.sourceHandle } : {}),
        ...(e.targetHandle ? { targetHandle: e.targetHandle } : {}),
      })),
    };
  }

  const serializedFlow = useMemo<Flow>(() => buildFlow(), [nodes, edges]);

  const positions = useMemo(
    () => Object.fromEntries(nodes.map((n) => [n.id, n.position])),
    [nodes],
  );
  const currentSnapshot = useMemo(
    () => JSON.stringify({ name: flowName, flow: serializedFlow, positions }),
    [flowName, serializedFlow, positions],
  );
  const isDirty = savedId !== null && savedSnapshot !== null && savedSnapshot !== currentSnapshot;

  function surfaceRunError(err: unknown) {
    const runErr = err as RunError;
    setRunError({
      message: err instanceof Error ? err.message : "Request failed",
      nodeId: runErr.nodeId,
    });
    setShowResults(true);
    setResultsTab("errors");
    if (runErr.nodeId) setSelectedId(runErr.nodeId);
  }

  async function saveCurrentFlow() {
    setSaving(true);
    const payload = {
      name: flowName.trim() || "Untitled flow",
      flow: serializedFlow,
      positions,
    };
    try {
      const saved = await saveFlowRequest(payload, savedId ?? undefined);
      setSavedId(saved.id);
      setFlowName(saved.name);
      setSavedSnapshot(
        JSON.stringify({ name: saved.name, flow: payload.flow, positions: payload.positions }),
      );
    } catch (err) {
      surfaceRunError(err);
    } finally {
      setSaving(false);
    }
  }

  async function refreshLibrary() {
    setSavedFlows(await listSavedFlows());
  }

  useEffect(() => {
    if (libraryOpen) void refreshLibrary();
  }, [libraryOpen]);

  function applyLoadedFlow(input: {
    name: string;
    flow: Flow;
    positions?: Record<string, { x: number; y: number }>;
  }) {
    const fallbackPosition = (index: number) => ({
      x: 60 + (index % 4) * 270,
      y: 60 + Math.floor(index / 4) * 170,
    });
    const loadedNodes: GraphNode[] = input.flow.nodes.map((n, i) => ({
      id: n.id,
      type: "flowNode",
      position: input.positions?.[n.id] ?? fallbackPosition(i),
      data: {
        kind: n.type,
        flowData: n.data as Record<string, unknown>,
        ...(n.type === "source"
          ? {
              fileLabel:
                "connectionId" in n.data
                  ? `Postgres · ${connectionsById.get(n.data.connectionId)?.name ?? "missing connection"}`
                  : (uploadsById.get(n.data.fileId)?.fileName ?? "missing upload"),
            }
          : {}),
      },
    }));
    if (!loadedNodes.some((n) => n.data.kind === "output")) {
      loadedNodes.push(seedOutputNode());
    }
    setNodes(loadedNodes);
    setEdges(
      input.flow.edges.map((e) => ({
        id: `e-${e.source}-${e.target}-${e.targetHandle ?? "main"}`,
        source: e.source,
        target: e.target,
        ...(e.sourceHandle ? { sourceHandle: e.sourceHandle } : {}),
        ...(e.targetHandle ? { targetHandle: e.targetHandle } : {}),
      })),
    );
    setFlowName(input.name);
    setSavedSnapshot(
      JSON.stringify({
        name: input.name,
        flow: input.flow,
        positions:
          input.positions ??
          Object.fromEntries(loadedNodes.map((n) => [n.id, n.position])),
      }),
    );
    setLastRun(null);
    setRunError(null);
    setSelectedId(null);
  }

  async function loadSavedFlow(id: string) {
    try {
      const record = await fetchSavedFlow(id);
      applyLoadedFlow(record);
      setSavedId(record.id);
      setLibraryOpen(false);
    } catch (err) {
      surfaceRunError(err);
    }
  }

  function exportFlowFile() {
    const name = flowName.trim() || "Untitled flow";
    const sources = nodes
      .filter((n) => n.data.kind === "source")
      .map((n) => {
        const fileId = String((n.data.flowData as { fileId?: string }).fileId ?? "");
        const fileName = uploadsById.get(fileId)?.fileName;
        return fileId && fileName ? { fileId, fileName } : null;
      })
      .filter((s): s is { fileId: string; fileName: string } => s !== null);
    const connectionRefs = nodes
      .filter((n) => n.data.kind === "source")
      .map((n) => {
        const connectionId = (n.data.flowData as { connectionId?: string }).connectionId;
        const name = connectionId ? connectionsById.get(connectionId)?.name : undefined;
        return connectionId && name ? { connectionId, name } : null;
      })
      .filter((s): s is { connectionId: string; name: string } => s !== null);
    const fileObj = {
      format: "polar-sextant-flow" as const,
      version: 1 as const,
      name,
      flow: serializedFlow,
      positions,
      ...(sources.length > 0 ? { sources } : {}),
      ...(connectionRefs.length > 0 ? { connections: connectionRefs } : {}),
    };
    const blob = new Blob([JSON.stringify(fileObj, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "flow"}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  async function importFlowFile(file: File) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await file.text());
    } catch {
      surfaceRunError(new Error("Import failed: file is not valid JSON."));
      return;
    }

    let name: string;
    let flow: Flow;
    let filePositions: Record<string, { x: number; y: number }> | undefined;
    let sourcesMeta: Array<{ fileId: string; fileName: string }> | undefined;
    let connectionsMeta: Array<{ connectionId: string; name: string }> | undefined;

    const asFile = FlowFileSchema.safeParse(parsed);
    if (asFile.success) {
      name = asFile.data.name;
      flow = asFile.data.flow;
      filePositions = asFile.data.positions;
      sourcesMeta = asFile.data.sources;
      connectionsMeta = asFile.data.connections;
    } else {
      const asFlow = FlowSchema.safeParse(parsed);
      if (!asFlow.success) {
        const issue = asFile.error.issues[0] ?? asFlow.error.issues[0];
        surfaceRunError(
          new Error(
            `Import failed: ${issue ? `${issue.path.join(".")}: ${issue.message}` : "unrecognized flow file"}`,
          ),
        );
        return;
      }
      name = file.name.replace(/\.json$/i, "") || "Imported flow";
      flow = asFlow.data;
    }

    // Remap source fileIds by file name when this session has the same
    // uploads under different ids (e.g. flow exported from another machine).
    if (sourcesMeta && sourcesMeta.length > 0) {
      const byFileName = new Map(uploads.map((u) => [u.fileName, u.fileId]));
      flow = {
        ...flow,
        nodes: flow.nodes.map((n) => {
          if (n.type !== "source" || !("fileId" in n.data)) return n;
          const currentFileId = n.data.fileId;
          const meta = sourcesMeta!.find((s) => s.fileId === currentFileId);
          const mapped = meta ? byFileName.get(meta.fileName) : undefined;
          return mapped && mapped !== currentFileId ? { ...n, data: { fileId: mapped } } : n;
        }),
      };
    }

    // Remap Postgres connectionIds by connection name when this session's
    // vault has the same connection under a different id.
    if (connectionsMeta && connectionsMeta.length > 0) {
      const byConnectionName = new Map(connections.map((c) => [c.name, c.id]));
      flow = {
        ...flow,
        nodes: flow.nodes.map((n) => {
          if (n.type !== "source" || !("connectionId" in n.data)) return n;
          const currentConnectionId = n.data.connectionId;
          const meta = connectionsMeta!.find((m) => m.connectionId === currentConnectionId);
          const mapped = meta ? byConnectionName.get(meta.name) : undefined;
          return mapped && mapped !== currentConnectionId
            ? { ...n, data: { connectionId: mapped, query: n.data.query } }
            : n;
        }),
      };
    }

    applyLoadedFlow({ name, flow, positions: filePositions });
    setSavedId(null);
    setSavedSnapshot(null);
  }

  async function removeSavedFlow(id: string) {
    try {
      await deleteSavedFlow(id);
      if (id === savedId) {
        setSavedId(null);
        setSavedSnapshot(null);
      }
      await refreshLibrary();
    } catch (err) {
      surfaceRunError(err);
    }
  }

  async function downloadResult() {
    setExporting(true);
    try {
      const { blob, filename } = await exportFlowRequest(serializedFlow, exportFormat);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      surfaceRunError(err);
    } finally {
      setExporting(false);
    }
  }

  async function execute(nodeId?: string) {
    setRunning(true);
    setShowResults(true);
    setResultsTab("preview");
    try {
      const result = await runFlowRequest(serializedFlow, nodeId, 1000);
      setLastRun(result);
      setRunError(null);
      const signals = result.signals ?? {};
      const voidSourcesByNode = new Map<string, string[]>();
      for (const e of edges) {
        if (e.targetHandle === "voidIn") {
          voidSourcesByNode.set(e.target, [...(voidSourcesByNode.get(e.target) ?? []), e.source]);
        }
      }
      setNodes((prev) =>
        prev.map((n) => {
          const sources = voidSourcesByNode.get(n.id) ?? [];
          return {
            ...n,
            data: {
              ...n.data,
              schema: result.nodeSchemas[n.id],
              hasError: false,
              signalOut: signals[n.id],
              signalIn: sources.length ? sources.every((s) => signals[s] === true) : undefined,
            },
          };
        }),
      );
      setEdges((prev) =>
        prev.map((e) => {
          if (e.targetHandle !== "voidIn") return e;
          const active = signals[e.source] !== false;
          return {
            ...e,
            style: {
              ...e.style,
              stroke: active ? "#2f9e44" : "#868e96",
              strokeDasharray: active ? undefined : "6 4",
            },
          };
        }),
      );
      setResultsTab("preview");
    } catch (err) {
      const runErr = err as RunError;
      const message = err instanceof Error ? err.message : "Run failed";
      setRunError({ message, nodeId: runErr.nodeId });
      // Drop the previous successful result: it describes the old graph,
      // and the Preview/Schema tabs must not keep showing stale data
      // (e.g. after rewiring a node to dependency-only, preview errors).
      setLastRun(null);
      setNodes((prev) =>
        prev.map((n) => ({
          ...n,
          data: {
            ...n.data,
            schema: undefined,
            hasError: n.id === runErr.nodeId,
            signalIn: undefined,
            signalOut: undefined,
          },
        })),
      );
      setEdges((prev) =>
        prev.map((e) => {
          if (e.targetHandle !== "voidIn") return e;
          const { style: _drop, ...rest } = e;
          return rest;
        }),
      );
      if (runErr.nodeId) setSelectedId(runErr.nodeId);
      setResultsTab("errors");
    } finally {
      setRunning(false);
    }
  }

  return (
    <AppShell
      header={{ height: 44 }}
      navbar={{ width: 232, breakpoint: "sm" }}
      aside={{ width: 300, breakpoint: "sm" }}
      padding={0}
    >
      <AppShell.Header>
        <Group h="100%" px="md" justify="space-between">
          <Group gap="sm">
            <Title order={4}>Polar Sextant</Title>
            <TextInput
              aria-label="Flow name"
              value={flowName}
              onChange={(e) => setFlowName(e.currentTarget.value)}
              w={170}
              size="xs"
            />
            {savedId && (
              <Badge color={isDirty ? "yellow" : "green"} variant="light">
                {isDirty ? "Unsaved changes" : "Saved"}
              </Badge>
            )}
          </Group>
          <Group>
            <Button
              variant="default"
              loading={saving}
              onClick={() => void saveCurrentFlow()}
            >
              Save flow
            </Button>
            <Button variant="default" onClick={() => setLibraryOpen(true)}>
              Saved flows
            </Button>
            <Button variant="default" onClick={exportFlowFile}>
              Export flow
            </Button>
            <Button variant="default" onClick={() => importRef.current?.click()}>
              Import flow
            </Button>
            <input
              ref={importRef}
              type="file"
              accept="application/json,.json"
              hidden
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) void importFlowFile(file);
              }}
            />
            <Button variant="default" onClick={() => setShowResults((v) => !v)}>
              {showResults ? "Hide results" : "Show results"}
            </Button>
            <Button
              variant="default"
              onClick={() => {
                setShowResults(true);
                setResultsTab("code");
              }}
            >
              Export code
            </Button>
            <Button variant="default" onClick={() => setSettingsOpen(true)}>
              Settings
            </Button>
            <Button onClick={() => void execute()} loading={running} disabled={!hasOutput}>
              Run flow
            </Button>
          </Group>
        </Group>
      </AppShell.Header>

      <AppShell.Navbar p="xs">
        <ScrollArea h="100%" offsetScrollbars>
          <Stack gap="xs">
            {apiOnline === false && (
              <Alert color="yellow" variant="light" title="API server offline" p="xs">
                <Text size="xs">
                  Start it with <code>npm run dev</code> (both servers) or <code>npm run dev:api</code>.
                </Text>
              </Alert>
            )}

            <SourcesVault
              uploads={uploads}
              connections={connections}
              uploading={uploading}
              uploadError={uploadError}
              onDropFiles={(files) => void handleDrop(files)}
              onRejectFile={() =>
                setUploadError("File rejected: unsupported type or over the 50 MB limit.")
              }
              onDeleteFile={async (fileId) => {
                await deleteFileRequest(fileId);
                setUploads((prev) => prev.filter((u) => u.fileId !== fileId));
              }}
              onCreateConnection={async (input) => {
                const created = await createConnectionRequest(input);
                setConnections((prev) => [...prev, created]);
              }}
              onUpdateConnection={async (id, input) => {
                const updated = await updateConnectionRequest(id, input);
                setConnections((prev) => prev.map((c) => (c.id === id ? updated : c)));
              }}
              onDeleteConnection={async (id) => {
                await deleteConnectionRequest(id);
                setConnections((prev) => prev.filter((c) => c.id !== id));
              }}
              onTestDraft={(input) => testConnectionRequest(input)}
              onTestStored={(id) => testStoredConnectionRequest(id)}
            />

            <Divider />
            <Text fw={600}>Add node</Text>
            <Accordion multiple defaultValue={["io", "transform", "logic"]}>
              {PALETTE_CATEGORIES.map((category) => (
                <Accordion.Item key={category.id} value={category.id}>
                  <Accordion.Control>
                    <Group justify="space-between" pr="xs">
                      <Text size="sm" fw={600}>
                        {category.label}
                      </Text>
                      <Badge size="xs" variant="light" color="gray">
                        {category.kinds.length}
                      </Badge>
                    </Group>
                  </Accordion.Control>
                  <Accordion.Panel>
                    <Stack gap="xs">
                      {category.kinds.map((kind) => {
                        const disabled =
                          (kind === "source" && uploads.length === 0) ||
                          (kind === "output" && hasOutput);
                        const Icon = KIND_ICONS[kind];
                        return (
                          <Button
                            key={kind}
                            variant="light"
                            color={KIND_META[kind].color}
                            justify="flex-start"
                            leftSection={<Icon size={16} stroke={1.75} />}
                            disabled={disabled}
                            draggable={!disabled}
                            onDragStart={(e) => onPaletteDragStart(e, kind)}
                            style={{ cursor: disabled ? undefined : "grab" }}
                            onClick={() => addNode(kind)}
                          >
                            {KIND_META[kind].label}
                          </Button>
                        );
                      })}
                    </Stack>
                  </Accordion.Panel>
                </Accordion.Item>
              ))}
            </Accordion>

            <Divider />
            <Text size="xs" c="dimmed">
              Click a node type to add it, or drag it onto the canvas. Drag
              from a node's right handle to connect. Join takes a second
              input on its lower-left (right) handle. Select an edge or node
              and press Delete to remove it.
            </Text>
            <Button variant="subtle" color="gray" onClick={clearGraph}>
              Clear graph
            </Button>
          </Stack>
        </ScrollArea>
      </AppShell.Navbar>

      <AppShell.Aside p="xs">
        <ScrollArea h="100%">
          {selectedNode ? (
            <NodeInspector
              key={selectedNode.id}
              node={selectedNode}
              uploads={uploads}
              connections={connections}
              columnNames={inputColumnsFor(selectedNode.id)}
              onApply={applyNodeData}
              onPreview={(id) => void execute(id)}
              onDelete={deleteNode}
              previewLoading={running}
            />
          ) : (
            <Stack gap="sm">
              <Text fw={600}>Inspector</Text>
              <Text size="sm" c="dimmed">
                Select a node to edit its settings. Upload a file to create a
                source node, add transform nodes from the palette, connect
                them left-to-right, then Run flow.
              </Text>
              <Text size="xs" c="dimmed">
                {nodes.length} nodes · {edges.length} edges
              </Text>
            </Stack>
          )}
        </ScrollArea>
      </AppShell.Aside>

      <AppShell.Main style={{ display: "flex", flexDirection: "column", height: "calc(100dvh - 44px)" }}>
        <div
          ref={canvasWrapRef}
          style={{ flex: 1, minHeight: 0, position: "relative" }}
          onDragOver={onCanvasDragOver}
          onDrop={onCanvasDrop}
        >
          <ReactFlow
            nodes={nodes}
            edges={edges}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onConnect={onConnect}
            isValidConnection={isValidConnection}
            onSelectionChange={({ nodes: selected }) =>
              setSelectedId(selected[0]?.id ?? null)
            }
            nodeTypes={nodeTypes}
            onInit={(instance) => {
              rfRef.current = instance;
            }}
            defaultViewport={{ x: 16, y: 16, zoom: 0.85 }}
            minZoom={0.25}
            maxZoom={2}
            proOptions={{ hideAttribution: true }}
          >
            <Background />
            <Controls />
          </ReactFlow>
          {nodes.length <= 1 && (
            <div
              style={{
                position: "absolute",
                left: "50%",
                top: 24,
                transform: "translateX(-50%)",
                pointerEvents: "none",
              }}
            >
              <Text c="dimmed" ta="center">
                Upload a file to create a source node wired to the output, then
                insert transforms between them.
              </Text>
            </div>
          )}
        </div>

        {showResults && (
          <div style={{ height: 260, borderTop: "1px solid var(--mantine-color-gray-3)" }}>
            <Tabs
              value={resultsTab}
              onChange={(v) => setResultsTab(v ?? "preview")}
              style={{ height: "100%", display: "flex", flexDirection: "column" }}
            >
              <Tabs.List px="md">
                <Tabs.Tab value="preview">Preview</Tabs.Tab>
                <Tabs.Tab value="code">Code</Tabs.Tab>
                <Tabs.Tab value="schema">Schema</Tabs.Tab>
                <Tabs.Tab value="errors">Errors</Tabs.Tab>
                {lastRun && (
                  <Badge variant="light" ml="sm" my="auto">
                    node: {lastRun.previewedNodeId} · {lastRun.timingMs} ms
                  </Badge>
                )}
              </Tabs.List>

              <Tabs.Panel value="preview" style={{ flex: 1, minHeight: 0 }}>
                <Stack h="100%" gap={0}>
                  <Group px="sm" pt="sm" justify="space-between">
                    <Select
                      aria-label="Export format"
                      w={170}
                      size="xs"
                      data={[
                        { value: "csv", label: "CSV" },
                        { value: "json", label: "JSON" },
                        { value: "ndjson", label: "NDJSON" },
                        { value: "parquet", label: "Parquet" },
                      ]}
                      value={exportFormat}
                      onChange={(v) => setExportFormat((v as ExportFormat) ?? "csv")}
                    />
                    <Button
                      size="xs"
                      variant="light"
                      loading={exporting}
                      disabled={!hasOutput}
                      onClick={() => void downloadResult()}
                    >
                      Download result
                    </Button>
                  </Group>
                  {lastRun ? (
                    <ScrollArea style={{ flex: 1, minHeight: 0 }} p="sm">
                      <ResultPreview
                        payload={lastRun.preview}
                        fileName={`preview-${lastRun.previewedNodeId}`}
                      />
                    </ScrollArea>
                  ) : (
                    <Text p="md" c="dimmed">
                      Run the flow (or preview a node) to see its result here.
                      Download exports the full result regardless.
                    </Text>
                  )}
                </Stack>
              </Tabs.Panel>

              <Tabs.Panel value="code" style={{ flex: 1, minHeight: 0 }}>
                <CodePanel flow={serializedFlow} uploads={uploads} connections={connections} />
              </Tabs.Panel>

              <Tabs.Panel value="schema" style={{ flex: 1, minHeight: 0 }}>
                <ScrollArea h="100%" p="sm">
                  {lastRun ? (
                    <Stack gap="xs">
                      {Object.entries(lastRun.nodeSchemas).map(([nodeId, schema]) => (
                        <Group key={nodeId} gap="xs" align="flex-start">
                          <Text size="sm" fw={600} w={110}>
                            {nodeId}
                          </Text>
                          <Group gap={4}>
                            {schema.map((c) => (
                              <Badge key={c.name} size="xs" variant="light" color="gray">
                                {c.name}: {c.dtype}
                              </Badge>
                            ))}
                          </Group>
                        </Group>
                      ))}
                    </Stack>
                  ) : (
                    <Text c="dimmed">Node schemas appear here after a run.</Text>
                  )}
                </ScrollArea>
              </Tabs.Panel>

              <Tabs.Panel value="errors" style={{ flex: 1, minHeight: 0 }}>
                <ScrollArea h="100%" p="sm">
                  {runError ? (
                    <Alert
                      color="red"
                      variant="light"
                      title={runError.nodeId ? `Error at node ${runError.nodeId}` : "Run failed"}
                    >
                      {runError.message}
                    </Alert>
                  ) : (
                    <Text c="dimmed">No errors. Validation and execution errors appear here.</Text>
                  )}
                </ScrollArea>
              </Tabs.Panel>
            </Tabs>
          </div>
        )}
      </AppShell.Main>

      <SettingsModal opened={settingsOpen} onClose={() => setSettingsOpen(false)} />

      <Modal
        opened={libraryOpen}
        onClose={() => setLibraryOpen(false)}
        title="Saved flows"
        centered
      >
        {savedFlows.length === 0 ? (
          <Text c="dimmed">
            No saved flows yet. Name the flow in the header and click “Save flow”.
          </Text>
        ) : (
          <Stack gap="xs">
            {savedFlows.map((saved) => (
              <Group key={saved.id} justify="space-between" wrap="nowrap">
                <Stack gap={0}>
                  <Text size="sm" fw={600}>
                    {saved.name}
                  </Text>
                  <Text size="xs" c="dimmed">
                    {new Date(saved.updatedAt).toLocaleString()}
                  </Text>
                </Stack>
                <Group gap="xs" wrap="nowrap">
                  <Button
                    size="xs"
                    variant="light"
                    onClick={() => void loadSavedFlow(saved.id)}
                  >
                    Load
                  </Button>
                  <Button
                    size="xs"
                    variant="subtle"
                    color="red"
                    onClick={() => void removeSavedFlow(saved.id)}
                  >
                    Delete
                  </Button>
                </Group>
              </Group>
            ))}
          </Stack>
        )}
      </Modal>
    </AppShell>
  );
}
