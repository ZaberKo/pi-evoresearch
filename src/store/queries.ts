import { MAX_WORKER_OUTPUT_CHARS } from "../protocol/index.js";
import { workerListFilter, canonicalFilter } from "./worker-filter.js";
import { normalizeWorkerSort, workerOrder } from "./worker-order.js";
import { git } from "../git.js";
import { deliveryFile } from "../domain/worker.js";
import { join } from "node:path";
import { access } from "node:fs/promises";
import { and, eq, inArray, sql } from "drizzle-orm";
import type {
  Worker,
  ListFilters,
  ListSort,
  Page,
  WorkerList,
  WorkerSummary,
  WorkerDetails,
} from "../protocol/index.js";
import { Store } from "./index.js";
import { PopulationReader } from "./population.js";
import type { StoredWorker } from "./paths.js";
import { workers } from "./schema.js";
import { fail, hash, id } from "../util.js";
import { workerBranch } from "../worker-paths.js";
import { researchTask } from "../task/index.js";
import {
  paretoFront,
  resultPoints,
  type ResultPoint,
} from "../domain/frontier.js";

export type PublicWorker = Omit<Worker, "researcher_session_snapshot">;
export function publicWorker(worker: Worker): PublicWorker {
  const { researcher_session_snapshot: _, ...visible } = worker;
  return visible;
}
function completedResult(worker: StoredWorker) {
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

type CursorPosition = {
  query: string;
  offset: number;
  seq?: number;
  cacheId?: string;
};

const invalidCursor =
  "Invalid cursor. Copy next_cursor unchanged from this query, or omit cursor to start a fresh query.";

export const DEFAULT_WORKER_LIST_LIMIT = 30;
export const MAX_WORKER_LIST_LIMIT = 100;
export const MAX_WORKER_LIST_CHARS = MAX_WORKER_OUTPUT_CHARS;

export class Queries {
  private readonly population: PopulationReader;
  private lastFrontier?: { seq: number; rows: ResultPoint[] };
  // One snapshot per Pi session. A delegated investigation must never replace
  // the owning role's pagination snapshot, even for an identical query.
  private readonly workerLists = new Map<
    string,
    { id: string; rows: readonly WorkerSummary[] }
  >();
  releaseSession(sessionId: string) {
    this.workerLists.delete(sessionId);
  }
  constructor(
    readonly store: Store,
    readonly researchId: string,
    population = new PopulationReader(store, researchId),
  ) {
    this.population = population;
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
  private cursor(position: CursorPosition) {
    return Buffer.from(JSON.stringify(position)).toString("base64url");
  }
  private readCursor(cursor: string, query: string): CursorPosition {
    if (typeof cursor !== "string" || cursor.length > 4096) fail(invalidCursor);
    const bytes = Buffer.from(cursor, "base64url");
    // Node's decoder silently ignores invalid characters and trailing bits.
    if (bytes.toString("base64url") !== cursor) fail(invalidCursor);
    let value: CursorPosition;
    try {
      value = JSON.parse(bytes.toString());
    } catch {
      fail(invalidCursor);
    }
    if (
      !value ||
      typeof value !== "object" ||
      !Number.isSafeInteger(value.offset) ||
      value.offset <= 0
    )
      fail(invalidCursor);
    if (value.query !== query)
      fail(
        "Cursor belongs to a different query. Keep the original filters and sort, or omit cursor when changing them.",
      );
    return value;
  }
  list(
    filters: ListFilters = {},
    sort: ListSort = { field: "created_at", direction: "desc" },
    cursor?: string,
    limit = DEFAULT_WORKER_LIST_LIMIT,
    sessionId = "",
  ): WorkerList {
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MAX_WORKER_LIST_LIMIT
    )
      fail(`limit must be an integer from 1 to ${MAX_WORKER_LIST_LIMIT}`);
    if (!filters || typeof filters !== "object" || Array.isArray(filters))
      fail("Invalid filters");
    const normalizedSort = normalizeWorkerSort(sort);
    const query = hash(
      JSON.stringify({
        research: this.researchId,
        filters: canonicalFilter(filters),
        sort: normalizedSort,
        kind: "list_workers",
      }),
    );
    let rows: readonly WorkerSummary[];
    let cacheId: string | undefined;
    let offset = 0;
    const inTransaction = this.store.db.inTransaction;
    if (cursor !== undefined) {
      const position = this.readCursor(cursor, query);
      const cache = this.workerLists.get(sessionId);
      if (!cache || position.cacheId !== cache.id)
        fail(
          "Worker list cursor has expired. Omit cursor to start a fresh query.",
        );
      if (position.offset >= cache.rows.length) fail(invalidCursor);
      rows = cache.rows;
      cacheId = cache.id;
      offset = position.offset;
    } else {
      rows = this.store.read(() =>
        this.workerSummaries(filters, normalizedSort),
      );
      if (rows.length > limit) {
        // An enclosing transaction could still roll back the rows just read.
        if (inTransaction)
          fail("Worker list pagination requires a committed database read.");
        cacheId = id();
      }
    }
    const end = offset + limit;
    const page: WorkerList = {
      workers: rows.slice(offset, end),
      total_workers: rows.length,
      next_cursor:
        cacheId && end < rows.length
          ? this.cursor({ cacheId, offset: end, query })
          : null,
    };
    const characters = JSON.stringify(page).length;
    if (characters > MAX_WORKER_LIST_CHARS) {
      const size = `${characters} characters (maximum ${MAX_WORKER_LIST_CHARS})`;
      if (page.workers.length === 1)
        fail(
          `Worker ${page.workers[0]!.worker_id} alone makes this list_workers page ${size}. Inspect its saved result.json in smaller excerpts.`,
        );
      const retry =
        cursor === undefined
          ? "Retry with a smaller limit."
          : "Retry with a smaller limit and the same cursor, filters, and sort.";
      fail(`This list_workers page is ${size}. ${retry}`);
    }
    if (cursor === undefined && !inTransaction) {
      if (cacheId) this.workerLists.set(sessionId, { id: cacheId, rows });
      else this.releaseSession(sessionId);
    }
    return structuredClone(page);
  }

  private workerSummaries(
    filters: ListFilters,
    sort: ListSort,
  ): WorkerSummary[] {
    const order = workerOrder(sort, this.store.getResearch(this.researchId));
    const { status, matches } = workerListFilter(filters);
    if (matches) {
      this.store.db.function(
        "evoresearch_worker_matches",
        { deterministic: true },
        (json) => Number(matches(JSON.parse(String(json)))),
      );
    }
    const statement = this.store.orm
      .select({ data: workers.data })
      .from(workers)
      .where(
        and(
          this.workersOwnedBy([
            this.researchId,
            ...this.population.ancestorIds(),
          ]),
          status === undefined ? undefined : sql`${workers.status} = ${status}`,
          matches
            ? sql`evoresearch_worker_matches(${workers.data}) = 1`
            : undefined,
        ),
      )
      .orderBy(order)
      .toSQL();
    // Stream the matches so only the tool's summaries are kept in memory.
    const records = this.store.db
      .prepare<unknown[], { data: string }>(statement.sql)
      .iterate(...statement.params);
    return Array.from(records, ({ data }) => {
      const worker = JSON.parse(data) as StoredWorker;
      return {
        worker_id: worker.worker_id,
        parent_worker_id: worker.parent_worker_id,
        description: worker.description,
        status: worker.status,
        created_at: worker.created_at,
        finished_at: worker.finished_at,
        result: worker.status === "completed" ? completedResult(worker) : null,
      };
    });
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
          ? this.cursor({ seq, offset: offset + 30, query })
          : null,
    };
  }
  async get(workerId: string): Promise<WorkerDetails> {
    // Release the SQLite read transaction before inspecting Git.
    const detail = this.store.read(() => {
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
        branch: worker.branch,
        worktree: worker.worktree_path,
        experiment: worker.experiment_path,
        assignment:
          deliveryFile(worker, "assignment.md") ?? worker.assignment.file_path,
        report: worker.report ? deliveryFile(worker, "report.md") : null,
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
      const current_commit = (
        await git(detail.worktree, ["rev-parse", "--verify", "HEAD^{commit}"])
      ).trim();
      return { ...detail, current_commit };
    } catch {
      // A checkout can be absent before launch or after cleanup.
      return {
        ...detail,
        worktree: null,
        experiment: null,
        assignment: detail.final_commit ? detail.assignment : null,
      };
    }
  }

  /** A ranking needs the measurements and Git references, never the report bodies. */
  private measuredWorkers() {
    return this.store.orm
      .select({
        worker_id: workers.id,
        status: workers.status,
        finished_at: sql<
          number | null
        >`json_extract(${workers.data}, '$.finished_at')`,
        final_commit: sql<
          string | null
        >`json_extract(${workers.data}, '$.final_commit')`,
        report: sql<number>`json_type(${workers.data}, '$.report') = 'object'`,
        result: sql<string | null>`json_extract(${workers.data}, '$.result')`,
      })
      .from(workers)
      .where(
        and(
          this.workersOwnedBy([
            this.researchId,
            ...this.population.ancestorIds(),
          ]),
          eq(workers.status, "completed"),
        ),
      )
      .all()
      .map((row) => ({
        ...row,
        branch: workerBranch(row.worker_id),
        report: Boolean(row.report),
        result:
          row.result === null
            ? null
            : (JSON.parse(row.result) as Worker["result"]),
      }));
  }

  frontier(cursor?: string) {
    const query = hash(this.researchId + ":frontier");
    const position =
      cursor === undefined ? undefined : this.readCursor(cursor, query);
    const offset = position?.offset ?? 0;
    // Only committed versions are safe to reuse after a transaction rolls back.
    const cacheable = !this.store.db.inTransaction;
    const source = this.store.read(() => {
      const research = this.store.getResearch(this.researchId);
      const latest = research.state_version;
      const seq = position ? position.seq : latest;
      if (
        seq === undefined ||
        !Number.isSafeInteger(seq) ||
        seq < 1 ||
        seq > latest
      )
        fail(
          "Invalid cursor version. Expected an integer from 1 to " +
            latest +
            "; omit cursor for current state.",
        );
      if (cacheable && this.lastFrontier?.seq === seq) return this.lastFrontier;
      const current =
        seq === latest
          ? {
              research,
              task: researchTask(research),
              workers: this.measuredWorkers(),
            }
          : undefined;
      return { seq, current };
    });
    const { seq } = source;
    let rows: ResultPoint[];
    if ("rows" in source) rows = source.rows;
    else {
      // Historical replay can reuse checkpoints outside the live read transaction.
      const snap = source.current ?? this.population.snapshot(seq);
      rows = paretoFront(resultPoints(snap), snap.task.primary).sort((a, b) =>
        a.source === b.source
          ? a.id.localeCompare(b.id)
          : a.source === "baseline"
            ? -1
            : 1,
      );
    }
    if (cursor !== undefined && offset >= rows.length) fail(invalidCursor);
    if (cacheable) this.lastFrontier = { seq, rows };
    return structuredClone(this.page(rows, seq, offset, query));
  }
}
