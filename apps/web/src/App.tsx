import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
  Splitter,
  Stack,
  Tabs,
  Text,
  TextInput,
  Title,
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
  ensureDraftProject,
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
import { ParametersPanel } from "./ParametersPanel";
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

/** localStorage key for remembering the last opened project. */
const ACTIVE_PROJECT_STORAGE_KEY = "polar-sextant:active-project";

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

function readStoredActiveProjectId(): string | null {
  try {
    return localStorage.getItem(ACTIVE_PROJECT_STORAGE_KEY);
  } catch {
    return null;
  }
}

function storeActiveProjectId(id: string): void {
  try {
    localStorage.setItem(ACTIVE_PROJECT_STORAGE_KEY, id);
  } catch {
    // Persistence is best-effort; the in-memory project still works.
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

export function App() {
  const [nodes, setNodes, onNodesChange] = useNodesState<GraphNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const [project, setProject] = useState<Project | null>(null);
  const [projectNameDraft, setProjectNameDraft] = useState("Untitled project");
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectModalOpen, setProjectModalOpen] = useState(false);
  const [projectSaving, setProjectSaving] = useState(false);
  const [projectError, setProjectError] = useState<string | null>(null);
  const activeProjectIdRef = useRef<string | null>(null);
  activeProjectIdRef.current = project?.id ?? null;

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
  const [libraryOpen, setLibraryOpen] = useState(false);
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
      if (!online) return;
      try {
        if (!activeProjectIdRef.current) {
          const storedId = readStoredActiveProjectId();
          let restored: Project | null = null;
          if (storedId) {
            restored = await fetchProject(storedId).catch(() => null);
          }
          const target = restored ?? (await ensureDraftProject());
          if (cancelled) return;
          await openProject(target);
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

  function hasUnsavedWork(): boolean {
    return nodes.length > 0 && (savedId === null || isDirty);
  }

  async function refreshProjects() {
    setProjects(await fetchProjects());
  }

  async function openProject(target: Project, opts?: { force?: boolean }): Promise<boolean> {
    if (
      !opts?.force &&
      project &&
      target.id !== project.id &&
      hasUnsavedWork() &&
      !window.confirm("Discard the current flow's unsaved changes and switch projects?")
    ) {
      return false;
    }
    let files: FileInfo[];
    let conns: DbConnectionInfo[];
    let all: Project[];
    try {
      [files, conns, all] = await Promise.all([
        fetchFiles(target.id),
        fetchConnections(target.id),
        fetchProjects(),
      ]);
    } catch (err) {
      setProjectError(err instanceof Error ? err.message : "Could not open project");
      return false;
    }
    activeProjectIdRef.current = target.id;
    setProject(target);
    setProjectNameDraft(target.name);
    setProjects(all);
    setUploads(files);
    setConnections(conns);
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
    setLibraryOpen(false);
    setProjectModalOpen(false);
    setProjectError(null);
    storeActiveProjectId(target.id);
    return true;
  }

  async function openProjectById(id: string) {
    if (id === project?.id) {
      setProjectModalOpen(false);
      return;
    }
    setProjectError(null);
    try {
      const target = await fetchProject(id);
      await openProject(target);
    } catch (err) {
      setProjectError(err instanceof Error ? err.message : "Could not open project");
    }
  }

  async function createNewProject() {
    setProjectError(null);
    if (
      hasUnsavedWork() &&
      !window.confirm("Discard the current flow's unsaved changes and start a new project?")
    ) {
      return;
    }
    try {
      const created = await createProjectRequest({});
      await openProject(created, { force: true });
    } catch (err) {
      setProjectError(err instanceof Error ? err.message : "Could not create project");
    }
  }

  async function removeProject(id: string) {
    const target = projects.find((p) => p.id === id);
    if (
      !window.confirm(
        `Delete ${target?.saved ? `project "${target.name}"` : "this draft project"}? Its uploaded files, connections, and saved flows will be removed.`,
      )
    ) {
      return;
    }
    setProjectError(null);
    try {
      await deleteProjectRequest(id);
      if (id === project?.id) {
        const next = await ensureDraftProject();
        await openProject(next, { force: true });
      } else {
        await refreshProjects();
      }
    } catch (err) {
      setProjectError(err instanceof Error ? err.message : "Could not delete project");
    }
  }

  async function saveCurrentFlow(): Promise<boolean> {
    if (!project) return false;
    setSaving(true);
    const payload = {
      name: flowName.trim() || "Untitled flow",
      flow: serializedFlow,
      positions,
    };
    try {
      const saved = await saveFlowRequest(project.id, payload, savedId ?? undefined);
      setSavedId(saved.id);
      setFlowName(saved.name);
      setSavedSnapshot(
        JSON.stringify({ name: saved.name, flow: payload.flow, positions: payload.positions }),
      );
      return true;
    } catch (err) {
      surfaceRunError(err);
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function saveCurrentProject() {
    if (!project) return;
    const name = projectNameDraft.trim();
    if (!name) {
      setProjectError("Enter a project name before saving.");
      return;
    }
    setProjectSaving(true);
    setProjectError(null);
    try {
      const flowSaved = await saveCurrentFlow();
      if (!flowSaved) return;
      const updated = await updateProjectRequest(project.id, { name });
      setProject(updated);
      setProjectNameDraft(updated.name);
      await refreshProjects();
      setProjectModalOpen(false);
    } catch (err) {
      setProjectError(err instanceof Error ? err.message : "Could not save project");
    } finally {
      setProjectSaving(false);
    }
  }

  async function refreshLibrary() {
    if (!project) return;
    setSavedFlows(await listSavedFlows(project.id));
  }

  useEffect(() => {
    if (libraryOpen) void refreshLibrary();
  }, [libraryOpen, project?.id]);

  useEffect(() => {
    if (projectModalOpen) void refreshProjects();
  }, [projectModalOpen]);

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
          ? { fileLabel: uploadsById.get(n.data.fileId)?.fileName ?? "missing upload" }
          : n.type === "dbQuery"
            ? { fileLabel: connectionLabel(n.data.connectionId, connectionsById) }
            : {}),
      },
    }));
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
    setParameters(input.flow.parameters ?? []);
    setFlowName(input.name);
    setSavedSnapshot(
      JSON.stringify({
        name: input.name,
        // buildFlow omits an empty parameters list — mirror that here so a
        // freshly loaded flow doesn't read as dirty.
        flow: {
          ...input.flow,
          parameters: input.flow.parameters?.length ? input.flow.parameters : undefined,
        },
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
    if (!project) return;
    try {
      const record = await fetchSavedFlow(project.id, id);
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

    applyLoadedFlow({ name, flow, positions: filePositions });
    setSavedId(null);
    setSavedSnapshot(null);
  }

  async function removeSavedFlow(id: string) {
    if (!project) return;
    try {
      await deleteSavedFlow(project.id, id);
      if (id === savedId) {
        setSavedId(null);
        setSavedSnapshot(null);
      }
      await refreshLibrary();
    } catch (err) {
      surfaceRunError(err);
    }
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

  return (
    <AppShell
      header={{ height: 44 }}
      navbar={{ width: 232, breakpoint: "sm" }}
      aside={{ width: 300, breakpoint: "sm" }}
      padding={0}
      resize={resize}
    >
      <AppShell.Header>
        <Group h="100%" px="md" wrap="nowrap">
          <Group gap="sm" wrap="nowrap">
            <Title order={4}>Polar Sextant</Title>
            <TextInput
              aria-label="Flow name"
              placeholder="Flow name"
              value={flowName}
              onChange={(e) => setFlowName(e.currentTarget.value)}
              w={180}
              size="xs"
              leftSection={<IconPencil size={14} stroke={1.75} />}
            />
            {savedId && (
              <Badge color={isDirty ? "yellow" : "green"} variant="light">
                {isDirty ? "Unsaved changes" : "Saved"}
              </Badge>
            )}
          </Group>
          <Divider orientation="vertical" style={{ height: 20 }} />
          <Group gap="xs" wrap="nowrap">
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
              variant="default"
              leftSection={<IconFolderOpen size={16} stroke={1.75} />}
              onClick={() => setLibraryOpen(true)}
            >
              Saved flows
            </Button>
            <Button
              variant="default"
              leftSection={<IconFileExport size={16} stroke={1.75} />}
              onClick={exportFlowFile}
            >
              Export flow
            </Button>
            <Button
              variant="default"
              leftSection={<IconFileImport size={16} stroke={1.75} />}
              onClick={() => importRef.current?.click()}
            >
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
            <Divider orientation="vertical" style={{ height: 20 }} />
            <Button
              variant={showResults ? "filled" : "default"}
              color={showResults ? "blue" : undefined}
              leftSection={<IconLayoutBottombar size={16} stroke={1.75} />}
              onClick={() => setShowResults((v) => !v)}
            >
              {showResults ? "Hide preview" : "Show preview"}
            </Button>
            <Button
              variant="default"
              leftSection={<IconCode size={16} stroke={1.75} />}
              onClick={() => {
                setShowResults(true);
                setResultsTab("code");
              }}
            >
              Export code
            </Button>
          </Group>
          <Button
            variant="default"
            ml="auto"
            leftSection={<IconSettings size={16} stroke={1.75} />}
            onClick={() => setSettingsOpen(true)}
          >
            Settings
          </Button>
        </Group>
      </AppShell.Header>

      <AppShell.Navbar p="xs">
        <ScrollArea h="100%" offsetScrollbars>
          <Stack gap="xs">
            <Group gap="xs" wrap="nowrap" justify="space-between">
              <Button
                variant="light"
                color="gray"
                size="xs"
                justify="flex-start"
                leftSection={<IconFolderOpen size={15} stroke={1.75} />}
                style={{ flex: 1, minWidth: 0 }}
                onClick={() => {
                  setProjectError(null);
                  setProjectModalOpen(true);
                }}
              >
                <Text size="xs" truncate>
                  {project?.name ?? "Loading project…"}
                </Text>
              </Button>
              {project && !project.saved && (
                <Badge size="xs" color="yellow" variant="light">
                  Draft
                </Badge>
              )}
            </Group>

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

      <Modal
        opened={projectModalOpen}
        onClose={() => setProjectModalOpen(false)}
        title="Project"
        centered
      >
        {project ? (
          <Stack gap="sm">
            <Text size="xs" c="dimmed">
              {project.saved
                ? "Rename this project or switch to another. Saving also saves the open flow."
                : "This draft is saved automatically on the server. Name it and save when you are ready — saving also saves the open flow."}
            </Text>
            <TextInput
              label="Project name"
              placeholder="Untitled project"
              value={projectNameDraft}
              onChange={(e) => setProjectNameDraft(e.currentTarget.value)}
              error={projectError}
              leftSection={<IconPencil size={14} stroke={1.75} />}
            />
            <Button
              leftSection={<IconDeviceFloppy size={16} stroke={1.75} />}
              loading={projectSaving || saving}
              disabled={projectNameDraft.trim().length === 0}
              onClick={() => void saveCurrentProject()}
            >
              Save project
            </Button>
            <Divider />
            <Group justify="space-between" wrap="nowrap">
              <Text fw={600} size="sm">
                Projects
              </Text>
              <Button
                size="xs"
                variant="light"
                leftSection={<IconFolderOpen size={14} stroke={1.75} />}
                onClick={() => void createNewProject()}
              >
                New project
              </Button>
            </Group>
            <ScrollArea.Autosize mah={260} type="auto">
              <Stack gap="xs">
                {projects.length === 0 && (
                  <Text size="xs" c="dimmed">
                    No projects yet.
                  </Text>
                )}
                {projects.map((p) => (
                  <Group key={p.id} justify="space-between" wrap="nowrap">
                    <Stack gap={0} style={{ minWidth: 0 }}>
                      <Group gap="xs" wrap="nowrap">
                        <Text size="sm" fw={p.id === project.id ? 700 : 400} truncate>
                          {p.saved ? p.name : "Untitled draft"}
                        </Text>
                        {!p.saved && (
                          <Badge size="xs" color="yellow" variant="light">
                            Draft
                          </Badge>
                        )}
                        {p.id === project.id && (
                          <Badge size="xs" color="blue" variant="light">
                            Current
                          </Badge>
                        )}
                      </Group>
                      <Text size="xs" c="dimmed">
                        {new Date(p.updatedAt).toLocaleString()}
                      </Text>
                    </Stack>
                    <Group gap="xs" wrap="nowrap">
                      {p.id !== project.id && (
                        <Button
                          size="xs"
                          variant="light"
                          onClick={() => void openProjectById(p.id)}
                        >
                          Open
                        </Button>
                      )}
                      <Button
                        size="xs"
                        variant="subtle"
                        color="red"
                        onClick={() => void removeProject(p.id)}
                      >
                        Delete
                      </Button>
                    </Group>
                  </Group>
                ))}
              </Stack>
            </ScrollArea.Autosize>
          </Stack>
        ) : (
          <Text c="dimmed">Loading project…</Text>
        )}
      </Modal>

      <Modal
        opened={libraryOpen}
        onClose={() => setLibraryOpen(false)}
        title={project ? `Saved flows — ${project.name}` : "Saved flows"}
        centered
      >
        {savedFlows.length === 0 ? (
          <Text c="dimmed">
            No saved flows in this project yet. Name the flow in the header and click “Save flow”.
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
