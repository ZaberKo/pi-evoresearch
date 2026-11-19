import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Store } from "../store/index.js";
import type { Research } from "../protocol/index.js";
import { id } from "../util.js";
import {
  researcherContextKey,
  type ResearcherContext,
} from "./researcher-context.js";

export function setForkResearcherContext(
  store: Store,
  researchId: string,
  parent: Research,
) {
  const context = store.metadata<ResearcherContext>(
    researcherContextKey(parent.research_id),
  );
  const source =
    context && !context.applied_session_id
      ? (context.source ?? parent.researcher_session)
      : parent.researcher_session;
  const handoff = join(parent.directory, "researcher_handoff.md");
  store.setMetadata(researcherContextKey(researchId), {
    request_id: id(),
    kind: "reload",
    source: source?.leaf_id ? source : null,
    notice:
      "The user started a new branch of research from a stopped research. " +
      "Continue from the summary and saved results. The previous Workers and Reviewers remain available as historical records." +
      (existsSync(handoff) ? "\n\nPrevious research handoff: " + handoff : ""),
  } satisfies ResearcherContext);
}
