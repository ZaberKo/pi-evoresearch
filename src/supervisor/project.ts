import { realpath } from "node:fs/promises";
import { gitOutputPath } from "../git.js";
import { researchTask } from "../task/index.js";
import { fail } from "../util.js";
import type { Store } from "../store/index.js";
import { researchOwnerState, reconcileStoppedResearch } from "./lifecycle.js";

export async function projectIdentity(repo: string): Promise<string> {
  return realpath(
    await gitOutputPath(repo, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]),
  );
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
  const previous = store.setting<string>(key);
  const ownerIdentity = (
    research: ReturnType<Store["getResearch"]> | undefined,
  ) =>
    JSON.stringify([
      research?.process_id,
      research?.process_start_identity,
      research?.instance_id,
    ]);
  if (previous && previous !== researchId)
    await reconcileStoppedResearch(store, previous);
  const previousOwner = previous ? store.getResearch(previous) : undefined;
  if (
    previous !== researchId &&
    previousOwner &&
    (await researchOwnerState(previousOwner)) !== "stopped"
  )
    fail("This Git project already has a running research: " + previous);
  return () => {
    if (
      store.setting<string>(key) !== previous ||
      (previous &&
        ownerIdentity(store.getResearch(previous)) !==
          ownerIdentity(previousOwner))
    )
      fail(
        "Another research is starting in this Git project; run /evoresearch start again.",
      );
    store.setSetting(key, researchId);
  };
}
