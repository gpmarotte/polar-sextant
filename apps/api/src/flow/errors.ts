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
