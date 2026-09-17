import { TERMINAL_WORKERS } from "../protocol/index.js";
import { DatabaseSync } from "node:sqlite";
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
  Json,
} from "../protocol/index.js";
import { fail, hash, id } from "../util.js";
export interface Mutation {
  research: Research;
  effects: ResearchEvent["effects"];
}
const decode = <T>(row: unknown): T =>
  JSON.parse((row as { data: string }).data) as T;
// SQLite's ID ordering is binary, not locale-dependent.
const compareIds = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;
export class Store {
  readonly db: DatabaseSync;
  private transactionDepth = 0;
  private mutationSequence: { researchId: string; seq: number } | undefined;
  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec(
      "PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;",
    );
    this.db.exec(`
CREATE TABLE IF NOT EXISTS researches(id TEXT PRIMARY KEY,data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS workers(id TEXT PRIMARY KEY,research_id TEXT NOT NULL REFERENCES researches(id),parent_id TEXT,status TEXT NOT NULL,created_at REAL NOT NULL,completed_at REAL,data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS workers_research_status ON workers(research_id,status,created_at);
CREATE INDEX IF NOT EXISTS workers_parent ON workers(research_id,parent_id);
CREATE TABLE IF NOT EXISTS events(research_id TEXT NOT NULL REFERENCES researches(id),seq INTEGER NOT NULL,type TEXT NOT NULL,created_at REAL NOT NULL,data TEXT NOT NULL,PRIMARY KEY(research_id,seq));
CREATE TABLE IF NOT EXISTS reviews(id TEXT PRIMARY KEY,research_id TEXT NOT NULL,worker_id TEXT NOT NULL,data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS evaluations(id TEXT PRIMARY KEY,research_id TEXT NOT NULL,worker_id TEXT NOT NULL,data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS inbox(id TEXT PRIMARY KEY,research_id TEXT NOT NULL,acknowledged_at REAL,data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS commands(research_id TEXT NOT NULL,request_id TEXT NOT NULL,kind TEXT NOT NULL,result TEXT NOT NULL,request_hash TEXT,PRIMARY KEY(research_id,request_id));
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS capabilities(hash TEXT PRIMARY KEY,research_id TEXT NOT NULL,role TEXT NOT NULL,target TEXT);
CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY,research_id TEXT NOT NULL,owner_pid INTEGER NOT NULL,owner_start TEXT NOT NULL,source TEXT NOT NULL,state TEXT NOT NULL,created_at REAL NOT NULL,started_at REAL,ended_at REAL);
CREATE INDEX IF NOT EXISTS request_queue ON requests(state,created_at);
CREATE TABLE IF NOT EXISTS mailbox(id TEXT PRIMARY KEY,research_id TEXT NOT NULL,target TEXT NOT NULL,method TEXT NOT NULL,args TEXT NOT NULL,result TEXT,error TEXT,error_code TEXT,created_at REAL NOT NULL,finished_at REAL);
CREATE TABLE IF NOT EXISTS session_watermarks(research_id TEXT NOT NULL,target TEXT NOT NULL,seq INTEGER NOT NULL,path TEXT NOT NULL,bytes INTEGER NOT NULL,PRIMARY KEY(research_id,target,seq));
`);
    try {
      chmodSync(path, 0o600);
    } catch {}
  }
  get closed(): boolean {
    return !this.db.isOpen;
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
    const row = this.db
      .prepare(
        "SELECT kind,result,request_hash FROM commands WHERE research_id=? AND request_id=?",
      )
      .get(researchId, requestId) as
      | { kind: string; result: string; request_hash: string | null }
      | undefined;
    if (!row) return undefined;
    if (row.kind !== type) fail("Request ID reused for a different action");
    if ((row.request_hash ?? null) !== (fingerprint ?? null))
      fail("Request ID reused for different arguments");
    return { ...JSON.parse(row.result), duplicate: true };
  }
  getResearch(researchId: string): Research {
    const row = this.db
      .prepare("SELECT data FROM researches WHERE id=?")
      .get(researchId);
    if (!row) fail("Unknown research", "not_found");
    return decode<Research>(row);
  }
  researches(): Research[] {
    return this.db
      .prepare("SELECT data FROM researches")
      .all()
      .map((x) => decode<Research>(x));
  }
  createResearch(research: Research, initialize?: () => void): void {
    this.immediate(() => {
      initialize?.();
      research.state_seq = 1;
      this.db
        .prepare("INSERT INTO researches VALUES(?,?)")
        .run(research.research_id, JSON.stringify(research));
      const event: ResearchEvent = {
        research_id: research.research_id,
        seq: 1,
        type: "research_started",
        created_at: Date.now(),
        effects: { research },
      };
      this.db
        .prepare("INSERT INTO events VALUES(?,?,?,?,?)")
        .run(
          research.research_id,
          1,
          event.type,
          event.created_at,
          JSON.stringify(event),
        );
    });
  }
  mutate<T>(
    researchId: string,
    type: string,
    fn: (m: Mutation) => T,
    requestId?: string,
    fingerprint?: string,
  ): { result: T; seq: number; duplicate: boolean } {
    return this.immediate(() => {
      const replay = this.replay<T>(researchId, type, requestId, fingerprint);
      if (replay) return replay;
      const before = this.getResearch(researchId);
      const m: Mutation = { research: structuredClone(before), effects: {} };
      let result: T;
      this.mutationSequence = { researchId, seq: before.state_seq + 1 };
      try {
        result = fn(m);
      } finally {
        this.mutationSequence = undefined;
      }
      m.research.state_seq = before.state_seq + 1;
      const patch: Partial<Research> = { state_seq: m.research.state_seq };
      for (const k of Object.keys(m.research) as (keyof Research)[])
        if (JSON.stringify(before[k]) !== JSON.stringify(m.research[k]))
          Object.assign(patch, { [k]: m.research[k] });
      m.effects.research = patch;
      this.db
        .prepare("UPDATE researches SET data=? WHERE id=?")
        .run(JSON.stringify(m.research), researchId);
      const event: ResearchEvent = {
        research_id: researchId,
        seq: m.research.state_seq,
        type,
        created_at: Date.now(),
        effects: m.effects,
      };
      this.db
        .prepare("INSERT INTO events VALUES(?,?,?,?,?)")
        .run(
          researchId,
          event.seq,
          type,
          event.created_at,
          JSON.stringify(event),
        );
      const response = { result, seq: event.seq };
      if (requestId)
        this.db
          .prepare(
            "INSERT INTO commands(research_id,request_id,kind,result,request_hash) VALUES(?,?,?,?,?)",
          )
          .run(
            researchId,
            requestId,
            type,
            JSON.stringify(response),
            fingerprint ?? null,
          );
      return { ...response, duplicate: false };
    });
  }
  private entity(
    m: Mutation,
    kind: "worker" | "review" | "evaluation" | "message",
    table: string,
    entityId: string,
    researchId: string,
    workerId?: string,
  ): void {
    if (researchId !== m.research.research_id) fail("Entity research mismatch");
    const existing = this.db
      .prepare("SELECT research_id,data FROM " + table + " WHERE id=?")
      .get(entityId) as { research_id: string; data: string } | undefined;
    if (existing && existing.research_id !== researchId)
      fail("Entity ID belongs to another research");
    if (
      existing &&
      workerId &&
      JSON.parse(existing.data).worker_id !== workerId
    )
      fail("Entity Worker identity is immutable");
    if (workerId) this.worker(researchId, workerId);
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
    this.entity(m, "worker", "workers", w.worker_id, w.research_id);
    const old = this.db
      .prepare("SELECT data FROM workers WHERE id=?")
      .get(w.worker_id);
    if (old) {
      const prior = decode<Worker>(old);
      for (const key of [
        "parent_worker_id",
        "parent_commit",
        "created_at",
        "worktree",
        "branch",
        "record_directory",
        "assignment_hash",
      ] as const)
        if (prior[key] !== w[key]) fail("Immutable Worker field: " + key);
    }
    this.db
      .prepare(
        "INSERT INTO workers VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,completed_at=excluded.completed_at,data=excluded.data",
      )
      .run(
        w.worker_id,
        w.research_id,
        w.parent_worker_id,
        w.status,
        w.created_at,
        w.completed_at,
        JSON.stringify(w),
      );
    m.effects.worker = w;
  }
  worker(researchId: string, workerId: string): Worker {
    const row = this.db
      .prepare("SELECT data FROM workers WHERE id=? AND research_id=?")
      .get(workerId, researchId);
    if (!row)
      fail(
        "Unknown worker: " +
          workerId +
          ". Use list_workers in this Research to find an existing Worker ID.",
        "not_found",
      );
    return decode<Worker>(row);
  }
  workers(researchId: string): Worker[] {
    return this.db
      .prepare(
        "SELECT data FROM workers WHERE research_id=? ORDER BY created_at,id",
      )
      .all(researchId)
      .map((x) => decode<Worker>(x));
  }
  saveReview(m: Mutation, r: Review): void {
    this.entity(
      m,
      "review",
      "reviews",
      r.review_id,
      r.research_id,
      r.worker_id,
    );
    this.db
      .prepare(
        "INSERT INTO reviews VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
      )
      .run(r.review_id, r.research_id, r.worker_id, JSON.stringify(r));
    m.effects.review = r;
  }
  reviews(researchId: string, workerId?: string): Review[] {
    return this.db
      .prepare(
        "SELECT data FROM reviews WHERE research_id=?" +
          (workerId ? " AND worker_id=?" : "") +
          " ORDER BY rowid",
      )
      .all(...(workerId ? [researchId, workerId] : [researchId]))
      .map((x) => decode<Review>(x));
  }
  saveEvaluation(m: Mutation, e: Evaluation): void {
    this.entity(
      m,
      "evaluation",
      "evaluations",
      e.evaluation_id,
      e.research_id,
      e.worker_id,
    );
    this.db
      .prepare(
        "INSERT INTO evaluations VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
      )
      .run(e.evaluation_id, e.research_id, e.worker_id, JSON.stringify(e));
    m.effects.evaluation = e;
  }
  evaluations(
    researchId: string,
    workerId?: string,
    statuses?: Evaluation["status"][],
  ): Evaluation[] {
    if (statuses?.length === 0) return [];
    const args: string[] = [researchId];
    let where = "research_id=?";
    if (workerId) {
      where += " AND worker_id=?";
      args.push(workerId);
    }
    if (statuses) {
      where +=
        " AND json_extract(data,'$.status') IN (" +
        statuses.map(() => "?").join(",") +
        ")";
      args.push(...statuses);
    }
    return this.db
      .prepare(
        "SELECT data FROM evaluations WHERE " + where + " ORDER BY rowid",
      )
      .all(...args)
      .map((x) => decode<Evaluation>(x));
  }
  evaluation(researchId: string, evaluationId: string): Evaluation {
    const row = this.db
      .prepare("SELECT data FROM evaluations WHERE research_id=? AND id=?")
      .get(researchId, evaluationId);
    if (!row) fail("Unknown execution", "not_found");
    return decode<Evaluation>(row);
  }
  saveMessage(m: Mutation, message: InboxMessage): void {
    this.entity(
      m,
      "message",
      "inbox",
      message.message_id,
      message.research_id,
      message.worker_id ?? undefined,
    );
    this.db
      .prepare(
        "INSERT INTO inbox VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET acknowledged_at=excluded.acknowledged_at,data=excluded.data",
      )
      .run(
        message.message_id,
        message.research_id,
        message.acknowledged_at,
        JSON.stringify(message),
      );
    m.effects.message = message;
  }
  messages(researchId: string, pendingOnly = false): InboxMessage[] {
    return this.db
      .prepare(
        "SELECT data FROM inbox WHERE research_id=?" +
          (pendingOnly ? " AND acknowledged_at IS NULL" : "") +
          " ORDER BY json_extract(data,'$.created_at'),id",
      )
      .all(researchId)
      .map((x) => decode<InboxMessage>(x));
  }
  events(researchId: string, after: number, limit = 500): ResearchEvent[] {
    return this.db
      .prepare(
        "SELECT data FROM events WHERE research_id=? AND seq>? ORDER BY seq LIMIT ?",
      )
      .all(researchId, after, limit)
      .map((x) => decode<ResearchEvent>(x));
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
  snapshot(researchId: string, asOf?: number): Snapshot {
    if (!this.transactionDepth)
      return this.transaction("BEGIN", () => this.snapshot(researchId, asOf));
    const research = this.getResearch(researchId);
    if (
      asOf !== undefined &&
      (!Number.isSafeInteger(asOf) || asOf < 1 || asOf > research.state_seq)
    )
      fail("Invalid history sequence");
    if (asOf === undefined || asOf === research.state_seq) {
      // The equality check and entity reads share this read transaction. A
      // concurrent commit cannot leak newer rows into a fixed-sequence query.
      let llm: Snapshot["llm"] = {
        active: null,
        queued: null,
        limit: research.config.effective.llm.max_concurrent_requests,
      };
      if (asOf === undefined) {
        const rows = this.db
          .prepare(
            "SELECT state,COUNT(*) AS n FROM requests WHERE research_id=? AND state IN ('active','queued') GROUP BY state",
          )
          .all(researchId) as { state: string; n: number }[];
        llm = {
          active: rows.find((x) => x.state === "active")?.n ?? 0,
          queued: rows.find((x) => x.state === "queued")?.n ?? 0,
          limit: Math.min(
            this.setting<number>("llm_limit") ?? research.config.global_limit,
            research.config.research_limit ?? Infinity,
          ),
        };
      }
      return {
        research,
        workers: this.workers(researchId),
        reviews: this.reviews(researchId),
        evaluations: this.evaluations(researchId),
        messages: this.messages(researchId),
        as_of_seq: research.state_seq,
        ...(asOf === undefined
          ? { evaluation_queue: this.evaluationQueue(researchId) }
          : {}),
        llm,
      };
    }
    let historical: Research | null = null;
    const workers = new Map<string, Worker>(),
      reviews = new Map<string, Review>(),
      evaluations = new Map<string, Evaluation>(),
      messages = new Map<string, InboxMessage>();
    for (const row of this.db
      .prepare(
        "SELECT data FROM events WHERE research_id=? AND seq<=? ORDER BY seq",
      )
      .all(researchId, asOf)) {
      const e = decode<ResearchEvent>(row);
      if (e.effects.research)
        historical = { ...historical, ...e.effects.research } as Research;
      if (e.effects.worker)
        workers.set(e.effects.worker.worker_id, e.effects.worker);
      if (e.effects.review)
        reviews.set(e.effects.review.review_id, e.effects.review);
      if (e.effects.evaluation)
        evaluations.set(
          e.effects.evaluation.evaluation_id,
          e.effects.evaluation,
        );
      if (e.effects.message)
        messages.set(e.effects.message.message_id, e.effects.message);
    }
    if (!historical) fail("History unavailable");
    return {
      research: historical,
      // Match live-table ordering, including when a paginated query switches
      // from the current-table path to historical replay after another commit.
      workers: [...workers.values()].sort(
        (a, b) =>
          a.created_at - b.created_at || compareIds(a.worker_id, b.worker_id),
      ),
      reviews: [...reviews.values()],
      evaluations: [...evaluations.values()],
      messages: [...messages.values()].sort(
        (a, b) =>
          a.created_at - b.created_at || compareIds(a.message_id, b.message_id),
      ),
      as_of_seq: asOf,
      llm: {
        active: null,
        queued: null,
        limit: historical.config.effective.llm.max_concurrent_requests,
      },
    };
  }
  setting<T>(key: string): T | undefined {
    const row = this.db
      .prepare("SELECT data FROM settings WHERE key=?")
      .get(key);
    return row ? decode<T>(row) : undefined;
  }
  setSetting(key: string, value: unknown) {
    this.db
      .prepare(
        "INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data",
      )
      .run(key, JSON.stringify(value));
  }
  issueToken(
    researchId: string,
    role: string,
    target: string | null = null,
  ): string {
    const token = id() + id() + id();
    this.db
      .prepare("INSERT INTO capabilities VALUES(?,?,?,?)")
      .run(hash(token), researchId, role, target);
    return token;
  }
  capability(
    token: string,
  ): { research_id: string; role: string; target: string | null } | undefined {
    return this.db
      .prepare("SELECT research_id,role,target FROM capabilities WHERE hash=?")
      .get(hash(token)) as
      | { research_id: string; role: string; target: string | null }
      | undefined;
  }
  enqueue(
    researchId: string,
    target: string,
    method: string,
    args: unknown,
    requestId = id(),
  ): string {
    const payload = JSON.stringify(args);
    this.db
      .prepare(
        "INSERT OR IGNORE INTO mailbox(id,research_id,target,method,args,created_at) VALUES(?,?,?,?,?,?)",
      )
      .run(requestId, researchId, target, method, payload, Date.now());
    const existing = this.db
      .prepare("SELECT research_id,target,method,args FROM mailbox WHERE id=?")
      .get(requestId) as {
      research_id: string;
      target: string;
      method: string;
      args: string;
    };
    if (
      existing.research_id !== researchId ||
      existing.target !== target ||
      existing.method !== method ||
      existing.args !== payload
    )
      fail("Mailbox request ID reused for different content");
    return requestId;
  }
  // SQLite insertion order breaks same-millisecond ties and survives clock
  // changes; random request IDs must not determine experiment admission order.
  pending(
    researchId: string,
    target: string,
  ): { id: string; method: string; args: string }[] {
    return this.db
      .prepare(
        "SELECT id,method,args FROM mailbox WHERE research_id=? AND target=? AND finished_at IS NULL ORDER BY rowid",
      )
      .all(researchId, target) as {
      id: string;
      method: string;
      args: string;
    }[];
  }
  finish(
    requestId: string,
    result: unknown,
    error?: string,
    errorCode?: string,
  ) {
    this.db
      .prepare(
        "UPDATE mailbox SET result=?,error=?,error_code=?,finished_at=? WHERE id=? AND finished_at IS NULL",
      )
      .run(
        JSON.stringify(result ?? null),
        error ?? null,
        error === undefined ? null : (errorCode ?? "internal_error"),
        Date.now(),
        requestId,
      );
  }
  response(requestId: string):
    | {
        result: string | null;
        error: string | null;
        error_code: string | null;
        finished_at: number | null;
      }
    | undefined {
    return this.db
      .prepare(
        "SELECT result,error,error_code,finished_at FROM mailbox WHERE id=?",
      )
      .get(requestId) as
      | {
          result: string | null;
          error: string | null;
          error_code: string | null;
          finished_at: number | null;
        }
      | undefined;
  }
  watermark(
    researchId: string,
    target: string,
    seq: number,
    path: string,
    bytes: number,
  ) {
    if (
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      !Number.isSafeInteger(seq) ||
      seq < 1 ||
      seq >
        (this.mutationSequence?.researchId === researchId
          ? this.mutationSequence.seq
          : this.getResearch(researchId).state_seq)
    )
      fail("Invalid session watermark");
    this.db
      .prepare("INSERT OR IGNORE INTO session_watermarks VALUES(?,?,?,?,?)")
      .run(researchId, target, seq, path, bytes);
    const old = this.db
      .prepare(
        "SELECT path,bytes FROM session_watermarks WHERE research_id=? AND target=? AND seq=?",
      )
      .get(researchId, target, seq) as { path: string; bytes: number };
    if (old.path !== path || old.bytes !== bytes)
      fail("A historical session watermark is immutable");
  }
  watermarkedSession(
    researchId: string,
    target: string,
    seq: number,
    path?: string,
  ): { path: string; bytes: number } | undefined {
    return this.db
      .prepare(
        "SELECT path,bytes FROM session_watermarks WHERE research_id=? AND target=? AND seq<=? AND (? IS NULL OR path=?) ORDER BY seq DESC LIMIT 1",
      )
      .get(researchId, target, seq, path ?? null, path ?? null) as
      | { path: string; bytes: number }
      | undefined;
  }
}
