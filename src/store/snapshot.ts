import { and, desc, eq, lte } from "drizzle-orm";
import type { Store } from "./index.js";
import * as tables from "./schema.js";
import { HistoryState } from "./history.js";
import { researchTask } from "../task/index.js";
import { TERMINAL_WORKERS, type Snapshot } from "../protocol/index.js";
import {
  supervisorRunKey,
  type SupervisorRun,
} from "../supervisor/run-record.js";
import { fail } from "../util.js";

// Callers enter through Store.read so all queries observe the same transaction.
function evaluationQueue(store: Store, researchId: string): string[] {
  const active = new Set(
    store
      .workers(researchId)
      .filter(
        (w) => !TERMINAL_WORKERS.has(w.status) && w.status !== "evaluating",
      )
      .map((w) => w.worker_id),
  );
  return [
    ...new Set(
      store
        .pending(researchId, "supervisor")
        .filter((item) => item.method === "begin_evaluation")
        .map((item) => JSON.parse(item.args)?.worker_id)
        .filter(
          (workerId): workerId is string =>
            typeof workerId === "string" && active.has(workerId),
        ),
    ),
  ];
}
export function readRuntimeStatus(
  store: Store,
  researchId: string,
): {
  seq: number;
  llm: Snapshot["llm"];
  evaluation_queue: string[];
} {
  const research = store.getResearch(researchId);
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
    evaluation_queue: evaluationQueue(store, researchId),
  };
}
export function readSnapshot(
  store: Store,
  researchId: string,
  asOf?: number,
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
    let llm: Snapshot["llm"] = {
      active: null,
      queued: null,
      limit: research.config.effective.llm.max_concurrent_requests,
    };
    const runtime =
      asOf === undefined ? readRuntimeStatus(store, researchId) : undefined;
    if (runtime) llm = runtime.llm;
    return withSnapshotTiming(store, {
      research,
      task: researchTask(research),
      workers: store.workers(researchId),
      reviews: store.reviews(researchId),
      evaluations: store.evaluations(researchId),
      messages: store.messages(researchId),
      as_of_seq: research.state_version,
      ...(asOf === undefined
        ? { evaluation_queue: runtime!.evaluation_queue }
        : {}),
      llm,
    });
  }
  const history = new HistoryState();
  const events = store.db
    .prepare<[string, number], { seq: number; effects: string }>(
      "SELECT seq,effects FROM events WHERE research_id=? AND seq<=? ORDER BY seq",
    )
    .iterate(researchId, asOf);
  for (const event of events)
    history.apply({ seq: event.seq, effects: JSON.parse(event.effects) });
  return withSnapshotTiming(store, history.snapshot(asOf));
}
function withSnapshotTiming(
  store: Store,
  snapshot: Omit<Snapshot, "timing">,
): Snapshot {
  const { research, as_of_seq } = snapshot;
  const event = store.orm
    .select({ created_at: tables.events.created_at })
    .from(tables.events)
    .where(
      and(
        eq(tables.events.research_id, research.research_id),
        eq(tables.events.seq, as_of_seq),
      ),
    )
    .get();
  if (!event) fail("History unavailable");
  const run =
    research.status === "stopped" && research.supervisor_instance_id
      ? store.metadata<SupervisorRun>(
          supervisorRunKey(
            research.research_id,
            research.supervisor_instance_id,
          ),
        )
      : undefined;
  const stoppedAt =
    research.status === "stopped" && run?.exit
      ? Date.parse(
          run.exit.reason === "unclean_exit"
            ? run.last_activity_at!
            : run.exit.recorded_at,
        )
      : research.status === "stopped" && !research.supervisor_instance_id
        ? (store.orm
            .select({ created_at: tables.events.created_at })
            .from(tables.events)
            .where(
              and(
                eq(tables.events.research_id, research.research_id),
                eq(tables.events.type, "supervisor_closed"),
                lte(tables.events.seq, as_of_seq),
              ),
            )
            .orderBy(desc(tables.events.seq))
            .get()?.created_at ?? null)
        : null;
  return {
    ...snapshot,
    timing: {
      recorded_at: event.created_at,
      stopped_at:
        stoppedAt !== null && Number.isFinite(stoppedAt) ? stoppedAt : null,
      stop_time_estimated: run?.exit?.reason === "unclean_exit",
    },
  };
}
