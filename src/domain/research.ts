import type { Research } from "../protocol/index.js";

/** Research status is authoritative; a role's status does not define its owner. */
export function isResearchStopped(research: Pick<Research, "status">): boolean {
  return research.status === "stopped";
}
