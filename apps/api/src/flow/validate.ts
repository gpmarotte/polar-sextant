import {
  PORTS,
  defaultSourcePort,
  extractSqlParameterRefs,
  filterValueParamName,
  implicitFlowResultNodeId,
  isSideEffectNodeKind,
  parameterValueMatchesType,
  sanitizeWriteFileName,
} from "@polar-sextant/flow";
import type {
  Flow,
  FlowEdge,
  FlowNode,
  FlowParameter,
  OutputNode,
  ParameterValues,
} from "@polar-sextant/flow";
import { FlowError } from "./errors.js";

/** An edge with both handles resolved to concrete port ids. */
export interface ResolvedEdge extends FlowEdge {
  sourceHandle: string;
  targetHandle: string;
}

export interface ValidatedFlow {
  flow: Flow;
  nodeById: Map<string, FlowNode>;
  /** Incoming edges per node id (target = key), in flow order. */
  incoming: Map<string, FlowEdge[]>;
  /** All edges with handles resolved against `PORTS`. */
  edges: ResolvedEdge[];
  /** Node ids in topological execution order. */
  topoOrder: string[];
  /** First declared output node, when the flow has any (outputs are optional). */
  outputId?: string;
  /**
   * Node whose frame is the flow's table result: the first declared output
   * node when present, else the last table-producing node in topological
   * order. Undefined when the flow produces no table (e.g. executeSql-only).
   */
  resultNodeId?: string;
  /** Flow-global parameters keyed by name (filter/split/if `$param` refs). */
  parameters: Map<string, FlowParameter>;
  /** Validated callee graphs for `runFlow` nodes, keyed by caller node id. */
  runFlowCallees: Map<string, ValidatedFlow>;
  /** Validated callee graphs for `forEachRow` nodes, keyed by caller node id. */
  forEachRowCallees: Map<string, ValidatedFlow>;
}

/** Ops whose parameter must be a `string[]`/`number[]` list. */
const LIST_PARAM_OPS: ReadonlySet<string> = new Set(["in"]);
/** Ops whose parameter must be a scalar `string`. */
const STRING_PARAM_OPS: ReadonlySet<string> = new Set([
  "contains",
  "notContains",
  "startsWith",
  "endsWith",
]);

function duplicates(values: string[]): string | undefined {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) return value;
    seen.add(value);
  }
  return undefined;
}

/**
 * Structural graph validation beyond the zod schema: unique ids, edge
 * endpoints, port existence + type compatibility + per-port arity (from
 * `PORTS`), acyclicity, every node connected upstream of an output (when
 * the flow has outputs), and known source files. Output nodes are
 * optional — when absent, the flow result is its last table-producing
 * node in topological order. Multiple outputs are allowed; run/export
 * target the first declared.
 *
 * `sources` resolves `source` node vault references (upload registry and
 * connection vault in prod).
 * `parameterValues` overrides the defaults of parameters declared with
 * `input: true`; the returned `parameters` map holds the effective values
 * used by filters, splits, and SQL templates.
 * Column-level checks that need a frame are left to execution, where they
 * surface attributed to the failing node.
 */
export interface SourceChecks {
  fileExists: (fileId: string) => boolean;
  connectionExists: (connectionId: string) => boolean;
  /** Resolve a saved flow by id (for `runFlow` nodes); absent means none are available. */
  getFlow?: (flowId: string) => Flow | undefined;
}

export function validateFlow(
  flow: Flow,
  sources: SourceChecks,
  parameterValues?: ParameterValues,
): ValidatedFlow {
  return validateFlowInternal(flow, sources, parameterValues, []);
}

function validateFlowInternal(
  flow: Flow,
  sources: SourceChecks,
  parameterValues: ParameterValues | undefined,
  flowStack: readonly string[],
): ValidatedFlow {
  const parameters = new Map<string, FlowParameter>();
  const runFlowCallees = new Map<string, ValidatedFlow>();
  const forEachRowCallees = new Map<string, ValidatedFlow>();
  for (const param of flow.parameters ?? []) {
    if (parameters.has(param.name)) {
      throw new FlowError(400, `Duplicate parameter "$${param.name}".`);
    }
    parameters.set(param.name, param);
  }

  for (const [name, value] of Object.entries(parameterValues ?? {})) {
    const param = parameters.get(name);
    if (!param) {
      throw new FlowError(
        400,
        `Run input "$${name}" does not match any declared parameter.`,
      );
    }
    if (param.input !== true) {
      throw new FlowError(
        400,
        `Parameter "$${name}" is not declared as a run input (set "input" on the parameter).`,
      );
    }
    if (!parameterValueMatchesType(param.type, value)) {
      throw new FlowError(
        400,
        `Run input "$${name}" does not match parameter type "${param.type}".`,
      );
    }
    parameters.set(name, { ...param, defaultValue: value });
  }

  const nodeById = new Map<string, FlowNode>();
  for (const node of flow.nodes) {
    if (nodeById.has(node.id)) {
      throw new FlowError(400, `Duplicate node id "${node.id}".`, node.id);
    }
    nodeById.set(node.id, node);
  }

  const outputs = flow.nodes.filter((n): n is OutputNode => n.type === "output");
  const outputId = outputs[0]?.id;

  /**
   * Resolve and recursively validate the callee of a `runFlow` or
   * `forEachRow` node. Literal/param bindings are resolved to placeholder
   * values for static callee validation; forEachRow column bindings use the
   * callee parameter's declared default here because row values are only
   * known at execution time (the engine re-validates with actual overrides
   * per row).
   */
  const validateCalleeCall = (
    node: Extract<FlowNode, { type: "runFlow" | "forEachRow" }>,
  ): ValidatedFlow => {
    const label = node.type === "runFlow" ? "Run Flow" : "For Each Row";
    const flowId = node.data.flowId;
    const calleeFlow = sources.getFlow?.(flowId);
    if (!calleeFlow) {
      throw new FlowError(
        400,
        `${label} node "${node.id}" references unknown saved flow "${flowId}" (save it or pick another flow).`,
        node.id,
      );
    }
    if (flowStack.includes(flowId)) {
      throw new FlowError(
        400,
        `${label} node "${node.id}" creates a cycle between saved flows: ${[...flowStack, flowId].join(" → ")}.`,
        node.id,
      );
    }
    const bindings = node.data.bindings ?? {};
    const calleeParameterList = calleeFlow.parameters ?? [];
    const calleeParamByName = new Map(
      calleeParameterList.map((param) => [param.name, param]),
    );
    for (const bindingName of Object.keys(bindings)) {
      const calleeParam = calleeParamByName.get(bindingName);
      if (!calleeParam) {
        throw new FlowError(
          400,
          `${label} node "${node.id}" binds unknown parameter "$${bindingName}" of flow "${flowId}".`,
          node.id,
        );
      }
      if (calleeParam.input !== true) {
        throw new FlowError(
          400,
          `${label} node "${node.id}" binds parameter "$${bindingName}" of flow "${flowId}", which is not declared as an input parameter.`,
          node.id,
        );
      }
    }
    const overrides: ParameterValues = {};
    for (const calleeParam of calleeParameterList) {
      if (calleeParam.input !== true) continue;
      const binding = bindings[calleeParam.name];
      if (!binding) {
        throw new FlowError(
          400,
          `${label} node "${node.id}" is missing a binding for input parameter "$${calleeParam.name}" of flow "${flowId}".`,
          node.id,
        );
      }
      if (binding.kind === "literal") {
        if (!parameterValueMatchesType(calleeParam.type, binding.value)) {
          throw new FlowError(
            400,
            `${label} node "${node.id}" binding for "$${calleeParam.name}" of flow "${flowId}" must match parameter type "${calleeParam.type}".`,
            node.id,
          );
        }
        overrides[calleeParam.name] = binding.value;
      } else if (binding.kind === "param") {
        const callerParam = parameters.get(binding.name);
        if (!callerParam) {
          throw new FlowError(
            400,
            `${label} node "${node.id}" binding for "$${calleeParam.name}" of flow "${flowId}" references unknown parameter "$${binding.name}" (define it in the Parameters panel).`,
            node.id,
          );
        }
        if (callerParam.type !== calleeParam.type) {
          throw new FlowError(
            400,
            `${label} node "${node.id}" binding for "$${calleeParam.name}" of flow "${flowId}" references parameter "$${binding.name}" of type "${callerParam.type}", expected "${calleeParam.type}".`,
            node.id,
          );
        }
        overrides[calleeParam.name] = callerParam.defaultValue;
      } else if (node.type === "forEachRow" && binding.kind === "column") {
        if (calleeParam.type === "string[]" || calleeParam.type === "number[]") {
          throw new FlowError(
            400,
            `For Each Row node "${node.id}" binding for "$${calleeParam.name}" of flow "${flowId}" cannot read list parameter type "${calleeParam.type}" from a row column.`,
            node.id,
          );
        }
        // Static validation only needs a type-correct placeholder; the actual
        // cell value is resolved (and type-checked) per input row at runtime.
        overrides[calleeParam.name] = calleeParam.defaultValue;
      } else {
        throw new FlowError(
          400,
          `${label} node "${node.id}" has an invalid binding for "$${calleeParam.name}".`,
          node.id,
        );
      }
    }
    let callee: ValidatedFlow;
    try {
      callee = validateFlowInternal(calleeFlow, sources, overrides, [
        ...flowStack,
        flowId,
      ]);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new FlowError(
        400,
        `${label} node "${node.id}" failed: ${message}`,
        node.id,
      );
    }
    if (!callee.resultNodeId) {
      throw new FlowError(
        400,
        `${label} node "${node.id}" references flow "${flowId}", which has no table result to return (add a table-producing node or an output node).`,
        node.id,
      );
    }
    return callee;
  };

  const incoming = new Map<string, FlowEdge[]>(
    flow.nodes.map((n) => [n.id, [] as FlowEdge[]]),
  );
  const incomingPortCounts = new Map<string, number>();
  const resolvedEdges: ResolvedEdge[] = [];
  const seenEdges = new Set<string>();
  for (const edge of flow.edges) {
    const sourceNode = nodeById.get(edge.source);
    if (!sourceNode) {
      throw new FlowError(400, `Edge references unknown source node "${edge.source}".`, edge.source);
    }
    const targetNode = nodeById.get(edge.target);
    if (!targetNode) {
      throw new FlowError(400, `Edge references unknown target node "${edge.target}".`, edge.target);
    }
    if (targetNode.type === "source" || targetNode.type === "dbQuery" || targetNode.type === "dbTable") {
      throw new FlowError(400, `Source node "${targetNode.id}" must not have incoming edges.`, targetNode.id);
    }

    const sourcePortId = edge.sourceHandle ?? defaultSourcePort(sourceNode.type)?.id;
    if (!sourcePortId) {
      throw new FlowError(
        400,
        `Node "${sourceNode.id}" (${sourceNode.type}) has no default output port; specify sourceHandle.`,
        sourceNode.id,
      );
    }
    const sourcePort = PORTS[sourceNode.type].outputs.find((p) => p.id === sourcePortId);
    if (!sourcePort) {
      throw new FlowError(
        400,
        `Node "${sourceNode.id}" (${sourceNode.type}) has no output port "${sourcePortId}".`,
        sourceNode.id,
      );
    }

    const targetPortId = edge.targetHandle ?? "main";
    const targetPort = PORTS[targetNode.type].inputs.find((p) => p.id === targetPortId);
    if (!targetPort) {
      throw new FlowError(
        400,
        `Node "${targetNode.id}" (${targetNode.type}) has no input port "${targetPortId}".`,
        targetNode.id,
      );
    }
    if (sourcePort.type !== targetPort.type) {
      throw new FlowError(
        400,
        `Cannot connect ${sourcePort.type} output "${sourcePortId}" of node "${sourceNode.id}" to ${targetPort.type} input "${targetPortId}" of node "${targetNode.id}": port types must match.`,
        targetNode.id,
      );
    }

    const key = `${edge.source}#${sourcePortId}->${edge.target}#${targetPortId}`;
    if (seenEdges.has(key)) {
      throw new FlowError(400, `Duplicate edge ${edge.source} -> ${edge.target}.`, edge.target);
    }
    seenEdges.add(key);

    const resolved: ResolvedEdge = {
      ...edge,
      sourceHandle: sourcePortId,
      targetHandle: targetPortId,
    };
    resolvedEdges.push(resolved);
    incoming.get(edge.target)!.push(resolved);
    const portKey = `${edge.target}#${targetPortId}`;
    incomingPortCounts.set(portKey, (incomingPortCounts.get(portKey) ?? 0) + 1);
  }

  for (const node of flow.nodes) {
    if (node.type === "source" && !sources.fileExists(node.data.fileId)) {
      throw new FlowError(
        400,
        `Source node "${node.id}" references unknown file "${node.data.fileId}" (upload it again).`,
        node.id,
      );
    }
    if (node.type === "excelSource" && !sources.fileExists(node.data.fileId)) {
      throw new FlowError(
        400,
        `Excel source node "${node.id}" references unknown file "${node.data.fileId}" (upload it again).`,
        node.id,
      );
    }
    if (node.type === "dbQuery" && !sources.connectionExists(node.data.connectionId)) {
      throw new FlowError(
        400,
        `Source query node "${node.id}" references unknown connection "${node.data.connectionId}" (add it in the Sources vault).`,
        node.id,
      );
    }
    if (node.type === "dbTable" && !sources.connectionExists(node.data.connectionId)) {
      throw new FlowError(
        400,
        `Table/View source node "${node.id}" references unknown connection "${node.data.connectionId}" (add it in the Sources vault).`,
        node.id,
      );
    }
    if (node.type === "insert" && !sources.connectionExists(node.data.connectionId)) {
      throw new FlowError(
        400,
        `Insert node "${node.id}" references unknown connection "${node.data.connectionId}" (add it in the Sources vault).`,
        node.id,
      );
    }
    if (node.type === "executeSql" && !sources.connectionExists(node.data.connectionId)) {
      throw new FlowError(
        400,
        `Execute SQL node "${node.id}" references unknown connection "${node.data.connectionId}" (add it in the Sources vault).`,
        node.id,
      );
    }
    if (node.type === "writeFile") {
      if (node.data.name.kind === "literal") {
        if (!sanitizeWriteFileName(node.data.name.value)) {
          throw new FlowError(
            400,
            `Write file node "${node.id}" needs a filename that is not empty after removing path and illegal characters.`,
            node.id,
          );
        }
      } else {
        const param = parameters.get(node.data.name.name);
        if (!param) {
          throw new FlowError(
            400,
            `Write file node "${node.id}" references unknown parameter "$${node.data.name.name}" (define it in the Parameters panel).`,
            node.id,
          );
        }
        if (param.type !== "string") {
          throw new FlowError(
            400,
            `Write file node "${node.id}" filename parameter "$${node.data.name.name}" must be a string parameter, not "${param.type}".`,
            node.id,
          );
        }
      }
    }
    if (node.type === "runFlow") {
      runFlowCallees.set(node.id, validateCalleeCall(node));
    }
    if (node.type === "forEachRow") {
      forEachRowCallees.set(node.id, validateCalleeCall(node));
    }

    if (node.type === "dbQuery" || node.type === "executeSql") {
      const text = node.type === "dbQuery" ? node.data.query : node.data.sql;
      const label = node.type === "dbQuery" ? "Source query" : "Execute SQL";
      for (const name of extractSqlParameterRefs(text)) {
        if (!parameters.has(name)) {
          throw new FlowError(
            400,
            `${label} node "${node.id}" references unknown parameter "{{${name}}}" (define "$${name}" in the Parameters panel).`,
            node.id,
          );
        }
      }
    }

    if (node.type === "filter" || node.type === "split" || node.type === "if") {
      for (const condition of node.data.conditions) {
        const paramName = filterValueParamName(condition.value);
        if (paramName === undefined) continue;
        if (condition.op === "isNull" || condition.op === "notNull") {
          throw new FlowError(
            400,
            `Node "${node.id}" (${node.type}) filter op "${condition.op}" on column "${condition.column}" does not take a parameter value.`,
            node.id,
          );
        }
        const param = parameters.get(paramName);
        if (!param) {
          throw new FlowError(
            400,
            `Node "${node.id}" (${node.type}) references unknown parameter "$${paramName}" (define it in the Parameters panel).`,
            node.id,
          );
        }
        const isList = param.type.endsWith("[]");
        if (LIST_PARAM_OPS.has(condition.op) && !isList) {
          throw new FlowError(
            400,
            `Node "${node.id}" (${node.type}) filter op "${condition.op}" on column "${condition.column}" requires a list parameter, but "$${paramName}" is "${param.type}".`,
            node.id,
          );
        }
        if (STRING_PARAM_OPS.has(condition.op) && param.type !== "string") {
          throw new FlowError(
            400,
            `Node "${node.id}" (${node.type}) filter op "${condition.op}" on column "${condition.column}" requires a string parameter, but "$${paramName}" is "${param.type}".`,
            node.id,
          );
        }
        if (!LIST_PARAM_OPS.has(condition.op) && !STRING_PARAM_OPS.has(condition.op) && isList) {
          throw new FlowError(
            400,
            `Node "${node.id}" (${node.type}) filter op "${condition.op}" on column "${condition.column}" requires a scalar parameter, but "$${paramName}" is "${param.type}".`,
            node.id,
          );
        }
      }
    }

    if (node.type === "columnFilter") {
      for (const condition of node.data.conditions) {
        const paramName = filterValueParamName(condition.value);
        if (paramName === undefined) continue;
        const param = parameters.get(paramName);
        if (!param) {
          throw new FlowError(
            400,
            `Node "${node.id}" (columnFilter) references unknown parameter "$${paramName}" (define it in the Parameters tab).`,
            node.id,
          );
        }
        if (param.type !== "string") {
          throw new FlowError(
            400,
            `Node "${node.id}" (columnFilter) rule requires a string parameter, but "$${paramName}" is "${param.type}".`,
            node.id,
          );
        }
      }
    }

    for (const port of PORTS[node.type].inputs) {
      const count = incomingPortCounts.get(`${node.id}#${port.id}`) ?? 0;
      if (port.required && count !== 1) {
        throw new FlowError(
          400,
          `Node "${node.id}" (${node.type}) needs exactly one incoming edge on input "${port.id}", found ${count}.`,
          node.id,
        );
      }
      if (!port.required && port.type !== "void" && count > 1) {
        throw new FlowError(
          400,
          `Node "${node.id}" (${node.type}) input "${port.id}" accepts at most one incoming edge, found ${count}.`,
          node.id,
        );
      }
    }

    if (node.type === "and" || node.type === "or" || node.type === "xor" || node.type === "not") {
      const count = incomingPortCounts.get(`${node.id}#voidIn`) ?? 0;
      if (node.type === "not" && count !== 1) {
        throw new FlowError(
          400,
          `Not node "${node.id}" needs exactly one incoming dependency edge, found ${count}.`,
          node.id,
        );
      }
      if (node.type !== "not" && count === 0) {
        throw new FlowError(
          400,
          `Logic node "${node.id}" (${node.type}) needs at least one incoming dependency edge.`,
          node.id,
        );
      }
    }

    if (node.type === "join") {
      const leftOn = node.data.leftOn ?? [];
      const rightOn = node.data.rightOn ?? [];
      if (leftOn.length !== rightOn.length) {
        throw new FlowError(
          400,
          `Join node "${node.id}" has ${leftOn.length} left key column(s) but ${rightOn.length} right key column(s).`,
          node.id,
        );
      }
      const leftKeys = [...node.data.on, ...leftOn];
      const rightKeys = [...node.data.on, ...rightOn];
      if (leftKeys.length === 0) {
        throw new FlowError(400, `Join node "${node.id}" requires at least one join key.`, node.id);
      }
      const dupLeft = duplicates(leftKeys);
      if (dupLeft) {
        throw new FlowError(
          400,
          `Join node "${node.id}" repeats main-side join key "${dupLeft}".`,
          node.id,
        );
      }
      const dupRight = duplicates(rightKeys);
      if (dupRight) {
        throw new FlowError(
          400,
          `Join node "${node.id}" repeats right-side join key "${dupRight}".`,
          node.id,
        );
      }
    }

    if (node.type === "pivot") {
      const lists: Array<[string, string[]]> = [
        ["index", node.data.index],
        ["on", node.data.on],
        ["values", node.data.values],
      ];
      for (const [label, cols] of lists) {
        const dup = duplicates(cols);
        if (dup) {
          throw new FlowError(400, `Pivot node "${node.id}" repeats ${label} column "${dup}".`, node.id);
        }
      }
      for (let a = 0; a < lists.length; a++) {
        for (let b = a + 1; b < lists.length; b++) {
          const overlap = lists[a]![1].find((c) => lists[b]![1].includes(c));
          if (overlap) {
            throw new FlowError(
              400,
              `Pivot node "${node.id}" lists column "${overlap}" in both "${lists[a]![0]}" and "${lists[b]![0]}".`,
              node.id,
            );
          }
        }
      }
    }

    if (node.type === "unpivot") {
      const dupIndex = duplicates(node.data.index);
      if (dupIndex) {
        throw new FlowError(400, `Unpivot node "${node.id}" repeats index column "${dupIndex}".`, node.id);
      }
      const dupValue = duplicates(node.data.values);
      if (dupValue) {
        throw new FlowError(400, `Unpivot node "${node.id}" repeats value column "${dupValue}".`, node.id);
      }
      const overlap = node.data.index.find((c) => node.data.values.includes(c));
      if (overlap) {
        throw new FlowError(
          400,
          `Unpivot node "${node.id}" lists column "${overlap}" as both an index and a value column.`,
          node.id,
        );
      }
      if (node.data.variableName === node.data.valueName) {
        throw new FlowError(
          400,
          `Unpivot node "${node.id}" variable and value names must differ (both are "${node.data.variableName}").`,
          node.id,
        );
      }
      for (const name of [node.data.variableName, node.data.valueName]) {
        if (node.data.index.includes(name)) {
          throw new FlowError(
            400,
            `Unpivot node "${node.id}" output column "${name}" collides with an index column.`,
            node.id,
          );
        }
      }
    }

    if (node.type === "select") {
      const outNames = node.data.columns.map((c) => c.alias ?? c.name);
      const dup = duplicates(outNames) ?? duplicates(node.data.columns.map((c) => c.name));
      if (dup) {
        throw new FlowError(400, `Select node "${node.id}" repeats column "${dup}".`, node.id);
      }
    }

    if (node.type === "columnPick") {
      const dup = duplicates(node.data.columns);
      if (dup) {
        throw new FlowError(400, `Column Pick node "${node.id}" repeats column "${dup}".`, node.id);
      }
    }

    if (node.type === "insert" && node.data.columns) {
      const dup = duplicates(node.data.columns.map((c) => c.target));
      if (dup) {
        throw new FlowError(
          400,
          `Insert node "${node.id}" repeats target column "${dup}".`,
          node.id,
        );
      }
    }

    if (node.type === "withColumn") {
      const dup = duplicates(node.data.columns.map((c) => c.alias));
      if (dup) {
        throw new FlowError(400, `WithColumn node "${node.id}" repeats alias "${dup}".`, node.id);
      }
    }

    if (node.type === "groupBy") {
      const dupKey = duplicates(node.data.keys);
      if (dupKey) {
        throw new FlowError(400, `GroupBy node "${node.id}" repeats key "${dupKey}".`, node.id);
      }
      const aliases = node.data.aggregations.map((a) => a.alias);
      const dupAlias = duplicates(aliases);
      if (dupAlias) {
        throw new FlowError(400, `GroupBy node "${node.id}" repeats alias "${dupAlias}".`, node.id);
      }
      const collision = aliases.find((a) => node.data.keys.includes(a));
      if (collision) {
        throw new FlowError(
          400,
          `GroupBy node "${node.id}" alias "${collision}" collides with a group key.`,
          node.id,
        );
      }
      for (const agg of node.data.aggregations) {
        if (agg.fn !== "count" && !agg.column) {
          throw new FlowError(
            400,
            `GroupBy node "${node.id}" aggregation "${agg.alias}" (${agg.fn}) requires a column.`,
            node.id,
          );
        }
      }
    }
  }

  // Kahn topological sort (stable in flow-declared order).
  const indegree = new Map(flow.nodes.map((n) => [n.id, incoming.get(n.id)!.length]));
  const outgoing = new Map<string, string[]>(flow.nodes.map((n) => [n.id, [] as string[]]));
  for (const edge of resolvedEdges) outgoing.get(edge.source)!.push(edge.target);

  const orderIndex = new Map(flow.nodes.map((n, i) => [n.id, i]));
  const ready = flow.nodes.filter((n) => indegree.get(n.id) === 0).map((n) => n.id);
  const topoOrder: string[] = [];
  while (ready.length > 0) {
    ready.sort((a, b) => orderIndex.get(a)! - orderIndex.get(b)!);
    const id = ready.shift()!;
    topoOrder.push(id);
    for (const target of outgoing.get(id)!) {
      const next = indegree.get(target)! - 1;
      indegree.set(target, next);
      if (next === 0) ready.push(target);
    }
  }
  if (topoOrder.length !== flow.nodes.length) {
    const remaining = flow.nodes.find((n) => !topoOrder.includes(n.id));
    throw new FlowError(
      400,
      `Flow contains a cycle involving node "${remaining?.id}".`,
      remaining?.id,
    );
  }

  // When the flow has outputs, every node must feed one of them or a
  // terminal side-effect sink (walk incoming edges back from all outputs
  // and sinks). Sinks execute on full runs even when not wired into an
  // output via a void edge. With no output node there is nothing to be
  // orphaned from — disconnected nodes are allowed.
  if (outputs.length > 0) {
    const rootIds = flow.nodes
      .filter(
        (n) => n.type === "output" || isSideEffectNodeKind(n.type),
      )
      .map((n) => n.id);
    const upstream = new Set<string>(rootIds);
    const stack = [...rootIds];
    while (stack.length > 0) {
      const id = stack.pop()!;
      for (const edge of incoming.get(id)!) {
        if (!upstream.has(edge.source)) {
          upstream.add(edge.source);
          stack.push(edge.source);
        }
      }
    }
    const orphan = flow.nodes.find((n) => !upstream.has(n.id));
    if (orphan) {
      throw new FlowError(
        400,
        `Node "${orphan.id}" (${orphan.type}) is not connected to an output or side-effect sink.`,
        orphan.id,
      );
    }
  }

  const resultNodeId =
    outputId ?? implicitFlowResultNodeId(flow.nodes, topoOrder);
  return {
    flow,
    nodeById,
    incoming,
    edges: resolvedEdges,
    topoOrder,
    outputId,
    resultNodeId,
    parameters,
    runFlowCallees,
    forEachRowCallees,
  };
}
