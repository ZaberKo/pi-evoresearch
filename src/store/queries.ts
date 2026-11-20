import { workerFilter, canonicalFilter } from "./worker-filter.js";
import { git } from "../git.js";
import { researchTask } from "../task/index.js";
import { resolve, join } from "node:path";
import { access } from "node:fs/promises";
import { createHmac, timingSafeEqual } from "node:crypto";
import { asc, count, desc, eq, inArray, sql } from "drizzle-orm";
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

function jsonRows(values: readonly unknown[]) {
  return sql`json_each(${JSON.stringify(values)})`;
}

export class Queries {
  readonly key: string;
  private readonly population: PopulationReader;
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
    // One parameter covers the full ancestry, even for long chains of forks.
    const ids = this.store.orm
      .select({ id: sql<string>`value` })
      .from(jsonRows(researchIds));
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
    return this.store.read(() =>
      this.listInTransaction(filters, sort, cursor, limit),
    );
  }
  private listInTransaction(
    filters: ListFilters,
    sort: ListSort,
    cursor: string | undefined,
    limit: number,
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
    const matches = workerFilter(filters);
    // The read transaction is synchronous: the predicate cannot change mid-query.
    // Filter in SQLite before sorting and pagination; no temporary Worker shape
    // is substituted for the stored record.
    this.store.db.function(
      "evoresearch_worker_matches",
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
    if (sort.field === "primary") {
      const objectives = researchTask(research).primary;
      if (!objectives.some((o) => o.key === sort.key))
        fail(
          "Unknown primary sort key: " +
            JSON.stringify(sort.key) +
            ". Use one of: " +
            objectives.map((o) => o.key).join(", "),
        );
    }
    const query = hash(
      JSON.stringify({
        research: this.researchId,
        filters: canonicalFilter(filters),
        sort: {
          field: sort.field,
          key: sort.field === "primary" ? sort.key : undefined,
          direction: sort.direction ?? "desc",
        },
        kind: "list_workers",
      }),
    );
    const pos = this.position(cursor, query, research.state_version);
    const historical =
      pos.seq === research.state_version
        ? undefined
        : this.store.snapshot(this.researchId, pos.seq);
    // Current queries read complete rows. Only a cursor pinned to an older version replays events.
    const owners = this.population.ancestorIds();
    const orm = this.store.orm;
    const stored = orm
      .select({ data: workers.data, id: workers.id, status: workers.status })
      .from(workers)
      .where(
        this.workersOwnedBy(historical ? owners : [this.researchId, ...owners]),
      );
    const population = (
      historical
        ? stored.unionAll(
            orm
              .select({
                data: sql<Worker>`value`,
                id: sql<string>`json_extract(value, '$.worker_id')`,
                status: sql<Worker["status"]>`json_extract(value, '$.status')`,
              })
              .from(jsonRows(historical.workers)),
          )
        : stored
    ).as("population");
    const completed = eq(population.status, "completed");
    // Results become public only on completion, matching the returned summary.
    const filtered = eq(
      sql<number>`evoresearch_worker_matches(
      case when ${completed} then ${population.data}
        else json_set(${population.data}, '$.result', null) end
    )`,
      1,
    );
    const total = orm
      .select({ total: count() })
      .from(population)
      .where(filtered)
      .get()!.total;
    const value =
      sort.field === "primary"
        ? sql`case when ${completed} then json_extract(${population.data}, ${"$.result.primary." + JSON.stringify(sort.key)}) end`
        : sql`json_extract(${population.data}, ${"$." + sort.field})`;
    const order = sort.direction === "asc" ? asc : desc;
    const rows = orm
      .select({ data: population.data })
      .from(population)
      .where(filtered)
      .orderBy(sql`${order(value)} nulls last`, asc(population.id))
      .limit(limit)
      .offset(pos.offset)
      .all();
    return {
      workers: rows.map(({ data: worker }) => ({
        worker_id: worker.worker_id,
        parent_worker_id: worker.parent_worker_id,
        description: worker.description,
        status: worker.status,
        created_at: worker.created_at,
        finished_at: worker.finished_at,
        result: worker.status === "completed" ? completedResult(worker) : null,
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
