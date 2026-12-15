import { realpath } from "node:fs/promises";
import { gitOutputPath } from "../git.js";
import { processIdentity } from "../process/identity.js";
import { inspectProcess } from "../process/state.js";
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

const ownerKey = (common: string) => "project_owner:" + common;
const cleanupKey = (common: string) => "project_cleanup:" + common;
type CleanupOwner = { pid: number; start: string | null };

// A Pi process can exit in the middle of cleanup. Only release its claim when
// the same owner is still recorded after checking the process identity.
export async function checkCleanupOwner(store: Store, common: string) {
  const key = cleanupKey(common);
  const owner = store.metadata<CleanupOwner>(key);
  if (owner && (await inspectProcess(owner.pid, owner.start)) === "exited")
    store.immediate(() => {
      const current = store.metadata<CleanupOwner>(key);
      if (current?.pid === owner.pid && current.start === owner.start)
        store.deleteMetadata(key);
    });
  requireNoCleanup(store, common);
}

export function requireNoCleanup(store: Store, common: string) {
  if (store.metadata(cleanupKey(common)))
    fail(
      "This Git project is being cleaned up. Wait for cleanup to finish and try again.",
    );
}

export async function claimCleanup(store: Store, common: string) {
  await checkCleanupOwner(store, common);
  const owner = { pid: process.pid, start: await processIdentity(process.pid) };
  store.immediate(() => {
    requireNoCleanup(store, common);
    store.setMetadata(cleanupKey(common), owner);
  });
  return () => store.deleteMetadata(cleanupKey(common));
}

/** A cleaned run has already passed the process checks. Future starts need no handoff from it. */
export function recordProjectCleanup(
  store: Store,
  common: string,
  ids: Set<string>,
) {
  store.immediate(() => {
    for (const id of ids) store.markResearchCleaned(id);
    const key = ownerKey(common);
    const previous = store.metadata<string>(key);
    if (previous && ids.has(previous)) store.deleteMetadata(key);
  });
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
  const key = ownerKey(common);
  await checkCleanupOwner(store, common);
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
    requireNoCleanup(store, common);
    if (store.researchCleaned(researchId))
      fail("The research files have been cleaned up. Start a new research.");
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
