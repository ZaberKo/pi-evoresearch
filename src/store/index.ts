import { changesBetween } from "./changes.js";
import { HistoryState } from "./history.js";
import {
  supervisorRunKey,
  type SupervisorRun,
} from "../supervisor/run-record.js";
import { researchTask } from "../task/index.js";
import { TERMINAL_WORKERS } from "../protocol/index.js";
import Database from "better-sqlite3";
import {
  drizzle,
  type BetterSQLite3Database,
} from "drizzle-orm/better-sqlite3";
import {
  and,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  lte,
  sql,
} from "drizzle-orm";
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
  readonly db: Database.Database;
  readonly orm: BetterSQLite3Database;
  private transactionDepth = 0;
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
    this.db.exec(begin);
    this.transactionDepth++;
    try {
      const result = fn();
      if (result && typeof (result as { then?: unknown }).then === "function")
        fail("SQLite transaction callback must be synchronous");
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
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
      result: row.response.result as T,
      seq: row.response.seq,
      duplicate: true,
    };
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
      result: row.receipt.result as Review,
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
    return row.data;
  }
  researches(): Research[] {
    return this.orm
      .select({ data: tables.researches.data })
      .from(tables.researches)
      .all()
      .map((row) => row.data);
  }

  createResearch(research: Research, initialize?: () => void): void {
    this.immediate(() => {
      initialize?.();
      research.state_version = 1;
      this.indexSessionFile(research.research_id, research.researcher_session);
      this.orm
        .insert(tables.researches)
        .values({ id: research.research_id, data: research })
        .run();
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
          effects: event.effects,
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
    if (
      m.research.researcher_session?.session_id !==
        before.researcher_session?.session_id ||
      m.research.researcher_session?.file_path !==
        before.researcher_session?.file_path
    )
      this.indexSessionFile(researchId, m.research.researcher_session);
    this.indexSessionFile(researchId, m.effects.worker?.session);
    this.indexSessionFile(researchId, m.effects.review?.session);
    m.effects.research = m.research;
    const effects: ResearchEvent["effects"] = {};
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
    const changed = Object.keys(effects).length > 0;
    m.research.state_version = before.state_version + (changed ? 1 : 0);
    if (changed) {
      this.orm
        .update(tables.researches)
        .set({
          data: this.updatedData(tables.researches.data, before, m.research),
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
          effects,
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
          response,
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
  private entity(
    m: Mutation,
    kind: "worker" | "review" | "evaluation" | "message",
    table:
      | typeof tables.workers
      | typeof tables.reviews
      | typeof tables.evaluations
      | typeof tables.inbox,
    entityId: string,
    researchId: string,
    workerId?: string,
  ): void {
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
    if (!m.originals.has(kind))
      m.originals.set(kind, structuredClone(existing?.data));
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
  }
  saveWorker(m: Mutation, w: Worker): void {
    this.entity(m, "worker", tables.workers, w.worker_id, w.research_id);
    const old = this.orm
      .select({ data: tables.workers.data })
      .from(tables.workers)
      .where(eq(tables.workers.id, w.worker_id))
      .get();
    if (old) {
      const prior = old.data;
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
    if (old)
      this.orm
        .update(tables.workers)
        .set({
          status: w.status,
          data: this.updatedData(tables.workers.data, old.data, w),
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
          data: w,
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
          ". Use list_completed_workers to find an ID in this Research.",
        "not_found",
      );
    return row.data;
  }
  workers(researchId: string): Worker[] {
    return this.orm
      .select({ data: tables.workers.data })
      .from(tables.workers)
      .where(eq(tables.workers.research_id, researchId))
      .orderBy(tables.workers.created_at, tables.workers.id)
      .all()
      .map((row) => row.data);
  }

  saveReview(m: Mutation, r: Review): void {
    this.entity(
      m,
      "review",
      tables.reviews,
      r.review_id,
      r.research_id,
      r.worker_id,
    );
    const before = m.effects.review ?? m.originals.get("review");
    if (before)
      this.orm
        .update(tables.reviews)
        .set({ data: this.updatedData(tables.reviews.data, before, r) })
        .where(eq(tables.reviews.id, r.review_id))
        .run();
    else
      this.orm
        .insert(tables.reviews)
        .values({
          id: r.review_id,
          research_id: r.research_id,
          worker_id: r.worker_id,
          data: r,
        })
        .run();
    m.effects.review = structuredClone(r);
  }
  reviews(researchId: string, workerId?: string): Review[] {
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
      .map((row) => row.data);
  }

  saveEvaluation(m: Mutation, e: Evaluation): void {
    this.entity(
      m,
      "evaluation",
      tables.evaluations,
      e.evaluation_id,
      e.research_id,
      e.worker_id,
    );
    const before = m.effects.evaluation ?? m.originals.get("evaluation");
    if (before)
      this.orm
        .update(tables.evaluations)
        .set({ data: this.updatedData(tables.evaluations.data, before, e) })
        .where(eq(tables.evaluations.id, e.evaluation_id))
        .run();
    else
      this.orm
        .insert(tables.evaluations)
        .values({
          id: e.evaluation_id,
          research_id: e.research_id,
          worker_id: e.worker_id,
          data: e,
        })
        .run();
    m.effects.evaluation = structuredClone(e);
  }
  evaluations(
    researchId: string,
    workerId?: string,
    statuses?: Evaluation["status"][],
  ): Evaluation[] {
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
      .map((row) => row.data);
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
    return row.data;
  }

  saveMessage(m: Mutation, message: InboxMessage): void {
    this.entity(
      m,
      "message",
      tables.inbox,
      message.message_id,
      message.research_id,
      message.worker_id ?? undefined,
    );
    const before = m.effects.message ?? m.originals.get("message");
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
      .orderBy(
        sql`json_extract(${tables.inbox.data}, '$.created_at')`,
        tables.inbox.id,
      )
      .all()
      .map((row) => row.data);
  }
  events(researchId: string, after: number, limit = 500): ResearchEvent[] {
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
      .all();
  }
  requestCounts(researchId: string) {
    return this.orm
      .select({ status: tables.llmRequests.status, n: count() })
      .from(tables.llmRequests)
      .where(
        and(
          eq(tables.llmRequests.research_id, researchId),
          inArray(tables.llmRequests.status, ["active", "queued"]),
        ),
      )
      .groupBy(tables.llmRequests.status)
      .all();
  }

  evaluationQueue(researchId: string): string[] {
    const active = new Set(
      this.workers(researchId)
        .filter(
          (w) => !TERMINAL_WORKERS.has(w.status) && w.status !== "evaluating",
        )
        .map((w) => w.worker_id),
    );
    return [
      ...new Set(
        this.pending(researchId, "supervisor")
          .filter((item) => item.method === "begin_evaluation")
          .map((item) => JSON.parse(item.args)?.worker_id)
          .filter(
            (workerId): workerId is string =>
              typeof workerId === "string" && active.has(workerId),
          ),
      ),
    ];
  }
  /** Transient occupancy is available only while the current research is running. */
  runtimeStatus(researchId: string): {
    seq: number;
    llm: Snapshot["llm"];
    evaluation_queue: string[];
  } {
    if (!this.transactionDepth)
      return this.transaction("BEGIN", () => this.runtimeStatus(researchId));
    const research = this.getResearch(researchId);
    const llm: Snapshot["llm"] = {
      active: null,
      queued: null,
      limit: research.config.effective.llm.max_concurrent_requests,
    };
    if (research.status === "stopped")
      return { seq: research.state_version, llm, evaluation_queue: [] };
    const rows = this.requestCounts(researchId);
    llm.active = rows.find((row) => row.status === "active")?.n ?? 0;
    llm.queued = rows.find((row) => row.status === "queued")?.n ?? 0;
    return {
      seq: research.state_version,
      llm,
      evaluation_queue: this.evaluationQueue(researchId),
    };
  }
  snapshot(researchId: string, asOf?: number): Snapshot {
    if (!this.transactionDepth)
      return this.transaction("BEGIN", () => this.snapshot(researchId, asOf));
    const research = this.getResearch(researchId);
    if (
      asOf !== undefined &&
      (!Number.isSafeInteger(asOf) || asOf < 1 || asOf > research.state_version)
    )
      fail("Invalid history sequence");
    if (asOf === undefined || asOf === research.state_version) {
      // The equality check and entity reads share this read transaction. A
      // concurrent commit cannot leak newer rows into a fixed-sequence query.
      let llm: Snapshot["llm"] = {
        active: null,
        queued: null,
        limit: research.config.effective.llm.max_concurrent_requests,
      };
      const runtime =
        asOf === undefined ? this.runtimeStatus(researchId) : undefined;
      if (runtime) llm = runtime.llm;
      return this.withSnapshotTiming({
        research,
        task: researchTask(research),
        workers: this.workers(researchId),
        reviews: this.reviews(researchId),
        evaluations: this.evaluations(researchId),
        messages: this.messages(researchId),
        as_of_seq: research.state_version,
        ...(asOf === undefined
          ? { evaluation_queue: runtime!.evaluation_queue }
          : {}),
        llm,
      });
    }
    const history = new HistoryState();
    const events = this.db
      .prepare<
        [string, number],
        { seq: number; effects: string }
      >("SELECT seq,effects FROM events WHERE research_id=? AND seq<=? ORDER BY seq")
      .iterate(researchId, asOf);
    for (const event of events)
      history.apply({ seq: event.seq, effects: JSON.parse(event.effects) });
    return this.withSnapshotTiming(history.snapshot(asOf));
  }
  private withSnapshotTiming(snapshot: Omit<Snapshot, "timing">): Snapshot {
    const { research, as_of_seq } = snapshot;
    const event = this.orm
      .select({ created_at: tables.events.created_at })
      .from(tables.events)
      .where(
        and(
          eq(tables.events.research_id, research.research_id),
          eq(tables.events.seq, as_of_seq),
        ),
      )
      .get();
    if (!event) fail("History unavailable");
    const run =
      research.status === "stopped" && research.supervisor_instance_id
        ? this.metadata<SupervisorRun>(
            supervisorRunKey(
              research.research_id,
              research.supervisor_instance_id,
            ),
          )
        : undefined;
    const stoppedAt =
      research.status === "stopped" && run?.exit
        ? Date.parse(
            run.exit.reason === "unclean_exit"
              ? run.last_activity_at!
              : run.exit.recorded_at,
          )
        : research.status === "stopped" && !research.supervisor_instance_id
          ? (this.orm
              .select({ created_at: tables.events.created_at })
              .from(tables.events)
              .where(
                and(
                  eq(tables.events.research_id, research.research_id),
                  eq(tables.events.type, "supervisor_closed"),
                  lte(tables.events.seq, as_of_seq),
                ),
              )
              .orderBy(desc(tables.events.seq))
              .get()?.created_at ?? null)
          : null;
    return {
      ...snapshot,
      timing: {
        recorded_at: event.created_at,
        stopped_at:
          stoppedAt !== null && Number.isFinite(stoppedAt) ? stoppedAt : null,
        stop_time_estimated: run?.exit?.reason === "unclean_exit",
      },
    };
  }
  metadata<T>(key: string): T | undefined {
    return this.orm
      .select({ value: tables.metadata.value })
      .from(tables.metadata)
      .where(eq(tables.metadata.key, key))
      .get()?.value as T | undefined;
  }
  setMetadata(key: string, value: unknown) {
    this.orm
      .insert(tables.metadata)
      .values({ key, value })
      .onConflictDoUpdate({ target: tables.metadata.key, set: { value } })
      .run();
  }
  initializeMetadata(key: string, value: unknown) {
    this.orm
      .insert(tables.metadata)
      .values({ key, value })
      .onConflictDoNothing()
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
  enqueue(
    researchId: string,
    target: string,
    method: string,
    args: unknown,
    requestId = id(),
  ): string {
    const payload = JSON.stringify(args);
    this.orm
      .insert(tables.rpcCalls)
      .values({
        id: requestId,
        research_id: researchId,
        target,
        method,
        args: payload,
        created_at: Date.now(),
      })
      .onConflictDoNothing()
      .run();
    const existing = this.rpcRequest(requestId)!;
    if (
      existing.research_id !== researchId ||
      existing.target !== target ||
      existing.method !== method ||
      existing.args !== payload
    )
      fail("RPC request ID reused for different content");
    return requestId;
  }
  // SQLite insertion order breaks same-millisecond ties and survives clock
  // changes; random request IDs must not determine experiment admission order.
  pending(
    researchId: string,
    target: string,
  ): { id: string; method: string; args: string }[] {
    return this.orm
      .select({
        id: tables.rpcCalls.id,
        method: tables.rpcCalls.method,
        args: tables.rpcCalls.args,
      })
      .from(tables.rpcCalls)
      .where(
        and(
          eq(tables.rpcCalls.research_id, researchId),
          eq(tables.rpcCalls.target, target),
          isNull(tables.rpcCalls.finished_at),
        ),
      )
      .orderBy(sql`rowid`)
      .all();
  }
  rpcRequest(requestId: string) {
    return this.orm
      .select({
        research_id: tables.rpcCalls.research_id,
        target: tables.rpcCalls.target,
        method: tables.rpcCalls.method,
        args: tables.rpcCalls.args,
      })
      .from(tables.rpcCalls)
      .where(eq(tables.rpcCalls.id, requestId))
      .get();
  }
  finish(
    requestId: string,
    result: unknown,
    error?: string,
    errorCode?: string,
  ) {
    this.orm
      .update(tables.rpcCalls)
      .set({
        result: JSON.stringify(result ?? null),
        error_message: error ?? null,
        error_code:
          error === undefined ? null : (errorCode ?? "internal_error"),
        finished_at: Date.now(),
      })
      .where(
        and(
          eq(tables.rpcCalls.id, requestId),
          isNull(tables.rpcCalls.finished_at),
        ),
      )
      .run();
  }
  response(requestId: string) {
    return this.orm
      .select({
        result: tables.rpcCalls.result,
        error: tables.rpcCalls.error_message,
        error_code: tables.rpcCalls.error_code,
        finished_at: tables.rpcCalls.finished_at,
      })
      .from(tables.rpcCalls)
      .where(eq(tables.rpcCalls.id, requestId))
      .get();
  }
  private indexSessionFile(
    researchId: string,
    ref: SessionRef | null | undefined,
  ): void {
    if (!ref) return;
    this.orm
      .insert(tables.sessionFiles)
      .values({
        research_id: researchId,
        session_id: ref.session_id,
        file_path: ref.file_path,
      })
      .onConflictDoNothing()
      .run();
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
    if (saved?.path !== ref.file_path)
      fail("A recorded session file identity is immutable");
  }
  /** Called inside the owner's mutation for diagnostic attempts as well. */
  registerSessionFile(researchId: string, ref: SessionRef): void {
    if (!this.transactionDepth)
      fail("Session file registration requires a transaction");
    this.getResearch(researchId);
    this.indexSessionFile(researchId, ref);
  }
  /** Includes prior Researcher sessions after refresh; no usage or content copy. */
  researchSessionPaths(researchId: string): string[] {
    return this.orm
      .selectDistinct({ path: tables.sessionFiles.file_path })
      .from(tables.sessionFiles)
      .where(eq(tables.sessionFiles.research_id, researchId))
      .all()
      .map((row) => row.path);
  }
}
