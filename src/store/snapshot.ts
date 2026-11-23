import { and, desc, eq, lte, notInArray } from "drizzle-orm";
import type { Store } from "./index.js";
import * as tables from "./schema.js";
import { HistoryState } from "./history.js";
import { researchTask } from "../task/index.js";
import {
  TERMINAL_WORKERS,
  type Research,
  type Snapshot,
  type Worker,
} from "../protocol/index.js";
import {
  supervisorRunKey,
  type SupervisorRun,
} from "../supervisor/run-record.js";
import { fail } from "../util.js";

const checkpointInterval = 8192;
const checkpointLimit = 4;

/** Bounded, read-only checkpoints for an actively viewed research. */
export class SnapshotReplay {
  private readonly checkpoints = new Map<number, HistoryState>();
  private recent?: { seq: number; state: HistoryState };

  constructor(readonly researchId: string) {}

  read(store: Store, seq: number) {
    let after = 0;
    let checkpoint: HistoryState | undefined;
    for (const [at, state] of this.checkpoints) {
      if (at <= seq && at > after) {
        after = at;
        checkpoint = state;
      }
    }
    if (this.recent && this.recent.seq <= seq && this.recent.seq > after) {
      after = this.recent.seq;
      checkpoint = this.recent.state;
    }
    if (checkpoint && after === seq) return checkpoint.snapshot(seq);

    let history = checkpoint?.fork() ?? new HistoryState();
    for (const event of store.eventEffects(this.researchId, {
      after,
      through: seq,
    })) {
      history.apply(event);
      if (event.seq % checkpointInterval === 0) {
        this.checkpoints.set(event.seq, history);
        if (this.checkpoints.size > checkpointLimit)
          this.checkpoints.delete(this.checkpoints.keys().next().value!);
        if (event.seq !== seq) history = history.fork();
      }
    }
    const snapshot = history.snapshot(seq);
    this.recent = { seq, state: history };
    return snapshot;
  }
}

// Callers enter through Store.read so all queries observe the same transaction.
function evaluationQueue(
  store: Store,
  researchId: string,
  workers?: Worker[],
): string[] {
  const waiting = store
    .pending(researchId, "supervisor")
    .filter((item) => item.method === "begin_evaluation");
  if (!waiting.length) return [];

  const active = new Set(
    workers
      ? workers
          .filter(
            (w) => !TERMINAL_WORKERS.has(w.status) && w.status !== "evaluating",
          )
          .map((w) => w.worker_id)
      : store.orm
          .select({ id: tables.workers.id })
          .from(tables.workers)
          .where(
            and(
              eq(tables.workers.research_id, researchId),
              notInArray(tables.workers.status, [
                ...TERMINAL_WORKERS,
                "evaluating",
              ]),
            ),
          )
          .all()
          .map((row) => row.id),
  );
  return [
    ...new Set(
      waiting
        .map((item) => JSON.parse(item.args)?.worker_id)
        .filter(
          (workerId): workerId is string =>
            typeof workerId === "string" && active.has(workerId),
        ),
    ),
  ];
}
export function readRuntimeStatus(store: Store, researchId: string) {
  return runtimeStatus(store, store.getResearch(researchId));
}

function runtimeStatus(store: Store, research: Research, workers?: Worker[]) {
  const researchId = research.research_id;
  const llm: Snapshot["llm"] = {
    active: null,
    queued: null,
    limit: research.config.effective.llm.max_concurrent_requests,
  };
  if (research.status === "stopped")
    return { seq: research.state_version, llm, evaluation_queue: [] };
  const rows = store.requestCounts(researchId);
  llm.active = rows.find((row) => row.status === "active")?.n ?? 0;
  llm.queued = rows.find((row) => row.status === "queued")?.n ?? 0;
  return {
    seq: research.state_version,
    llm,
    evaluation_queue: evaluationQueue(store, researchId, workers),
  };
}
export function readSnapshot(
  store: Store,
  researchId: string,
  asOf?: number,
  replay?: SnapshotReplay,
): Snapshot {
  const research = store.getResearch(researchId);
  if (
    asOf !== undefined &&
    (!Number.isSafeInteger(asOf) || asOf < 1 || asOf > research.state_version)
  )
    fail("Invalid history sequence");
  if (asOf === undefined || asOf === research.state_version) {
    // The equality check and entity reads share this read transaction. A
    // concurrent commit cannot leak newer rows into a fixed-sequence query.
    const workers = store.workers(researchId);
    const runtime =
      asOf === undefined ? runtimeStatus(store, research, workers) : undefined;
    const snapshot = {
      research,
      task: researchTask(research),
      workers,
      reviews: store.reviews(researchId),
      evaluations: store.evaluations(researchId),
      messages: store.messages(researchId),
      as_of_seq: research.state_version,
      ...(runtime && { evaluation_queue: runtime.evaluation_queue }),
      llm: runtime?.llm ?? {
        active: null,
        queued: null,
        limit: research.config.effective.llm.max_concurrent_requests,
      },
    };
    return withSnapshotTiming(store, snapshot, asOf !== undefined);
  }
  if (replay) return withSnapshotTiming(store, replay.read(store, asOf), true);
  const history = new HistoryState();
  for (const event of store.eventEffects(researchId, { through: asOf }))
    history.apply(event);
  return withSnapshotTiming(store, history.snapshot(asOf), true);
}
function withSnapshotTiming(
  store: Store,
  snapshot: Omit<Snapshot, "timing">,
  historical: boolean,
): Snapshot {
  return {
    ...snapshot,
    timing: snapshotTiming(
      store,
      snapshot.research,
      snapshot.as_of_seq,
      historical,
    ),
  };
}

export function snapshotTiming(
  store: Store,
  research: Snapshot["research"],
  seq: number,
  historical = false,
): Snapshot["timing"] {
  const event = store.orm
    .select({ created_at: tables.events.created_at })
    .from(tables.events)
    .where(
      and(
        eq(tables.events.research_id, research.research_id),
        eq(tables.events.seq, seq),
      ),
    )
    .get();
  if (!event) fail("History unavailable");
  const stopped = research.status === "stopped";
  const run =
    (stopped || historical) && research.supervisor_instance_id
      ? store.metadata<SupervisorRun>(
          supervisorRunKey(
            research.research_id,
            research.supervisor_instance_id,
          ),
        )
      : undefined;
  const unclean = run?.exit?.reason === "unclean_exit";
  const lastActivity = unclean ? Date.parse(run.last_activity_at ?? "") : NaN;
  const stoppedAt =
    stopped && run?.exit
      ? unclean
        ? lastActivity
        : Date.parse(run.exit.recorded_at)
      : stopped && !research.supervisor_instance_id
        ? (store.orm
            .select({ created_at: tables.events.created_at })
            .from(tables.events)
            .where(
              and(
                eq(tables.events.research_id, research.research_id),
                eq(tables.events.type, "supervisor_closed"),
                lte(tables.events.seq, seq),
              ),
            )
            .orderBy(desc(tables.events.seq))
            .get()?.created_at ?? null)
        : null;
  return {
    recorded_at: event.created_at,
    ...(historical &&
      !stopped &&
      lastActivity < event.created_at && { last_activity_at: lastActivity }),
    stopped_at:
      stoppedAt !== null && Number.isFinite(stoppedAt) ? stoppedAt : null,
    stop_time_estimated: stopped && unclean,
  };
}
