import { eq, inArray, sql } from "drizzle-orm";
import type { PopulationRecords, Snapshot } from "../protocol/index.js";
import { mergePopulation } from "../domain/population.js";
import { fail } from "../util.js";
import type { Store } from "./index.js";
import { evaluations, reviews, workers } from "./schema.js";
import { SnapshotReplay } from "./snapshot.js";

/** Read-only access to the population of a fork. Runtime queries use Store directly. */
export class PopulationReader {
  private ancestors?: string[];
  private records?: PopulationRecords;
  private readonly replay: SnapshotReplay;

  constructor(
    private readonly store: Store,
    readonly researchId: string,
  ) {
    this.replay = new SnapshotReplay(researchId);
  }

  ancestorIds(): readonly string[] {
    if (this.ancestors) return this.ancestors;
    // Fetch the links together, then follow them in parent order.
    const links = this.store.db
      .prepare(
        `WITH RECURSIVE ancestors(id) AS (
        SELECT id FROM researches WHERE id=?
        UNION
        SELECT r.parent_research_id FROM researches r JOIN ancestors a ON r.id=a.id
        WHERE r.parent_research_id IS NOT NULL
      ) SELECT r.id, r.parent_research_id FROM researches r JOIN ancestors a ON r.id=a.id`,
      )
      .all(this.researchId) as {
      id: string;
      parent_research_id: string | null;
    }[];
    const parents = new Map(
      links.map((row) => [row.id, row.parent_research_id]),
    );
    const ancestors: string[] = [];
    for (let current = this.researchId; ;) {
      const parent = parents.get(current);
      if (!parent) break;
      parents.delete(current);
      if (!parents.has(parent)) fail("Invalid research ancestry");
      ancestors.push(parent);
      current = parent;
    }
    return (this.ancestors = ancestors);
  }

  inherited(): PopulationRecords {
    if (this.records) return this.records;
    return (this.records = this.store.read(() => {
      const ids = this.ancestorIds();
      if (!ids.length) return { workers: [], reviews: [], evaluations: [] };
      const orm = this.store.orm;
      const owners = new Map(ids.map((id) => [id, this.store.paths(id, true)]));
      return {
        workers: orm
          .select({ data: workers.data })
          .from(workers)
          .where(inArray(workers.research_id, ids))
          .orderBy(workers.created_at, workers.id)
          .all()
          .map(({ data }) => owners.get(data.research_id)!.readWorker(data)),
        reviews: orm
          .select({ data: reviews.data })
          .from(reviews)
          .where(inArray(reviews.research_id, ids))
          .orderBy(sql`rowid`)
          .all()
          .map(({ data }) => owners.get(data.research_id)!.review(data)),
        evaluations: orm
          .select({ data: evaluations.data })
          .from(evaluations)
          .where(inArray(evaluations.research_id, ids))
          .orderBy(sql`rowid`)
          .all()
          .map(({ data }) => owners.get(data.research_id)!.evaluation(data)),
      };
    }));
  }

  worker(id: string) {
    const row = this.store.orm
      .select({ data: workers.data, owner: workers.research_id })
      .from(workers)
      .where(eq(workers.id, id))
      .get();
    if (
      !row ||
      (row.owner !== this.researchId && !this.ancestorIds().includes(row.owner))
    )
      fail(
        "Unknown worker: " +
          id +
          ". Use list_workers to find an ID in this Research.",
        "not_found",
      );
    return this.store.paths(row.owner).readWorker(row.data);
  }

  localSnapshot(asOf?: number): Snapshot {
    return this.store.snapshot(this.researchId, asOf, this.replay);
  }

  snapshot(asOf?: number): Snapshot {
    return mergePopulation(this.localSnapshot(asOf), this.inherited());
  }
}
