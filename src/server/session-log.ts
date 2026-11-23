import {
  readRecordedSessionAsync,
  sessionFileVersion,
} from "../pi/session-records.js";
import type {
  PopulationRecords,
  SessionLogPage,
  SessionRef,
  Snapshot,
} from "../protocol/index.js";
import { buildSessionProjection } from "@earendil-works/pi-coding-agent";
import type { Store } from "../store/index.js";
import { PopulationReader } from "../store/population.js";
import { fail } from "../util.js";
import {
  projectionContextEntries,
  sessionBranch,
} from "../pi/context-entries.js";
import { recordedSessionContext } from "../pi/session-display.js";
import { recentSessionPage } from "../pi/session-pages.js";

export interface SessionLogOptions {
  target: string;
  seq?: number;
  view: string;
  before: string | null;
  terminal?: boolean;
}

function sessionScope(snapshot: PopulationRecords) {
  return {
    workers: new Map(
      snapshot.workers.map((worker) => [worker.worker_id, worker.session]),
    ),
    reviews: new Map(
      snapshot.reviews.map((review) => [review.review_id, review.session]),
    ),
    latestReviews: new Map(
      snapshot.reviews.map((review) => [review.worker_id, review.session]),
    ),
  };
}

function sessionReference(
  scope: ReturnType<typeof sessionScope>,
  target: string,
  inherited: () => ReturnType<typeof sessionScope>,
) {
  if (target.startsWith("review:")) {
    const id = target.slice(7);
    const ref = scope.reviews.has(id)
      ? scope.reviews.get(id)
      : inherited().reviews.get(id);
    if (ref === undefined) fail("Unknown review at this point", "not_found");
    return ref;
  }
  const reviewer = target.startsWith("reviewer:");
  const workerId = reviewer ? target.slice(9) : target;
  const owner = scope.workers.has(workerId) ? scope : inherited();
  const worker = owner.workers.get(workerId);
  if (worker === undefined) fail("Unknown session target", "not_found");
  return reviewer ? (owner.latestReviews.get(workerId) ?? null) : worker;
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
  private scopes = new Map<string, ReturnType<SessionLogReader["makeScope"]>>();
  private inheritedScopes = new WeakMap<
    PopulationReader,
    ReturnType<typeof sessionScope>
  >();
  constructor(
    private readonly store: Store,
    researchId: string,
    private population = new PopulationReader(store, researchId),
  ) {}

  private makeScope(snapshot: Snapshot) {
    return {
      ...sessionScope(snapshot),
      cwd: snapshot.research.directory,
      researcher: snapshot.research.researcher_session,
    };
  }

  rememberSnapshot(snapshot: Snapshot) {
    const key = this.scopeKey(
      snapshot.research.research_id,
      snapshot.as_of_seq,
    );
    const scope = this.scopes.get(key) ?? this.makeScope(snapshot);
    this.scopes.delete(key);
    this.scopes.set(key, scope);
    if (this.scopes.size > 8)
      this.scopes.delete(this.scopes.keys().next().value!);
    return scope;
  }

  private scopeKey(researchId: string, seq: number): string {
    return JSON.stringify([researchId, seq]);
  }

  private inheritedScope(population: PopulationReader) {
    let scope = this.inheritedScopes.get(population);
    if (!scope) {
      scope = sessionScope(population.inherited());
      this.inheritedScopes.set(population, scope);
    }
    return scope;
  }

  async read(
    options: SessionLogOptions,
    population = this.population,
  ): Promise<SessionLogPage> {
    if (!["history", "context"].includes(options.view))
      fail("Unknown session view");
    const fullContext = options.terminal && options.view === "context";
    if (fullContext && options.before !== null)
      fail("Full context is available only without a page cursor");
    const seq =
      options.seq ??
      this.store.getResearch(population.researchId).state_version;
    const stored = this.scopes.get(this.scopeKey(population.researchId, seq));
    const scope =
      stored ?? this.rememberSnapshot(population.localSnapshot(options.seq));
    const ref =
      options.target === "researcher"
        ? scope.researcher
        : sessionReference(scope, options.target, () =>
            this.inheritedScope(population),
          );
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
    const log = await this.load(ref, scope.cwd);
    const visible = options.view === "context" ? log.context : log.history;
    const before =
      options.before === null ? visible.length : Number(options.before);
    if (!Number.isSafeInteger(before) || before < 0 || before > visible.length)
      fail("Invalid session page cursor");
    const page = fullContext
      ? { entries: visible, earlier: 0 }
      : recentSessionPage(visible, 100, before);
    return {
      model: log.model,
      display: log.display,
      path: log.path,
      system_prompt: log.system_prompt,
      entries: page.entries,
      total: visible.length,
      next_before: page.earlier || null,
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
