import { readRecordedSession } from "../pi/session-records.js";
import type { SessionLogPage } from "../protocol/index.js";
import { buildSessionProjection } from "@earendil-works/pi-coding-agent";
import type { Store } from "../store/index.js";
import { fail } from "../util.js";
import {
  projectionContextEntries,
  sessionBranch,
} from "../pi/context-entries.js";
import { recordedSessionDisplay } from "../pi/session-display.js";

export async function readSessionLog(
  store: Store,
  researchId: string,
  options: {
    target: string;
    seq?: number;
    view: string;
    before: string | null;
  },
): Promise<SessionLogPage> {
  if (!["history", "context"].includes(options.view))
    fail("Unknown session view");
  const snapshot = store.snapshot(researchId, options.seq);
  const target = options.target;
  let ref = snapshot.research.researcher_session;
  if (target.startsWith("review:")) {
    const review = snapshot.reviews.find(
      (r) => r.review_id === target.slice(7),
    );
    if (!review) fail("Unknown review at this point", "not_found");
    ref = review.session;
  } else if (target !== "researcher") {
    const workerId = target.startsWith("reviewer:") ? target.slice(9) : target;
    const worker = snapshot.workers.find((w) => w.worker_id === workerId);
    if (!worker) fail("Unknown session target", "not_found");
    ref = target.startsWith("reviewer:")
      ? (snapshot.reviews.findLast(
          (review) => review.worker_id === workerId && review.session,
        )?.session ?? null)
      : worker.session;
  }
  if (!ref)
    return {
      model: null,
      display: null,
      entries: [],
      total: 0,
      next_before: null,
      path: null,
      system_prompt: null,
    };
  const { manager } = readRecordedSession(ref, snapshot.research.directory);
  const entries = manager.getEntries();
  const branch = sessionBranch(entries, ref.leaf_id);
  const prompt = branch.findLast(
    (entry) =>
      entry.type === "custom" &&
      entry.customType === "evoresearch.system_prompt",
  );
  const projection = buildSessionProjection(branch);
  const visible =
    options.view === "context" ? projectionContextEntries(projection) : entries;
  const before =
    options.before === null ? visible.length : Number(options.before);
  if (!Number.isSafeInteger(before) || before < 0 || before > visible.length)
    fail("Invalid session page cursor");
  const start = Math.max(0, before - 100);
  return {
    display: recordedSessionDisplay(entries, ref.leaf_id),
    model: projection.model
      ? projection.model.provider + "/" + projection.model.modelId
      : null,
    entries: visible.slice(start, before),
    total: visible.length,
    next_before: start || null,
    path: ref.file_path,
    system_prompt:
      prompt?.type === "custom" && typeof prompt.data === "string"
        ? prompt.data
        : null,
  };
}
