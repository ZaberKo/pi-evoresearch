import { resultFilter, canonicalFilter } from "./result-filter.js";
import { git } from "../git.js";
import { researchTask } from "../task/index.js";
import { resolve, join } from "node:path";
import { access } from "node:fs/promises";
import { createHmac, timingSafeEqual } from "node:crypto";
import type {
  Worker,
  ListFilters,
  ListSort,
  Page,
  WorkerList,
  WorkerDetails,
} from "../protocol/index.js";
import { Store } from "./index.js";
import { fail, hash, id } from "../util.js";
import { paretoFront, resultPoints } from "../domain/frontier.js";

export type PublicWorker = Omit<Worker, "researcher_session_snapshot">;
export function publicWorker(worker: Worker): PublicWorker {
  const { researcher_session_snapshot: _, ...visible } = worker;
  return visible;
}
function completedResult(worker: Worker) {
  if (
    !worker.final_commit ||
    !worker.result ||
    !worker.result.selected_runs?.length
  )
    fail(
      "Completed worker has incomplete result evidence: " + worker.worker_id,
    );
  return worker.result;
}
export class Queries {
  readonly key: string;
  constructor(
    readonly store: Store,
    readonly researchId: string,
  ) {
    store.initializeMetadata("cursor_key", id() + id());
    this.key = store.metadata<string>("cursor_key")!;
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
  private position(cursor: string | undefined, query: string) {
    const latest = this.store.getResearch(this.researchId).state_version;
    let value = { seq: latest, offset: 0, query };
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
        Buffer.byteLength(sign) !== Buffer.byteLength(expected) ||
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
        value.offset < 0
      )
        fail(
          "Cursor belongs to a different query. Keep the original filters and sort, or omit cursor when changing them.",
        );
    }
    if (!Number.isSafeInteger(value.seq) || value.seq < 1 || value.seq > latest)
      fail(
        "Invalid cursor version. Expected an integer from 1 to " +
          latest +
          "; omit cursor for current state.",
      );
    return value;
  }
  list(
    filters: ListFilters = {},
    sort: ListSort = { field: "created_at", direction: "desc" },
    cursor?: string,
    limit = 30,
  ): WorkerList {
    return this.store.read(() =>
      this.listInTransaction(filters, sort, cursor, limit),
    );
  }
  private listInTransaction(
    filters: ListFilters = {},
    sort: ListSort = { field: "created_at", direction: "desc" },
    cursor?: string,
    limit = 30,
  ): WorkerList {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      fail("limit must be an integer from 1 to 100");
    if (!filters || typeof filters !== "object" || Array.isArray(filters))
      fail("Invalid filters");
    if (!sort || typeof sort !== "object" || Array.isArray(sort))
      fail(
        "Invalid sort. Use field created_at/finished_at/primary and direction asc/desc; primary sorting also requires a declared key.",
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
    const research = this.store.getResearch(this.researchId);
    const matches = resultFilter(filters);
    // The read transaction is synchronous: the predicate cannot change mid-query.
    // Match only the small result JSON inside SQLite, before sorting/pagination;
    // no full Worker rows are materialized in JS for filtering.
    this.store.db.function(
      "evoresearch_result_matches",
      { deterministic: true },
      (json) => (json === null ? 0 : Number(matches(JSON.parse(String(json))))),
    );
    if (
      !["created_at", "finished_at", "primary"].includes(sort.field) ||
      !["asc", "desc"].includes(sort.direction ?? "desc")
    )
      fail(
        "Invalid sort. Use field created_at/finished_at/primary and direction asc/desc; primary sorting also requires a declared key.",
      );
    if (
      sort.field === "primary" &&
      !researchTask(research).primary.some((o) => o.key === sort.key)
    )
      fail(
        "Unknown primary sort key: " +
          JSON.stringify(sort.key) +
          ". Use one of: " +
          researchTask(research)
            .primary.map((o) => o.key)
            .join(", "),
      );
    const query = hash(
      JSON.stringify({
        research: this.researchId,
        filters: canonicalFilter(filters),
        sort: {
          field: sort.field,
          key: sort.field === "primary" ? sort.key : undefined,
          direction: sort.direction ?? "desc",
        },
        kind: "list",
      }),
    );
    const pos = this.position(cursor, query);
    const historical =
      pos.seq === research.state_version
        ? undefined
        : this.store.snapshot(this.researchId, pos.seq);
    // Current queries read complete rows. Only a cursor pinned to an older version replays events.
    const cte = historical
      ? `WITH workers AS (SELECT value AS data,json_extract(value,'$.worker_id') AS id,json_extract(value,'$.parent_worker_id') AS parent_worker_id,json_extract(value,'$.status') AS status FROM json_each(?))`
      : `WITH workers AS (SELECT data,id,parent_worker_id,status FROM main.workers WHERE research_id=?)`;
    const sourceArg = historical
      ? JSON.stringify(historical.workers)
      : this.researchId;
    const args: (string | number | null)[] = [sourceArg],
      where: string[] = [
        "status='completed'",
        "evoresearch_result_matches(json_extract(data,'$.result'))=1",
      ];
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
        ? ["$.result.primary." + JSON.stringify(sort.key)]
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
    const cteArgCount = 1;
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
    return {
      workers: workers.map((worker) => ({
        worker_id: worker.worker_id,
        description: worker.description,
        result: completedResult(worker),
      })),
      total_workers: total,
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
  async get(workerId: string): Promise<WorkerDetails> {
    // Release the SQLite read transaction before inspecting Git.
    const detail = this.store.read((): WorkerDetails => {
      if (typeof workerId !== "string" || !workerId || workerId.length > 200)
        fail("Invalid worker ID");
      const worker = this.store.worker(this.researchId, workerId);
      const parents = new Map(
        (
          this.store.db
            .prepare(
              "SELECT id,parent_worker_id FROM workers WHERE research_id=?",
            )
            .all(this.researchId) as {
            id: string;
            parent_worker_id: string | null;
          }[]
        ).map((row) => [row.id, row.parent_worker_id]),
      );
      const ancestors: string[] = [];
      const visited = new Set([workerId]);
      let parent = worker.parent_worker_id;
      while (parent !== null) {
        if (visited.has(parent))
          fail("Worker ancestry contains a cycle: " + parent);
        if (!parents.has(parent))
          fail("Worker ancestry is missing parent: " + parent);
        ancestors.push(parent);
        visited.add(parent);
        parent = parents.get(parent)!;
      }
      const runs = this.store
        .evaluations(this.researchId, workerId)
        .sort((a, b) => a.run_number - b.run_number);
      const run = runs.at(-1);
      return {
        worker_id: worker.worker_id,
        description: worker.description,
        status: worker.status,
        ancestor_ids: ancestors.reverse(),
        parent_commit: worker.parent_commit,
        current_commit: null,
        final_commit: worker.final_commit,
        worktree: resolve(worker.worktree_path),
        experiment: worker.experiment_path,
        assignment: worker.assignment.file_path,
        report: worker.report?.file_path ?? null,
        result: worker.status === "completed" ? completedResult(worker) : null,
        latest_run: run
          ? { run_number: run.run_number, status: run.status }
          : null,
        runs: runs.map(
          ({
            run_number,
            status,
            code_commit,
            output_commit,
            archive_error,
          }) => ({
            run_number,
            status,
            code_commit,
            output_commit,
            archive_error,
          }),
        ),
        last_error: worker.last_error,
        ...(worker.cancellation ? { cancellation: worker.cancellation } : {}),
      };
    });
    try {
      await access(join(detail.worktree, ".git"));
      detail.current_commit = (
        await git(detail.worktree, ["rev-parse", "--verify", "HEAD^{commit}"])
      ).trim();
    } catch {
      // Queued Workers may not yet have a worktree. Never substitute an old recorded commit.
    }
    return detail;
  }

  frontier(cursor?: string) {
    const query = hash(this.researchId + ":frontier");
    const pos = this.position(cursor, query);
    const snap = this.store.snapshot(this.researchId, pos.seq);
    const workers = paretoFront(
      resultPoints(snap),
      researchTask(snap.research).primary,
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
