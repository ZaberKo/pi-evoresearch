import {
  readRecordedSessionAsync,
  sessionFileVersion,
} from "../pi/session-records.js";
import type {
  SessionLogPage,
  SessionRef,
  Snapshot,
} from "../protocol/index.js";
import { buildSessionProjection } from "@earendil-works/pi-coding-agent";
import type { Store } from "../store/index.js";
import { fail } from "../util.js";
import {
  projectionContextEntries,
  sessionBranch,
} from "../pi/context-entries.js";
import { recordedSessionContext } from "../pi/session-display.js";

export interface SessionLogOptions {
  target: string;
  seq?: number;
  view: string;
  before: string | null;
}

function sessionReference(snapshot: Snapshot, target: string) {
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
      ? (snapshot.reviews.findLast((review) => review.worker_id === workerId)
          ?.session ?? null)
      : worker.session;
  }
  return ref;
}

type PreparedLog = Omit<SessionLogPage, "entries" | "total" | "next_before"> & {
  history: SessionLogPage["entries"];
  context: SessionLogPage["entries"];
};

/** One server owns a bounded cache; file versions invalidate all derived content. */
export class SessionLogReader {
  private cache = new Map<
    string,
    { stamp: string; size: number; log: PreparedLog }
  >();
  private readonly maxBytes = 32 * 1024 * 1024;
  constructor(
    private store: Store,
    private researchId: string,
  ) {}

  async read(options: SessionLogOptions): Promise<SessionLogPage> {
    if (!["history", "context"].includes(options.view))
      fail("Unknown session view");
    const snapshot = this.store.snapshot(this.researchId, options.seq);
    const ref = sessionReference(snapshot, options.target);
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
    const log = await this.load(ref, snapshot.research.directory);
    const visible = options.view === "context" ? log.context : log.history;
    const before =
      options.before === null ? visible.length : Number(options.before);
    if (!Number.isSafeInteger(before) || before < 0 || before > visible.length)
      fail("Invalid session page cursor");
    const start = Math.max(0, before - 100);
    return {
      model: log.model,
      display: log.display,
      path: log.path,
      system_prompt: log.system_prompt,
      entries: visible.slice(start, before),
      total: visible.length,
      next_before: start || null,
    };
  }

  private async load(ref: SessionRef, cwd: string): Promise<PreparedLog> {
    const { stamp, size } = await sessionFileVersion(ref.file_path);
    const key = JSON.stringify([cwd, ref]);
    const cached = this.cache.get(key);
    this.cache.delete(key);
    if (cached?.stamp === stamp) {
      this.cache.set(key, cached);
      return cached.log;
    }
    const { manager } = await readRecordedSessionAsync(ref, cwd);
    const entries = manager.getEntries();
    const branch = sessionBranch(entries, ref.leaf_id);
    const prompt = branch.findLast(
      (entry) =>
        entry.type === "custom" &&
        entry.customType === "evoresearch.system_prompt",
    );
    const projection = buildSessionProjection(branch);
    const log: PreparedLog = {
      history: entries,
      context: projectionContextEntries(projection),
      display: recordedSessionContext(entries, ref.leaf_id),
      model: projection.model
        ? projection.model.provider + "/" + projection.model.modelId
        : null,
      path: ref.file_path,
      system_prompt:
        prompt?.type === "custom" && typeof prompt.data === "string"
          ? prompt.data
          : null,
    };
    if (size <= this.maxBytes) {
      this.cache.set(key, { stamp, size, log });
      let bytes = [...this.cache.values()].reduce(
        (sum, entry) => sum + entry.size,
        0,
      );
      while (this.cache.size > 8 || bytes > this.maxBytes) {
        const oldest = this.cache.keys().next().value!;
        bytes -= this.cache.get(oldest)!.size;
        this.cache.delete(oldest);
      }
    }
    return log;
  }
}

/** One-off readers need no long-lived cache. Servers reuse their own reader. */
export function readSessionLog(
  store: Store,
  researchId: string,
  options: SessionLogOptions,
) {
  return new SessionLogReader(store, researchId).read(options);
}
