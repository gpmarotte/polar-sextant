import type {
  FlowParameter,
  FlowParameterType,
  FlowParameterValue,
  ParameterValues,
} from "@polar-sextant/flow";

/** Raw text overrides keyed by input parameter name (per open flow tab). */
export type RunInputDrafts = Record<string, string>;

const NUMBER_TEXT = /^-?\d+(\.\d+)?$/;

/** Display a typed parameter value as editable text (lists comma-separated). */
export function formatParameterValue(value: FlowParameterValue): string {
  if (Array.isArray(value)) return value.join(", ");
  return String(value);
}

/**
 * Parse editable text under a parameter type. Strings pass through
 * unchanged; numbers require a finite decimal; booleans accept `true` /
 * `false`; lists split on commas, trim, and drop empty entries.
 */
export function parseParameterText(
  type: FlowParameterType,
  text: string,
): FlowParameterValue | null {
  switch (type) {
    case "string":
      return text;
    case "number": {
      const trimmed = text.trim();
      return NUMBER_TEXT.test(trimmed) ? Number(trimmed) : null;
    }
    case "boolean": {
      const trimmed = text.trim();
      return trimmed === "true" ? true : trimmed === "false" ? false : null;
    }
    case "string[]":
      return text
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part !== "");
    case "number[]": {
      const parts = text
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part !== "");
      return parts.every((part) => NUMBER_TEXT.test(part))
        ? parts.map(Number)
        : null;
    }
  }
}

export interface ResolvedRunInputs {
  /** Effective value for every declared input (override or default). */
  values: ParameterValues;
  /** Per-parameter parse errors for invalid drafts. */
  errors: Record<string, string>;
}

/**
 * Resolve the current run-input drafts against the flow's declared inputs.
 * Only parameters with `input: true` participate; drafts left over for
 * other names are ignored.
 */
export function resolveRunInputs(
  parameters: readonly FlowParameter[],
  drafts: RunInputDrafts,
): ResolvedRunInputs {
  const values: ParameterValues = {};
  const errors: Record<string, string> = {};
  for (const param of parameters) {
    if (param.input !== true) continue;
    const draft = drafts[param.name];
    if (draft === undefined) {
      values[param.name] = param.defaultValue;
      continue;
    }
    const parsed = parseParameterText(param.type, draft);
    if (parsed === null) {
      errors[param.name] = `Value does not match type "${param.type}".`;
      continue;
    }
    values[param.name] = parsed;
  }
  return { values, errors };
}
