import { HttpError } from "../errors.js";

/** Flow validation/execution error, attributed to a node when known. */
export class FlowError extends HttpError {
  constructor(
    status: number,
    message: string,
    public nodeId?: string,
  ) {
    super(status, message);
  }
}

/** Error-message label for a node: id + type, plus its optional description. */
export function nodeErrorLabel(node: {
  id: string;
  type: string;
  description?: string;
}): string {
  const description = (node.description ?? "").replace(/\s+/g, " ").trim();
  return description
    ? `Node "${node.id}" (${node.type} — "${description}")`
    : `Node "${node.id}" (${node.type})`;
}
