import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Store } from "../store/index.js";
import type { Research } from "../protocol/index.js";
import { fail, id } from "../util.js";
import {
  researcherContextKey,
  type ResearcherContext,
  type ResearcherForkMode,
} from "./researcher-context.js";

export function setForkResearcherContext(
  store: Store,
  researchId: string,
  parent: Research,
  mode: ResearcherForkMode = "summary",
) {
  const context = store.metadata<ResearcherContext>(
    researcherContextKey(parent.research_id),
  );
  const source =
    context && !context.applied_session_id
      ? (context.source ?? parent.researcher_session)
      : parent.researcher_session;
  const history = source?.leaf_id ? source : null;
  if (mode === "history" && !history)
    fail("The source research has no saved Researcher conversation.");
  const continuation = !history
    ? "the saved results"
    : mode === "history"
      ? "the inherited conversation and saved results"
      : "the summary and saved results";
  const handoff = join(parent.directory, "researcher_handoff.md");
  store.setMetadata(researcherContextKey(researchId), {
    request_id: id(),
    kind: mode === "history" ? "fork_history" : "reload",
    source: history,
    notice:
      "The user started a new branch of research from a stopped research. " +
      `Continue from ${continuation}. The previous Workers and Reviewers remain available as historical records.` +
      (existsSync(handoff) ? "\n\nPrevious research handoff: " + handoff : ""),
  } satisfies ResearcherContext);
}
