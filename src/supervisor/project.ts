import { realpath } from "node:fs/promises";
import { git } from "../git.js";
import { researchTask } from "../task/index.js";
import { fail } from "../util.js";
import type { Store } from "../store/index.js";
import { researchOwnerState } from "./lifecycle.js";

export async function projectIdentity(repo: string): Promise<string> {
  return realpath(
    (
      await git(repo, [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ])
    ).trim(),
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
  const previousOwner = previous ? store.getResearch(previous) : undefined;
  const ownerIdentity = (research: typeof previousOwner) =>
    JSON.stringify([
      research?.process_id,
      research?.process_start_identity,
      research?.instance_id,
    ]);
  if (
    previous &&
    previous !== researchId &&
    (await researchOwnerState(store.getResearch(previous))) !== "stopped"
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
