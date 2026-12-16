import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Accordion,
  ActionIcon,
  Alert,
  AppShell,
  Badge,
  Button,
  Divider,
  Group,
  Menu,
  Modal,
  Scroller,
  ScrollArea,
  Splitter,
  Stack,
  Tabs,
  Text,
  TextInput,
  useAppShellResize,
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
import type { SplitterPaneSize, UseSplitterReturnValue } from "@mantine/hooks";
import type {
  ColumnSchema,
  DbConnectionInfo,
  ExportFormat,
  FileInfo,
  Flow,
  FlowNodeKind,
  FlowParameter,
  Project,
  RunResponse,
  SavedFlow,
} from "@polar-sextant/flow";
import {
  IconArrowMerge,
  IconArrowsExchange,
  IconArrowsSort,
  IconArrowsSplit,
  IconCode,
  IconColumnInsertRight,
  IconColumns3,
  IconDatabase,
  IconDatabaseImport,
  IconDeviceFloppy,
  IconFileExport,
  IconFileImport,
  IconFileSpreadsheet,
  IconFileUpload,
  IconFilter,
  IconFlag,
  IconFolderOpen,
  IconGitMerge,
  IconLayoutBottombar,
  IconLayoutGrid,
  IconLayoutSidebarLeftCollapse,
  IconLayoutSidebarLeftExpand,
  IconListNumbers,
  IconLogicAnd,
  IconLogicNot,
  IconLogicOr,
  IconLogicXor,
  IconPencil,
  IconPlayerPlayFilled,
  IconSettings,
  IconSql,
  IconSum,
  IconX,
} from "@tabler/icons-react";
import type { TablerIcon } from "@tabler/icons-react";
import {
  DEFAULT_PREVIEW_ROWS,
  FlowFileSchema,
  FlowSchema,
  MAX_PREVIEW_ROWS,
  PORTS,
  defaultSourcePort,
  extractSqlParameterRefs,
  filterValueParamName,
} from "@polar-sextant/flow";
import {
  checkApiHealth,
  createConnectionRequest,
  createProjectRequest,
  deleteConnectionRequest,
  deleteFileRequest,
  deleteProjectRequest,
  deleteSavedFlow,
  exportFlowRequest,
  fetchConnections,
  fetchFiles,
  fetchProject,
  fetchProjects,
  fetchSavedFlow,
  listSavedFlows,
  runFlowRequest,
  saveFlowRequest,
  testConnectionRequest,
  testStoredConnectionRequest,
  updateConnectionRequest,
  updateProjectRequest,
  uploadFile,
} from "./api";
import type { RunError } from "./api";
import { CodePanel } from "./CodePanel";
import { FlowPickerDialog } from "./FlowPickerDialog";
import { ParametersPanel } from "./ParametersPanel";
import { ProjectPickerDialog } from "./ProjectPicker";
import { SourcesVault } from "./SourcesVault";
import { SettingsModal } from "./SettingsModal";
import { FlowNodeCard } from "./FlowNodeCard";
import { NodeInspector } from "./NodeInspector";
import { ResultPreview } from "./ResultPreview";
import type { GraphNode } from "./flowGraph";
import {
  KIND_META,
  connectionKindLabel,
  defaultFlowData,
  makeNodeId,
} from "./flowGraph";

/** Palette categories, rendered as collapsible Accordion sections. */
const PALETTE_CATEGORIES: { id: string; label: string; kinds: FlowNodeKind[] }[] = [
  { id: "io", label: "Input & output", kinds: ["source", "excelSource", "dbQuery", "insert", "executeSql", "output"] },
  {
    id: "transform",
    label: "Transform",
    kinds: ["filter", "split", "select", "withColumn", "sort", "groupBy", "pivot", "unpivot", "limit"],
  },
  { id: "combine", label: "Combine", kinds: ["join", "union"] },
  { id: "logic", label: "Logic & control", kinds: ["and", "or", "xor", "not"] },
];

const PALETTE_KINDS: FlowNodeKind[] = PALETTE_CATEGORIES.flatMap((c) => c.kinds);

/** `SQL Server · name` / `Postgres · name` label for a source node's connection. */
function connectionLabel(
  id: string | undefined,
  byId: ReadonlyMap<string, DbConnectionInfo>,
): string {
  const conn = id ? byId.get(id) : undefined;
  return conn ? `${connectionKindLabel(conn.kind)} · ${conn.name}` : "DB · missing connection";
}

const nodeTypes = { flowNode: FlowNodeCard };

/** Representative Tabler icon per node kind, shown in the left palette. */
const KIND_ICONS: Record<FlowNodeKind, TablerIcon> = {
  source: IconFileUpload,
  excelSource: IconFileSpreadsheet,
  dbQuery: IconDatabase,
  insert: IconDatabaseImport,
  executeSql: IconSql,
  filter: IconFilter,
  select: IconColumns3,
  withColumn: IconColumnInsertRight,
  sort: IconArrowsSort,
  groupBy: IconSum,
  pivot: IconLayoutGrid,
  unpivot: IconArrowsExchange,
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

/** localStorage key for the bottom results panel height (px). */
const RESULTS_HEIGHT_STORAGE_KEY = "polar-sextant:results-panel-height";
const RESULTS_PANEL_DEFAULT_HEIGHT = 260;
const RESULTS_PANEL_MIN_HEIGHT = 140;
/** Sanity bound for a stored height from an older session/window size. */
const RESULTS_PANEL_MAX_HEIGHT = 1200;

/** localStorage key for the right inspector panel width (px). */
const INSPECTOR_WIDTH_STORAGE_KEY = "polar-sextant:inspector-width";
const INSPECTOR_DEFAULT_WIDTH = 300;
const INSPECTOR_MIN_WIDTH = 220;
const INSPECTOR_MAX_WIDTH = 640;

function readStoredPixelSize(key: string, min: number, max: number, fallback: number): number {
  try {
    const stored = Number(localStorage.getItem(key));
    if (Number.isFinite(stored) && stored >= min && stored <= max) {
      return Math.round(stored);
    }
  } catch {
    // localStorage unavailable — fall through to the default size.
  }
  return fallback;
}

function readStoredResultsHeight(): number {
  return readStoredPixelSize(
    RESULTS_HEIGHT_STORAGE_KEY,
    RESULTS_PANEL_MIN_HEIGHT,
    RESULTS_PANEL_MAX_HEIGHT,
    RESULTS_PANEL_DEFAULT_HEIGHT,
  );
}

function readStoredInspectorWidth(): number {
  return readStoredPixelSize(
    INSPECTOR_WIDTH_STORAGE_KEY,
    INSPECTOR_MIN_WIDTH,
    INSPECTOR_MAX_WIDTH,
    INSPECTOR_DEFAULT_WIDTH,
  );
}

/** localStorage key for the default preview row limit (0 = no limit). */
const DEFAULT_PREVIEW_ROWS_STORAGE_KEY = "polar-sextant:default-preview-rows";

function readStoredDefaultPreviewRows(): number {
  try {
    const raw = localStorage.getItem(DEFAULT_PREVIEW_ROWS_STORAGE_KEY);
    if (raw === null) return DEFAULT_PREVIEW_ROWS;
    if (raw.trim() === "") return 0;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) return DEFAULT_PREVIEW_ROWS;
    return Math.min(Math.floor(n), MAX_PREVIEW_ROWS);
  } catch {
    // localStorage unavailable — fall through to the default limit.
    return DEFAULT_PREVIEW_ROWS;
  }
}

/** Bottom-pane height (index 1) from splitter sizes, or null when collapsed. */
function resultsHeightFromSizes(sizes: SplitterPaneSize[]): number | null {
  const height = Number.parseFloat(String(sizes[1] ?? ""));
  return Number.isFinite(height) && height > 0 ? height : null;
}

interface RunErrorState {
  message: string;
  nodeId?: string;
}

/** An open flow buffer shown as a tab within the active project. */
interface FlowTab {
  key: string;
  savedId: string | null;
  name: string;
  nodes: GraphNode[];
  edges: Edge[];
  parameters: FlowParameter[];
  savedSnapshot: string | null;
  dirty: boolean;
  selectedId: string | null;
  lastRun: RunResponse | null;
  runError: RunErrorState | null;
  showResults: boolean;
  resultsTab: string;
}

function graphNodesFromFlow(
  flow: Flow,
  positions: Record<string, { x: number; y: number }> | undefined,
  uploads: FileInfo[],
  connections: DbConnectionInfo[],
): GraphNode[] {
  const uploadsById = new Map(uploads.map((u) => [u.fileId, u]));
  const connectionsById = new Map(connections.map((c) => [c.id, c]));
  const fallbackPosition = (index: number) => ({
    x: 60 + (index % 4) * 270,
    y: 60 + Math.floor(index / 4) * 170,
  });
  return flow.nodes.map((node, index) => ({
    id: node.id,
    type: "flowNode",
    position: positions?.[node.id] ?? fallbackPosition(index),
    data: {
      kind: node.type,
      flowData: node.data as Record<string, unknown>,
      ...(node.type === "source"
        ? { fileLabel: uploadsById.get(node.data.fileId)?.fileName ?? "missing upload" }
        : node.type === "dbQuery"
          ? { fileLabel: connectionLabel(node.data.connectionId, connectionsById) }
          : {}),
    },
  }));
}

function graphEdgesFromFlow(flow: Flow): Edge[] {
  return flow.edges.map((edge) => ({
    id: `e-${edge.source}-${edge.target}-${edge.targetHandle ?? "main"}`,
    source: edge.source,
    target: edge.target,
    ...(edge.sourceHandle ? { sourceHandle: edge.sourceHandle } : {}),
    ...(edge.targetHandle ? { targetHandle: edge.targetHandle } : {}),
  }));
}

function flowSnapshot(
  name: string,
  flow: Flow,
  positions: Record<string, { x: number; y: number }>,
): string {
  return JSON.stringify({
    name,
    // buildFlow omits an empty parameters list — mirror that here.
    flow: {
      ...flow,
      parameters: flow.parameters?.length ? flow.parameters : undefined,
    },
    positions,
  });
}

function makeFlowTab(input: {
  key?: string;
  savedId?: string | null;
  name: string;
  flow: Flow;
  positions?: Record<string, { x: number; y: number }>;
  uploads: FileInfo[];
  connections: DbConnectionInfo[];
}): FlowTab {
  const nodes = graphNodesFromFlow(input.flow, input.positions, input.uploads, input.connections);
  const edges = graphEdgesFromFlow(input.flow);
  const parameters = input.flow.parameters ?? [];
  const positions =
    input.positions ?? Object.fromEntries(nodes.map((node) => [node.id, node.position]));
  const savedId = input.savedId ?? null;
  const savedSnapshot = savedId ? flowSnapshot(input.name, input.flow, positions) : null;
  const dirty =
    savedId === null
      ? nodes.length > 0 ||
        edges.length > 0 ||
        parameters.length > 0 ||
        input.name.trim() !== "Untitled flow"
      : false;
  return {
    key: savedId ?? input.key ?? `new-${crypto.randomUUID()}`,
    savedId,
    name: input.name,
    nodes,
    edges,
    parameters,
    savedSnapshot,
    dirty,
    selectedId: null,
    lastRun: null,
    runError: null,
    showResults: false,
    resultsTab: "preview",
  };
}

function tabFromSavedFlow(
  record: SavedFlow,
  uploads: FileInfo[],
  connections: DbConnectionInfo[],
): FlowTab {
  return makeFlowTab({
    savedId: record.id,
    name: record.name,
    flow: record.flow,
    positions: record.positions,
    uploads,
    connections,
  });
}

function newEmptyFlowTab(
  uploads: FileInfo[],
  connections: DbConnectionInfo[],
): FlowTab {
  return makeFlowTab({
    name: "Untitled flow",
    flow: { version: 1, nodes: [], edges: [] },
    uploads,
    connections,
  });
}

export function App() {
  const [nodes, setNodes, onNodesChange] = useNodesState<GraphNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const [project, setProject] = useState<Project | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [creatingProject, setCreatingProject] = useState(false);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [projectPickerOpen, setProjectPickerOpen] = useState(true);
  const [flowPickerOpen, setFlowPickerOpen] = useState(false);
  const [renameProjectOpen, setRenameProjectOpen] = useState(false);
  const [renameProjectDraft, setRenameProjectDraft] = useState("Untitled project");
  const [renameProjectError, setRenameProjectError] = useState<string | null>(null);
  const activeProjectIdRef = useRef<string | null>(null);
  activeProjectIdRef.current = project?.id ?? null;

  const [tabs, setTabs] = useState<FlowTab[]>([]);
  const [activeTabKey, setActiveTabKey] = useState<string | null>(null);

  const [uploads, setUploads] = useState<FileInfo[]>([]);
  const [connections, setConnections] = useState<DbConnectionInfo[]>([]);
  /** Flow-global parameters (`$name` refs in filter/split conditions). */
  const [parameters, setParameters] = useState<FlowParameter[]>([]);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [apiOnline, setApiOnline] = useState<boolean | null>(null);

  const [lastRun, setLastRun] = useState<RunResponse | null>(null);
  const [runError, setRunError] = useState<RunErrorState | null>(null);
  const [running, setRunning] = useState(false);
  const [showResults, setShowResults] = useState(false);
  const [resultsTab, setResultsTab] = useState<string>("preview");
  const [exporting, setExporting] = useState(false);

  // Bottom results panel splitter: canvas pane is flexible, results pane is
  // a fixed pixel height. `showResults` mirrors the results pane's collapsed
  // state in both directions — the header button collapses/expands it (via
  // the imperative API below), and dragging it shut hides it.
  const splitterRef = useRef<UseSplitterReturnValue | null>(null);
  const [initialResultsHeight] = useState(readStoredResultsHeight);
  const resultsHeightRef = useRef(initialResultsHeight);
  const resultsHeightPersistTimerRef = useRef<number | null>(null);

  const persistResultsHeight = useCallback((height: number) => {
    try {
      localStorage.setItem(RESULTS_HEIGHT_STORAGE_KEY, String(Math.round(height)));
    } catch {
      // Panel still resizes for this session without persistence.
    }
  }, []);

  useLayoutEffect(() => {
    if (showResults) splitterRef.current?.expand(1);
    else splitterRef.current?.collapse(1);
  }, [showResults]);

  useEffect(() => {
    return () => {
      if (resultsHeightPersistTimerRef.current !== null) {
        window.clearTimeout(resultsHeightPersistTimerRef.current);
        persistResultsHeight(resultsHeightRef.current);
      }
    };
  }, [persistResultsHeight]);

  // Right inspector panel: AppShell's native aside resizing (drag the
  // handle on the aside's left edge; arrow keys ±10px, Shift ±50px,
  // double-click resets to the configured 300px). The width persists via
  // `initialSizes` + `onResizeEnd`; a reset clears the size override without
  // firing `onResizeEnd`, so the effect below drops the stored width then.
  const [initialInspectorWidth] = useState(readStoredInspectorWidth);
  const [leftPaneOpened, setLeftPaneOpened] = useState(true);
  const persistInspectorWidth = useCallback((width: number) => {
    try {
      localStorage.setItem(INSPECTOR_WIDTH_STORAGE_KEY, String(Math.round(width)));
    } catch {
      // Panel still resizes for this session without persistence.
    }
  }, []);
  const resize = useAppShellResize({
    aside: {
      min: INSPECTOR_MIN_WIDTH,
      max: INSPECTOR_MAX_WIDTH,
      label: "Resize inspector panel",
    },
    initialSizes: { aside: initialInspectorWidth },
    onResizeEnd: (sizes) => {
      if (sizes.aside !== undefined) persistInspectorWidth(sizes.aside);
    },
  });

  useEffect(() => {
    if (resize.aside.size === undefined) {
      try {
        localStorage.removeItem(INSPECTOR_WIDTH_STORAGE_KEY);
      } catch {
        // Nothing to clear when storage is unavailable.
      }
    }
  }, [resize.aside.size]);

  const [flowName, setFlowName] = useState("Untitled flow");
  const [savedId, setSavedId] = useState<string | null>(null);
  const [savedSnapshot, setSavedSnapshot] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Default preview rows setting (Settings dialog): 0 = no limit.
  const [defaultPreviewRows, setDefaultPreviewRows] = useState(readStoredDefaultPreviewRows);
  const handleDefaultPreviewRowsChange = (value: number) => {
    setDefaultPreviewRows(value);
    try {
      localStorage.setItem(DEFAULT_PREVIEW_ROWS_STORAGE_KEY, String(value));
    } catch {
      // Persistence is best-effort; the in-memory setting still applies.
    }
  };
  const [savedFlows, setSavedFlows] = useState<
    Array<{ id: string; name: string; updatedAt: string }>
  >([]);

  // Latest graph snapshot for callbacks that React Flow invokes internally.
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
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
      if (!online) return;
      try {
        if (!activeProjectIdRef.current) {
          const all = await fetchProjects();
          if (!cancelled) setProjects(all);
          return;
        }
        const pid = activeProjectIdRef.current;
        const [files, conns] = await Promise.all([
          fetchFiles(pid),
          fetchConnections(pid),
        ]);
        if (!cancelled && activeProjectIdRef.current === pid) {
          setUploads(files);
          setConnections(conns);
        }
      } catch (err) {
        if (!cancelled) console.error(err);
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
  const hasNodes = nodes.length > 0;
  const hasExcelUpload = uploads.some((u) => u.format === "xlsx");

  /** Output column names of a node (last run schema, else its source file), recursively. */
  const schemaOfNode = useCallback(
    (nodeId: string, seen = new Set<string>()): ColumnSchema[] => {
      if (seen.has(nodeId)) return [];
      seen.add(nodeId);
      const fromRun = lastRun?.nodeSchemas[nodeId];
      if (fromRun) return fromRun;
      const node = nodesRef.current.find((n) => n.id === nodeId);
      if (!node) return [];
      if (node.data.kind === "source" || node.data.kind === "excelSource") {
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

  /** Input columns with dtypes (drives dtype-aware filter operators). */
  const inputSchemaFor = useCallback(
    (nodeId: string): ColumnSchema[] => {
      const main = edgesRef.current.find(
        (e) => e.target === nodeId && (e.targetHandle ?? "main") === "main",
      );
      return schemaOfNode(main?.source ?? nodeId);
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
        ? uploads.at(-1)?.fileName
        : kind === "excelSource"
          ? [...uploads].reverse().find((u) => u.format === "xlsx")?.fileName
          : kind === "dbQuery"
          ? (connections[0]
              ? `${connectionKindLabel(connections[0].kind)} · ${connections[0].name}`
              : undefined)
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
    if (kind === "excelSource" && !hasExcelUpload) return;
    if ((kind === "dbQuery" || kind === "insert" || kind === "executeSql") && connections.length === 0) return;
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
    setNodes([]);
    setEdges([]);
    setParameters([]);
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
          n.data.kind === "source" || n.data.kind === "excelSource"
            ? fd.fileId
              ? uploadsById.get(fd.fileId)?.fileName
              : n.data.fileLabel
            : n.data.kind === "dbQuery"
              ? fd.connectionId
                ? connectionLabel(fd.connectionId, connectionsById)
                : n.data.fileLabel
              : n.data.fileLabel;
        return {
          ...n,
          data: {
            ...n.data,
            flowData,
            hasError: false,
            lastInserted: undefined,
            lastExecuted: undefined,
            lastRowsAffected: undefined,
            ...(fileLabel ? { fileLabel } : {}),
          },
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
    if (!file || !project) return;
    setUploading(true);
    setUploadError(null);
    try {
      const result = await uploadFile(project.id, file);
      setUploads((prev) => [...prev, result]);

      const alreadySource = nodes.some(
        (n) =>
          (n.data.kind === "source" || n.data.kind === "excelSource") &&
          String((n.data.flowData as { fileId?: string }).fileId) === result.fileId,
      );
      if (!alreadySource) {
        const isExcel = result.format === "xlsx";
        const nodeKind = isExcel ? "excelSource" : "source";
        const existing = new Set(nodes.map((n) => n.id));
        const id = makeNodeId(nodeKind, existing);
        const sourceCount = nodes.filter(
          (n) => n.data.kind === "source" || n.data.kind === "excelSource",
        ).length;
        const sourceNode: GraphNode = {
          id,
          type: "flowNode",
          position: { x: 40, y: 180 + sourceCount * 90 },
          data: {
            kind: nodeKind,
            flowData: isExcel
              ? defaultFlowData("excelSource", [...uploads, result], connections)
              : { fileId: result.fileId },
            fileLabel: result.fileName,
          },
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
      // Omitted when empty so legacy snapshots stay byte-identical.
      ...(parameters.length > 0 ? { parameters } : {}),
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

  const serializedFlow = useMemo<Flow>(() => buildFlow(), [nodes, edges, parameters]);

  /** Parameter names referenced by conditions or SQL templates (panel "in use"). */
  const usedParameterNames = useMemo(() => {
    const names = new Set<string>();
    for (const node of nodes) {
      if (node.data.kind === "filter" || node.data.kind === "split") {
        const conditions =
          (node.data.flowData as { conditions?: Array<{ value?: unknown }> }).conditions ?? [];
        for (const condition of conditions) {
          const name = filterValueParamName(condition.value);
          if (name !== undefined) names.add(name);
        }
      } else if (node.data.kind === "dbQuery" || node.data.kind === "executeSql") {
        const data = node.data.flowData as { query?: string; sql?: string };
        const text = node.data.kind === "dbQuery" ? (data.query ?? "") : (data.sql ?? "");
        for (const name of extractSqlParameterRefs(text)) names.add(name);
      }
    }
    return names;
  }, [nodes]);

  const positions = useMemo(
    () => Object.fromEntries(nodes.map((n) => [n.id, n.position])),
    [nodes],
  );
  const currentSnapshot = useMemo(
    () => JSON.stringify({ name: flowName, flow: serializedFlow, positions }),
    [flowName, serializedFlow, positions],
  );
  const isDirty =
    savedId === null
      ? nodes.length > 0 ||
        edges.length > 0 ||
        parameters.length > 0 ||
        flowName.trim() !== "Untitled flow"
      : savedSnapshot !== null && savedSnapshot !== currentSnapshot;

  // Keep the active tab's buffer in sync with the live editor state.
  useEffect(() => {
    if (!activeTabKey) return;
    setTabs((prev) =>
      prev.map((tab) =>
        tab.key === activeTabKey
          ? {
              ...tab,
              name: flowName,
              nodes,
              edges,
              parameters,
              savedId,
              savedSnapshot,
              dirty: isDirty,
              selectedId,
              lastRun,
              runError,
              showResults,
              resultsTab,
            }
          : tab,
      ),
    );
  }, [
    activeTabKey,
    flowName,
    nodes,
    edges,
    parameters,
    savedId,
    savedSnapshot,
    isDirty,
    selectedId,
    lastRun,
    runError,
    showResults,
    resultsTab,
  ]);

  const shortcutActionsRef = useRef({
    save: () => {},
    newFlow: () => {},
    openFlow: () => {},
    closeFlow: () => {},
    openProject: () => {},
    newProject: () => {},
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      if (!mod) return;
      const key = event.key.toLowerCase();
      if (key === "s") {
        event.preventDefault();
        shortcutActionsRef.current.save();
      } else if (key === "o" && event.shiftKey) {
        event.preventDefault();
        shortcutActionsRef.current.openProject();
      } else if (key === "o") {
        event.preventDefault();
        shortcutActionsRef.current.openFlow();
      } else if (key === "n" && event.shiftKey) {
        event.preventDefault();
        shortcutActionsRef.current.newProject();
      } else if (key === "n") {
        event.preventDefault();
        shortcutActionsRef.current.newFlow();
      } else if (key === "w") {
        event.preventDefault();
        shortcutActionsRef.current.closeFlow();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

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

  function tabWithActiveState(tab: FlowTab): FlowTab {
    return {
      ...tab,
      name: flowName,
      nodes,
      edges,
      parameters,
      savedId,
      savedSnapshot,
      dirty: isDirty,
      selectedId,
      lastRun,
      runError,
      showResults,
      resultsTab,
    };
  }

  function loadTabIntoActiveState(tab: FlowTab) {
    setNodes(tab.nodes);
    setEdges(tab.edges);
    setParameters(tab.parameters);
    setFlowName(tab.name);
    setSavedId(tab.savedId);
    setSavedSnapshot(tab.savedSnapshot);
    setSelectedId(tab.selectedId);
    setLastRun(tab.lastRun);
    setRunError(tab.runError);
    setShowResults(tab.showResults);
    setResultsTab(tab.resultsTab);
  }

  function resetWorkspaceState() {
    setTabs([]);
    setActiveTabKey(null);
    setUploads([]);
    setConnections([]);
    setSavedFlows([]);
    setNodes([]);
    setEdges([]);
    setParameters([]);
    setFlowName("Untitled flow");
    setSavedId(null);
    setSavedSnapshot(null);
    setSelectedId(null);
    setLastRun(null);
    setRunError(null);
    setShowResults(false);
    setResultsTab("preview");
  }

  async function refreshProjects() {
    setProjects(await fetchProjects());
  }

  async function openProject(target: Project): Promise<boolean> {
    try {
      const [files, conns, all, summaries] = await Promise.all([
        fetchFiles(target.id),
        fetchConnections(target.id),
        fetchProjects(),
        listSavedFlows(target.id),
      ]);
      let initial: FlowTab;
      if (summaries.length > 0) {
        try {
          const record = await fetchSavedFlow(target.id, summaries[0].id);
          initial = tabFromSavedFlow(record, files, conns);
        } catch {
          initial = newEmptyFlowTab(files, conns);
        }
      } else {
        initial = newEmptyFlowTab(files, conns);
      }

      activeProjectIdRef.current = target.id;
      setProject(target);
      setProjects(all);
      setUploads(files);
      setConnections(conns);
      setSavedFlows(summaries);
      setTabs([initial]);
      setActiveTabKey(initial.key);
      loadTabIntoActiveState(initial);
      setProjectError(null);
      setProjectPickerOpen(false);
      return true;
    } catch (err) {
      setProjectError(err instanceof Error ? err.message : "Could not open project");
      return false;
    }
  }

  async function openProjectById(id: string): Promise<boolean> {
    setProjectError(null);
    try {
      const target = await fetchProject(id);
      return await openProject(target);
    } catch (err) {
      setProjectError(err instanceof Error ? err.message : "Could not open project");
      return false;
    }
  }

  function dirtyTabCount(): number {
    return tabs.filter((tab) => (tab.key === activeTabKey ? isDirty : tab.dirty)).length;
  }

  async function openProjectFromPicker(id: string) {
    const dirtyCount = dirtyTabCount();
    if (
      project &&
      dirtyCount > 0 &&
      !window.confirm(
        `Discard unsaved changes in ${dirtyCount} flow${dirtyCount === 1 ? "" : "s"} and open another project?`,
      )
    ) {
      return;
    }
    await openProjectById(id);
  }

  async function createNewProject() {
    if (project) {
      const dirtyCount = dirtyTabCount();
      if (
        dirtyCount > 0 &&
        !window.confirm(
          `Discard unsaved changes in ${dirtyCount} flow${dirtyCount === 1 ? "" : "s"} and create a new project?`,
        )
      ) {
        return;
      }
    }
    setCreatingProject(true);
    setProjectError(null);
    try {
      const created = await createProjectRequest({});
      if (await openProject(created)) setProjectPickerOpen(false);
    } catch (err) {
      setProjectError(err instanceof Error ? err.message : "Could not create project");
    } finally {
      setCreatingProject(false);
    }
  }

  async function closeProject() {
    if (!project) return;
    const dirtyCount = dirtyTabCount();
    if (
      dirtyCount > 0 &&
      !window.confirm(
        `Discard unsaved changes in ${dirtyCount} flow${dirtyCount === 1 ? "" : "s"} and close this project?`,
      )
    ) {
      return;
    }
    activeProjectIdRef.current = null;
    setProject(null);
    setProjectError(null);
    resetWorkspaceState();
    setProjectPickerOpen(true);
    await refreshProjects();
  }

  async function removeProject(id: string) {
    const target = projects.find((p) => p.id === id);
    if (
      !window.confirm(
        `Delete project "${target?.name ?? "Untitled project"}"? Its uploaded files, connections, and saved flows will be removed.`,
      )
    ) {
      return;
    }
    setProjectError(null);
    try {
      await deleteProjectRequest(id);
      if (id === project?.id) {
        activeProjectIdRef.current = null;
        setProject(null);
        resetWorkspaceState();
        setProjectPickerOpen(true);
      }
      await refreshProjects();
    } catch (err) {
      setProjectError(err instanceof Error ? err.message : "Could not delete project");
    }
  }

  function openRenameProject() {
    if (!project) return;
    setRenameProjectDraft(project.name);
    setRenameProjectError(null);
    setRenameProjectOpen(true);
  }

  async function submitRenameProject() {
    if (!project) return;
    const trimmed = renameProjectDraft.trim();
    if (!trimmed) {
      setRenameProjectError("Enter a project name.");
      return;
    }
    if (trimmed === project.name) {
      setRenameProjectOpen(false);
      return;
    }
    try {
      const updated = await updateProjectRequest(project.id, { name: trimmed });
      setProject(updated);
      setProjects((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
      setRenameProjectOpen(false);
    } catch (err) {
      setRenameProjectError(err instanceof Error ? err.message : "Could not rename project");
    }
  }

  async function refreshSavedFlows() {
    if (!project) return;
    setSavedFlows(await listSavedFlows(project.id));
  }

  async function saveCurrentFlow(): Promise<boolean> {
    if (!project) return false;
    setSaving(true);
    const previousKey = activeTabKey;
    const payload = {
      name: flowName.trim() || "Untitled flow",
      flow: serializedFlow,
      positions,
    };
    try {
      const saved = await saveFlowRequest(project.id, payload, savedId ?? undefined);
      const snapshot = flowSnapshot(saved.name, payload.flow, payload.positions);
      setSavedId(saved.id);
      setFlowName(saved.name);
      setSavedSnapshot(snapshot);
      if (previousKey !== null && previousKey !== saved.id) {
        setTabs((prev) =>
          prev.map((tab) =>
            tab.key === previousKey
              ? {
                  ...tab,
                  key: saved.id,
                  savedId: saved.id,
                  name: saved.name,
                  savedSnapshot: snapshot,
                  dirty: false,
                }
              : tab,
          ),
        );
        setActiveTabKey(saved.id);
      } else if (previousKey !== null) {
        setTabs((prev) =>
          prev.map((tab) =>
            tab.key === saved.id
              ? {
                  ...tab,
                  savedId: saved.id,
                  name: saved.name,
                  savedSnapshot: snapshot,
                  dirty: false,
                }
              : tab,
          ),
        );
      }
      await refreshSavedFlows();
      return true;
    } catch (err) {
      surfaceRunError(err);
      return false;
    } finally {
      setSaving(false);
    }
  }

  function switchFlowTab(key: string) {
    if (key === activeTabKey || !activeTabKey) return;
    const target = tabs.find((tab) => tab.key === key);
    if (!target) return;
    setTabs((prev) =>
      prev.map((tab) => (tab.key === activeTabKey ? tabWithActiveState(tab) : tab)),
    );
    loadTabIntoActiveState(target);
    setActiveTabKey(key);
  }

  function createAndActivateNewFlow() {
    const fresh = newEmptyFlowTab(uploads, connections);
    setTabs((prev) => [
      ...prev.map((tab) => (tab.key === activeTabKey ? tabWithActiveState(tab) : tab)),
      fresh,
    ]);
    setActiveTabKey(fresh.key);
    loadTabIntoActiveState(fresh);
  }

  async function openSavedFlowTab(id: string) {
    if (!project) return;
    const existing = tabs.find((tab) => tab.key === id || tab.savedId === id);
    if (existing) {
      switchFlowTab(existing.key);
      return;
    }
    try {
      const record = await fetchSavedFlow(project.id, id);
      const tab = tabFromSavedFlow(record, uploads, connections);
      setTabs((prev) => [
        ...prev.map((item) =>
          item.key === activeTabKey ? tabWithActiveState(item) : item,
        ),
        tab,
      ]);
      setActiveTabKey(tab.key);
      loadTabIntoActiveState(tab);
    } catch (err) {
      surfaceRunError(err);
    }
  }

  function closeFlowTab(key: string) {
    const tab = tabs.find((item) => item.key === key);
    if (!tab) return;
    const active = key === activeTabKey;
    const dirty = active ? isDirty : tab.dirty;
    const name = active ? flowName : tab.name;
    if (
      dirty &&
      !window.confirm(`Discard unsaved changes to "${name || "Untitled flow"}"?`)
    ) {
      return;
    }
    const index = tabs.findIndex((item) => item.key === key);
    const remaining = tabs
      .filter((item) => item.key !== key)
      .map((item) => (item.key === activeTabKey ? tabWithActiveState(item) : item));
    if (!active) {
      setTabs(remaining);
      return;
    }
    if (remaining.length === 0) {
      const fresh = newEmptyFlowTab(uploads, connections);
      setTabs([fresh]);
      setActiveTabKey(fresh.key);
      loadTabIntoActiveState(fresh);
      return;
    }
    const next = remaining[Math.min(index, remaining.length - 1)];
    setTabs(remaining);
    setActiveTabKey(next.key);
    loadTabIntoActiveState(next);
  }

  async function deleteFlowById(id: string) {
    if (!project) return;
    const summary = savedFlows.find((flow) => flow.id === id);
    const openTab = tabs.find((tab) => tab.key === id || tab.savedId === id);
    const dirty = openTab ? (openTab.key === activeTabKey ? isDirty : openTab.dirty) : false;
    const name = summary?.name ?? openTab?.name ?? "Untitled flow";
    if (
      !window.confirm(
        `Delete saved flow "${name}"?${dirty ? " Unsaved changes will also be lost." : ""}`,
      )
    ) {
      return;
    }
    try {
      await deleteSavedFlow(project.id, id);
      await refreshSavedFlows();
      if (!openTab) return;
      if (openTab.key !== activeTabKey) {
        setTabs((prev) => prev.filter((tab) => tab.key !== openTab.key));
        return;
      }
      const index = tabs.findIndex((tab) => tab.key === activeTabKey);
      const remaining = tabs.filter((tab) => tab.key !== activeTabKey);
      if (remaining.length === 0) {
        const fresh = newEmptyFlowTab(uploads, connections);
        setTabs([fresh]);
        setActiveTabKey(fresh.key);
        loadTabIntoActiveState(fresh);
      } else {
        const next = remaining[Math.min(index, remaining.length - 1)];
        setTabs(remaining);
        setActiveTabKey(next.key);
        loadTabIntoActiveState(next);
      }
    } catch (err) {
      surfaceRunError(err);
    }
  }

  async function openFlowFromPicker(id: string) {
    await openSavedFlowTab(id);
    setFlowPickerOpen(false);
  }

  function newFlowFromPicker() {
    createAndActivateNewFlow();
    setFlowPickerOpen(false);
  }

  function addImportedFlowTab(
    name: string,
    flow: Flow,
    filePositions?: Record<string, { x: number; y: number }>,
  ) {
    const tab = makeFlowTab({
      name,
      flow,
      positions: filePositions,
      uploads,
      connections,
    });
    setTabs((prev) => [
      ...prev.map((item) => (item.key === activeTabKey ? tabWithActiveState(item) : item)),
      tab,
    ]);
    setActiveTabKey(tab.key);
    loadTabIntoActiveState(tab);
  }

  function exportFlowFile() {
    const name = flowName.trim() || "Untitled flow";
    const sources = nodes
      .filter((n) => n.data.kind === "source" || n.data.kind === "excelSource")
      .map((n) => {
        const fileId = String((n.data.flowData as { fileId?: string }).fileId ?? "");
        const fileName = uploadsById.get(fileId)?.fileName;
        return fileId && fileName ? { fileId, fileName } : null;
      })
      .filter((s): s is { fileId: string; fileName: string } => s !== null);
    const connectionRefs = nodes
      .filter(
        (n) =>
          n.data.kind === "dbQuery" || n.data.kind === "insert" || n.data.kind === "executeSql",
      )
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
          if (n.type !== "source" && n.type !== "excelSource") return n;
          const currentFileId = n.data.fileId;
          const meta = sourcesMeta!.find((s) => s.fileId === currentFileId);
          const mapped = meta ? byFileName.get(meta.fileName) : undefined;
          if (!mapped || mapped === currentFileId) return n;
          return n.type === "source"
            ? { ...n, data: { fileId: mapped } }
            : { ...n, data: { ...n.data, fileId: mapped } };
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
          if (n.type !== "dbQuery" && n.type !== "insert" && n.type !== "executeSql") return n;
          const currentConnectionId = n.data.connectionId;
          const meta = connectionsMeta!.find((m) => m.connectionId === currentConnectionId);
          const mapped = meta ? byConnectionName.get(meta.name) : undefined;
          if (!mapped || mapped === currentConnectionId) return n;
          return n.type === "dbQuery"
            ? { ...n, data: { connectionId: mapped, query: n.data.query } }
            : n.type === "insert"
              ? {
                  ...n,
                  data: {
                    connectionId: mapped,
                    table: n.data.table,
                    ...(n.data.columns ? { columns: n.data.columns } : {}),
                  },
                }
              : { ...n, data: { connectionId: mapped, sql: n.data.sql } };
        }),
      };
    }

    addImportedFlowTab(name, flow, filePositions);
  }

  async function downloadResult(format: ExportFormat) {
    if (!project) return;
    setExporting(true);
    try {
      const { blob, filename } = await exportFlowRequest(project.id, serializedFlow, format);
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
    if (!project) return;
    setRunning(true);
    setShowResults(true);
    setResultsTab("preview");
    try {
      const result = await runFlowRequest(project.id, serializedFlow, nodeId, defaultPreviewRows);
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
              lastInserted: result.inserts?.[n.id]?.rows,
              lastExecuted:
                result.executes && n.id in result.executes ? true : undefined,
              lastRowsAffected: result.executes?.[n.id]?.rowsAffected,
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
            lastInserted: undefined,
            lastExecuted: undefined,
            lastRowsAffected: undefined,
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

  shortcutActionsRef.current = {
    save: () => {
      if (project) void saveCurrentFlow();
    },
    newFlow: () => {
      if (project) createAndActivateNewFlow();
    },
    openFlow: () => {
      if (project) setFlowPickerOpen(true);
    },
    closeFlow: () => {
      if (project && activeTabKey) closeFlowTab(activeTabKey);
    },
    openProject: () => setProjectPickerOpen(true),
    newProject: () => void createNewProject(),
  };

  if (!project) {
    return (
      <>
        <div style={{ minHeight: "100dvh" }} />
        <ProjectPickerDialog
          opened
          onClose={() => undefined}
          projects={projects}
          apiOnline={apiOnline}
          error={projectError}
          creating={creatingProject}
          closable={false}
          onCreate={() => void createNewProject()}
          onOpen={(id) => void openProjectFromPicker(id)}
          onDelete={(id) => void removeProject(id)}
        />
      </>
    );
  }

  return (
    <AppShell
      header={{ height: 44 }}
      navbar={{
        width: 232,
        breakpoint: "sm",
        collapsed: { desktop: !leftPaneOpened, mobile: !leftPaneOpened },
      }}
      aside={{ width: 300, breakpoint: "sm" }}
      padding={0}
      resize={resize}
    >
      <AppShell.Header>
        <Group h="100%" px="md" gap="xs" wrap="nowrap">
          <ActionIcon
            variant="subtle"
            color="gray"
            size="sm"
            aria-label={leftPaneOpened ? "Hide left pane" : "Show left pane"}
            title={leftPaneOpened ? "Hide left pane" : "Show left pane"}
            onClick={() => setLeftPaneOpened((v) => !v)}
          >
            {leftPaneOpened ? (
              <IconLayoutSidebarLeftCollapse size={16} stroke={1.75} />
            ) : (
              <IconLayoutSidebarLeftExpand size={16} stroke={1.75} />
            )}
          </ActionIcon>
          <Text size="lg" fw={700} mr="xs">
            Polar Sextant
          </Text>
          <Menu position="bottom-start" withinPortal>
            <Menu.Target>
              <Button variant="subtle" size="xs">
                Project
              </Button>
            </Menu.Target>
            <Menu.Dropdown>
              <Menu.Item
                leftSection={<IconFolderOpen size={14} stroke={1.75} />}
                onClick={() => void createNewProject()}
              >
                New Project
              </Menu.Item>
              <Menu.Item
                leftSection={<IconFolderOpen size={14} stroke={1.75} />}
                onClick={() => setProjectPickerOpen(true)}
              >
                Open Project…
              </Menu.Item>
              <Menu.Item
                leftSection={<IconPencil size={14} stroke={1.75} />}
                onClick={openRenameProject}
              >
                Rename Project…
              </Menu.Item>
              <Menu.Item onClick={() => void closeProject()}>Close Project</Menu.Item>
              <Menu.Divider />
              <Menu.Item
                color="red"
                onClick={() => void removeProject(project.id)}
              >
                Delete Project…
              </Menu.Item>
            </Menu.Dropdown>
          </Menu>
          <Menu position="bottom-start" withinPortal>
            <Menu.Target>
              <Button variant="subtle" size="xs">
                Flow
              </Button>
            </Menu.Target>
            <Menu.Dropdown>
              <Menu.Item
                leftSection={<IconFileUpload size={14} stroke={1.75} />}
                onClick={createAndActivateNewFlow}
              >
                New Flow
              </Menu.Item>
              <Menu.Item
                leftSection={<IconFolderOpen size={14} stroke={1.75} />}
                rightSection={<Text size="xs" c="dimmed">Ctrl+O</Text>}
                onClick={() => setFlowPickerOpen(true)}
              >
                Open Flow…
              </Menu.Item>
              <Menu.Item
                leftSection={<IconDeviceFloppy size={14} stroke={1.75} />}
                rightSection={<Text size="xs" c="dimmed">Ctrl+S</Text>}
                onClick={() => void saveCurrentFlow()}
              >
                Save Flow
              </Menu.Item>
              <Menu.Item
                onClick={() => {
                  if (activeTabKey) closeFlowTab(activeTabKey);
                }}
              >
                Close Flow
              </Menu.Item>
              <Menu.Divider />
              <Menu.Item
                leftSection={<IconPlayerPlayFilled size={14} />}
                onClick={() => void execute()}
              >
                Run Flow
              </Menu.Item>
              <Menu.Item
                disabled={!selectedNode}
                onClick={() => {
                  if (selectedNode) void execute(selectedNode.id);
                }}
              >
                Preview Selected Node
              </Menu.Item>
              <Menu.Item
                color="red"
                disabled={savedId === null}
                onClick={() => {
                  if (savedId) void deleteFlowById(savedId);
                }}
              >
                Delete Flow…
              </Menu.Item>
              <Menu.Divider />
              <Menu.Item
                leftSection={<IconFileImport size={14} stroke={1.75} />}
                onClick={() => importRef.current?.click()}
              >
                Import Flow…
              </Menu.Item>
              <Menu.Item
                leftSection={<IconFileExport size={14} stroke={1.75} />}
                onClick={exportFlowFile}
              >
                Export Flow…
              </Menu.Item>
              <Menu.Item
                leftSection={<IconCode size={14} stroke={1.75} />}
                onClick={() => {
                  setShowResults(true);
                  setResultsTab("code");
                }}
              >
                Export Code…
              </Menu.Item>
              <Menu.Divider />
              <Menu.Item
                leftSection={<IconSettings size={14} stroke={1.75} />}
                onClick={() => setSettingsOpen(true)}
              >
                Settings…
              </Menu.Item>
            </Menu.Dropdown>
          </Menu>
          <Divider orientation="vertical" style={{ height: 20 }} />
          <Text size="sm" c="dimmed" truncate style={{ maxWidth: 160 }}>
            {project.name}
          </Text>
          <Text size="sm" c="dimmed">
            /
          </Text>
          <TextInput
            aria-label="Flow name"
            placeholder="Flow name"
            value={flowName}
            onChange={(e) => setFlowName(e.currentTarget.value)}
            w={160}
            size="xs"
            leftSection={<IconPencil size={14} stroke={1.75} />}
          />
          {(savedId !== null || isDirty) && (
            <Badge color={isDirty ? "yellow" : "green"} variant="light">
              {isDirty ? "Unsaved changes" : "Saved"}
            </Badge>
          )}
          <Group ml="auto" gap="xs" wrap="nowrap">
            <Button
              leftSection={<IconPlayerPlayFilled size={16} />}
              onClick={() => void execute()}
              loading={running}
              disabled={!hasNodes}
            >
              Run flow
            </Button>
            <Button
              variant="default"
              leftSection={<IconDeviceFloppy size={16} stroke={1.75} />}
              loading={saving}
              onClick={() => void saveCurrentFlow()}
            >
              Save flow
            </Button>
            <Button
              variant={showResults ? "filled" : "default"}
              color={showResults ? "blue" : undefined}
              leftSection={<IconLayoutBottombar size={16} stroke={1.75} />}
              onClick={() => setShowResults((v) => !v)}
            >
              {showResults ? "Hide preview" : "Show preview"}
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
                if (!project) return;
                await deleteFileRequest(project.id, fileId);
                setUploads((prev) => prev.filter((u) => u.fileId !== fileId));
              }}
              onCreateConnection={async (input) => {
                if (!project) throw new Error("No project loaded.");
                const created = await createConnectionRequest(project.id, input);
                setConnections((prev) => [...prev, created]);
              }}
              onUpdateConnection={async (id, input) => {
                if (!project) throw new Error("No project loaded.");
                const updated = await updateConnectionRequest(project.id, id, input);
                setConnections((prev) => prev.map((c) => (c.id === id ? updated : c)));
              }}
              onDeleteConnection={async (id) => {
                if (!project) return;
                await deleteConnectionRequest(project.id, id);
                setConnections((prev) => prev.filter((c) => c.id !== id));
              }}
              onTestDraft={(input) => {
                if (!project) return Promise.reject(new Error("No project loaded."));
                return testConnectionRequest(project.id, input);
              }}
              onTestStored={(id) => {
                if (!project) return Promise.reject(new Error("No project loaded."));
                return testStoredConnectionRequest(project.id, id);
              }}
            />

            <Divider />
            <ParametersPanel
              parameters={parameters}
              usedNames={usedParameterNames}
              onChange={setParameters}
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
                          (kind === "excelSource" && !hasExcelUpload) ||
                          ((kind === "dbQuery" || kind === "insert" || kind === "executeSql") && connections.length === 0);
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
        <ScrollArea h="100%" offsetScrollbars>
          {selectedNode ? (
            <NodeInspector
              key={selectedNode.id}
              projectId={project?.id ?? ""}
              node={selectedNode}
              uploads={uploads}
              connections={connections}
              parameters={parameters}
              columnNames={inputColumnsFor(selectedNode.id)}
              inputSchema={inputSchemaFor(selectedNode.id)}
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
        <Group
          gap="xs"
          wrap="nowrap"
          px="sm"
          py={4}
          style={{
            borderBottom: "1px solid var(--mantine-color-default-border)",
            flexShrink: 0,
          }}
        >
          <Tabs
            value={activeTabKey ?? undefined}
            onChange={(key) => {
              if (key) switchFlowTab(key);
            }}
            variant="pills"
            style={{ flex: 1, minWidth: 0 }}
          >
            <Scroller>
              <Tabs.List style={{ flexWrap: "nowrap" }}>
                {tabs.map((tab) => {
                  const active = tab.key === activeTabKey;
                  const name = active ? flowName : tab.name;
                  const dirty = active ? isDirty : tab.dirty;
                  return (
                    <Tabs.Tab
                      key={tab.key}
                      value={tab.key}
                      rightSection={
                        <Group gap={4} wrap="nowrap" component="span">
                          {dirty && (
                            <span
                              aria-label="Unsaved changes"
                              style={{
                                width: 6,
                                height: 6,
                                borderRadius: "50%",
                                background: "var(--mantine-color-yellow-6)",
                                display: "inline-block",
                              }}
                            />
                          )}
                          <span
                            role="button"
                            tabIndex={-1}
                            aria-label={`Close ${name || "Untitled flow"}`}
                            title="Close flow"
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              justifyContent: "center",
                              width: 14,
                              height: 14,
                              borderRadius: 3,
                              cursor: "pointer",
                              lineHeight: 1,
                              opacity: 0.6,
                            }}
                            onMouseEnter={(e) => {
                              e.currentTarget.style.opacity = "1";
                              e.currentTarget.style.background =
                                "var(--mantine-color-default-hover)";
                            }}
                            onMouseLeave={(e) => {
                              e.currentTarget.style.opacity = "0.6";
                              e.currentTarget.style.background = "transparent";
                            }}
                            onClick={(event) => {
                              event.stopPropagation();
                              closeFlowTab(tab.key);
                            }}
                          >
                            <IconX size={11} stroke={2} />
                          </span>
                        </Group>
                      }
                    >
                      {name || "Untitled flow"}
                    </Tabs.Tab>
                  );
                })}
              </Tabs.List>
            </Scroller>
          </Tabs>
          <Button size="xs" variant="default" onClick={createAndActivateNewFlow}>
            New flow
          </Button>
        </Group>

        <Splitter
          orientation="vertical"
          splitterRef={splitterRef}
          style={{ flex: 1, minHeight: 0 }}
          step="10px"
          shiftStep="50px"
          handleColor="gray.3"
          onSizeChange={(sizes) => {
            const height = resultsHeightFromSizes(sizes);
            if (height === null) return;
            resultsHeightRef.current = height;
            if (resultsHeightPersistTimerRef.current !== null) {
              window.clearTimeout(resultsHeightPersistTimerRef.current);
            }
            resultsHeightPersistTimerRef.current = window.setTimeout(() => {
              resultsHeightPersistTimerRef.current = null;
              persistResultsHeight(resultsHeightRef.current);
            }, 250);
          }}
          onResizeEnd={(_handleIndex, sizes) => {
            const height = resultsHeightFromSizes(sizes);
            if (height !== null) resultsHeightRef.current = height;
            if (resultsHeightPersistTimerRef.current !== null) {
              window.clearTimeout(resultsHeightPersistTimerRef.current);
              resultsHeightPersistTimerRef.current = null;
            }
            persistResultsHeight(resultsHeightRef.current);
          }}
          onCollapseChange={(panelIndex, collapsed) => {
            if (panelIndex === 1) setShowResults(!collapsed);
          }}
          getHandleProps={() => ({
            "aria-label": "Resize results panel",
            withHandle: showResults,
            disabled: !showResults,
          })}
        >
          <Splitter.Pane
            defaultSize={100}
            min={10}
            style={{ display: "flex", flexDirection: "column", minHeight: 0, overflow: "hidden" }}
          >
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
                    Drag a node from the palette to get started — upload a
                    file to create a wired source node.
                  </Text>
                </div>
              )}
            </div>
          </Splitter.Pane>

          <Splitter.Pane
            defaultSize={`${initialResultsHeight}px`}
            min={`${RESULTS_PANEL_MIN_HEIGHT}px`}
            collapseThreshold="60px"
            collapsible
            style={{ display: "flex", flexDirection: "column", minHeight: 0, overflow: "hidden" }}
          >
            <Tabs
              value={resultsTab}
              onChange={(v) => setResultsTab(v ?? "preview")}
              style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}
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
                  {lastRun ? (
                    <div
                      style={{
                        flex: 1,
                        minHeight: 0,
                        overflow: "hidden",
                        padding: "var(--mantine-spacing-sm)",
                      }}
                    >
                      <ResultPreview
                        payload={lastRun.preview}
                        exporting={exporting}
                        onExport={(format) => void downloadResult(format)}
                      />
                    </div>
                  ) : (
                    <Text p="md" c="dimmed">
                      Run the flow (or preview a node) to see its result here.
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
          </Splitter.Pane>
        </Splitter>
      </AppShell.Main>

      <SettingsModal
        opened={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        defaultPreviewRows={defaultPreviewRows}
        onDefaultPreviewRowsChange={handleDefaultPreviewRowsChange}
      />

      <ProjectPickerDialog
        opened={projectPickerOpen}
        onClose={() => setProjectPickerOpen(false)}
        projects={projects}
        apiOnline={apiOnline}
        error={projectError}
        creating={creatingProject}
        closable
        onCreate={() => void createNewProject()}
        onOpen={(id) => void openProjectFromPicker(id)}
        onDelete={(id) => void removeProject(id)}
      />

      <FlowPickerDialog
        opened={flowPickerOpen}
        onClose={() => setFlowPickerOpen(false)}
        flows={savedFlows}
        onNew={newFlowFromPicker}
        onOpen={(id) => void openFlowFromPicker(id)}
        onDelete={(id) => void deleteFlowById(id)}
      />

      <Modal
        opened={renameProjectOpen}
        onClose={() => setRenameProjectOpen(false)}
        title="Rename project"
        centered
      >
        <Stack gap="sm">
          <TextInput
            label="Project name"
            placeholder="Untitled project"
            value={renameProjectDraft}
            onChange={(e) => setRenameProjectDraft(e.currentTarget.value)}
            error={renameProjectError}
            onKeyDown={(e) => {
              if (e.key === "Enter") void submitRenameProject();
            }}
          />
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setRenameProjectOpen(false)}>
              Cancel
            </Button>
            <Button onClick={() => void submitRenameProject()}>Rename</Button>
          </Group>
        </Stack>
      </Modal>
    </AppShell>
  );
}
