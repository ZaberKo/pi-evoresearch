import type {
  SupervisorRun,
  SupervisorRunKey,
} from "../supervisor/run-record.js";
import { mapEffects, type StoredEffects } from "./event-paths.js";
import {
  ResearchPaths,
  absolutePath,
  sessionPath,
  sessionsRoot,
  metadataPaths,
  type StoredResearch,
  type StoredEvaluation,
  type StoredReview,
  storedResearch,
  storedWorker,
  storedEvaluation,
  storedReview,
} from "./paths.js";
import { researchConfig } from "../config/index.js";
import { changesBetween } from "./changes.js";
import { SessionReferenceHistory } from "./history.js";
import {
  readRuntimeStatus,
  readSnapshot,
  type SnapshotReplay,
} from "./snapshot.js";
import { TERMINAL_WORKERS } from "../protocol/index.js";
import Database from "better-sqlite3";
import {
  drizzle,
  type BetterSQLite3Database,
} from "drizzle-orm/better-sqlite3";
import { and, eq, gt, inArray, isNull, lte, sql } from "drizzle-orm";
import * as tables from "./schema.js";
import { initializeDatabase } from "./bootstrap.js";
import { mkdirSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import type {
  Research,
  Worker,
  Review,
  Evaluation,
  InboxMessage,
  ResearchEvent,
  Snapshot,
  SessionRef,
} from "../protocol/index.js";
import { fail, hash, id } from "../util.js";
export interface Mutation {
  research: Research;
  /** Accounting-only session publication, separate from the usable role context. */
  usage_session?: SessionRef;
  effects: {
    research?: Research;
    worker?: Worker;
    review?: Review;
    evaluation?: Evaluation;
    message?: InboxMessage;
  };
  originals: Map<string, unknown>;
}
function historyResearch({ state_version: _, ...research }: Research) {
  return research;
}
export class Store {
  llmCounts?: (
    researchId: string,
  ) => { active: number; queued: number } | undefined;
  waitingEvaluations?: (researchId: string) => string[];
  readonly db: Database.Database;
  readonly orm: BetterSQLite3Database;
  private transactionDepth = 0;
  private sessionHistories = new Map<string, SessionReferenceHistory>();
  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new Database(path);
    try {
      initializeDatabase(this.db, path);
    } catch (error) {
      this.db.close();
      throw error;
    }
    this.orm = drizzle(this.db);
    try {
      chmodSync(path, 0o600);
    } catch {}
  }
  // A research never changes repository. Discard roots on rollback in case a
  // createResearch transaction failed before publishing the new identity.
  private readonly roots = new Map<string, string>();
  private get sessionsRoot() {
    return sessionsRoot(this.path);
  }
  paths(researchId: string, bulk = false) {
    let root = this.roots.get(researchId);
    if (!root) {
      root = this.db
        .prepare(
          "SELECT json_extract(data,'$.project_root') FROM researches WHERE id=?",
        )
        .pluck()
        .get(researchId) as string | undefined;
      if (!root)
        fail(
          "Unknown research or missing project root: " + researchId,
          "not_found",
        );
      this.roots.set(researchId, root);
    }
    // Bulk reads load the session index lazily. Incremental reads look up only the referenced IDs.
    let files: Map<string, string> | undefined;
    return new ResearchPaths(root, researchId, (id) => {
      if (bulk && !files) {
        files = new Map(
          this.orm
            .select()
            .from(tables.sessionFiles)
            .where(eq(tables.sessionFiles.research_id, researchId))
            .all()
            .map((row) => [row.session_id, row.file_path]),
        );
      }
      const file = files
        ? files.get(id)
        : (this.db
            .prepare(
              "SELECT file_path FROM session_files WHERE research_id=? AND session_id=?",
            )
            .pluck()
            .get(researchId, id) as string | undefined);
      if (!file) fail("Missing session file for " + id);
      return absolutePath(this.sessionsRoot, file);
    });
  }
  get closed(): boolean {
    return !this.db.open;
  }
  close() {
    if (this.closed) return;
    this.db.close();
  }
  immediate<T>(fn: () => T): T {
    if (this.transactionDepth)
      fail("Nested write transaction is not supported");
    return this.transaction("BEGIN IMMEDIATE", fn);
  }
  private transaction<T>(begin: string, fn: () => T): T {
    // Start a top-level transaction explicitly. The driver callback API can
    // silently use a savepoint when the connection is already in a transaction.
    this.db.exec(begin);
    this.transactionDepth++;
    try {
      const result = fn();
      if (result && typeof (result as { then?: unknown }).then === "function")
        fail("SQLite transaction callback must be synchronous");
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      this.roots.clear();
      try {
        this.db.exec("ROLLBACK");
      } catch {}
      throw e;
    } finally {
      this.transactionDepth--;
    }
  }
  replay<T>(
    researchId: string,
    type: string,
    requestId?: string,
    fingerprint?: string,
  ): { result: T; seq: number; duplicate: true } | undefined {
    if (!requestId) return undefined;
    const row = this.orm
      .select()
      .from(tables.receipts)
      .where(
        and(
          eq(tables.receipts.research_id, researchId),
          eq(tables.receipts.request_id, requestId),
        ),
      )
      .get();
    if (!row) return undefined;
    if (row.kind !== type) fail("Request ID reused for a different action");
    if (row.request_hash !== (fingerprint ?? null))
      fail("Request ID reused for different arguments");
    return {
      result: this.paths(researchId).receipt(
        type,
        row.response.result,
        "load",
      ) as T,
      seq: row.response.seq,
      duplicate: true,
    };
  }
  hasReceipt(researchId: string, kind: string, requestId: string): boolean {
    return (
      this.orm
        .select({ id: tables.receipts.request_id })
        .from(tables.receipts)
        .where(
          and(
            eq(tables.receipts.research_id, researchId),
            eq(tables.receipts.kind, kind),
            eq(tables.receipts.request_id, requestId),
          ),
        )
        .get() !== undefined
    );
  }
  admittedEvaluation(researchId: string, requestId: string) {
    const row = this.orm
      .select({ receipt: tables.receipts.response })
      .from(tables.receipts)
      .where(
        and(
          eq(tables.receipts.research_id, researchId),
          eq(tables.receipts.kind, "evaluation_started"),
          eq(tables.receipts.request_id, requestId),
        ),
      )
      .get();
    return row
      ? this.paths(researchId).evaluation(
          row.receipt.result as StoredEvaluation,
        )
      : undefined;
  }
  proposalRequest(researchId: string, workerId: string): string {
    const row = this.orm
      .select({ request_id: tables.receipts.request_id })
      .from(tables.receipts)
      .where(
        and(
          eq(tables.receipts.research_id, researchId),
          eq(tables.receipts.kind, "proposal_accepted"),
          eq(
            sql<string>`json_extract(${tables.receipts.response}, '$.result.worker_id')`,
            workerId,
          ),
        ),
      )
      .get();
    if (!row) fail("Worker has no accepted launch request: " + workerId);
    return row.request_id;
  }
  /** The exact accepted tool result, even if later events updated the review session. */
  reviewCompletionReceipt(researchId: string, reviewId: string) {
    const row = this.orm
      .select({ receipt: tables.receipts.response })
      .from(tables.receipts)
      .where(
        and(
          eq(tables.receipts.research_id, researchId),
          eq(tables.receipts.kind, "implementation_reviewed"),
          sql`json_extract(${tables.receipts.response}, '$.result.review_id') = ${reviewId}`,
        ),
      )
      .get();
    if (!row) return undefined;
    return {
      result: this.paths(researchId).review(row.receipt.result as StoredReview),
      seq: row.receipt.seq,
      duplicate: true as const,
    };
  }
  hasResearch(researchId: string): boolean {
    return !!this.orm
      .select({ id: tables.researches.id })
      .from(tables.researches)
      .where(eq(tables.researches.id, researchId))
      .get();
  }
  getResearch(researchId: string): Research {
    const row = this.orm
      .select({ data: tables.researches.data })
      .from(tables.researches)
      .where(eq(tables.researches.id, researchId))
      .get();
    if (!row) fail("Unknown research", "not_found");
    return this.readResearch(row.data);
  }
  private readResearch(row: StoredResearch) {
    this.roots.set(row.research_id, row.project_root);
    return this.paths(row.research_id).research(row);
  }
  researches(ids?: readonly string[]): Research[] {
    if (ids?.length === 0) return [];
    return this.orm
      .select({ data: tables.researches.data })
      .from(tables.researches)
      .where(
        ids &&
          sql`${tables.researches.id} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`,
      )
      .all()
      .map(({ data }) => this.readResearch(data));
  }

  createResearch(
    research: Research,
    options: {
      parentResearchId?: string;
      initialize?: (parent?: Research) => void;
    } = {},
  ): void {
    research.config = researchConfig(research.config);
    this.immediate(() => {
      const parent = options.parentResearchId
        ? this.getResearch(options.parentResearchId)
        : undefined;
      if (
        parent &&
        (parent.status !== "stopped" || parent.supervisor_pid !== null)
      )
        fail(
          "The source research must finish stopping before it can be forked.",
        );
      options.initialize?.(parent);
      research.state_version = 1;
      this.indexSessionFile(research.research_id, research.researcher_session);
      const data = storedResearch(research);
      this.orm
        .insert(tables.researches)
        .values({
          id: research.research_id,
          data,
          parent_research_id: options.parentResearchId ?? null,
        })
        .run();
      this.roots.set(research.research_id, data.project_root);
      const event: ResearchEvent = {
        research_id: research.research_id,
        seq: 1,
        type: "research_started",
        created_at: Date.now(),
        effects: {
          research: {
            entity_id: research.research_id,
            changes: changesBetween(undefined, historyResearch(research)),
          },
        },
      };
      this.orm
        .insert(tables.events)
        .values({
          research_id: research.research_id,
          seq: 1,
          type: event.type,
          created_at: event.created_at,
          effects: mapEffects(
            this.paths(research.research_id),
            event.effects,
            "store",
          ),
        })
        .run();
    });
  }
  mutate<T>(
    researchId: string,
    type: string,
    fn: (m: Mutation) => T,
    requestId?: string,
    fingerprint?: string,
  ): { result: T; seq: number; duplicate: boolean } {
    return this.immediate(() =>
      this.writeMutation(researchId, type, fn, requestId, fingerprint),
    );
  }
  /** Separate events and receipts can share one commit without nested transactions. */
  batch<T>(fn: (mutate: Store["mutate"]) => T): T {
    return this.immediate(() => {
      let active = true;
      let writing = false;
      let failed = false;
      const mutate: Store["mutate"] = (...args) => {
        if (!active) fail("Mutation batch has ended");
        if (writing) fail("Nested mutation is not supported");
        writing = true;
        try {
          return this.writeMutation(...args);
        } catch (error) {
          failed = true;
          throw error;
        } finally {
          writing = false;
        }
      };
      try {
        const result = fn(mutate);
        if (failed) fail("Mutation batch failed");
        return result;
      } finally {
        active = false;
      }
    });
  }
  private writeMutation<T>(
    researchId: string,
    type: string,
    fn: (m: Mutation) => T,
    requestId?: string,
    fingerprint?: string,
  ): { result: T; seq: number; duplicate: boolean } {
    const replay = this.replay<T>(researchId, type, requestId, fingerprint);
    if (replay) return replay;
    const before = this.getResearch(researchId);
    const m: Mutation = {
      research: structuredClone(before),
      effects: {},
      originals: new Map(),
    };
    const result = fn(m);
    if (result && typeof (result as { then?: unknown }).then === "function")
      fail("SQLite mutation callback must be synchronous");
    this.indexSessionFile(
      researchId,
      m.research.researcher_session,
      before.researcher_session,
    );
    this.indexSessionFile(researchId, m.usage_session);
    m.effects.research = m.research;
    const effects: ResearchEvent["effects"] = m.usage_session
      ? { usage_session: structuredClone(m.usage_session) }
      : {};
    const identities = {
      research: "research_id",
      worker: "worker_id",
      review: "review_id",
      evaluation: "evaluation_id",
      message: "message_id",
    } as const;
    for (const kind of Object.keys(m.effects) as (keyof typeof identities)[]) {
      const after = m.effects[kind]!;
      const original = kind === "research" ? before : m.originals.get(kind);
      const changes =
        kind === "research"
          ? changesBetween(historyResearch(before), historyResearch(m.research))
          : changesBetween(original, after);
      if (changes.length)
        effects[kind] = {
          entity_id: (after as any)[identities[kind]],
          changes,
        };
    }
    // Sequence belongs to the event, not its Research patch. No-op commands
    // still get an idempotency receipt, without advancing history.
    const paths = this.paths(researchId);
    const changed = Object.keys(effects).length > 0;
    m.research.state_version = before.state_version + (changed ? 1 : 0);
    if (changed) {
      this.orm
        .update(tables.researches)
        .set({
          data: this.updatedData(
            tables.researches.data,
            storedResearch(before, paths.root),
            storedResearch(m.research, paths.root),
          ),
        })
        .where(eq(tables.researches.id, before.research_id))
        .run();
      this.orm
        .insert(tables.events)
        .values({
          research_id: researchId,
          seq: m.research.state_version,
          type,
          created_at: Date.now(),
          effects: mapEffects(paths, effects, "store"),
        })
        .run();
    }
    const response = { result, seq: m.research.state_version };
    if (requestId)
      this.orm
        .insert(tables.receipts)
        .values({
          research_id: researchId,
          request_id: requestId,
          kind: type,
          response: {
            ...response,
            result: paths.receipt(type, result, "store"),
          },
          request_hash: fingerprint ?? null,
        })
        .run();
    return { ...response, duplicate: false };
  }

  /** Current rows remain complete; only changed top-level JSON fields are replaced. */
  private updatedData(column: any, before: unknown, after: unknown) {
    if (!before) return after as any;
    let expression = sql`${column}`;
    for (const key of new Set([
      ...Object.keys(before as object),
      ...Object.keys(after as object),
    ])) {
      const oldValue = (before as any)[key],
        newValue = (after as any)[key];
      if (JSON.stringify(oldValue) === JSON.stringify(newValue)) continue;
      const path = "$." + JSON.stringify(key);
      expression =
        newValue === undefined
          ? sql`json_remove(${expression}, ${path})`
          : sql`json_set(${expression}, ${path}, json(${JSON.stringify(newValue)}))`;
    }
    return expression;
  }
  read<T>(fn: () => T): T {
    return this.transactionDepth ? fn() : this.transaction("BEGIN", fn);
  }
  private readEntityForMutation<
    T,
    Table extends
      | typeof tables.workers
      | typeof tables.reviews
      | typeof tables.evaluations
      | typeof tables.inbox,
  >(
    m: Mutation,
    kind: "worker" | "review" | "evaluation" | "message",
    table: Table,
    entityId: string,
    researchId: string,
    decode: (data: Table["$inferSelect"]["data"]) => T,
    workerId?: string,
  ): T | undefined {
    if (researchId !== m.research.research_id) fail("Entity research mismatch");
    const existing = this.orm
      .select({ research_id: table.research_id, data: table.data })
      .from(table)
      .where(eq(table.id, entityId))
      .get();
    if (existing && existing.research_id !== researchId)
      fail("Entity ID belongs to another research");
    if (existing && workerId && existing.data.worker_id !== workerId)
      fail("Entity Worker identity is immutable");
    if (workerId) this.worker(researchId, workerId);
    // Drizzle infers a union for the shared selection. The decoder is tied to the table.
    const data = existing
      ? decode(existing.data as Table["$inferSelect"]["data"])
      : undefined;
    if (!m.originals.has(kind)) m.originals.set(kind, structuredClone(data));
    const prior = m.effects[kind];
    if (prior) {
      const priorId =
        kind === "worker"
          ? (prior as Worker).worker_id
          : kind === "review"
            ? (prior as Review).review_id
            : kind === "evaluation"
              ? (prior as Evaluation).evaluation_id
              : (prior as InboxMessage).message_id;
      if (priorId !== entityId) fail("Each event may change only one " + kind);
    }
    return data;
  }
  saveWorker(m: Mutation, w: Worker): void {
    const prior = this.readEntityForMutation(
      m,
      "worker",
      tables.workers,
      w.worker_id,
      w.research_id,
      (data) => this.paths(w.research_id).readWorker(data),
    );
    if (prior) {
      for (const key of [
        "description",
        "parent_worker_id",
        "parent_commit",
        "created_at",
        "worktree_path",
        "branch",
        "experiment_path",
      ] as const)
        if (prior[key] !== w[key]) fail("Immutable Worker field: " + key);
      for (const key of ["file_path", "content"] as const)
        if (prior.assignment[key] !== w.assignment[key])
          fail("Immutable Worker field: assignment." + key);
    }
    // All terminal outcomes have an end time, including failures and decisions.
    // Resuming an unfinished attempt clears its previous terminal timestamp.
    w.finished_at = TERMINAL_WORKERS.has(w.status)
      ? (w.finished_at ?? Date.now())
      : null;
    // Make references resolvable even when the same transaction rereads this row.
    this.indexSessionFile(w.research_id, w.session, prior?.session);
    this.indexSessionFile(
      w.research_id,
      w.researcher_session_snapshot,
      prior?.researcher_session_snapshot,
    );
    if (prior)
      this.orm
        .update(tables.workers)
        .set({
          status: w.status,
          data: this.updatedData(
            tables.workers.data,
            storedWorker(prior),
            storedWorker(w),
          ),
        })
        .where(eq(tables.workers.id, w.worker_id))
        .run();
    else
      this.orm
        .insert(tables.workers)
        .values({
          id: w.worker_id,
          research_id: w.research_id,
          parent_worker_id: w.parent_worker_id,
          status: w.status,
          created_at: w.created_at,
          data: storedWorker(w),
        })
        .run();
    m.effects.worker = structuredClone(w);
  }
  worker(researchId: string, workerId: string): Worker {
    const row = this.orm
      .select({ data: tables.workers.data })
      .from(tables.workers)
      .where(
        and(
          eq(tables.workers.id, workerId),
          eq(tables.workers.research_id, researchId),
        ),
      )
      .get();
    if (!row)
      fail(
        "Unknown worker: " +
          workerId +
          ". Use list_workers to find an ID in this Research.",
        "not_found",
      );
    return this.paths(researchId).readWorker(row.data);
  }
  workerIds(
    researchId: string,
    statuses: readonly Worker["status"][],
  ): string[] {
    return this.orm
      .select({ id: tables.workers.id })
      .from(tables.workers)
      .where(
        and(
          eq(tables.workers.research_id, researchId),
          inArray(tables.workers.status, statuses),
        ),
      )
      .orderBy(tables.workers.created_at, tables.workers.id)
      .all()
      .map((row) => row.id);
  }
  workers(researchId: string): Worker[] {
    const paths = this.paths(researchId, true);
    return this.orm
      .select({ data: tables.workers.data })
      .from(tables.workers)
      .where(eq(tables.workers.research_id, researchId))
      .orderBy(tables.workers.created_at, tables.workers.id)
      .all()
      .map((row) => paths.readWorker(row.data));
  }

  saveReview(m: Mutation, r: Review): void {
    const before = this.readEntityForMutation(
      m,
      "review",
      tables.reviews,
      r.review_id,
      r.research_id,
      (data) => this.paths(r.research_id).review(data),
      r.worker_id,
    );
    this.indexSessionFile(r.research_id, r.session, before?.session);
    if (before)
      this.orm
        .update(tables.reviews)
        .set({
          data: this.updatedData(
            tables.reviews.data,
            storedReview(before),
            storedReview(r),
          ),
        })
        .where(eq(tables.reviews.id, r.review_id))
        .run();
    else
      this.orm
        .insert(tables.reviews)
        .values({
          id: r.review_id,
          research_id: r.research_id,
          worker_id: r.worker_id,
          data: storedReview(r),
        })
        .run();
    m.effects.review = structuredClone(r);
  }
  reviews(researchId: string, workerId?: string): Review[] {
    const paths = this.paths(researchId, !workerId);
    return this.orm
      .select({ data: tables.reviews.data })
      .from(tables.reviews)
      .where(
        and(
          eq(tables.reviews.research_id, researchId),
          workerId ? eq(tables.reviews.worker_id, workerId) : undefined,
        ),
      )
      .orderBy(sql`rowid`)
      .all()
      .map((row) => paths.review(row.data));
  }

  saveEvaluation(m: Mutation, e: Evaluation): void {
    const paths = this.paths(e.research_id);
    const before = this.readEntityForMutation(
      m,
      "evaluation",
      tables.evaluations,
      e.evaluation_id,
      e.research_id,
      (data) => paths.evaluation(data),
      e.worker_id,
    );
    if (before)
      this.orm
        .update(tables.evaluations)
        .set({
          data: this.updatedData(
            tables.evaluations.data,
            storedEvaluation(before),
            storedEvaluation(e),
          ),
        })
        .where(eq(tables.evaluations.id, e.evaluation_id))
        .run();
    else
      this.orm
        .insert(tables.evaluations)
        .values({
          id: e.evaluation_id,
          research_id: e.research_id,
          worker_id: e.worker_id,
          data: storedEvaluation(e),
        })
        .run();
    m.effects.evaluation = structuredClone(e);
  }
  evaluations(
    researchId: string,
    workerId?: string,
    statuses?: Evaluation["status"][],
  ): Evaluation[] {
    const paths = this.paths(researchId);
    return this.orm
      .select({ data: tables.evaluations.data })
      .from(tables.evaluations)
      .where(
        and(
          eq(tables.evaluations.research_id, researchId),
          workerId ? eq(tables.evaluations.worker_id, workerId) : undefined,
          statuses
            ? inArray(
                sql`json_extract(${tables.evaluations.data}, '$.status')`,
                statuses,
              )
            : undefined,
        ),
      )
      .orderBy(sql`rowid`)
      .all()
      .map((row) => paths.evaluation(row.data));
  }
  evaluation(researchId: string, evaluationId: string): Evaluation {
    const row = this.orm
      .select({ data: tables.evaluations.data })
      .from(tables.evaluations)
      .where(
        and(
          eq(tables.evaluations.research_id, researchId),
          eq(tables.evaluations.id, evaluationId),
        ),
      )
      .get();
    if (!row) fail("Unknown execution", "not_found");
    return this.paths(researchId).evaluation(row.data);
  }

  saveMessage(m: Mutation, message: InboxMessage): void {
    const before = this.readEntityForMutation(
      m,
      "message",
      tables.inbox,
      message.message_id,
      message.research_id,
      (data) => data,
      message.worker_id ?? undefined,
    );
    if (before)
      this.orm
        .update(tables.inbox)
        .set({
          acknowledged_at: message.acknowledged_at,
          data: this.updatedData(tables.inbox.data, before, message),
        })
        .where(eq(tables.inbox.id, message.message_id))
        .run();
    else
      this.orm
        .insert(tables.inbox)
        .values({
          id: message.message_id,
          research_id: message.research_id,
          acknowledged_at: message.acknowledged_at,
          data: message,
        })
        .run();
    m.effects.message = structuredClone(message);
  }
  message(researchId: string, messageId: string): InboxMessage | undefined {
    return this.orm
      .select({ data: tables.inbox.data })
      .from(tables.inbox)
      .where(
        and(
          eq(tables.inbox.research_id, researchId),
          eq(tables.inbox.id, messageId),
        ),
      )
      .get()?.data;
  }
  messages(researchId: string, pendingOnly = false): InboxMessage[] {
    return this.orm
      .select({ data: tables.inbox.data })
      .from(tables.inbox)
      .where(
        and(
          eq(tables.inbox.research_id, researchId),
          pendingOnly ? isNull(tables.inbox.acknowledged_at) : undefined,
        ),
      )
      .orderBy(sql`rowid`)
      .all()
      .map((row) => row.data);
  }
  events(researchId: string, after: number, limit = 500): ResearchEvent[] {
    const paths = this.paths(researchId, after === 0);
    return this.orm
      .select()
      .from(tables.events)
      .where(
        and(
          eq(tables.events.research_id, researchId),
          gt(tables.events.seq, after),
        ),
      )
      .orderBy(tables.events.seq)
      .limit(limit)
      .all()
      .map((row) => ({
        ...row,
        effects: mapEffects(paths, row.effects, "load"),
      }));
  }
  *eventEffects(
    researchId: string,
    range:
      { after: number; through?: number } | { after?: number; through: number },
  ): IterableIterator<Pick<ResearchEvent, "seq" | "effects">> {
    const paths = this.paths(researchId, !range.after);
    const { events } = tables;
    const query = this.orm
      .select({ seq: events.seq, effects: events.effects })
      .from(events)
      .where(
        and(
          eq(events.research_id, researchId),
          range.after === undefined ? undefined : gt(events.seq, range.after),
          range.through === undefined
            ? undefined
            : lte(events.seq, range.through),
        ),
      )
      .orderBy(events.seq)
      .toSQL();
    // Drizzle's better-sqlite3 select API has no iterator. Stream its query
    // through the driver so replay does not buffer the entire event log.
    const rows = this.db
      .prepare<unknown[], { seq: number; effects: string }>(query.sql)
      .iterate(...query.params);
    for (const { seq, effects } of rows)
      yield {
        seq,
        effects: mapEffects(
          paths,
          events.effects.mapFromDriverValue(effects) as StoredEffects,
          "load",
        ),
      };
  }
  /** Read projections share Store's transaction boundary with entity queries. */
  runtimeStatus(researchId: string) {
    return this.read(() => readRuntimeStatus(this, researchId));
  }
  snapshot(
    researchId: string,
    asOf?: number,
    replay?: SnapshotReplay,
  ): Snapshot {
    const committedReplay =
      this.transactionDepth === 0 && replay?.researchId === researchId
        ? replay
        : undefined;
    return this.read(() =>
      readSnapshot(this, researchId, asOf, committedReplay),
    );
  }
  supervisorRun(key: SupervisorRunKey) {
    const t = tables.supervisorRuntimes;
    return this.orm
      .select({ data: t.data })
      .from(t)
      .where(
        and(
          eq(t.research_id, key.research_id),
          eq(t.instance_id, key.instance_id),
        ),
      )
      .get()?.data;
  }
  saveSupervisorRun(key: SupervisorRunKey, data: SupervisorRun) {
    const t = tables.supervisorRuntimes;
    this.orm
      .insert(t)
      .values({ ...key, data })
      .onConflictDoUpdate({
        target: [t.research_id, t.instance_id],
        set: { data },
      })
      .run();
  }
  metadata<T>(key: string): T | undefined {
    const row = this.orm
      .select({ value: tables.metadata.value })
      .from(tables.metadata)
      .where(eq(tables.metadata.key, key))
      .get();
    return row
      ? (metadataPaths(key, row.value, this.sessionsRoot, "load") as T)
      : undefined;
  }
  setMetadata(key: string, value: unknown) {
    value = metadataPaths(key, value, this.sessionsRoot, "store");
    this.orm
      .insert(tables.metadata)
      .values({ key, value })
      .onConflictDoUpdate({ target: tables.metadata.key, set: { value } })
      .run();
  }
  deleteMetadata(key: string) {
    this.orm.delete(tables.metadata).where(eq(tables.metadata.key, key)).run();
  }
  issueToken(
    researchId: string,
    role: string,
    workerId: string | null = null,
  ): string {
    const token = id() + id() + id();
    this.orm
      .insert(tables.capabilities)
      .values({
        token_hash: hash(token),
        research_id: researchId,
        role,
        worker_id: workerId,
      })
      .run();
    return token;
  }
  capability(token: string) {
    return this.orm
      .select({
        research_id: tables.capabilities.research_id,
        role: tables.capabilities.role,
        worker_id: tables.capabilities.worker_id,
      })
      .from(tables.capabilities)
      .where(eq(tables.capabilities.token_hash, hash(token)))
      .get();
  }
  revokeToken(token: string): void {
    this.orm
      .delete(tables.capabilities)
      .where(eq(tables.capabilities.token_hash, hash(token)))
      .run();
  }
  revokeResearchAdminTokens(researchId: string): void {
    this.orm
      .delete(tables.capabilities)
      .where(
        and(
          eq(tables.capabilities.research_id, researchId),
          eq(tables.capabilities.role, "admin"),
        ),
      )
      .run();
  }
  revokeResearchTokens(researchId: string): void {
    this.orm
      .delete(tables.capabilities)
      .where(eq(tables.capabilities.research_id, researchId))
      .run();
  }
  private indexSessionFile(
    researchId: string,
    ref: SessionRef | null | undefined,
    prior?: SessionRef | null,
  ): void {
    if (
      !ref ||
      (prior?.session_id === ref.session_id &&
        prior.file_path === ref.file_path)
    )
      return;
    const saved = this.orm
      .select({ path: tables.sessionFiles.file_path })
      .from(tables.sessionFiles)
      .where(
        and(
          eq(tables.sessionFiles.research_id, researchId),
          eq(tables.sessionFiles.session_id, ref.session_id),
        ),
      )
      .get();
    if (saved) {
      if (absolutePath(this.sessionsRoot, saved.path) !== ref.file_path)
        fail("A recorded session file identity is immutable");
      return;
    }
    this.orm
      .insert(tables.sessionFiles)
      .values({
        research_id: researchId,
        session_id: ref.session_id,
        file_path: sessionPath(this.sessionsRoot, ref.file_path),
      })
      .run();
  }
  /** Called inside the owner's mutation for diagnostic attempts as well. */
  registerSessionFile(researchId: string, ref: SessionRef): void {
    if (!this.transactionDepth)
      fail("Session file registration requires a transaction");
    this.getResearch(researchId);
    this.indexSessionFile(researchId, ref);
  }
  /** Includes prior role attempts after reload/retry; no usage or content copy. */
  researchSessionPaths(researchId: string): string[] {
    return this.orm
      .selectDistinct({ path: tables.sessionFiles.file_path })
      .from(tables.sessionFiles)
      .where(eq(tables.sessionFiles.research_id, researchId))
      .all()
      .map((row) => absolutePath(this.sessionsRoot, row.path));
  }

  /** Exact published accounting prefixes, including superseded role sessions. */
  researchSessionReferences(researchId: string, asOf: number) {
    // A caller inside a mutation may still roll it back. Cache committed reads
    // only, so a later event cannot inherit a rolled-back reference at the same seq.
    const cacheable = this.transactionDepth === 0;
    return this.read(() => {
      const research = this.getResearch(researchId);
      if (
        !Number.isSafeInteger(asOf) ||
        asOf < 1 ||
        asOf > research.state_version
      )
        fail("Invalid history sequence");
      let history = cacheable
        ? this.sessionHistories.get(researchId)
        : undefined;
      if (!history || history.sequence > research.state_version)
        history = new SessionReferenceHistory();
      for (const event of this.eventEffects(researchId, {
        after: history.sequence,
      }))
        history.apply(event);
      if (cacheable) this.sessionHistories.set(researchId, history);
      // File registrations alone do not fix a history boundary. Diagnostic
      // attempts publish their accounting reference in the same event stream.
      return history.references(asOf);
    });
  }
}
