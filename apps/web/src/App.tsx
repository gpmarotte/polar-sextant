import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  Tooltip,
  UnstyledButton,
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
import type { Connection, Edge, OnConnectEnd, ReactFlowInstance } from "@xyflow/react";
import type { SplitterPaneSize } from "@mantine/hooks";
import type {
  ColumnSchema,
  DbConnectionInfo,
  ExportFormat,
  FileInfo,
  Flow,
  FlowNode,
  FlowNodeKind,
  FlowParameter,
  Project,
  RunResponse,
  SavedFlow,
} from "@polar-sextant/flow";
import {
  IconArrowBackUp,
  IconArrowForwardUp,
  IconArrowMerge,
  IconArrowsExchange,
  IconArrowsSort,
  IconArrowsSplit,
  IconCode,
  IconColumnInsertRight,
  IconColumns2,
  IconColumns3,
  IconDatabase,
  IconDatabaseImport,
  IconDeviceFloppy,
  IconFileExport,
  IconFileDownload,
  IconFileImport,
  IconFileSpreadsheet,
  IconFileUpload,
  IconFilter,
  IconFlag,
  IconFilePlus,
  IconFolderOpen,
  IconFolderPlus,
  IconGitBranch,
  IconGitMerge,
  IconInfoCircle,
  IconLayoutBottombar,
  IconLayoutGrid,
  IconLayoutSidebarLeftCollapse,
  IconLayoutSidebarLeftExpand,
  IconLayoutSidebarRightCollapse,
  IconLayoutSidebarRightExpand,
  IconListNumbers,
  IconLogicAnd,
  IconLogicNot,
  IconLogicOr,
  IconLogicXor,
  IconMail,
  IconPencil,
  IconPlayerPlayFilled,
  IconRepeat,
  IconSearch,
  IconSettings,
  IconSql,
  IconSum,
  IconTable,
  IconTableColumn,
  IconTrash,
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
  forEachRowBindingParamNames,
  runFlowBindingParamNames,
  writeFileNameParamName,
} from "@polar-sextant/flow";
import {
  checkApiHealth,
  createConnectionRequest,
  createProjectRequest,
  deleteConnectionRequest,
  deleteFileRequest,
  deleteProjectRequest,
  deleteSavedFlow,
  downloadFileRequest,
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
import { CONTACT_MAILTO } from "./CompanyCredit";
import { FlowPickerDialog } from "./FlowPickerDialog";
import { ParametersPanel } from "./ParametersPanel";
import { RunInputsPanel } from "./RunInputsPanel";
import { resolveRunInputs } from "./runInputs";
import type { RunInputDrafts } from "./runInputs";
import { ProjectPickerDialog } from "./ProjectPicker";
import { SourcesVault, UPLOAD_ACCEPT } from "./SourcesVault";
import { SettingsModal } from "./SettingsModal";
import { FlowNodeCard, PortGlyph } from "./FlowNodeCard";
import { NodeInspector } from "./NodeInspector";
import { ResultPreview } from "./ResultPreview";
import type { GraphNode } from "./flowGraph";
import {
  KIND_META,
  PORT_TYPE_META,
  connectionKindLabel,
  defaultFlowData,
  makeNodeId,
  nodeDisplayName,
  summarizeFlowData,
} from "./flowGraph";

/** Keeps text aligned under icon menu items when an item has no icon of its own. */
const MENU_ICON_SPACER = (
  <span aria-hidden="true" style={{ display: "block", width: 14, height: 14 }} />
);

/** Palette categories, rendered as collapsible Accordion sections. */
const PALETTE_CATEGORIES: { id: string; label: string; kinds: FlowNodeKind[] }[] = [
  { id: "io", label: "Input & output", kinds: ["source", "excelSource", "dbQuery", "dbTable", "insert", "executeSql", "writeFile", "output"] },
  {
    id: "transform",
    label: "Transform",
    kinds: [
      "filter",
      "columnFilter",
      "split",
      "select",
      "columnPick",
      "withColumn",
      "sort",
      "groupBy",
      "pivot",
      "unpivot",
      "limit",
    ],
  },
  { id: "combine", label: "Combine", kinds: ["join", "union"] },
  { id: "logic", label: "Logic & control", kinds: ["if", "and", "or", "xor", "not", "runFlow", "forEachRow"] },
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

/** `Postgres · name · table public.orders` label for a Table/View source node. */
function dbTableLabel(
  data: Record<string, unknown>,
  connectionsById: ReadonlyMap<string, DbConnectionInfo>,
): string {
  const connectionId =
    typeof data.connectionId === "string" ? data.connectionId : undefined;
  const schema = typeof data.schema === "string" ? data.schema : "";
  const name = typeof data.name === "string" ? data.name : "";
  const objectType = data.objectType === "view" ? "view" : "table";
  const object =
    schema && name ? `${objectType} ${schema}.${name}` : "(no table picked)";
  return `${connectionLabel(connectionId, connectionsById)} · ${object}`;
}

const nodeTypes = { flowNode: FlowNodeCard };

/** Representative Tabler icon per node kind, shown in the left palette. */
const KIND_ICONS: Record<FlowNodeKind, TablerIcon> = {
  source: IconFileUpload,
  excelSource: IconFileSpreadsheet,
  dbQuery: IconDatabase,
  dbTable: IconTable,
  insert: IconDatabaseImport,
  executeSql: IconSql,
  writeFile: IconFileDownload,
  filter: IconFilter,
  columnFilter: IconColumns2,
  select: IconColumns3,
  columnPick: IconTableColumn,
  withColumn: IconColumnInsertRight,
  sort: IconArrowsSort,
  groupBy: IconSum,
  pivot: IconLayoutGrid,
  unpivot: IconArrowsExchange,
  join: IconGitMerge,
  union: IconArrowMerge,
  split: IconArrowsSplit,
  if: IconGitBranch,
  and: IconLogicAnd,
  or: IconLogicOr,
  xor: IconLogicXor,
  not: IconLogicNot,
  limit: IconListNumbers,
  runFlow: IconPlayerPlayFilled,
  forEachRow: IconRepeat,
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

/** Plain-language recovery hint for an error, with raw API detail kept out of the lead copy. */
function nextStepForError(message: string): string {
  if (message.startsWith("Import failed")) {
    return "Choose a flow exported from Polar Sextant and try again.";
  }
  const lower = message.toLowerCase();
  if (lower.includes("api server") || lower.includes("could not reach")) {
    return "Check that the API server is running, then try again.";
  }
  if (lower.includes("unknown file") || lower.includes("missing upload")) {
    return "Re-upload the file in Sources, then rerun.";
  }
  if (lower.includes("unknown connection")) {
    return "Reconnect the database in Sources, then rerun.";
  }
  if (message.startsWith("Run inputs:") || lower.includes("run input")) {
    return "Fix the highlighted value in the Parameters tab's Run inputs section, then rerun.";
  }
  if (lower.includes("unknown parameter")) {
    return "Define the parameter in Parameters or update the node.";
  }
  if (lower.includes("column") || lower.includes("dtype")) {
    return "Check the column names and types in the highlighted node, then rerun.";
  }
  if (
    lower.includes("edge") ||
    lower.includes("port") ||
    lower.includes("connect") ||
    lower.includes("cycle") ||
    lower.includes("incoming") ||
    lower.includes("missing")
  ) {
    return "Check the highlighted node's connections on the canvas, then rerun.";
  }
  return "Fix the highlighted node, then run the flow again.";
}

function describeRunError(error: RunErrorState, nodes: GraphNode[]) {
  if (error.message.startsWith("Import failed")) {
    return {
      title: "Import failed",
      next: nextStepForError(error.message),
      raw: error.message,
    };
  }
  const failedNode = error.nodeId
    ? nodes.find((n) => n.id === error.nodeId)
    : undefined;
  const description = failedNode?.data.description?.replace(/\s+/g, " ").trim();
  return {
    title: error.nodeId
      ? `${nodeDisplayName(error.nodeId, nodes)}${description ? ` ("${description}")` : ""} failed`
      : "Run failed",
    next: error.nodeId
      ? nextStepForError(error.message)
      : nextStepForError(error.message).replace("Fix the highlighted node", "Fix the flow"),
    raw: error.message,
  };
}

/** Lead copy for non-run errors (save/load) without exposing raw Zod paths. */
function plainErrorMessage(raw: string): string {
  if (raw.startsWith("Import failed")) {
    return "That file isn't a valid Polar Sextant flow.";
  }
  if (/^Invalid (saved )?flow/i.test(raw) || /^Invalid run request/i.test(raw)) {
    return "The request was rejected. Check node settings and try again.";
  }
  if (/^Invalid project/i.test(raw)) {
    return "The project name or request was rejected.";
  }
  if (raw.includes("Could not reach the API server")) {
    return "Could not reach the API server. Check that it is running and try again.";
  }
  const beforeDetail = raw.split(" — ")[0]?.trim();
  return beforeDetail || raw;
}

/** An open flow buffer shown as a tab within the active project. */
interface FlowTab {
  key: string;
  savedId: string | null;
  name: string;
  nodes: GraphNode[];
  edges: Edge[];
  parameters: FlowParameter[];
  /** Raw run-input overrides (not part of the saved flow). */
  runInputs: RunInputDrafts;
  savedSnapshot: string | null;
  dirty: boolean;
  selectedId: string | null;
  lastRun: RunResponse | null;
  /** Serialized flow that produced `lastRun`; mismatch means results are stale. */
  lastRunKey: string | null;
  runError: RunErrorState | null;
  showResults: boolean;
  resultsTab: string;
}

type ReferenceKind = "file" | "connection" | "parameter";

interface FlowRefNode {
  kind: FlowNodeKind;
  data: Record<string, unknown>;
}

interface ReferenceImpact {
  flows: string[];
  nodeCount: number;
}

function nodeMatchesReference(
  node: FlowRefNode,
  kind: ReferenceKind,
  target: string,
): boolean {
  if (kind === "file") {
    return (
      (node.kind === "source" || node.kind === "excelSource") &&
      (node.data as { fileId?: string }).fileId === target
    );
  }
  if (kind === "connection") {
    return (
      (node.kind === "dbQuery" ||
        node.kind === "dbTable" ||
        node.kind === "insert" ||
        node.kind === "executeSql") &&
      (node.data as { connectionId?: string }).connectionId === target
    );
  }
  if (
    node.kind === "filter" ||
    node.kind === "columnFilter" ||
    node.kind === "split" ||
    node.kind === "if"
  ) {
    const conditions =
      (node.data as { conditions?: Array<{ value?: unknown }> }).conditions ?? [];
    return conditions.some((condition) => filterValueParamName(condition.value) === target);
  }
  if (node.kind === "dbQuery" || node.kind === "executeSql") {
    const data = node.data as { query?: string; sql?: string };
    const text = node.kind === "dbQuery" ? (data.query ?? "") : (data.sql ?? "");
    return extractSqlParameterRefs(text).includes(target);
  }
  if (node.kind === "runFlow") {
    if (kind !== "parameter") return false;
    const bindings = (node.data as { bindings?: Record<string, unknown> }).bindings;
    return runFlowBindingParamNames(
      bindings as Parameters<typeof runFlowBindingParamNames>[0],
    ).includes(target);
  }
  if (node.kind === "forEachRow") {
    if (kind !== "parameter") return false;
    const bindings = (node.data as { bindings?: Record<string, unknown> }).bindings;
    return forEachRowBindingParamNames(
      bindings as Parameters<typeof forEachRowBindingParamNames>[0],
    ).includes(target);
  }
  if (node.kind === "writeFile") {
    if (kind !== "parameter") return false;
    const name = (node.data as { name?: unknown }).name;
    return (
      writeFileNameParamName(
        name as Parameters<typeof writeFileNameParamName>[0],
      ) === target
    );
  }
  return false;
}

function describeReferenceImpact(impact: ReferenceImpact): string {
  const names = [...new Set(impact.flows)];
  const shown = names.slice(0, 3);
  const extra = names.length - shown.length;
  const list = `${shown.join(", ")}${extra > 0 ? `, +${extra} more` : ""}`;
  return `${impact.nodeCount} node${impact.nodeCount === 1 ? "" : "s"} in ${
    impact.flows.length
  } flow${impact.flows.length === 1 ? "" : "s"} (${list})`;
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
      ...(node.description ? { description: node.description } : {}),
      ...(node.type === "source"
        ? { fileLabel: uploadsById.get(node.data.fileId)?.fileName ?? "missing upload" }
        : node.type === "dbQuery"
          ? { fileLabel: connectionLabel(node.data.connectionId, connectionsById) }
          : node.type === "dbTable"
            ? { fileLabel: dbTableLabel(node.data, connectionsById) }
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

/** Strip cosmetic node descriptions so annotating a node doesn't stale run results. */
function flowForRunKey(flow: Flow): Flow {
  return {
    ...flow,
    nodes: flow.nodes.map((node) => {
      if (node.description === undefined) return node;
      const { description: _description, ...rest } = node;
      return rest as FlowNode;
    }),
  };
}

/**
 * Signature of a node's column-producing configuration and upstream chain.
 * Cached preview schemas are only reused while this signature still matches,
 * so editing a source query (or anything upstream) drops its old columns.
 */
function nodeSchemaSignature(
  nodeId: string,
  nodes: readonly GraphNode[],
  edges: readonly Edge[],
  stack = new Set<string>(),
): string {
  if (stack.has(nodeId)) return "";
  const nextStack = new Set(stack);
  nextStack.add(nodeId);
  const node = nodes.find((n) => n.id === nodeId);
  if (!node) return "";
  const incoming = edges
    .filter((e) => e.target === nodeId)
    .map((e) => ({
      source: e.source,
      sourceHandle: e.sourceHandle ?? null,
      targetHandle: e.targetHandle ?? null,
      signature: nodeSchemaSignature(e.source, nodes, edges, nextStack),
    }))
    .sort((a, b) =>
      `${a.targetHandle}:${a.sourceHandle}:${a.source}`.localeCompare(
        `${b.targetHandle}:${b.sourceHandle}:${b.source}`,
      ),
    );
  return JSON.stringify({
    kind: node.data.kind,
    flowData: node.data.flowData,
    incoming,
  });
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
    runInputs: {},
    savedSnapshot,
    dirty,
    selectedId: null,
    lastRun: null,
    lastRunKey: null,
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

type SavedFlowSummary = { id: string; name: string; updatedAt: string };

/** Load saved-flow summaries plus each flow's definition for codegen/runFlow pickers. */
async function loadSavedFlows(projectId: string): Promise<{
  summaries: SavedFlowSummary[];
  definitions: Record<string, Flow>;
}> {
  const summaries = await listSavedFlows(projectId);
  const records = await Promise.all(
    summaries.map(async (summary) => {
      try {
        const record = await fetchSavedFlow(projectId, summary.id);
        return [summary.id, record.flow] as const;
      } catch {
        return null;
      }
    }),
  );
  const definitions: Record<string, Flow> = {};
  for (const record of records) {
    if (record) definitions[record[0]] = record[1];
  }
  return { summaries, definitions };
}

/** Referenced saved flows in dependency order (callees before callers). */
function collectFlowClosure(
  root: Flow,
  definitions: Readonly<Record<string, Flow>>,
  namesById: ReadonlyMap<string, string>,
): Array<{ flowId: string; name: string; flow: Flow }> {
  const ordered: Array<{ flowId: string; name: string; flow: Flow }> = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const visit = (flow: Flow): void => {
    for (const node of flow.nodes) {
      if (node.type !== "runFlow" && node.type !== "forEachRow") continue;
      const flowId = node.data.flowId;
      if (!flowId || visited.has(flowId) || visiting.has(flowId)) continue;
      const definition = definitions[flowId];
      if (!definition) continue;
      visiting.add(flowId);
      visit(definition);
      visiting.delete(flowId);
      visited.add(flowId);
      ordered.push({
        flowId,
        name: namesById.get(flowId) ?? flowId,
        flow: definition,
      });
    }
  };
  visit(root);
  return ordered;
}

/** Rewrite `runFlow`/`forEachRow` node references using an old→new saved-flow id map. */
function remapFlowReferences(flow: Flow, ids: ReadonlyMap<string, string>): Flow {
  if (ids.size === 0) return flow;
  let changed = false;
  const nodes = flow.nodes.map((node): FlowNode => {
    if (node.type === "runFlow") {
      const mapped = ids.get(node.data.flowId);
      if (!mapped || mapped === node.data.flowId) return node;
      changed = true;
      return { ...node, data: { ...node.data, flowId: mapped } };
    }
    if (node.type === "forEachRow") {
      const mapped = ids.get(node.data.flowId);
      if (!mapped || mapped === node.data.flowId) return node;
      changed = true;
      return { ...node, data: { ...node.data, flowId: mapped } };
    }
    return node;
  });
  return changed ? { ...flow, nodes } : flow;
}

export function App() {
  const [nodes, setNodes, applyNodesChange] = useNodesState<GraphNode>([]);
  const [edges, setEdges, applyEdgesChange] = useEdgesState<Edge>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const [project, setProject] = useState<Project | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [creatingProject, setCreatingProject] = useState(false);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [projectPickerOpen, setProjectPickerOpen] = useState(true);
  const [flowPickerOpen, setFlowPickerOpen] = useState(false);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [newProjectName, setNewProjectName] = useState("");
  const [newProjectError, setNewProjectError] = useState<string | null>(null);
  const [renameProjectOpen, setRenameProjectOpen] = useState(false);
  const [renameProjectDraft, setRenameProjectDraft] = useState("Untitled project");
  const [renameProjectError, setRenameProjectError] = useState<string | null>(null);
  const activeProjectIdRef = useRef<string | null>(null);
  activeProjectIdRef.current = project?.id ?? null;

  const [tabs, setTabs] = useState<FlowTab[]>([]);
  const [activeTabKey, setActiveTabKey] = useState<string | null>(null);

  const [uploads, setUploads] = useState<FileInfo[]>([]);
  const [connections, setConnections] = useState<DbConnectionInfo[]>([]);
  /** Flow-global parameters (`$name` refs in filter, split, and column filter rules). */
  const [parameters, setParameters] = useState<FlowParameter[]>([]);
  /** Per-tab run-input overrides for parameters declared with `input: true`. */
  const [runInputs, setRunInputs] = useState<RunInputDrafts>({});
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [apiOnline, setApiOnline] = useState<boolean | null>(null);

  const [lastRun, setLastRun] = useState<RunResponse | null>(null);
  const [lastRunKey, setLastRunKey] = useState<string | null>(null);
  const [runError, setRunError] = useState<RunErrorState | null>(null);
  const [running, setRunning] = useState(false);
  const [resultsTab, setResultsTab] = useState<string>("preview");
  const [exporting, setExporting] = useState(false);
  const [connectionNotice, setConnectionNotice] = useState<string | null>(null);

  interface ConfirmRequest {
    title: string;
    message: string;
    confirmLabel?: string;
    color?: string;
    resolve: (confirmed: boolean) => void;
  }
  const [confirmRequest, setConfirmRequest] = useState<ConfirmRequest | null>(null);
  function askConfirm(options: Omit<ConfirmRequest, "resolve">): Promise<boolean> {
    return new Promise((resolve) => {
      setConfirmRequest({ ...options, resolve });
    });
  }
  function settleConfirm(confirmed: boolean) {
    if (!confirmRequest) return;
    confirmRequest.resolve(confirmed);
    setConfirmRequest(null);
  }

  // Bottom results panel splitter: canvas pane is flexible, results pane is
  // a fixed pixel height. The controlled pane sizes are the single source of
  // truth for both the pane and the header toggle label.
  const [initialResultsHeight] = useState(readStoredResultsHeight);
  const resultsHeightRef = useRef(initialResultsHeight);
  const [splitterSizes, setSplitterSizes] = useState<SplitterPaneSize[]>([
    100,
    "0px",
  ]);
  const showResults = resultsHeightFromSizes(splitterSizes) !== null;
  const setShowResults = useCallback((value: boolean | ((open: boolean) => boolean)) => {
    setSplitterSizes((prev) => {
      const open =
        typeof value === "function" ? value(resultsHeightFromSizes(prev) !== null) : value;
      if (!open) return [prev[0] ?? 100, "0px"];
      if (resultsHeightFromSizes(prev) !== null) return prev;
      const height = Math.max(resultsHeightRef.current, RESULTS_PANEL_MIN_HEIGHT);
      return [prev[0] ?? 100, `${height}px`];
    });
  }, []);
  const resultsHeightPersistTimerRef = useRef<number | null>(null);

  const persistResultsHeight = useCallback((height: number) => {
    try {
      localStorage.setItem(RESULTS_HEIGHT_STORAGE_KEY, String(Math.round(height)));
    } catch {
      // Panel still resizes for this session without persistence.
    }
  }, []);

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
  const [inspectorOpened, setInspectorOpened] = useState(true);
  const [leftTab, setLeftTab] = useState<string>("nodes");
  const [paletteQuery, setPaletteQuery] = useState("");
  const [paletteOpen, setPaletteOpen] = useState<string[]>([
    "io",
    "transform",
    "combine",
    "logic",
  ]);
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
  const [saveError, setSaveError] = useState<string | null>(null);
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
  const effectivePreviewLimit =
    defaultPreviewRows === 0 ? MAX_PREVIEW_ROWS : Math.min(defaultPreviewRows, MAX_PREVIEW_ROWS);
  const [savedFlows, setSavedFlows] = useState<SavedFlowSummary[]>([]);
  const [flowDefinitions, setFlowDefinitions] = useState<Record<string, Flow>>({});
  const flowNameById = useMemo(
    () => new Map(savedFlows.map((flow) => [flow.id, flow.name])),
    [savedFlows],
  );

  useEffect(() => {
    setNodes((prev) => {
      let changed = false;
      const next = prev.map((node) => {
        if (node.data.kind !== "runFlow" && node.data.kind !== "forEachRow") return node;
        const flowId = (node.data.flowData as { flowId?: string }).flowId ?? "";
        const label = flowId ? (flowNameById.get(flowId) ?? "missing flow") : undefined;
        if (node.data.flowLabel === label) return node;
        changed = true;
        return { ...node, data: { ...node.data, flowLabel: label } };
      });
      return changed ? next : prev;
    });
  }, [nodes, flowNameById, setNodes]);

  // Latest graph snapshot for callbacks that React Flow invokes internally.
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const importRef = useRef<HTMLInputElement>(null);
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const edgesRef = useRef(edges);
  edgesRef.current = edges;
  const parametersRef = useRef(parameters);
  parametersRef.current = parameters;
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const rfRef = useRef<ReactFlowInstance<GraphNode, Edge> | null>(null);
  const canvasWrapRef = useRef<HTMLDivElement>(null);

  const serializedFlow = useMemo<Flow>(() => buildFlow(), [nodes, edges, parameters]);
  const resolvedRunInputs = useMemo(
    () => resolveRunInputs(parameters, runInputs),
    [parameters, runInputs],
  );
  const hasRunInputErrors = Object.keys(resolvedRunInputs.errors).length > 0;
  const currentRunKey = useMemo(
    () =>
      JSON.stringify({
        flow: flowForRunKey(serializedFlow),
        parameters: resolvedRunInputs.values,
      }),
    [serializedFlow, resolvedRunInputs.values],
  );
  const resultsStale = lastRun !== null && lastRunKey !== currentRunKey;

  interface EditorSnapshot {
    nodes: GraphNode[];
    edges: Edge[];
    parameters: FlowParameter[];
    selectedId: string | null;
  }
  const historyRef = useRef<{
    past: EditorSnapshot[];
    future: EditorSnapshot[];
    lastCoalesceKey: string | null;
    lastPushAt: number;
  }>({ past: [], future: [], lastCoalesceKey: null, lastPushAt: 0 });
  const [, setHistoryVersion] = useState(0);

  function snapshotJson(snapshot: EditorSnapshot): string {
    return JSON.stringify({
      nodes: snapshot.nodes,
      edges: snapshot.edges,
      parameters: snapshot.parameters,
      selectedId: snapshot.selectedId,
    });
  }
  function captureSnapshot(): EditorSnapshot {
    return {
      nodes: nodesRef.current,
      edges: edgesRef.current,
      parameters: parametersRef.current,
      selectedId: selectedIdRef.current,
    };
  }
  function clearHistory() {
    historyRef.current = { past: [], future: [], lastCoalesceKey: null, lastPushAt: 0 };
    setHistoryVersion((v) => v + 1);
  }
  function pushHistory(coalesceKey?: string) {
    const history = historyRef.current;
    const now = Date.now();
    if (
      coalesceKey &&
      history.lastCoalesceKey === coalesceKey &&
      now - history.lastPushAt < 1000
    ) {
      history.lastPushAt = now;
      history.future = [];
      setHistoryVersion((v) => v + 1);
      return;
    }
    const snapshot = captureSnapshot();
    const json = snapshotJson(snapshot);
    const top = history.past[history.past.length - 1];
    if (!top || snapshotJson(top) !== json) {
      history.past.push(snapshot);
      if (history.past.length > 100) history.past.shift();
    }
    history.future = [];
    history.lastCoalesceKey = coalesceKey ?? null;
    history.lastPushAt = now;
    setHistoryVersion((v) => v + 1);
  }
  function restoreSnapshot(snapshot: EditorSnapshot) {
    setNodes(snapshot.nodes);
    setEdges(snapshot.edges);
    setParameters(snapshot.parameters);
    setSelectedId(snapshot.selectedId);
  }
  function undo() {
    const history = historyRef.current;
    const previous = history.past.pop();
    if (!previous) return;
    history.future.push(captureSnapshot());
    history.lastCoalesceKey = null;
    history.lastPushAt = 0;
    restoreSnapshot(previous);
    setHistoryVersion((v) => v + 1);
  }
  function redo() {
    const history = historyRef.current;
    const next = history.future.pop();
    if (!next) return;
    history.past.push(captureSnapshot());
    history.lastCoalesceKey = null;
    history.lastPushAt = 0;
    restoreSnapshot(next);
    setHistoryVersion((v) => v + 1);
  }
  const canUndo = historyRef.current.past.length > 0;
  const canRedo = historyRef.current.future.length > 0;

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

  /**
   * Last known column schemas from successful previews, keyed by node id and
   * tagged with the node's graph signature. Lets pickers keep upstream column
   * lists (notably dbQuery/Source Query nodes) across edits and per-node
   * previews without presenting stale schemas after that node is changed.
   */
  const schemaCacheRef = useRef(
    new Map<string, { signature: string; schema: ColumnSchema[] }>(),
  );

  /** Output column names of a node (last run schema, cached preview schema, else source file), recursively. */
  const schemaOfNode = useCallback(
    (nodeId: string, seen = new Set<string>()): ColumnSchema[] => {
      if (seen.has(nodeId)) return [];
      seen.add(nodeId);
      const fromRun = resultsStale ? undefined : lastRun?.nodeSchemas[nodeId];
      if (fromRun) return fromRun;
      const cached = schemaCacheRef.current.get(nodeId);
      if (
        cached &&
        cached.signature ===
          nodeSchemaSignature(nodeId, nodesRef.current, edgesRef.current)
      ) {
        return cached.schema;
      }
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
      if (node.data.kind === "columnPick") {
        const picked = (node.data.flowData as { columns?: string[] }).columns ?? [];
        const byName = new Map(base.map((column) => [column.name, column]));
        return picked
          .map((name) => byName.get(name))
          .filter((column): column is ColumnSchema => Boolean(column));
      }
      return base;
    },
    [lastRun, resultsStale, uploadsById],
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

  const rightInputColumnsFor = useCallback(
    (nodeId: string): string[] => {
      const right = edgesRef.current.find(
        (e) => e.target === nodeId && e.targetHandle === "right",
      );
      return right ? schemaOfNode(right.source).map((c) => c.name) : [];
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
    pushHistory();
    const existing = new Set(nodes.map((n) => n.id));
    const id = makeNodeId(kind, existing);
    const count = nodes.length;
    const flowData = defaultFlowData(kind, uploads, connections);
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
            : kind === "dbTable"
              ? dbTableLabel(flowData, connectionsById)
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
        flowData,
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
    if ((kind === "dbQuery" || kind === "dbTable" || kind === "insert" || kind === "executeSql") && connections.length === 0) return;
    const position = rfRef.current?.screenToFlowPosition({
      x: event.clientX,
      y: event.clientY,
    });
    if (position) addNode(kind, { position });
  }

  function deleteNode(nodeId: string) {
    pushHistory();
    setNodes((prev) => prev.filter((n) => n.id !== nodeId));
    setEdges((prev) => prev.filter((e) => e.source !== nodeId && e.target !== nodeId));
    if (selectedId === nodeId) setSelectedId(null);
  }

  async function clearGraph() {
    if (nodes.length === 0 && edges.length === 0) return;
    const confirmed = await askConfirm({
      title: "Clear graph?",
      message: `Remove all ${nodes.length} node${
        nodes.length === 1 ? "" : "s"
      } and ${edges.length} edge${
        edges.length === 1 ? "" : "s"
      } from this flow? Parameters are kept. You can undo this with Undo (Ctrl+Z).`,
      confirmLabel: "Clear graph",
    });
    if (!confirmed) return;
    pushHistory();
    setNodes([]);
    setEdges([]);
    setSelectedId(null);
    setLastRun(null);
    setLastRunKey(null);
    setRunError(null);
  }

  function setNodeDescription(nodeId: string, description: string) {
    pushHistory(`node:${nodeId}:description`);
    setNodes((prev) =>
      prev.map((n) => {
        if (n.id !== nodeId) return n;
        if ((n.data.description ?? "") === description) return n;
        return {
          ...n,
          data: {
            ...n.data,
            description: description.length > 0 ? description : undefined,
          },
        };
      }),
    );
  }

  function applyNodeData(nodeId: string, flowData: Record<string, unknown>) {
    pushHistory(`node:${nodeId}`);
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
              : n.data.kind === "dbTable"
                ? dbTableLabel(flowData, connectionsById)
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
            lastWritten: undefined,
            ...(fileLabel ? { fileLabel } : {}),
          },
        };
      }),
    );
  }

  const connectionValidationReason = useCallback(
    (connection: Connection | Edge): string | null => {
      const { source, target, sourceHandle, targetHandle } = connection;
      if (!source || !target) return "Connect an output port to an input port.";
      if (source === target) return "A node can't connect to itself.";
      const sourceNode = nodesRef.current.find((n) => n.id === source);
      const targetNode = nodesRef.current.find((n) => n.id === target);
      if (!sourceNode || !targetNode) return "One of those nodes no longer exists.";
      const sourcePort = PORTS[sourceNode.data.kind].outputs.find(
        (p) => p.id === (sourceHandle ?? defaultSourcePort(sourceNode.data.kind)?.id),
      );
      const targetPort = PORTS[targetNode.data.kind].inputs.find(
        (p) => p.id === (targetHandle ?? "main"),
      );
      if (!sourcePort || !targetPort) return "Connect an output port to an input port.";
      if (sourcePort.type !== targetPort.type) {
        return `Cannot connect a ${PORT_TYPE_META[sourcePort.type].label} output to a ${PORT_TYPE_META[targetPort.type].label} input — port types must match.`;
      }
      if (targetPort.type === "void") return null; // dependencies may fan in
      const occupied = edgesRef.current.some(
        (e) => e.target === target && (e.targetHandle ?? "main") === targetPort.id,
      );
      return occupied
        ? "That input already has a connection. Remove the existing edge first."
        : null;
    },
    [],
  );

  const isValidConnection = useCallback(
    (connection: Connection | Edge) => connectionValidationReason(connection) === null,
    [connectionValidationReason],
  );

  const onConnectEnd = useCallback<OnConnectEnd>(
    (_event, state) => {
      if (state.isValid !== false || !state.fromHandle || !state.toHandle) return;
      let source = state.fromHandle.nodeId;
      let sourceHandle = state.fromHandle.id ?? null;
      let target = state.toHandle.nodeId;
      let targetHandle = state.toHandle.id ?? null;
      if (state.fromHandle.type === "target") {
        [source, target] = [target, source];
        [sourceHandle, targetHandle] = [targetHandle, sourceHandle];
      }
      const reason = connectionValidationReason({
        source,
        target,
        sourceHandle,
        targetHandle,
      });
      if (reason) setConnectionNotice(reason);
    },
    [connectionValidationReason],
  );

  useEffect(() => {
    if (!connectionNotice) return;
    const timer = window.setTimeout(() => setConnectionNotice(null), 6000);
    return () => window.clearTimeout(timer);
  }, [connectionNotice]);

  const onConnect = useCallback(
    (connection: Connection) => {
      pushHistory();
      setConnectionNotice(null);
      setEdges((eds) => addEdge(connection, eds));
    },
    // pushHistory is intentionally stable via refs (declared in this render).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [setEdges],
  );

  function handleNodesChange(changes: Parameters<typeof applyNodesChange>[0]) {
    const list = [...changes];
    const removed = list.some(
      (change) => change.type === "remove" && change.id === selectedIdRef.current,
    );
    if (list.some((change) => change.type === "remove")) pushHistory();
    applyNodesChange(changes);
    if (removed) setSelectedId(null);
  }

  function handleEdgesChange(changes: Parameters<typeof applyEdgesChange>[0]) {
    const list = [...changes];
    if (list.some((change) => change.type === "remove")) pushHistory();
    applyEdgesChange(changes);
  }

  function handleNodeDragStart() {
    pushHistory();
  }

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
        pushHistory();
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
      nodes: nodes.map((n) => {
        const description = n.data.description?.trim();
        return {
          id: n.id,
          ...(description ? { description } : {}),
          type: n.data.kind,
          data: n.data.flowData,
        };
      }) as Flow["nodes"],
      edges: edges.map((e) => ({
        source: e.source,
        target: e.target,
        ...(e.sourceHandle ? { sourceHandle: e.sourceHandle } : {}),
        ...(e.targetHandle ? { targetHandle: e.targetHandle } : {}),
      })),
    };
  }

  /** Parameter names referenced by conditions or SQL templates (panel "in use"). */
  const usedParameterNames = useMemo(() => {
    const names = new Set<string>();
    for (const node of nodes) {
      if (
        node.data.kind === "filter" ||
        node.data.kind === "columnFilter" ||
        node.data.kind === "split" ||
        node.data.kind === "if"
      ) {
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
      } else if (node.data.kind === "runFlow") {
        const bindings = (node.data.flowData as { bindings?: Record<string, unknown> }).bindings;
        for (const name of runFlowBindingParamNames(
          bindings as Parameters<typeof runFlowBindingParamNames>[0],
        )) {
          names.add(name);
        }
      } else if (node.data.kind === "forEachRow") {
        const bindings = (node.data.flowData as { bindings?: Record<string, unknown> }).bindings;
        for (const name of forEachRowBindingParamNames(
          bindings as Parameters<typeof forEachRowBindingParamNames>[0],
        )) {
          names.add(name);
        }
      } else if (node.data.kind === "writeFile") {
        const name = (node.data.flowData as { name?: unknown }).name;
        const paramName = writeFileNameParamName(
          name as Parameters<typeof writeFileNameParamName>[0],
        );
        if (paramName !== undefined) names.add(paramName);
      }
    }
    return names;
  }, [nodes]);

  async function scanReferences(
    kind: ReferenceKind,
    target: string,
  ): Promise<ReferenceImpact> {
    if (!project) return { flows: [], nodeCount: 0 };
    const openTabs = tabs.map((tab) =>
      tab.key === activeTabKey ? tabWithActiveState(tab) : tab,
    );
    const sources: Array<{ name: string; nodes: FlowRefNode[] }> = openTabs.map((tab) => ({
      name: tab.name.trim() || "Untitled flow",
      nodes: tab.nodes.map((node) => ({
        kind: node.data.kind,
        data: node.data.flowData as Record<string, unknown>,
      })),
    }));
    const openSavedIds = new Set(
      openTabs
        .map((tab) => tab.savedId)
        .filter((id): id is string => id !== null),
    );
    const unopened = savedFlows.filter((flow) => !openSavedIds.has(flow.id));
    const savedSources = await Promise.all(
      unopened.map(async (summary) => {
        const record = await fetchSavedFlow(project.id, summary.id);
        return {
          name: record.name.trim() || summary.name || "Untitled flow",
          nodes: record.flow.nodes.map((node) => ({
            kind: node.type as FlowNodeKind,
            data: node.data as Record<string, unknown>,
          })),
        };
      }),
    );
    sources.push(...savedSources);
    const flows: string[] = [];
    let nodeCount = 0;
    for (const source of sources) {
      let matched = 0;
      for (const node of source.nodes) {
        if (nodeMatchesReference(node, kind, target)) matched++;
      }
      if (matched > 0) {
        nodeCount += matched;
        flows.push(source.name);
      }
    }
    return { flows, nodeCount };
  }

  async function handleDownloadFile(fileId: string) {
    if (!project) return;
    const file = uploads.find((item) => item.fileId === fileId);
    try {
      const { blob, filename } = await downloadFileRequest(project.id, fileId);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename || file?.fileName || "file";
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : "Download failed");
    }
  }

  async function handleDeleteFile(fileId: string) {
    if (!project) return;
    const file = uploads.find((item) => item.fileId === fileId);
    const label = file ? `File "${file.fileName}"` : "This file";
    const impact = await scanReferences("file", fileId);
    const message =
      impact.nodeCount > 0
        ? `${label} is referenced by ${describeReferenceImpact(
            impact,
          )}.\n\nDeleting it will break those nodes until you upload a replacement and update them. This cannot be undone.`
        : `Delete ${label.toLowerCase()}? This cannot be undone.`;
    const confirmed = await askConfirm({
      title: "Delete file?",
      message,
      confirmLabel: "Delete file",
    });
    if (!confirmed) return;
    await deleteFileRequest(project.id, fileId);
    setUploads((prev) => prev.filter((item) => item.fileId !== fileId));
  }

  async function handleDeleteConnection(id: string) {
    if (!project) return;
    const connection = connections.find((item) => item.id === id);
    const label = connection
      ? `Connection "${connection.name}" (${connectionKindLabel(connection.kind)})`
      : "This connection";
    const impact = await scanReferences("connection", id);
    const message =
      impact.nodeCount > 0
        ? `${label} is referenced by ${describeReferenceImpact(
            impact,
          )}.\n\nDeleting it will break those queries/inserts until you update those nodes. This cannot be undone.`
        : `Delete ${label.toLowerCase()}? This cannot be undone.`;
    const confirmed = await askConfirm({
      title: "Delete connection?",
      message,
      confirmLabel: "Delete connection",
    });
    if (!confirmed) return;
    await deleteConnectionRequest(project.id, id);
    setConnections((prev) => prev.filter((item) => item.id !== id));
  }

  async function handleDeleteParameter(name: string) {
    if (!project) return;
    const impact = await scanReferences("parameter", name);
    const message =
      impact.nodeCount > 0
        ? `Parameter "$${name}" is referenced by ${describeReferenceImpact(
            impact,
          )}.\n\nDeleting it will break runs until those references are removed or updated. You can undo this with Undo (Ctrl+Z).`
        : `Delete parameter "$${name}"? You can undo this with Undo (Ctrl+Z).`;
    const confirmed = await askConfirm({
      title: "Delete parameter?",
      message,
      confirmLabel: "Delete parameter",
    });
    if (!confirmed) return;
    pushHistory();
    setParameters((prev) => prev.filter((param) => param.name !== name));
  }

  function updateParameters(next: FlowParameter[]) {
    pushHistory("params");
    setParameters(next);
  }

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

  // Guard the window against closing with unsaved flow edits.
  useEffect(() => {
    if (!project) return;
    const hasDirty = tabs.some((tab) => (tab.key === activeTabKey ? isDirty : tab.dirty));
    if (!hasDirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [project, tabs, activeTabKey, isDirty]);

  // Once the flow diverges from the last run, drop run-derived node/edge
  // decorations so the UI never presents old schemas/signals as current.
  useEffect(() => {
    if (!resultsStale) return;
    setNodes((prev) => {
      let changed = false;
      const next = prev.map((node) => {
        const data = node.data;
        if (
          data.schema === undefined &&
          data.signalIn === undefined &&
          data.signalOut === undefined &&
          data.signalOuts === undefined &&
          data.lastInserted === undefined &&
          data.lastExecuted === undefined &&
          data.lastRowsAffected === undefined &&
          data.lastWritten === undefined
        ) {
          return node;
        }
        changed = true;
        return {
          ...node,
          data: {
            ...data,
            schema: undefined,
            signalIn: undefined,
            signalOut: undefined,
            signalOuts: undefined,
            lastInserted: undefined,
            lastExecuted: undefined,
            lastRowsAffected: undefined,
            lastWritten: undefined,
          },
        };
      });
      return changed ? next : prev;
    });
    setEdges((prev) => {
      let changed = false;
      const next = prev.map((edge) => {
        if (edge.targetHandle !== "voidIn" || edge.style === undefined) return edge;
        changed = true;
        const { style: _drop, ...rest } = edge;
        return rest;
      });
      return changed ? next : prev;
    });
  }, [resultsStale, setNodes, setEdges]);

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
              runInputs,
              savedId,
              savedSnapshot,
              dirty: isDirty,
              selectedId,
              lastRun,
              lastRunKey,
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
    runInputs,
    savedId,
    savedSnapshot,
    isDirty,
    selectedId,
    lastRun,
    lastRunKey,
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
    undo: () => {},
    redo: () => {},
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      if (!mod) return;
      const key = event.key.toLowerCase();
      const target = event.target as HTMLElement | null;
      const editable =
        !!target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable);
      if (key === "z" && !editable) {
        event.preventDefault();
        if (event.shiftKey) shortcutActionsRef.current.redo();
        else shortcutActionsRef.current.undo();
      } else if (key === "y" && !editable) {
        event.preventDefault();
        shortcutActionsRef.current.redo();
      } else if (key === "s") {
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
      runInputs,
      savedId,
      savedSnapshot,
      dirty: isDirty,
      selectedId,
      lastRun,
      lastRunKey,
      runError,
      showResults,
      resultsTab,
    };
  }

  function loadTabIntoActiveState(tab: FlowTab) {
    setNodes(tab.nodes);
    setEdges(tab.edges);
    setParameters(tab.parameters);
    setRunInputs(tab.runInputs);
    setFlowName(tab.name);
    setSavedId(tab.savedId);
    setSavedSnapshot(tab.savedSnapshot);
    setSelectedId(tab.selectedId);
    setLastRun(tab.lastRun);
    setLastRunKey(tab.lastRunKey);
    setRunError(tab.runError);
    setShowResults(tab.showResults);
    setResultsTab(tab.resultsTab);
    setSaveError(null);
    clearHistory();
  }

  function resetWorkspaceState() {
    setTabs([]);
    setActiveTabKey(null);
    setUploads([]);
    setConnections([]);
    setSavedFlows([]);
    setFlowDefinitions({});
    setNodes([]);
    setEdges([]);
    setParameters([]);
    setRunInputs({});
    setFlowName("Untitled flow");
    setSavedId(null);
    setSavedSnapshot(null);
    setSelectedId(null);
    setLastRun(null);
    setLastRunKey(null);
    setRunError(null);
    setShowResults(false);
    setResultsTab("preview");
    setSaveError(null);
    clearHistory();
  }

  async function refreshProjects() {
    setProjects(await fetchProjects());
  }

  async function openProject(target: Project): Promise<boolean> {
    try {
      const [files, conns, all, saved] = await Promise.all([
        fetchFiles(target.id),
        fetchConnections(target.id),
        fetchProjects(),
        loadSavedFlows(target.id),
      ]);
      const { summaries, definitions } = saved;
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
      setFlowDefinitions(definitions);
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
      !(await askConfirm({
        title: "Open another project?",
        message: `Discard unsaved changes in ${dirtyCount} flow${
          dirtyCount === 1 ? "" : "s"
        } and open another project?`,
        confirmLabel: "Discard changes",
      }))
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
        !(await askConfirm({
          title: "Create a new project?",
          message: `Discard unsaved changes in ${dirtyCount} flow${
            dirtyCount === 1 ? "" : "s"
          } and create a new project?`,
          confirmLabel: "Discard changes",
        }))
      ) {
        return;
      }
    }
    setNewProjectName("");
    setNewProjectError(null);
    setNewProjectOpen(true);
  }

  async function submitCreateNewProject() {
    const trimmed = newProjectName.trim();
    if (!trimmed) {
      setNewProjectError("Enter a project name.");
      return;
    }
    setCreatingProject(true);
    setNewProjectError(null);
    setProjectError(null);
    try {
      const created = await createProjectRequest({ name: trimmed });
      if (await openProject(created)) {
        setNewProjectOpen(false);
        setProjectPickerOpen(false);
      } else {
        setNewProjectError("Could not open the new project. Check the API server and try again.");
      }
    } catch (err) {
      setNewProjectError(err instanceof Error ? err.message : "Could not create project");
    } finally {
      setCreatingProject(false);
    }
  }

  async function closeProject() {
    if (!project) return;
    const dirtyCount = dirtyTabCount();
    if (
      dirtyCount > 0 &&
      !(await askConfirm({
        title: "Close project?",
        message: `Discard unsaved changes in ${dirtyCount} flow${
          dirtyCount === 1 ? "" : "s"
        } and close this project?`,
        confirmLabel: "Discard changes",
      }))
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
      !(await askConfirm({
        title: "Delete project?",
        message: `Delete project "${
          target?.name ?? "Untitled project"
        }"? Its uploaded files, connections, and saved flows will be removed. This cannot be undone.`,
        confirmLabel: "Delete project",
      }))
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
    const { summaries, definitions } = await loadSavedFlows(project.id);
    setSavedFlows(summaries);
    setFlowDefinitions(definitions);
  }

  async function saveCurrentFlow(): Promise<boolean> {
    if (!project) return false;
    setSaving(true);
    setSaveError(null);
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
      setSaveError(err instanceof Error ? err.message : "Save failed");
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

  async function closeFlowTab(key: string) {
    const tab = tabs.find((item) => item.key === key);
    if (!tab) return;
    const active = key === activeTabKey;
    const dirty = active ? isDirty : tab.dirty;
    const name = active ? flowName : tab.name;
    if (
      dirty &&
      !(await askConfirm({
        title: "Close flow?",
        message: `Discard unsaved changes to "${name || "Untitled flow"}"?`,
        confirmLabel: "Discard changes",
      }))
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
      !(await askConfirm({
        title: "Delete saved flow?",
        message: `Delete saved flow "${name}"?${
          dirty ? " Unsaved changes will also be lost." : ""
        } This cannot be undone.`,
        confirmLabel: "Delete flow",
      }))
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
          n.data.kind === "dbQuery" ||
          n.data.kind === "dbTable" ||
          n.data.kind === "insert" ||
          n.data.kind === "executeSql",
      )
      .map((n) => {
        const connectionId = (n.data.flowData as { connectionId?: string }).connectionId;
        const name = connectionId ? connectionsById.get(connectionId)?.name : undefined;
        return connectionId && name ? { connectionId, name } : null;
      })
      .filter((s): s is { connectionId: string; name: string } => s !== null);
    const flowRefs = collectFlowClosure(serializedFlow, flowDefinitions, flowNameById);
    const fileObj = {
      format: "polar-sextant-flow" as const,
      version: 1 as const,
      name,
      flow: serializedFlow,
      positions,
      ...(sources.length > 0 ? { sources } : {}),
      ...(connectionRefs.length > 0 ? { connections: connectionRefs } : {}),
      ...(flowRefs.length > 0 ? { flows: flowRefs } : {}),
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
    let flowsMeta:
      | Array<{ flowId: string; name: string; flow?: Flow }>
      | undefined;

    const asFile = FlowFileSchema.safeParse(parsed);
    if (asFile.success) {
      name = asFile.data.name;
      flow = asFile.data.flow;
      filePositions = asFile.data.positions;
      sourcesMeta = asFile.data.sources;
      connectionsMeta = asFile.data.connections;
      flowsMeta = asFile.data.flows;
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
          if (
            n.type !== "dbQuery" &&
            n.type !== "dbTable" &&
            n.type !== "insert" &&
            n.type !== "executeSql"
          ) {
            return n;
          }
          const currentConnectionId = n.data.connectionId;
          const meta = connectionsMeta!.find((m) => m.connectionId === currentConnectionId);
          const mapped = meta ? byConnectionName.get(meta.name) : undefined;
          if (!mapped || mapped === currentConnectionId) return n;
          return n.type === "dbQuery"
            ? { ...n, data: { connectionId: mapped, query: n.data.query } }
            : n.type === "dbTable"
              ? { ...n, data: { ...n.data, connectionId: mapped } }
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

    // Remap referenced saved flows by name; recreate missing ones from the
    // exported closure (dependency order: callees before callers).
    if (flowsMeta && flowsMeta.length > 0) {
      const byName = new Map(savedFlows.map((saved) => [saved.name, saved.id]));
      const idMap = new Map<string, string>();
      for (const entry of flowsMeta) {
        const entryName = entry.name.trim();
        const existing = entryName ? byName.get(entryName) : undefined;
        if (existing) idMap.set(entry.flowId, existing);
      }
      try {
        let created = false;
        for (const entry of flowsMeta) {
          if (idMap.has(entry.flowId) || !entry.flow) continue;
          const entryName = entry.name.trim() || "Imported flow";
          const existing = byName.get(entryName);
          if (existing) {
            idMap.set(entry.flowId, existing);
            continue;
          }
          if (!project) throw new Error("No project loaded.");
          const saved = await saveFlowRequest(project.id, {
            name: entryName,
            flow: remapFlowReferences(entry.flow, idMap),
          });
          idMap.set(entry.flowId, saved.id);
          byName.set(entryName, saved.id);
          created = true;
        }
        flow = remapFlowReferences(flow, idMap);
        if (created) await refreshSavedFlows();
      } catch (err) {
        surfaceRunError(
          new Error(
            `Import failed: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
        return;
      }
    }

    addImportedFlowTab(name, flow, filePositions);
  }

  function runInputErrorMessage(): string | null {
    const entries = Object.entries(resolvedRunInputs.errors);
    if (entries.length === 0) return null;
    return `Run inputs: ${entries.map(([name, error]) => `$${name} — ${error}`).join("; ")}`;
  }

  function blockOnRunInputErrors(): boolean {
    const message = runInputErrorMessage();
    if (!message) return false;
    setRunError({ message });
    setShowResults(true);
    setResultsTab("errors");
    return true;
  }

  async function downloadResult(format: ExportFormat) {
    if (!project || resultsStale) return;
    if (blockOnRunInputErrors()) return;
    setExporting(true);
    try {
      const { blob, filename } = await exportFlowRequest(
        project.id,
        serializedFlow,
        format,
        resolvedRunInputs.values,
      );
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
    if (blockOnRunInputErrors()) return;
    setRunning(true);
    setShowResults(true);
    setResultsTab("preview");
    const runFlow = serializedFlow;
    const runKey = currentRunKey;
    const runNodes = nodesRef.current;
    const runEdges = edgesRef.current;
    try {
      const result = await runFlowRequest(
        project.id,
        runFlow,
        nodeId,
        defaultPreviewRows,
        resolvedRunInputs.values,
      );
      setLastRun(result);
      setLastRunKey(runKey);
      setRunError(null);
      for (const [resultNodeId, schema] of Object.entries(result.nodeSchemas)) {
        schemaCacheRef.current.set(resultNodeId, {
          signature: nodeSchemaSignature(resultNodeId, runNodes, runEdges),
          schema,
        });
      }
      const signals = result.signals ?? {};
      const signalFor = (
        sourceId: string,
        sourceHandle?: string | null,
      ): boolean | undefined => {
        if (sourceHandle) {
          const portSignals = result.portSignals?.[sourceId];
          if (portSignals && sourceHandle in portSignals) return portSignals[sourceHandle];
        }
        return signals[sourceId];
      };
      const voidEdgesByNode = new Map<
        string,
        Array<{ source: string; sourceHandle?: string | null }>
      >();
      for (const e of edges) {
        if (e.targetHandle === "voidIn") {
          voidEdgesByNode.set(e.target, [
            ...(voidEdgesByNode.get(e.target) ?? []),
            { source: e.source, sourceHandle: e.sourceHandle },
          ]);
        }
      }
      setNodes((prev) =>
        prev.map((n) => {
          const incomingDeps = voidEdgesByNode.get(n.id) ?? [];
          return {
            ...n,
            data: {
              ...n.data,
              schema: result.nodeSchemas[n.id],
              hasError: false,
              signalOut: signals[n.id],
              signalOuts: result.portSignals?.[n.id],
              signalIn: incomingDeps.length
                ? incomingDeps.every(
                    (dep) => signalFor(dep.source, dep.sourceHandle) === true,
                  )
                : undefined,
              lastInserted: result.inserts?.[n.id]?.rows,
              lastExecuted:
                result.executes && n.id in result.executes ? true : undefined,
              lastRowsAffected: result.executes?.[n.id]?.rowsAffected,
              lastWritten: result.writes?.[n.id],
            },
          };
        }),
      );
      setEdges((prev) =>
        prev.map((e) => {
          if (e.targetHandle !== "voidIn") return e;
          const active = signalFor(e.source, e.sourceHandle) !== false;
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
      setLastRunKey(null);
      setNodes((prev) =>
        prev.map((n) => ({
          ...n,
          data: {
            ...n.data,
            schema: undefined,
            hasError: n.id === runErr.nodeId,
            signalIn: undefined,
            signalOut: undefined,
            signalOuts: undefined,
            lastInserted: undefined,
            lastExecuted: undefined,
            lastRowsAffected: undefined,
            lastWritten: undefined,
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
      // Refresh the Sources Vault list after every run: a writeFile node may
      // have added a file (possibly before a later side effect failed).
      try {
        const files = await fetchFiles(project.id);
        if (activeProjectIdRef.current === project.id) setUploads(files);
      } catch {
        // The periodic refresh will retry the vault list.
      }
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
      if (project && activeTabKey) void closeFlowTab(activeTabKey);
    },
    openProject: () => setProjectPickerOpen(true),
    newProject: () => void createNewProject(),
    undo,
    redo,
  };

  const confirmDialog = (
    <Modal
      opened={confirmRequest !== null}
      onClose={() => settleConfirm(false)}
      title={confirmRequest?.title}
      centered
      size="sm"
      closeButtonProps={{ "aria-label": "Close" }}
    >
      {confirmRequest && (
        <Stack gap="sm">
          <Text size="sm" style={{ whiteSpace: "pre-line" }}>
            {confirmRequest.message}
          </Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={() => settleConfirm(false)}>
              Cancel
            </Button>
            <Button
              color={confirmRequest.color ?? "red"}
              onClick={() => settleConfirm(true)}
            >
              {confirmRequest.confirmLabel ?? "Confirm"}
            </Button>
          </Group>
        </Stack>
      )}
    </Modal>
  );

  const trimmedPaletteQuery = paletteQuery.trim().toLowerCase();
  const visiblePaletteCategories = PALETTE_CATEGORIES.map((category) => ({
    ...category,
    kinds: category.kinds.filter((kind) =>
      KIND_META[kind].label.toLowerCase().includes(trimmedPaletteQuery),
    ),
  })).filter((category) => category.kinds.length > 0);
  const saveStatus = saving
    ? "Saving…"
    : saveError
      ? "Not saved"
      : isDirty
        ? "Unsaved changes"
        : "Saved";
  const runErrorSummary = runError ? describeRunError(runError, nodes) : null;

  const newProjectDialog = (
    <Modal
      opened={newProjectOpen}
      onClose={() => setNewProjectOpen(false)}
      title="New project"
      centered
      closeButtonProps={{ "aria-label": "Close" }}
    >
      <Stack gap="sm">
        <TextInput
          label="Project name"
          placeholder="e.g. Q4 invoices"
          value={newProjectName}
          onChange={(event) => setNewProjectName(event.currentTarget.value)}
          error={newProjectError ? plainErrorMessage(newProjectError) : null}
          autoFocus
          onKeyDown={(event) => {
            if (event.key === "Enter") void submitCreateNewProject();
          }}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={() => setNewProjectOpen(false)}>
            Cancel
          </Button>
          <Button loading={creatingProject} onClick={() => void submitCreateNewProject()}>
            Create project
          </Button>
        </Group>
      </Stack>
    </Modal>
  );

  if (!project) {
    return (
      <>
        <div style={{ minHeight: "100dvh" }} />
        <ProjectPickerDialog
          opened
          onClose={() => undefined}
          projects={projects}
          apiOnline={apiOnline}
          error={projectError ? plainErrorMessage(projectError) : null}
          creating={creatingProject}
          closable={false}
          onCreate={() => void createNewProject()}
          onOpen={(id) => void openProjectFromPicker(id)}
          onDelete={(id) => void removeProject(id)}
        />
        {newProjectDialog}
        {confirmDialog}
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
      aside={{
        width: 300,
        breakpoint: "sm",
        collapsed: { desktop: !inspectorOpened, mobile: !inspectorOpened },
      }}
      padding={0}
      resize={resize}
    >
      <AppShell.Header>
        <Group h="100%" px="md" gap="xs" wrap="nowrap">
          <ActionIcon
            variant="subtle"
            color="gray"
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
          <img
            src="/polar-sextant.svg"
            alt=""
            width={24}
            height={24}
            draggable={false}
            style={{ display: "block", flexShrink: 0 }}
          />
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
                leftSection={<IconFolderPlus size={14} stroke={1.75} />}
                onClick={() => void createNewProject()}
              >
                New project
              </Menu.Item>
              <Menu.Item
                leftSection={<IconFolderOpen size={14} stroke={1.75} />}
                onClick={() => setProjectPickerOpen(true)}
              >
                Open project…
              </Menu.Item>
              <Menu.Item
                leftSection={<IconPencil size={14} stroke={1.75} />}
                onClick={openRenameProject}
              >
                Rename project…
              </Menu.Item>
              <Menu.Item
                leftSection={MENU_ICON_SPACER}
                onClick={() => void closeProject()}
              >
                Close project
              </Menu.Item>
              <Menu.Divider />
              <Menu.Item
                leftSection={<IconSettings size={14} stroke={1.75} />}
                onClick={() => setSettingsOpen(true)}
              >
                Settings…
              </Menu.Item>
              <Menu.Item
                component="a"
                href={CONTACT_MAILTO}
                leftSection={<IconMail size={14} stroke={1.75} />}
              >
                Contact support
              </Menu.Item>
              <Menu.Divider />
              <Menu.Item
                color="red"
                leftSection={MENU_ICON_SPACER}
                onClick={() => void removeProject(project.id)}
              >
                Delete project…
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
                leftSection={<IconFilePlus size={14} stroke={1.75} />}
                onClick={createAndActivateNewFlow}
              >
                New flow
              </Menu.Item>
              <Menu.Item
                leftSection={<IconFolderOpen size={14} stroke={1.75} />}
                rightSection={<Text size="xs" c="dimmed">Ctrl+O</Text>}
                onClick={() => setFlowPickerOpen(true)}
              >
                Open flow…
              </Menu.Item>
              <Menu.Item
                leftSection={<IconDeviceFloppy size={14} stroke={1.75} />}
                rightSection={<Text size="xs" c="dimmed">Ctrl+S</Text>}
                disabled={!isDirty}
                onClick={() => void saveCurrentFlow()}
              >
                Save flow
              </Menu.Item>
              <Menu.Item
                leftSection={MENU_ICON_SPACER}
                onClick={() => {
                  if (activeTabKey) void closeFlowTab(activeTabKey);
                }}
              >
                Close flow
              </Menu.Item>
              <Menu.Divider />
              <Menu.Item
                leftSection={<IconPlayerPlayFilled size={14} />}
                onClick={() => void execute()}
              >
                Run flow
              </Menu.Item>
              <Menu.Item
                leftSection={MENU_ICON_SPACER}
                disabled={!selectedNode}
                onClick={() => {
                  if (selectedNode) void execute(selectedNode.id);
                }}
              >
                Preview selected node
              </Menu.Item>
              <Menu.Item
                leftSection={<IconTrash size={14} stroke={1.75} />}
                disabled={nodes.length === 0 && edges.length === 0}
                onClick={() => void clearGraph()}
              >
                Clear graph
              </Menu.Item>
              <Menu.Item
                color="red"
                leftSection={MENU_ICON_SPACER}
                disabled={savedId === null}
                onClick={() => {
                  if (savedId) void deleteFlowById(savedId);
                }}
              >
                Delete flow…
              </Menu.Item>
              <Menu.Divider />
              <Menu.Item
                leftSection={<IconFileImport size={14} stroke={1.75} />}
                onClick={() => importRef.current?.click()}
              >
                Import flow…
              </Menu.Item>
              <Menu.Item
                leftSection={<IconFileExport size={14} stroke={1.75} />}
                onClick={exportFlowFile}
              >
                Export flow
              </Menu.Item>
              <Menu.Item
                leftSection={<IconCode size={14} stroke={1.75} />}
                onClick={() => {
                  setShowResults(true);
                  setResultsTab("code");
                }}
              >
                Export code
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
          <Tooltip label="Flow name — edit to rename" withArrow>
            <TextInput
              aria-label="Flow name"
              placeholder="Flow name"
              value={flowName}
              onChange={(e) => setFlowName(e.currentTarget.value)}
              w={160}
              size="xs"
              leftSection={<IconPencil size={14} stroke={1.75} />}
            />
          </Tooltip>
          {(savedId !== null || isDirty) && (
            <Text
              size="xs"
              c={saveError ? "red" : "dimmed"}
              fw={isDirty || saveError ? 600 : 400}
              aria-live="polite"
              style={{ whiteSpace: "nowrap" }}
            >
              {saveStatus}
            </Text>
          )}
          <Group ml="auto" gap="xs" wrap="nowrap">
            <Group gap={2} wrap="nowrap">
              <ActionIcon
                variant="subtle"
                color="gray"
                aria-label="Undo"
                title="Undo (Ctrl+Z)"
                disabled={!canUndo}
                onClick={undo}
              >
                <IconArrowBackUp size={16} stroke={1.75} />
              </ActionIcon>
              <ActionIcon
                variant="subtle"
                color="gray"
                aria-label="Redo"
                title="Redo (Ctrl+Shift+Z)"
                disabled={!canRedo}
                onClick={redo}
              >
                <IconArrowForwardUp size={16} stroke={1.75} />
              </ActionIcon>
            </Group>
            <Tooltip
              label="Add at least one node to run the flow"
              disabled={hasNodes}
              withArrow
            >
              <span style={{ display: "inline-flex" }}>
                <Button
                  leftSection={<IconPlayerPlayFilled size={16} />}
                  onClick={() => void execute()}
                  loading={running}
                  disabled={!hasNodes}
                >
                  Run flow
                </Button>
              </span>
            </Tooltip>
            <Tooltip
              label="No unsaved changes"
              disabled={isDirty || saving}
              withArrow
            >
              <span style={{ display: "inline-flex" }}>
                <Button
                  variant={isDirty ? "light" : "default"}
                  color={isDirty ? "blue" : undefined}
                  leftSection={<IconDeviceFloppy size={16} stroke={1.75} />}
                  loading={saving}
                  disabled={!isDirty}
                  onClick={() => void saveCurrentFlow()}
                >
                  Save flow
                </Button>
              </span>
            </Tooltip>
            <Button
              variant={showResults ? "light" : "subtle"}
              color="gray"
              leftSection={<IconLayoutBottombar size={16} stroke={1.75} />}
              onClick={() => setShowResults((v) => !v)}
            >
              {showResults ? "Hide preview" : "Show preview"}
            </Button>
            <ActionIcon
              variant="subtle"
              color="gray"
              aria-label={inspectorOpened ? "Hide inspector" : "Show inspector"}
              aria-expanded={inspectorOpened}
              title={inspectorOpened ? "Hide inspector" : "Show inspector"}
              onClick={() => setInspectorOpened((v) => !v)}
            >
              {inspectorOpened ? (
                <IconLayoutSidebarRightCollapse size={16} stroke={1.75} />
              ) : (
                <IconLayoutSidebarRightExpand size={16} stroke={1.75} />
              )}
            </ActionIcon>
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
            <input
              ref={uploadInputRef}
              type="file"
              accept={UPLOAD_ACCEPT.join(",")}
              hidden
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) void handleDrop([file]);
              }}
            />
          </Group>
        </Group>
      </AppShell.Header>

      <AppShell.Navbar p="xs">
        <Stack gap="xs" h="100%" style={{ minHeight: 0 }}>
          {apiOnline === false && (
            <Alert color="yellow" variant="light" title="API server offline" p="xs">
              <Text size="xs">
                Start it with <code>npm run dev</code> (both servers) or <code>npm run dev:api</code>.
              </Text>
            </Alert>
          )}
          <Tabs
            value={leftTab}
            onChange={(value) => setLeftTab(value ?? "nodes")}
            variant="default"
            style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}
          >
            <Tabs.List grow mb="xs" style={{ flexShrink: 0 }}>
              <Tabs.Tab value="nodes" style={{ paddingInline: 6 }}>
                Nodes
              </Tabs.Tab>
              <Tabs.Tab
                value="sources"
                title="Uploaded files and database connections"
                style={{ paddingInline: 6 }}
              >
                Sources
              </Tabs.Tab>
              <Tabs.Tab
                value="params"
                title="Flow parameters"
                style={{ paddingInline: 6 }}
              >
                Parameters
              </Tabs.Tab>
            </Tabs.List>

            <Tabs.Panel value="nodes" style={{ flex: 1, minHeight: 0 }}>
              <Stack gap="xs" h="100%" style={{ minHeight: 0 }}>
                <Group justify="space-between" wrap="nowrap">
                  <Text fw={600}>Add node</Text>
                  <Tooltip
                    multiline
                    maw={260}
                    position="right"
                    withArrow
                    label="Click a node type to add it, or drag it onto the canvas. Drag from a node's right handle to connect. Join takes a second input on its lower-left (right) handle. Select an edge or node and press Delete to remove it."
                  >
                    <ActionIcon
                      variant="subtle"
                      color="gray"
                      aria-label="Node palette help"
                      title="Node palette help"
                    >
                      <IconInfoCircle size={16} stroke={1.75} />
                    </ActionIcon>
                  </Tooltip>
                </Group>
                <TextInput
                  aria-label="Search nodes"
                  placeholder="Search nodes…"
                  leftSection={<IconSearch size={14} stroke={1.75} />}
                  value={paletteQuery}
                  onChange={(e) => setPaletteQuery(e.currentTarget.value)}
                  style={{ flexShrink: 0 }}
                />
                <ScrollArea style={{ flex: 1, minHeight: 0 }} offsetScrollbars>
                  <div style={{ paddingBottom: "var(--mantine-spacing-xs)" }}>
                    {visiblePaletteCategories.length === 0 ? (
                      <Text size="sm" c="dimmed">
                        No nodes match “{paletteQuery.trim()}”.
                      </Text>
                    ) : (
                      <Accordion
                        multiple
                        value={
                          trimmedPaletteQuery
                            ? visiblePaletteCategories.map((category) => category.id)
                            : paletteOpen
                        }
                        onChange={(value) => setPaletteOpen(value)}
                      >
                        {visiblePaletteCategories.map((category) => (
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
                                  const disabledReason =
                                    kind === "source"
                                      ? uploads.length === 0
                                        ? "Upload a data file in Sources first."
                                        : null
                                      : kind === "excelSource"
                                        ? !hasExcelUpload
                                          ? "Upload an Excel (.xlsx) file in Sources first."
                                          : null
                                        : (kind === "dbQuery" ||
                                              kind === "dbTable" ||
                                              kind === "insert" ||
                                              kind === "executeSql") &&
                                            connections.length === 0
                                          ? "Add a database connection in Sources first."
                                          : null;
                                  const Icon = KIND_ICONS[kind];
                                  const button = (
                                    <Button
                                      key={kind}
                                      variant="default"
                                      justify="flex-start"
                                      leftSection={
                                        <Icon
                                          size={16}
                                          stroke={1.75}
                                          style={{
                                            color: `var(--mantine-color-${KIND_META[kind].color}-6)`,
                                          }}
                                        />
                                      }
                                      aria-disabled={disabledReason ? "true" : undefined}
                                      draggable={!disabledReason}
                                      onDragStart={(e) => onPaletteDragStart(e, kind)}
                                      style={{
                                        cursor: disabledReason ? "not-allowed" : "grab",
                                        opacity: disabledReason ? 0.55 : 1,
                                      }}
                                      onClick={() => {
                                        if (!disabledReason) addNode(kind);
                                      }}
                                    >
                                      {KIND_META[kind].label}
                                    </Button>
                                  );
                                  return disabledReason ? (
                                    <Tooltip
                                      key={kind}
                                      label={disabledReason}
                                      withArrow
                                      position="right"
                                      withinPortal
                                    >
                                      {button}
                                    </Tooltip>
                                  ) : (
                                    button
                                  );
                                })}
                              </Stack>
                            </Accordion.Panel>
                          </Accordion.Item>
                        ))}
                      </Accordion>
                    )}
                  </div>
                </ScrollArea>
              </Stack>
            </Tabs.Panel>

            <Tabs.Panel value="sources" style={{ flex: 1, minHeight: 0 }}>
              <ScrollArea h="100%" offsetScrollbars>
                <SourcesVault
                  uploads={uploads}
                  connections={connections}
                  uploading={uploading}
                  uploadError={uploadError}
                  onDropFiles={(files) => void handleDrop(files)}
                  onRejectFile={() =>
                    setUploadError("File rejected: unsupported type or over the 50 MB limit.")
                  }
                  onDownloadFile={handleDownloadFile}
                  onDeleteFile={handleDeleteFile}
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
                  onDeleteConnection={handleDeleteConnection}
                  onTestDraft={(input) => {
                    if (!project) return Promise.reject(new Error("No project loaded."));
                    return testConnectionRequest(project.id, input);
                  }}
                  onTestStored={(id) => {
                    if (!project) return Promise.reject(new Error("No project loaded."));
                    return testStoredConnectionRequest(project.id, id);
                  }}
                />
              </ScrollArea>
            </Tabs.Panel>

            <Tabs.Panel value="params" style={{ flex: 1, minHeight: 0 }}>
              <ScrollArea h="100%" offsetScrollbars>
                <Stack gap="md">
                  <ParametersPanel
                    parameters={parameters}
                    usedNames={usedParameterNames}
                    onChange={updateParameters}
                    onRequestDelete={handleDeleteParameter}
                  />
                  <Divider />
                  <RunInputsPanel
                    parameters={parameters}
                    drafts={runInputs}
                    errors={resolvedRunInputs.errors}
                    onChange={setRunInputs}
                  />
                </Stack>
              </ScrollArea>
            </Tabs.Panel>
          </Tabs>
        </Stack>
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
              rightColumnNames={rightInputColumnsFor(selectedNode.id)}
              inputSchema={inputSchemaFor(selectedNode.id)}
              onApply={applyNodeData}
              onDescriptionChange={setNodeDescription}
              onPreview={(id) => void execute(id)}
              onDelete={deleteNode}
              previewLoading={running}
              savedFlows={savedFlows}
              flowDefinitions={flowDefinitions}
            />
          ) : (
            <Stack gap="sm">
              <Text fw={600}>Flow overview</Text>
              {nodes.length > 0 && (
                <Stack gap={4}>
                  <Text size="xs" fw={600} c="dimmed">
                    NODES ({nodes.length})
                  </Text>
                  {nodes.map((node) => {
                    const kind = node.data.kind;
                    const Icon = KIND_ICONS[kind];
                    const summary = summarizeFlowData(
                      kind,
                      node.data.flowData as Record<string, unknown>,
                      uploadsById,
                      connectionsById,
                      flowNameById,
                    );
                    return (
                      <UnstyledButton
                        key={node.id}
                        aria-label={`Select ${nodeDisplayName(node.id, nodes)}`}
                        onClick={() => {
                          setNodes((prev) =>
                            prev.map((n) => ({ ...n, selected: n.id === node.id })),
                          );
                          setSelectedId(node.id);
                          focusNode(node.id);
                        }}
                        style={{
                          padding: "6px 8px",
                          borderRadius: "var(--mantine-radius-sm)",
                          border: "1px solid var(--mantine-color-default-border)",
                        }}
                      >
                        <Group gap="xs" wrap="nowrap">
                          <Icon
                            size={16}
                            stroke={1.75}
                            style={{
                              flexShrink: 0,
                              color: `var(--mantine-color-${KIND_META[kind].color}-6)`,
                            }}
                          />
                          <Stack gap={0} miw={0} flex={1}>
                            <Text size="sm" fw={600} lineClamp={1}>
                              {KIND_META[kind].label}
                            </Text>
                            <Text size="xs" c="dimmed" lineClamp={1}>
                              {summary || "—"}
                            </Text>
                          </Stack>
                        </Group>
                      </UnstyledButton>
                    );
                  })}
                </Stack>
              )}
              <Divider />
              <Stack gap={4}>
                <Group justify="space-between">
                  <Text size="xs" c="dimmed">
                    Nodes
                  </Text>
                  <Text size="xs" c="dimmed">
                    {nodes.length}
                  </Text>
                </Group>
                <Group justify="space-between">
                  <Text size="xs" c="dimmed">
                    Edges
                  </Text>
                  <Text size="xs" c="dimmed">
                    {edges.length}
                  </Text>
                </Group>
                <Group justify="space-between">
                  <Text size="xs" c="dimmed">
                    Parameters
                  </Text>
                  <Text size="xs" c="dimmed">
                    {parameters.length}
                  </Text>
                </Group>
              </Stack>
            </Stack>
          )}
        </ScrollArea>
      </AppShell.Aside>

      <AppShell.Main style={{ display: "flex", flexDirection: "column", height: "calc(100dvh - 44px)" }}>
        {saveError && (
          <Alert
            color="red"
            variant="light"
            p="xs"
            radius={0}
            style={{ flexShrink: 0 }}
          >
            <Group gap="xs" justify="space-between" wrap="nowrap">
              <Stack gap={2} miw={0}>
                <Text size="sm">Save failed — {plainErrorMessage(saveError)}</Text>
                <details>
                  <summary
                    style={{
                      cursor: "pointer",
                      fontSize: "var(--mantine-font-size-xs)",
                      color: "var(--mantine-color-dimmed)",
                    }}
                  >
                    Technical details
                  </summary>
                  <Text
                    size="xs"
                    component="pre"
                    style={{ whiteSpace: "pre-wrap", margin: "4px 0 0" }}
                  >
                    {saveError}
                  </Text>
                </details>
              </Stack>
              <Group gap={4} wrap="nowrap">
                <Button
                  size="xs"
                  variant="subtle"
                  color="red"
                  loading={saving}
                  onClick={() => void saveCurrentFlow()}
                >
                  Retry
                </Button>
                <ActionIcon
                  variant="subtle"
                  color="red"
                  aria-label="Dismiss save error"
                  title="Dismiss save error"
                  onClick={() => setSaveError(null)}
                >
                  <IconX size={14} />
                </ActionIcon>
              </Group>
            </Group>
          </Alert>
        )}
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
            variant="default"
            style={{ flex: 1, minWidth: 0 }}
          >
            <Scroller>
              <Tabs.List style={{ flexWrap: "nowrap" }}>
                {tabs.map((tab) => {
                  const active = tab.key === activeTabKey;
                  const name = active ? flowName : tab.name;
                  const dirty = active ? isDirty : tab.dirty;
                  const displayName = name || "Untitled flow";
                  return (
                    <Group key={tab.key} gap={2} wrap="nowrap" style={{ flexShrink: 0 }}>
                      <Tabs.Tab
                        value={tab.key}
                        rightSection={
                          dirty ? (
                            <span
                              style={{
                                fontSize: "var(--mantine-font-size-xs)",
                                fontWeight: 500,
                                marginInlineStart: 2,
                              }}
                            >
                              Unsaved
                            </span>
                          ) : undefined
                        }
                      >
                        {displayName}
                      </Tabs.Tab>
                      <ActionIcon
                        variant="subtle"
                        color="gray"
                        aria-label={`Close ${displayName}`}
                        title={`Close ${displayName}`}
                        onClick={() => void closeFlowTab(tab.key)}
                      >
                        <IconX size={14} stroke={1.75} />
                      </ActionIcon>
                    </Group>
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
          sizes={splitterSizes}
          style={{ flex: 1, minHeight: 0 }}
          step="10px"
          shiftStep="50px"
          handleColor="gray.3"
          onSizeChange={(sizes) => {
            setSplitterSizes(sizes);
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
                onNodesChange={handleNodesChange}
                onEdgesChange={handleEdgesChange}
                onConnect={onConnect}
                onConnectEnd={onConnectEnd}
                onNodeDragStart={handleNodeDragStart}
                isValidConnection={isValidConnection}
                deleteKeyCode={["Backspace", "Delete"]}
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
              {nodes.length === 0 && (
                <div
                  style={{
                    position: "absolute",
                    inset: 0,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    padding: "var(--mantine-spacing-lg)",
                    pointerEvents: "none",
                  }}
                >
                  <Stack
                    align="center"
                    gap="xs"
                    maw={340}
                    p="lg"
                    style={{
                      pointerEvents: "auto",
                      textAlign: "center",
                      background: "var(--mantine-color-body)",
                      border: "1px solid var(--mantine-color-default-border)",
                      borderRadius: "var(--mantine-radius-md)",
                    }}
                  >
                    <Text fw={600}>Upload a data file to begin</Text>
                    <Text size="sm" c="dimmed">
                      or choose a node type in the Nodes panel to start from scratch.
                    </Text>
                    <Button
                      variant="light"
                      leftSection={<IconFileUpload size={16} stroke={1.75} />}
                      loading={uploading}
                      onClick={() => uploadInputRef.current?.click()}
                    >
                      Upload data file
                    </Button>
                  </Stack>
                </div>
              )}
              <div
                role="group"
                aria-label="Port type legend"
                style={{
                  position: "absolute",
                  right: 12,
                  bottom: 12,
                  display: "flex",
                  alignItems: "center",
                  gap: 10,
                  padding: "4px 8px",
                  borderRadius: "var(--mantine-radius-sm)",
                  border: "1px solid var(--mantine-color-default-border)",
                  background: "var(--mantine-color-body)",
                  pointerEvents: "none",
                  zIndex: 3,
                }}
              >
                {(Object.keys(PORT_TYPE_META) as Array<keyof typeof PORT_TYPE_META>).map(
                  (type) => (
                    <Group key={type} gap={4} wrap="nowrap">
                      <PortGlyph type={type} size={12} withIcon={false} />
                      <Text size="xs" c="dimmed">
                        {PORT_TYPE_META[type].label}
                      </Text>
                    </Group>
                  ),
                )}
              </div>
              {connectionNotice && (
                <Alert
                  color="yellow"
                  variant="light"
                  p="xs"
                  withCloseButton
                  closeButtonLabel="Dismiss connection message"
                  onClose={() => setConnectionNotice(null)}
                  style={{
                    position: "absolute",
                    top: 12,
                    left: "50%",
                    transform: "translateX(-50%)",
                    width: "min(440px, calc(100% - 24px))",
                    zIndex: 6,
                    pointerEvents: "auto",
                  }}
                >
                  <Text size="sm">{connectionNotice}</Text>
                </Alert>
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
                    {nodeDisplayName(lastRun.previewedNodeId, nodes)} · {lastRun.timingMs} ms
                  </Badge>
                )}
                {resultsStale && (
                  <Badge color="yellow" variant="light" ml="sm" my="auto">
                    Stale
                  </Badge>
                )}
              </Tabs.List>

              <Tabs.Panel value="preview" style={{ flex: 1, minHeight: 0 }}>
                <Stack h="100%" gap={0}>
                  {lastRun ? (
                    <>
                      {resultsStale && (
                        <Stack gap={4} px="sm" pt="xs" style={{ flexShrink: 0 }}>
                          <Alert color="yellow" variant="light" p="xs">
                            <Text size="xs">
                              Results are stale — the flow changed since this run. Rerun to
                              refresh; export is disabled until then.
                            </Text>
                          </Alert>
                        </Stack>
                      )}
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
                          stale={resultsStale}
                          truncation={
                            lastRun.truncated
                              ? {
                                  rows: lastRun.preview.rows.length,
                                  totalRows: lastRun.totalRows,
                                  limit: effectivePreviewLimit,
                                  onChangeLimit: () => setSettingsOpen(true),
                                }
                              : undefined
                          }
                          onExport={(format) => void downloadResult(format)}
                        />
                      </div>
                    </>
                  ) : (
                    <Text p="md" c="dimmed">
                      Run the flow (or preview a node) to see its result here.
                    </Text>
                  )}
                </Stack>
              </Tabs.Panel>

              <Tabs.Panel value="code" style={{ flex: 1, minHeight: 0 }}>
                <CodePanel
                  flow={serializedFlow}
                  uploads={uploads}
                  connections={connections}
                  parameterValues={resolvedRunInputs.values}
                  flowDefinitions={flowDefinitions}
                />
              </Tabs.Panel>

              <Tabs.Panel value="schema" style={{ flex: 1, minHeight: 0 }}>
                <ScrollArea h="100%" p="sm">
                  {lastRun ? (
                    <Stack gap="xs">
                      {resultsStale && (
                        <Alert color="yellow" variant="light" p="xs">
                          <Text size="xs">
                            Schema results are stale — the flow changed since this run. Rerun
                            to refresh.
                          </Text>
                        </Alert>
                      )}
                      <Stack gap="xs" style={{ opacity: resultsStale ? 0.55 : 1 }}>
                        {Object.entries(lastRun.nodeSchemas).map(([nodeId, schema]) => (
                          <Group key={nodeId} gap="xs" align="flex-start">
                            <Text size="sm" fw={600} w={110}>
                              {nodeDisplayName(nodeId, nodes)}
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
                    </Stack>
                  ) : (
                    <Text c="dimmed">Node schemas appear here after a run.</Text>
                  )}
                </ScrollArea>
              </Tabs.Panel>

              <Tabs.Panel value="errors" style={{ flex: 1, minHeight: 0 }}>
                <ScrollArea h="100%" p="sm">
                  {runError && runErrorSummary ? (
                    <Alert color="red" variant="light" title={runErrorSummary.title}>
                      <Stack gap="xs">
                        <Text size="sm">{runErrorSummary.next}</Text>
                        <details>
                          <summary
                            style={{
                              cursor: "pointer",
                              fontSize: "var(--mantine-font-size-xs)",
                              color: "var(--mantine-color-dimmed)",
                            }}
                          >
                            Technical details
                          </summary>
                          <Text
                            size="xs"
                            component="pre"
                            style={{ whiteSpace: "pre-wrap", margin: "4px 0 0" }}
                          >
                            {runErrorSummary.raw}
                          </Text>
                        </details>
                      </Stack>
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
        error={projectError ? plainErrorMessage(projectError) : null}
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

      {confirmDialog}

      {newProjectDialog}

      <Modal
        opened={renameProjectOpen}
        onClose={() => setRenameProjectOpen(false)}
        title="Rename project"
        centered
        closeButtonProps={{ "aria-label": "Close" }}
      >
        <Stack gap="sm">
          <TextInput
            label="Project name"
            placeholder="Untitled project"
            value={renameProjectDraft}
            onChange={(e) => setRenameProjectDraft(e.currentTarget.value)}
            error={renameProjectError ? plainErrorMessage(renameProjectError) : null}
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
