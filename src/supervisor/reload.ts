import type { Store, Mutation } from "../store/index.js";
import { fail, id } from "../util.js";
import {
  researcherContextKey,
  type ResearcherContext,
} from "./researcher-context.js";

/** Prepare a fresh Researcher context after the previous owner was reconciled. */
export function prepareResearchReload(
  store: Store,
  researchId: string,
  mutation?: Mutation,
): void {
  const prepare = (m: Mutation) => {
    const research = m.research;
    if (research.supervisor_pid !== null)
      fail("The previous research owner has not been reconciled.");
    const oldContext = store.metadata<ResearcherContext>(
      researcherContextKey(researchId),
    );
    const source = research.researcher_session ?? oldContext?.source ?? null;
    const notice =
      "The user has started this previously stopped research again. " +
      "Continue from the summary and current records. " +
      "Interrupted Workers and Reviewers have not been restarted.";
    store.setMetadata(researcherContextKey(researchId), {
      request_id: id(),
      kind: "reload",
      source: source?.leaf_id ? source : null,
      notice,
    } satisfies ResearcherContext);
    research.researcher_session = null;
    research.researcher_status = "starting";
    return {};
  };
  if (mutation) prepare(mutation);
  else store.mutate(researchId, "research_reload_requested", prepare);
}
