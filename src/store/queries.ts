import { workerListFilter, canonicalFilter } from "./worker-filter.js";
import { workerOrder } from "./worker-order.js";
import { git } from "../git.js";
import { resolve, join } from "node:path";
import { access } from "node:fs/promises";
import { createHmac, timingSafeEqual } from "node:crypto";
import { and, count, eq, inArray, sql } from "drizzle-orm";
import type {
  Worker,
  ListFilters,
  ListSort,
  Page,
  WorkerList,
  WorkerDetails,
} from "../protocol/index.js";
import { Store } from "./index.js";
import { PopulationReader } from "./population.js";
import { workers } from "./schema.js";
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

type WorkerPageRequest = {
  filter: ReturnType<typeof workerListFilter>;
  order: ReturnType<typeof workerOrder>;
  offset: number;
  limit: number;
};

export class Queries {
  readonly key: string;
  private readonly population: PopulationReader;
  private historyFrame?: { seq: number; workers: readonly Worker[] };
  constructor(
    readonly store: Store,
    readonly researchId: string,
    population = new PopulationReader(store, researchId),
  ) {
    this.population = population;
    const key = store.metadata<string>("cursor_key");
    if (key === undefined) {
      store.initializeMetadata("cursor_key", id() + id());
      this.key = store.metadata<string>("cursor_key")!;
    } else this.key = key;
  }
  private workersOwnedBy(researchIds: readonly string[]) {
    if (researchIds.length === 1)
      return eq(workers.research_id, researchIds[0]!);
    // One parameter covers the full ancestry, even for long chains of forks.
    const ids = this.store.orm
      .select({ id: sql<string>`value` })
      .from(sql`json_each(${JSON.stringify(researchIds)})`);
    return inArray(workers.research_id, ids);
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
  private position(cursor: string | undefined, query: string, latest: number) {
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
    // A nested read might see uncommitted events from the caller's transaction.
    const cacheHistory = !this.store.db.inTransaction;
    return this.store.read(() =>
      this.listInTransaction(filters, sort, cursor, limit, cacheHistory),
    );
  }

  private listInTransaction(
    filters: ListFilters,
    sort: ListSort,
    cursor: string | undefined,
    limit: number,
    cacheHistory: boolean,
  ): WorkerList {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      fail("limit must be an integer from 1 to 100");
    if (!filters || typeof filters !== "object" || Array.isArray(filters))
      fail("Invalid filters");
    const research = this.store.getResearch(this.researchId);
    const filter = workerListFilter(filters);
    const order = workerOrder(sort, research);
    const query = hash(
      JSON.stringify({
        research: this.researchId,
        filters: canonicalFilter(filters),
        sort: order.sort,
        kind: "list_workers",
      }),
    );
    const pos = this.position(cursor, query, research.state_version);
    const request = { filter, order, offset: pos.offset, limit };
    const historical = pos.seq !== research.state_version;
    const { page, total } = historical
      ? this.historicalPage(request, pos.seq, cacheHistory)
      : this.currentPage(request);
    return {
      workers: page.map((worker) => {
        const result =
          worker.status === "completed" ? completedResult(worker) : null;
        return {
          worker_id: worker.worker_id,
          parent_worker_id: worker.parent_worker_id,
          description: worker.description,
          status: worker.status,
          created_at: worker.created_at,
          finished_at: worker.finished_at,
          result: historical ? structuredClone(result) : result,
        };
      }),
      total_workers: total,
      next_cursor:
        pos.offset + limit < total
          ? this.cursor(pos.seq, pos.offset + limit, query)
          : null,
    };
  }

  private currentPage({
    filter: { status, matches },
    order,
    offset,
    limit,
  }: WorkerPageRequest) {
    const orm = this.store.orm;
    const scoped = and(
      this.workersOwnedBy([this.researchId, ...this.population.ancestorIds()]),
      status === undefined ? undefined : sql`${workers.status} = ${status}`,
    );
    if (!matches)
      return {
        total: orm.select({ total: count() }).from(workers).where(scoped).get()!
          .total,
        page: orm
          .select({ data: workers.data })
          .from(workers)
          .where(scoped)
          .orderBy(order.orderBy(order.valueSql, workers.id))
          .limit(limit)
          .offset(offset)
          .all()
          .map(({ data }) => data),
      };

    this.store.db.function(
      "evoresearch_worker_matches",
      { deterministic: true },
      (json) => Number(matches(JSON.parse(String(json)))),
    );
    const matched = orm
      .select({
        id: workers.id,
        sort_value: sql`${order.valueSql}`.as("sort_value"),
      })
      .from(workers)
      .where(and(scoped, sql`evoresearch_worker_matches(${workers.data}) = 1`));
    // Count and paginate the same matches. Buffer just IDs and sort keys,
    // then fetch the full records required for the requested page.
    const rows = orm.all<{ data: string | null; total: number }>(sql`
      with matched as materialized (${matched.getSQL()}),
      page as (
        select id, sort_value from matched
        order by ${order.orderBy(sql`sort_value`, sql`id`)}
        limit ${limit} offset ${offset}
      )
      select ${workers.data}, totals.total
      from (select count(*) as total from matched) totals
      left join page on true
      left join ${workers} on ${workers.id} = page.id
      order by ${order.orderBy(sql`page.sort_value`, sql`page.id`)}
    `);
    return {
      total: rows[0]!.total,
      page: rows.flatMap(({ data }) =>
        data === null ? [] : [JSON.parse(data) as Worker],
      ),
    };
  }

  private historicalPage(
    { filter: { status, matches }, order, offset, limit }: WorkerPageRequest,
    seq: number,
    cache: boolean,
  ) {
    const rows = this.historicalWorkers(seq, cache).filter(
      (worker) =>
        (status === undefined || worker.status === status) &&
        (!matches || matches(worker)),
    );
    rows.sort(order.compare);
    return { total: rows.length, page: rows.slice(offset, offset + limit) };
  }

  private historicalWorkers(seq: number, cache: boolean): readonly Worker[] {
    if (cache && this.historyFrame?.seq === seq)
      return this.historyFrame.workers;
    const rows = this.store.snapshot(this.researchId, seq).workers;
    const owners = this.population.ancestorIds();
    if (owners.length) {
      const inherited = this.store.orm
        .select({ data: workers.data })
        .from(workers)
        .where(this.workersOwnedBy(owners))
        .all();
      for (const { data } of inherited) rows.push(data);
    }
    if (cache) this.historyFrame = { seq, workers: rows };
    return rows;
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
      const worker = this.population.worker(workerId);
      const parents = new Map(
        this.store.orm
          .select({ id: workers.id, parent: workers.parent_worker_id })
          .from(workers)
          .where(
            this.workersOwnedBy([
              this.researchId,
              ...this.population.ancestorIds(),
            ]),
          )
          .all()
          .map(({ id, parent }) => [id, parent]),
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
        .evaluations(worker.research_id, workerId)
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
    const pos = this.position(
      cursor,
      query,
      this.store.getResearch(this.researchId).state_version,
    );
    const snap = this.population.snapshot(pos.seq);
    const workers = paretoFront(resultPoints(snap), snap.task.primary).sort(
      (a, b) =>
        a.source === b.source
          ? a.id.localeCompare(b.id)
          : a.source === "baseline"
            ? -1
            : 1,
    );
    return this.page(workers, pos.seq, pos.offset, query);
  }
}
