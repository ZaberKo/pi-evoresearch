import { eq, inArray, sql } from "drizzle-orm";
import type { PopulationRecords, Snapshot } from "../protocol/index.js";
import { mergePopulation } from "../domain/population.js";
import { fail } from "../util.js";
import type { Store } from "./index.js";
import { evaluations, reviews, workers } from "./schema.js";

/** Read-only access to the population of a fork. Runtime queries use Store directly. */
export class PopulationReader {
  private ancestors?: string[];
  private records?: PopulationRecords;

  constructor(
    private readonly store: Store,
    readonly researchId: string,
  ) {}

  ancestorIds(): readonly string[] {
    // Walk the entire ancestor chain in one recursive query.
    return (this.ancestors ??= this.store.db
      .prepare(
        `WITH RECURSIVE ancestors(id) AS (
        SELECT parent_research_id FROM researches WHERE id=? AND parent_research_id IS NOT NULL
        UNION
        SELECT r.parent_research_id FROM researches r JOIN ancestors a ON r.id=a.id
        WHERE r.parent_research_id IS NOT NULL
      ) SELECT id FROM ancestors`,
      )
      .pluck()
      .all(this.researchId) as string[]);
  }

  inherited(): PopulationRecords {
    if (this.records) return this.records;
    return (this.records = this.store.read(() => {
      const ids = this.ancestorIds();
      if (!ids.length) return { workers: [], reviews: [], evaluations: [] };
      const orm = this.store.orm;
      return {
        workers: orm
          .select({ data: workers.data })
          .from(workers)
          .where(inArray(workers.research_id, ids))
          .orderBy(workers.created_at, workers.id)
          .all()
          .map(({ data }) => data),
        reviews: orm
          .select({ data: reviews.data })
          .from(reviews)
          .where(inArray(reviews.research_id, ids))
          .orderBy(sql`rowid`)
          .all()
          .map(({ data }) => data),
        evaluations: orm
          .select({ data: evaluations.data })
          .from(evaluations)
          .where(inArray(evaluations.research_id, ids))
          .orderBy(sql`rowid`)
          .all()
          .map(({ data }) => data),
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
    return row.data;
  }

  snapshot(asOf?: number): Snapshot {
    return mergePopulation(
      this.store.snapshot(this.researchId, asOf),
      this.inherited(),
    );
  }
}
