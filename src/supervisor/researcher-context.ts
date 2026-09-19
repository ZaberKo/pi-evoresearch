import type { SessionRef } from "../protocol/index.js";

/** A context transition is identified by its request, never by the refresh count. */
export interface ResearcherContext {
  request_id: string;
  kind: "refresh" | "reload" | "retry";
  source: SessionRef | null;
  notice?: string;
  applied_session_id?: string;
}

export const researcherContextKey = (researchId: string) =>
  "researcher_context:" + researchId;
