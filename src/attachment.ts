import { processIdentity } from "./process/identity.js";
import { inspectProcess } from "./process/state.js";
import type { Store } from "./store/index.js";
import { fail, id } from "./util.js";

interface AttachmentOwner {
  pid: number;
  start_identity: string | null;
  nonce: string;
}

// Extension reloads share the same frontend owner; Supervisor/role processes
// never claim attachments. The nonce also distinguishes owners when PID
// creation identities are unavailable on a best-effort platform.
const key = Symbol.for("pi-evoresearch:attachment-owner");
const root = globalThis as typeof globalThis & {
  [key]?: Promise<AttachmentOwner>;
};
const owner = () =>
  (root[key] ??= processIdentity(process.pid).then((start) => ({
    pid: process.pid,
    start_identity: start,
    nonce: id(),
  })));
export const attachmentKey = (researchId: string) =>
  "attachment_owner:" + researchId;

/** Cleanup may close its own viewer, but cannot close a viewer in another Pi. */
export async function checkCleanupAttachment(
  store: Store,
  researchId: string,
  localId?: string,
) {
  const current = store.metadata<AttachmentOwner>(attachmentKey(researchId));
  if (!current) return;
  if (localId === researchId && current.nonce === (await owner()).nonce) return;
  if ((await inspectProcess(current.pid, current.start_identity)) !== "exited")
    fail(
      `Research ${researchId} is attached. Run /evoresearch detach in the attached Pi before cleaning it.`,
    );
}

/** Returns whether this call acquired a new attachment. A failed connection
 * releases only a new claim, preserving an existing attachment in this Pi.
 */
export async function claimAttachment(
  store: Store,
  researchId: string,
): Promise<boolean> {
  store.getResearch(researchId);
  const self = await owner();
  const key = attachmentKey(researchId);
  for (;;) {
    const previous = store.metadata<AttachmentOwner>(key);
    if (previous?.nonce === self.nonce) return false;
    if (
      previous &&
      (await inspectProcess(previous.pid, previous.start_identity)) !== "exited"
    )
      fail(
        "This research is attached to another Pi. Detach there or exit that Pi before attaching here.",
      );
    const claimed = store.immediate(() => {
      // The liveness probe awaits I/O. Check again under the write lock so
      // simultaneous claimants cannot replace each other's ownership.
      if (store.metadata<AttachmentOwner>(key)?.nonce !== previous?.nonce)
        return false;
      if (previous) store.revokeResearchAdminTokens(researchId);
      store.setMetadata(key, self);
      return true;
    });
    if (claimed) return true;
  }
}

export async function releaseAttachment(
  store: Store,
  researchId: string,
): Promise<void> {
  const self = await owner();
  store.immediate(() => {
    const key = attachmentKey(researchId);
    if (store.metadata<AttachmentOwner>(key)?.nonce === self.nonce)
      store.deleteMetadata(key);
  });
}
