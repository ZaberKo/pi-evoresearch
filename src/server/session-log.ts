import type { SessionLogPage } from "../protocol/index.js";
import { open } from "node:fs/promises";
import { createInterface } from "node:readline";
import {
  buildSessionProjection,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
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
  let target = options.target;
  const reviewRound = target.startsWith("review:");
  let ref = snapshot.research.researcher_session;
  if (target.startsWith("review:")) {
    const review = snapshot.reviews.find(
      (r) => r.review_id === target.slice(7),
    );
    if (!review) fail("Unknown review at this point", "not_found");
    target = "reviewer:" + review.worker_id;
    ref = review.session;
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
  } else if (target !== "researcher") {
    const workerId = target.startsWith("reviewer:") ? target.slice(9) : target;
    const worker = snapshot.workers.find((w) => w.worker_id === workerId);
    if (!worker) fail("Unknown session target", "not_found");
    ref = target.startsWith("reviewer:") ? null : worker.session;
  }
  const mark = store.watermarkedSession(
    researchId,
    target,
    snapshot.as_of_seq,
    ref?.file_path,
  );
  if (!mark)
    return {
      model: null,
      display: null,
      entries: [],
      total: 0,
      next_before: null,
      path: null,
      system_prompt: null,
    };
  const entries: SessionEntry[] = [];
  const file = await open(mark.path, "r");
  try {
    if ((await file.stat()).size < mark.bytes)
      fail("Recorded session has been truncated");
    if (mark.bytes) {
      const stream = file.createReadStream({
        start: 0,
        end: mark.bytes - 1,
        autoClose: false,
      });
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      try {
        for await (const line of lines) {
          if (!line.trim()) continue;
          const entry = JSON.parse(line) as SessionEntry;
          if (entry.id && entry.type !== ("session" as string))
            entries.push(entry);
        }
      } finally {
        lines.close();
        stream.destroy();
      }
    }
  } finally {
    await file.close();
  }
  // Reused Reviewers append to the same native file. A specific review round's
  // Full History must stop at its saved leaf, not include subsequent rounds.
  if (reviewRound && ref?.leaf_id) {
    const boundary = entries.findIndex((entry) => entry.id === ref.leaf_id);
    if (boundary < 0) fail("Recorded review session leaf is missing");
    entries.splice(boundary + 1);
  }
  const branch = sessionBranch(entries, ref?.leaf_id);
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
    display: recordedSessionDisplay(entries, ref?.leaf_id),
    model: projection.model
      ? projection.model.provider + "/" + projection.model.modelId
      : null,
    entries: visible.slice(start, before),
    total: visible.length,
    next_before: start || null,
    path: mark.path,
    system_prompt:
      prompt?.type === "custom" && typeof prompt.data === "string"
        ? prompt.data
        : null,
  };
}
