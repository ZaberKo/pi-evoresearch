import type { Research } from "../protocol/index.js";

/** Research status is authoritative; a role's status does not define its owner. */
export function isResearchStopped(research: Pick<Research, "status">): boolean {
  return research.status === "stopped";
}

/** The UI and backend share the same input admission rule. */
export function canAcceptResearcherInput(
  research: Pick<Research, "status" | "researcher_status">,
): boolean {
  return (
    research.status === "running" &&
    ["running", "idle"].includes(research.researcher_status)
  );
}
