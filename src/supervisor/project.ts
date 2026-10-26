import { realpath } from "node:fs/promises";
import { gitOutputPath } from "../git.js";
import { researchTask } from "../task/index.js";
import { fail } from "../util.js";
import type { Store } from "../store/index.js";
import {
  researchOwnerState,
  requireSupervisorCommandCleanup,
} from "./processes.js";
import { reconcileStoppedResearch } from "./recovery.js";

export async function projectIdentity(repo: string): Promise<string> {
  return realpath(
    await gitOutputPath(repo, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]),
  );
}

/** Shared by frontend preflight and the Supervisor's atomic ownership claim. */
export function projectConflictMessage(
  researchId: string,
  ownerUnknown: boolean,
): string {
  if (ownerUnknown)
    return `Cannot confirm that research ${researchId} in this Git project has stopped. Inspect its Supervisor process before starting another research; its process state is unknown.`;
  return `This Git project already has a running research: ${researchId}. Use /evoresearch attach ${researchId} to connect; stop it before starting another.`;
}

/** Prepare an ownership check; run the returned claim inside the startup transaction. */
export async function projectClaim(
  store: Store,
  researchId: string,
): Promise<() => void> {
  const common = await projectIdentity(
    researchTask(store.getResearch(researchId)).repo,
  );
  const key = "project_owner:" + common;
  const previous = store.metadata<string>(key);
  const ownerIdentity = (
    research: ReturnType<Store["getResearch"]> | undefined,
  ) =>
    JSON.stringify([
      research?.supervisor_pid,
      research?.supervisor_start_identity,
      research?.supervisor_instance_id,
    ]);
  if (previous && previous !== researchId)
    await reconcileStoppedResearch(store, previous);
  const previousOwner = previous ? store.getResearch(previous) : undefined;
  if (previous !== researchId && previousOwner) {
    const owner = await researchOwnerState(previousOwner);
    if (owner !== "stopped")
      fail(
        projectConflictMessage(previousOwner.research_id, owner === "unknown"),
      );
  }
  return () => {
    if (
      store.metadata<string>(key) !== previous ||
      (previous &&
        ownerIdentity(store.getResearch(previous)) !==
          ownerIdentity(previousOwner))
    )
      fail(
        "Another research is starting in this Git project; run /evoresearch start again.",
      );
    if (previous) requireSupervisorCommandCleanup(store, previous);
    store.setMetadata(key, researchId);
  };
}
