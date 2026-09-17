import { WORKER_STATUSES } from "../protocol/index.js";
import { createHmac, timingSafeEqual } from "node:crypto";
import type {
  Worker,
  Evaluation,
  ListFilters,
  ListSort,
  Page,
} from "../protocol/index.js";
import { Store } from "./index.js";
import { fail, hash, id } from "../util.js";
import { paretoFront, resultPoints } from "../domain/frontier.js";

export type PublicWorker = Omit<
  Worker,
  "runner_token" | "source" | "assignment_hash"
>;
export function publicWorker(worker: Worker): PublicWorker {
  const {
    runner_token: _,
    source: _source,
    assignment_hash: _hash,
    ...visible
  } = worker;
  return visible;
}
export class Queries {
  readonly key: string;
  constructor(
    readonly store: Store,
    readonly researchId: string,
  ) {
    store.db
      .prepare("INSERT OR IGNORE INTO settings(key,data) VALUES(?,?)")
      .run("cursor_key", JSON.stringify(id() + id()));
    this.key = store.setting<string>("cursor_key")!;
  }
  private cursor(seq: number, offset: number, query: string) {
    const body = Buffer.from(JSON.stringify({ seq, offset, query })).toString(
      "base64url",
    );
    return (
      body +
      "." +
      createHmac("sha256", this.key).update(body).digest("base64url")
    );
  }
  private position(cursor: string | undefined, query: string, asOf?: number) {
    const latest = this.store.getResearch(this.researchId).state_seq;
    let value = { seq: asOf ?? latest, offset: 0, query };
    if (cursor !== undefined) {
      if (typeof cursor !== "string" || cursor.length > 4096)
        fail(
          "Invalid cursor. Copy next_cursor unchanged from this query, or omit cursor to start a fresh query.",
        );
      const parts = cursor.split(".");
      const [body, sign] = parts;
      if (parts.length !== 2 || !body || !sign)
        fail(
          "Invalid cursor. Copy next_cursor unchanged from this query, or omit cursor to start a fresh query.",
        );
      const expected = createHmac("sha256", this.key)
        .update(body)
        .digest("base64url");
      if (
        sign.length !== expected.length ||
        !timingSafeEqual(Buffer.from(sign), Buffer.from(expected))
      )
        fail(
          "Invalid cursor. Copy next_cursor unchanged from this query, or omit cursor to start a fresh query.",
        );
      try {
        value = JSON.parse(Buffer.from(body, "base64url").toString());
      } catch {
        fail(
          "Invalid cursor. Copy next_cursor unchanged from this query, or omit cursor to start a fresh query.",
        );
      }
      if (
        !value ||
        typeof value !== "object" ||
        value.query !== query ||
        !Number.isSafeInteger(value.offset) ||
        value.offset < 0 ||
        (asOf !== undefined && asOf !== value.seq)
      )
        fail(
          "Cursor belongs to a different query. Keep the original filters/sort/worker/as_of, or omit cursor when changing them.",
        );
    }
    if (!Number.isSafeInteger(value.seq) || value.seq < 1 || value.seq > latest)
      fail(
        "Invalid history sequence. as_of must be an integer from 1 to " +
          latest +
          "; omit it for current state.",
      );
    return value;
  }
  list(
    filters: ListFilters = {},
    sort: ListSort = { field: "created_at", direction: "desc" },
    cursor?: string,
    limit = 30,
  ) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      fail("limit must be an integer from 1 to 100");
    if (!filters || typeof filters !== "object" || Array.isArray(filters))
      fail("Invalid filters");
    if (!sort || typeof sort !== "object" || Array.isArray(sort))
      fail(
        "Invalid sort. Use field created_at/completed_at/primary and direction asc/desc; primary sorting also requires a declared key.",
      );
    if (
      Object.keys(filters).some(
        (key) =>
          ![
            "status",
            "parent_worker_id",
            "ancestor_worker_id",
            "text",
            "primary",
          ].includes(key),
      )
    )
      fail(
        "Unknown filter field. Allowed fields: status, parent_worker_id, ancestor_worker_id, text, primary. Received: " +
          Object.keys(filters).join(", "),
      );
    if (
      Object.keys(sort).some(
        (key) => !["field", "key", "direction"].includes(key),
      )
    )
      fail(
        "Unknown sort field. sort accepts field, key, direction. Received: " +
          Object.keys(sort).join(", "),
      );
    if (
      filters.status !== undefined &&
      (!Array.isArray(filters.status) ||
        filters.status.some(
          (s) => !(WORKER_STATUSES as readonly string[]).includes(s),
        ))
    )
      fail(
        "Invalid statuses. Use an array containing: " +
          WORKER_STATUSES.join(", "),
      );
    for (const field of [
      "text",
      "ancestor_worker_id",
      "parent_worker_id",
    ] as const) {
      const value = filters[field];
      if (
        value !== undefined &&
        !(field === "parent_worker_id" && value === null) &&
        (typeof value !== "string" || value.length > 10000)
      )
        fail("Invalid " + field);
    }
    if (filters.primary !== undefined && !Array.isArray(filters.primary))
      fail("Invalid primary filters");
    const research = this.store.getResearch(this.researchId);
    for (const condition of filters.primary ?? [])
      if (
        !condition ||
        typeof condition !== "object" ||
        !research.task.primary.some((o) => o.key === condition.key) ||
        !["lt", "lte", "eq", "gte", "gt"].includes(condition.op) ||
        !Number.isFinite(condition.value)
      )
        fail(
          "Invalid primary filter. Use {key, op, value}, op lt/lte/eq/gte/gt and a finite numeric value. Declared keys: " +
            research.task.primary.map((o) => o.key).join(", "),
        );
    if (
      !["created_at", "completed_at", "primary"].includes(sort.field) ||
      !["asc", "desc"].includes(sort.direction ?? "desc")
    )
      fail(
        "Invalid sort. Use field created_at/completed_at/primary and direction asc/desc; primary sorting also requires a declared key.",
      );
    if (
      sort.field === "primary" &&
      !research.task.primary.some((o) => o.key === sort.key)
    )
      fail(
        "Unknown primary sort key: " +
          JSON.stringify(sort.key) +
          ". Use one of: " +
          research.task.primary.map((o) => o.key).join(", "),
      );
    const query = hash(
      JSON.stringify({
        research: this.researchId,
        filters,
        sort,
        kind: "list",
      }),
    );
    const pos = this.position(cursor, query);
    // An immutable event prefix prevents concurrent writers leaking newer rows into a cursor page.
    let cte = `WITH RECURSIVE versioned AS (
   SELECT json_extract(data,'$.effects.worker') AS data,
    row_number() OVER (PARTITION BY json_extract(data,'$.effects.worker.worker_id') ORDER BY seq DESC) AS version
   FROM events WHERE research_id=? AND seq<=? AND json_type(data,'$.effects.worker')='object'
  ), workers AS (
   SELECT data,json_extract(data,'$.worker_id') AS id,json_extract(data,'$.parent_worker_id') AS parent_id,
    json_extract(data,'$.status') AS status FROM versioned WHERE version=1
  )`;
    const args: (string | number | null)[] = [this.researchId, pos.seq],
      where: string[] = [];
    if (filters.ancestor_worker_id) {
      cte +=
        ", descendants(id) AS (SELECT id FROM workers WHERE parent_id=? UNION SELECT w.id FROM workers w JOIN descendants d ON w.parent_id=d.id)";
      args.push(filters.ancestor_worker_id);
      where.push("id IN (SELECT id FROM descendants) AND id<>?");
      args.push(filters.ancestor_worker_id);
    }
    if (filters.status) {
      if (!filters.status.length) where.push("0");
      else {
        where.push(
          "status IN (" + filters.status.map(() => "?").join(",") + ")",
        );
        args.push(...filters.status);
      }
    }
    if (Object.hasOwn(filters, "parent_worker_id")) {
      if (filters.parent_worker_id === null) where.push("parent_id IS NULL");
      else if (filters.parent_worker_id === undefined)
        fail("parent_worker_id must be a string or null");
      else {
        where.push("parent_id=?");
        args.push(filters.parent_worker_id);
      }
    }
    if (filters.text) {
      where.push(
        "(instr(lower(json_extract(data,'$.assignment')),lower(?))>0 OR instr(lower(COALESCE(json_extract(data,'$.error'),'')),lower(?))>0)",
      );
      args.push(filters.text, filters.text);
    }
    for (const c of filters.primary ?? []) {
      where.push(
        "status='completed' AND json_extract(data,?) " +
          { lt: "<", lte: "<=", eq: "=", gte: ">=", gt: ">" }[c.op] +
          " ?",
      );
      args.push("$.metrics.primary." + JSON.stringify(c.key), c.value);
    }
    const from =
      " FROM workers" + (where.length ? " WHERE " + where.join(" AND ") : "");
    const total = (
      this.store.db
        .prepare(cte + " SELECT COUNT(*) AS n" + from)
        .get(...args) as { n: number }
    ).n;
    const value =
      sort.field === "primary"
        ? "CASE WHEN status='completed' THEN json_extract(data,?) END"
        : "json_extract(data,'$." + sort.field + "')";
    const sortArgs =
      sort.field === "primary"
        ? ["$.metrics.primary." + JSON.stringify(sort.key)]
        : [];
    const sql =
      cte +
      " SELECT data," +
      value +
      " AS sort_value" +
      from +
      " ORDER BY sort_value IS NULL,sort_value " +
      (sort.direction === "asc" ? "ASC" : "DESC") +
      ",id ASC LIMIT ? OFFSET ?";
    // SELECT placeholders occur after CTE placeholders and before WHERE placeholders.
    const cteArgCount = filters.ancestor_worker_id ? 3 : 2;
    const rows = this.store.db
      .prepare(sql)
      .all(
        ...args.slice(0, cteArgCount),
        ...sortArgs,
        ...args.slice(cteArgCount),
        limit,
        pos.offset,
      );
    const workers = rows.map(
      (row) => JSON.parse((row as { data: string }).data) as Worker,
    );
    const latestRuns = new Map<string, Evaluation>();
    if (workers.length) {
      const records = this.store.db
        .prepare(
          `WITH runs AS (
        SELECT json_extract(data,'$.effects.evaluation') data,
        row_number() OVER (PARTITION BY json_extract(data,'$.effects.evaluation.worker_id')
          ORDER BY json_extract(data,'$.effects.evaluation.run_number') DESC, seq DESC) position
        FROM events WHERE research_id=? AND seq<=? AND json_type(data,'$.effects.evaluation')='object'
          AND json_extract(data,'$.effects.evaluation.worker_id') IN (${workers.map(() => "?").join(",")})
      ) SELECT data FROM runs WHERE position=1`,
        )
        .all(this.researchId, pos.seq, ...workers.map((w) => w.worker_id));
      for (const row of records) {
        const e = JSON.parse((row as { data: string }).data) as Evaluation;
        latestRuns.set(e.worker_id, e);
      }
    }
    return {
      items: workers.map((w) => {
        const run = latestRuns.get(w.worker_id);
        return {
          worker_id: w.worker_id,
          title: w.assignment_title,
          parent_worker_id: w.parent_worker_id,
          status: w.status,
          git: {
            worktree: w.worktree,
            branch: w.branch,
            parent_commit: w.parent_commit,
          },
          latest_run: run
            ? {
                number: run.run_number,
                status: run.status,
                commit: run.candidate_commit,
              }
            : null,
          result:
            w.status === "completed" && w.metrics
              ? { commit: w.final_commit, primary: w.metrics.primary }
              : null,
        };
      }),
      total,
      as_of_seq: pos.seq,
      next_cursor:
        pos.offset + limit < total
          ? this.cursor(pos.seq, pos.offset + limit, query)
          : null,
    };
  }

  private page<T>(
    items: T[],
    seq: number,
    offset: number,
    query: string,
  ): Page<T> {
    return {
      items: items.slice(offset, offset + 30),
      total: items.length,
      as_of_seq: seq,
      next_cursor:
        offset + 30 < items.length
          ? this.cursor(seq, offset + 30, query)
          : null,
    };
  }
  get(workerId: string, asOf?: number, cursor?: string) {
    if (typeof workerId !== "string" || !workerId || workerId.length > 200)
      fail("Invalid worker ID");
    const query = hash(
      JSON.stringify({
        research: this.researchId,
        worker: workerId,
        kind: "detail",
      }),
    );
    const pos = this.position(cursor, query, asOf);
    const snap = this.store.snapshot(this.researchId, pos.seq);
    const worker = snap.workers.find((w) => w.worker_id === workerId);
    if (!worker)
      fail(
        "Unknown worker at this time: " +
          workerId +
          ". Use list_workers to find an ID at the same as_of sequence, or omit as_of/cursor for current state.",
        "not_found",
      );
    const records = [
      ...snap.reviews
        .filter((r) => r.worker_id === workerId)
        .map((r) => ({ kind: "review" as const, record: r })),
      ...snap.evaluations
        .filter((e) => e.worker_id === workerId)
        .map((e) => ({ kind: "evaluation" as const, record: e })),
    ].sort((a, b) => a.record.created_at - b.record.created_at);
    const page = this.page(records, pos.seq, pos.offset, query);
    return {
      worker: {
        ...publicWorker(worker),
        assignment_path:
          worker.worktree + "/" + worker.record_directory + "/assignment.md",
        result_path: worker.final_commit
          ? worker.worktree + "/" + worker.record_directory + "/result.json"
          : null,
      },
      ...page,
    };
  }
  frontier(cursor?: string) {
    const query = hash(this.researchId + ":frontier");
    const pos = this.position(cursor, query);
    const snap = this.store.snapshot(this.researchId, pos.seq);
    const workers = paretoFront(
      resultPoints(snap),
      snap.research.task.primary,
    ).sort((a, b) =>
      a.source === b.source
        ? a.id.localeCompare(b.id)
        : a.source === "baseline"
          ? -1
          : 1,
    );
    return this.page(workers, pos.seq, pos.offset, query);
  }
}
