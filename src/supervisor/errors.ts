import { errorMessage } from "../util.js";

/** Framework-owned writes failed: terminate the Agent instead of asking the model to repair them. */
export class AgentStorageError extends Error {
  readonly code = "agent_storage_failed";

  constructor(operation: string, cause: unknown) {
    super(
      `${operation} failed. The Agent must stop; files are left in place and saving will not be retried. ${errorMessage(cause)}`,
      { cause },
    );
    this.name = "AgentStorageError";
  }
}
