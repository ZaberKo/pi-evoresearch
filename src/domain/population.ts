import type {
  PopulationRecords,
  Snapshot,
  SnapshotResponse,
} from "../protocol/index.js";

export function mergePopulation(
  snapshot: Snapshot,
  inherited: PopulationRecords,
): Snapshot {
  if (!inherited.workers.length) return snapshot;
  return {
    ...snapshot,
    workers: [...inherited.workers, ...snapshot.workers],
    reviews: [...inherited.reviews, ...snapshot.reviews],
    evaluations: [...inherited.evaluations, ...snapshot.evaluations],
  };
}

/** Shared by the terminal and browser. The transport belongs to the caller. */
export class PopulationSnapshots {
  private inherited = new Map<string, PopulationRecords>();

  async read(
    researchId: string,
    fetchSnapshot: (path: string) => Promise<SnapshotResponse>,
    asOf?: number,
  ): Promise<Snapshot> {
    const query = new URLSearchParams();
    if (asOf !== undefined) query.set("as_of", String(asOf));
    if (this.inherited.has(researchId)) query.set("include_inherited", "0");
    const url = query.size ? "/api/snapshot?" + query : "/api/snapshot";
    const response = await fetchSnapshot(url);
    if (
      !response?.research ||
      !Number.isSafeInteger(response.as_of_seq) ||
      !Array.isArray(response.workers) ||
      !Array.isArray(response.reviews) ||
      !Array.isArray(response.evaluations)
    )
      throw new Error("Invalid research snapshot.");
    const { inherited, ...snapshot } = response;
    if (
      snapshot.research.research_id !== researchId ||
      (asOf !== undefined && snapshot.as_of_seq !== asOf)
    )
      throw new Error(
        "Snapshot does not match the requested research and event.",
      );
    if (inherited) {
      if (
        !Array.isArray(inherited.workers) ||
        !Array.isArray(inherited.reviews) ||
        !Array.isArray(inherited.evaluations)
      )
        throw new Error("Invalid inherited population.");
      this.inherited.set(researchId, inherited);
    }
    const saved = this.inherited.get(researchId);
    return saved ? mergePopulation(snapshot, saved) : snapshot;
  }
}
