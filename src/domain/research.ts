import type { Research, ResearchUsage, Snapshot } from "../protocol/index.js";

export function combinedResearchUsage(
  current: ResearchUsage | null | undefined,
  prior: ResearchUsage | undefined,
): ResearchUsage | null | undefined {
  if (!prior) return current;
  if (!current) return { ...prior, incomplete: true };
  const input = prior.input + current.input;
  const output = prior.output + current.output;
  const cache_read = prior.cache_read + current.cache_read;
  const cache_write = prior.cache_write + current.cache_write;
  const prompt = input + cache_read + cache_write;
  return {
    input,
    output,
    cache_read,
    cache_write,
    total_tokens: prompt + output,
    cache_hit_rate: prompt ? cache_read / prompt : null,
    incomplete: current.incomplete || prior.incomplete,
  };
}

export function researchElapsed(snapshot: Snapshot, endpoint: number | null) {
  return endpoint === null
    ? null
    : (snapshot.prior?.elapsed ?? 0) +
        Math.max(0, endpoint - snapshot.research.created_at);
}

export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60
    ? s + "s"
    : s < 3600
      ? Math.floor(s / 60) + "m " + (s % 60) + "s"
      : Math.floor(s / 3600) + "h " + Math.floor((s % 3600) / 60) + "m";
}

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
