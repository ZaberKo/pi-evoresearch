import { timelineSegmentAt } from "../domain/population.js";
import type {
  PriorResearchTotals,
  ResearchTimelineSegment,
} from "../protocol/index.js";
import { combinedResearchUsage } from "../domain/research.js";
import type { ResearchUsageReader } from "./research-usage.js";
import type { Store } from "../store/index.js";
import { PopulationReader } from "../store/population.js";
import { snapshotTiming } from "../store/snapshot.js";
import { fail } from "../util.js";

/** Playback and cumulative statistics across a fork chain with local event sequences. */
export class ResearchTimeline {
  private chain?: ResearchTimelineSegment[];
  private selected?: PopulationReader;
  private totals = new Map<string, Promise<PriorResearchTotals>>();

  constructor(
    private readonly store: Store,
    private readonly current: PopulationReader,
    private readonly usage: ResearchUsageReader,
  ) {}

  segments(): ResearchTimelineSegment[] | undefined {
    const ancestors = this.current.ancestorIds();
    if (!ancestors.length) return undefined;
    return (this.chain ??= this.store.read(() => {
      let after_seq = 0;
      let elapsed_before = 0;
      let estimated_before = false;
      const segments: ResearchTimelineSegment[] = [];
      for (const researchId of ancestors.toReversed()) {
        const research = this.store.getResearch(researchId);
        segments.push({
          research_id: researchId,
          after_seq,
          started_at: research.created_at,
          elapsed_before,
          estimated_before,
        });
        const timing = snapshotTiming(
          this.store,
          research,
          research.state_version,
        );
        after_seq += research.state_version;
        elapsed_before += Math.max(
          0,
          (timing.stopped_at ?? timing.recorded_at) - research.created_at,
        );
        estimated_before ||=
          timing.stop_time_estimated || timing.stopped_at === null;
      }
      const research = this.store.getResearch(this.current.researchId);
      segments.push({
        research_id: research.research_id,
        after_seq,
        started_at: research.created_at,
        elapsed_before,
        estimated_before,
      });
      return segments;
    }));
  }

  prior(researchId: string): Promise<PriorResearchTotals> | undefined {
    const segments = this.segments();
    const index =
      segments?.findIndex((segment) => segment.research_id === researchId) ??
      -1;
    if (!segments || index < 1) return undefined;
    const cached = this.totals.get(researchId);
    if (cached) return cached;
    const segment = segments[index]!;
    const previous = segments[index - 1]!;
    const total = (async () => {
      const prior = await this.prior(previous.research_id);
      const usage = await this.usage.read(
        this.store.researchSessionPaths(previous.research_id),
      );
      return {
        elapsed: segment.elapsed_before,
        estimated: Boolean(segment.estimated_before),
        usage: combinedResearchUsage(usage, prior?.usage)!,
      };
    })();
    this.totals.set(researchId, total);
    void total.then(
      ({ usage }) => {
        if (usage.incomplete) this.totals.delete(researchId);
      },
      () => this.totals.delete(researchId),
    );
    return total;
  }

  frame(seq: number | undefined, replayTimeline: boolean) {
    if (!replayTimeline) return { seq, population: this.current };
    if (seq === undefined || !Number.isSafeInteger(seq) || seq < 1)
      fail("Invalid history sequence");
    const segment = timelineSegmentAt(this.segments() ?? [], seq);
    if (!segment) fail("Invalid history sequence");
    const { research_id: id, after_seq } = segment;
    let population = this.current;
    if (id !== population.researchId) {
      if (this.selected?.researchId !== id)
        this.selected = new PopulationReader(this.store, id);
      population = this.selected;
    }
    return { seq: seq - after_seq, population, event: seq };
  }
}
