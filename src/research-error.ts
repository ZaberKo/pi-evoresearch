import type { ResearchError } from "./protocol/index.js";
import { errorMessage } from "./util.js";
export function researchError(
  source: ResearchError["source"],
  operation: string,
  error: unknown,
): ResearchError {
  return {
    source,
    operation,
    occurred_at: new Date().toISOString(),
    message: errorMessage(error),
  };
}
