import type {
  PopulationRecords,
  ResearchTimelineSegment,
  Snapshot,
  SnapshotReadResponse,
} from "../protocol/index.js";

export function timelineSegmentAt(
  segments: readonly ResearchTimelineSegment[],
  event: number,
) {
  for (let index = segments.length - 1; index >= 0; index--) {
    const segment = segments[index]!;
    if (event > segment.after_seq) return segment;
  }
}

export function timelinePosition(snapshot: Snapshot): number {
  return (
    snapshot.timeline_event ??
    snapshot.as_of_seq + (snapshot.timeline?.at(-1)?.after_seq ?? 0)
  );
}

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
  private historical?: { researchId: string; records: PopulationRecords };

  async read(
    researchId: string,
    fetchSnapshot: (path: string) => Promise<SnapshotReadResponse>,
    {
      asOf,
      timeline,
      previous,
    }: {
      asOf?: number;
      timeline?: readonly ResearchTimelineSegment[];
      previous?: Snapshot;
    } = {},
  ): Promise<Snapshot> {
    const query = new URLSearchParams();
    if (asOf !== undefined) query.set("as_of", String(asOf));
    const segment =
      timeline && asOf !== undefined
        ? timelineSegmentAt(timeline, asOf)
        : undefined;
    const sourceId = segment?.research_id ?? researchId;
    const isAncestor = sourceId !== researchId;
    const cached = isAncestor
      ? this.historical?.researchId === sourceId
        ? this.historical.records
        : undefined
      : this.inherited.get(sourceId);
    if (segment) query.set("timeline", "1");
    if (cached) query.set("include_inherited", "0");
    const known =
      asOf === undefined &&
      previous?.timeline_event === undefined &&
      previous?.research.research_id === researchId
        ? previous
        : undefined;
    if (known) query.set("if_seq", String(known.as_of_seq));
    const url = query.size ? "/api/snapshot?" + query : "/api/snapshot";
    const response = await fetchSnapshot(url);
    if (response && "unchanged" in response) {
      if (
        !known ||
        response.unchanged !== true ||
        response.research_id !== researchId ||
        response.as_of_seq !== known.as_of_seq ||
        !response.llm
      )
        throw new Error(
          "Snapshot does not match the requested research and event.",
        );
      return {
        ...known,
        timeline: timeline ?? known.timeline,
        prior: response.prior,
        llm: response.llm,
        usage: response.usage,
        evaluation_queue: response.evaluation_queue,
      };
    }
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
      snapshot.research.research_id !== sourceId ||
      (asOf !== undefined &&
        snapshot.as_of_seq !== asOf - (segment?.after_seq ?? 0)) ||
      (segment && snapshot.timeline_event !== asOf)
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
      if (isAncestor)
        this.historical = { researchId: sourceId, records: inherited };
      else this.inherited.set(sourceId, inherited);
    }
    const saved = inherited ?? cached;
    const frame = timeline ? { ...snapshot, timeline } : snapshot;
    return saved ? mergePopulation(frame, saved) : frame;
  }
}
