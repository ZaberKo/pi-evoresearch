import type { Evaluation } from "../protocol/index.js";
import {
  inspectProcessGroup,
  type ProcessState,
} from "@zaberchann/pi-background-bash/process";
export {
  inspectProcessGroup,
  inspectPosixGroupListing,
  terminateProcessTree,
} from "@zaberchann/pi-background-bash/process";
export async function executionProcessState(
  e: Evaluation,
  neverStarted = false,
  inspect = inspectProcessGroup,
): Promise<ProcessState> {
  if (e.pid === null || e.process_start_identity === null)
    return neverStarted && e.status === "starting" ? "exited" : "unknown";
  return inspect(e.pid, e.process_start_identity);
}
