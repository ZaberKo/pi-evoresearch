import type { Research } from "../protocol/index.js";

/** Shutdown keeps proposal/pause state intact; the stopped Researcher marks a closed run. */
export function isResearchStopped(
  research: Pick<Research, "researcher_status">,
): boolean {
  return research.researcher_status === "stopped";
}
