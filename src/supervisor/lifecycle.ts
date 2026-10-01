import {
  readGuardCleanup,
  roleGuardReport,
  type GuardCleanup,
} from "../resources/guard-report.js";
import { and, eq, inArray, isNull, like } from "drizzle-orm";
import type { Research } from "../protocol/index.js";
import { TERMINAL_WORKERS } from "../protocol/index.js";
import { Store } from "../store/index.js";
import { rpcCalls, llmRequests, metadata } from "../store/schema.js";
import { sleep } from "../util.js";
import { inspectProcess } from "../process/state.js";
import { ResearchService } from "./service.js";

export interface SupervisorRun {
  started_at: string | null;
  /** Written only after every shutdown correction is complete. */
  exit?: {
    reason: "normal_exit" | "user_stop" | "unclean_exit";
    recorded_at: string;
  };
}
export const supervisorRunKey = (researchId: string, instance: string) =>
  "supervisor_run:" + researchId + ":" + instance;

export async function researchOwnerState(
  research: Pick<Research, "supervisor_pid" | "supervisor_start_identity">,
): Promise<"alive" | "stopped" | "unknown"> {
  const state = await inspectProcess(
    research.supervisor_pid,
    research.supervisor_start_identity,
  );
  return state === "exited" ? "stopped" : state;
}

/** An orphan role may still be aborting tools and flushing its native session.
 * Its independent guard can outlive it while terminating command descendants.
 * Do not hand its worktree/session to a new Supervisor until that writer exits.
 * PID start identities prevent unrelated processes from blocking PID reuse.
 */
export async function waitForRoleProcesses(
  store: Store,
  researchId: string,
  timeoutMs = 12_000,
): Promise<void> {
  const owner = store.getResearch(researchId);
  let runtimes = store.orm
    .select()
    .from(metadata)
    .where(like(metadata.key, "runtime:" + researchId + ":%"))
    .all()
    .flatMap((row) => {
      const runtime = row.value as {
        pid?: number | null;
        start_identity?: string | null;
        role?: string;
        guard_pid?: number;
        guard_start_identity?: string | null;
      };
      // Injected test runners share their Supervisor's process and have no
      // independent writer to drain. Production roles always have another PID.
      return [
        ...(runtime.pid && runtime.pid !== owner.supervisor_pid
          ? [
              {
                pid: runtime.pid,
                start_identity: runtime.start_identity ?? null,
                role: runtime.role ?? "Agent",
              },
            ]
          : []),
        ...(runtime.guard_pid
          ? [
              {
                pid: runtime.guard_pid,
                start_identity: runtime.guard_start_identity ?? null,
                role: (runtime.role ?? "Agent") + " ProcessGuard",
              },
            ]
          : []),
      ];
    });
  const deadline = performance.now() + timeoutMs;
  while (runtimes.length) {
    const pending = [];
    for (const runtime of runtimes)
      if (
        (await researchOwnerState({
          supervisor_pid: runtime.pid,
          supervisor_start_identity: runtime.start_identity,
        })) !== "stopped"
      )
        pending.push(runtime);
    if (!pending.length) break;
    if (performance.now() >= deadline)
      throw new Error(
        "Previous Agent processes are still shutting down (" +
          pending.map(({ role, pid }) => role + " PID " + pid).join(", ") +
          "). Wait for them to exit before restarting this research.",
      );
    runtimes = pending;
    await sleep(50);
  }
  await reconcileRoleCleanup(store, researchId);
}

/** Re-read receipts after recovery or a slow cleanup, without replaying work. */
export async function reconcileRoleCleanup(
  store: Store,
  researchId: string,
  liveNonces: ReadonlySet<string> = new Set(),
): Promise<void> {
  const research = store.getResearch(researchId);
  for (const row of store.orm
    .select()
    .from(metadata)
    .where(like(metadata.key, "runtime:" + researchId + ":%"))
    .all()) {
    const runtime = row.value as {
      nonce: string;
      role: string;
      worker_id?: string;
      pid?: number | null;
      start_identity?: string | null;
      guard_pid?: number;
      guard_start_identity?: string | null;
      cleanup?: GuardCleanup;
    };
    if (
      liveNonces.has(runtime.nonce) ||
      !runtime.cleanup ||
      runtime.cleanup.status === "confirmed"
    )
      continue;
    const cleanup: GuardCleanup = runtime.guard_pid
      ? readGuardCleanup(
          roleGuardReport(
            research.directory,
            runtime.role,
            runtime.worker_id ?? researchId,
            runtime.nonce,
          ),
          runtime.guard_pid,
        )
      : {
          status: "unconfirmed",
          error:
            "Agent startup ended before ProcessGuard registration was saved; cleanup could not be verified",
        };
    if (
      runtime.cleanup.status === "unconfirmed" &&
      cleanup.status === "unconfirmed"
    )
      continue;
    if (
      runtime.pid &&
      (await researchOwnerState({
        supervisor_pid: runtime.pid,
        supervisor_start_identity: runtime.start_identity ?? null,
      })) !== "stopped"
    )
      continue;
    if (
      runtime.guard_pid &&
      (await researchOwnerState({
        supervisor_pid: runtime.guard_pid,
        supervisor_start_identity: runtime.guard_start_identity ?? null,
      })) !== "stopped"
    )
      continue;
    const current = store.metadata<typeof runtime>(row.key);
    if (
      current?.nonce !== runtime.nonce ||
      current.cleanup?.status === cleanup.status
    )
      continue;
    store.immediate(() => {
      const latest = store.metadata<typeof runtime>(row.key);
      if (
        latest?.nonce === runtime.nonce &&
        latest.cleanup?.status !== cleanup.status
      )
        store.setMetadata(row.key, { ...latest, cleanup });
    });
  }
}

/** Persist interruption facts only. This function never starts an Agent or command.
 * Each entity has its own event; the final exit receipt is written only after
 * every state correction succeeded. A crash halfway through is retryable.
 */
export async function finishResearchRun(
  store: Store,
  researchId: string,
  instance: string,
  reason: "normal_exit" | "user_stop" | "unclean_exit",
): Promise<void> {
  const key = supervisorRunKey(researchId, instance);
  // Another check/start may finish this instance while process probes
  // await I/O. Never overwrite its completed exit receipt or a new reload.
  const current = () =>
    store.getResearch(researchId).supervisor_instance_id === instance &&
    store.metadata<SupervisorRun>(key)?.exit === undefined;
  if (!current()) return;
  await waitForRoleProcesses(store, researchId);
  if (!current()) return;
  const service = new ResearchService(store, researchId);
  const owner = store.getResearch(researchId);
  const cancelledRequests: string[] = [];
  const inspectedOwners = new Map<string, boolean>();
  for (const request of store.orm
    .select()
    .from(llmRequests)
    .where(
      and(
        eq(llmRequests.research_id, researchId),
        inArray(llmRequests.status, ["active", "queued"]),
      ),
    )
    .all()) {
    const identity = request.owner_pid + ":" + request.owner_start_identity;
    if (!inspectedOwners.has(identity)) {
      const belongsToClosingHost =
        reason !== "unclean_exit" &&
        request.owner_pid === owner.supervisor_pid &&
        request.owner_start_identity === owner.supervisor_start_identity;
      inspectedOwners.set(
        identity,
        belongsToClosingHost ||
          (await researchOwnerState({
            supervisor_pid: request.owner_pid,
            supervisor_start_identity: request.owner_start_identity,
          })) === "stopped",
      );
    }
    if (inspectedOwners.get(identity)) cancelledRequests.push(request.id);
  }
  const recordedAt = new Date().toISOString();
  const message =
    reason === "normal_exit"
      ? "Supervisor exited normally; unfinished work was stopped."
      : reason === "user_stop"
        ? "The user stopped this research; unfinished work was stopped and recorded."
        : "The previous Supervisor process is gone without a completed shutdown record. The exact cause and interruption time are unknown.";
  if (!current()) return;
  await service.reconcileExecutions();
  if (!current()) return;
  for (const evaluation of store.evaluations(researchId)) {
    if (!["starting", "running"].includes(evaluation.status)) continue;
    store.mutate(researchId, "evaluation_interrupted", (m) => {
      if (!current()) return;
      store.saveEvaluation(m, {
        ...evaluation,
        status: "unknown",
        error: message + " Verify process termination and outcome evidence.",
      });
    });
  }
  for (const review of store.reviews(researchId)) {
    if (review.status !== "running") continue;
    store.mutate(researchId, "review_interrupted", (m) => {
      if (!current()) return;
      store.saveReview(m, {
        ...review,
        status: "interrupted",
        finished_at: Date.now(),
        last_error: {
          source: "supervisor",
          operation:
            reason === "unclean_exit" ? "reconcile_interruption" : "shutdown",
          occurred_at: recordedAt,
          message,
        },
      });
    });
  }
  for (const worker of store.workers(researchId)) {
    if (TERMINAL_WORKERS.has(worker.status)) continue;
    store.mutate(researchId, "worker_interrupted", (m) => {
      if (!current()) return;
      store.saveWorker(m, {
        ...worker,
        status: "interrupted",
        last_error: {
          source: "supervisor",
          operation:
            reason !== "unclean_exit" ? "shutdown" : "reconcile_interruption",
          occurred_at: recordedAt,
          message:
            message +
            (worker.status === "queued"
              ? " This assignment had not started."
              : " Inspect the saved worktree, session and experiment before continuing."),
        },
      });
    });
  }
  store.mutate(researchId, "supervisor_closed", (m) => {
    if (!current()) return;
    if (cancelledRequests.length)
      store.orm
        .delete(llmRequests)
        .where(
          and(
            eq(llmRequests.research_id, researchId),
            inArray(llmRequests.id, cancelledRequests),
            inArray(llmRequests.status, ["active", "queued"]),
          ),
        )
        .run();
    store.orm
      .update(rpcCalls)
      .set({
        finished_at: Date.now(),
        error_message: message,
        error_code: "request_cancelled",
      })
      .where(
        and(eq(rpcCalls.research_id, researchId), isNull(rpcCalls.finished_at)),
      )
      .run();
    for (const row of store.orm
      .select()
      .from(metadata)
      .where(like(metadata.key, "runtime:" + researchId + ":%"))
      .all()) {
      const runtime = row.value as Record<string, unknown>;
      if (!runtime.done)
        store.setMetadata(row.key, { ...runtime, done: true, error: message });
    }
    m.research.supervisor_url = null;
    m.research.supervisor_pid = null;
    m.research.supervisor_start_identity = null;
    m.research.researcher_status = "stopped";
    m.research.status = "stopped";
    store.revokeResearchAdminTokens(researchId);
    if (reason === "unclean_exit")
      m.research.last_error = {
        source: "supervisor",
        operation: "reconcile_interruption",
        occurred_at: recordedAt,
        message,
      };
    const run = store.metadata<SupervisorRun>(key);
    store.setMetadata(key, {
      started_at: run?.started_at ?? null,
      exit: { reason, recorded_at: recordedAt },
    } satisfies SupervisorRun);
    return {
      supervisor_instance_id: instance,
      reason,
      recorded_at: recordedAt,
    };
  });
}

export async function reconcileStoppedResearch(
  store: Store,
  researchId: string,
): Promise<boolean> {
  const research = store.getResearch(researchId);
  if (
    !research.supervisor_instance_id ||
    (await researchOwnerState(research)) !== "stopped"
  )
    return false;
  if (
    store.metadata<SupervisorRun>(
      supervisorRunKey(researchId, research.supervisor_instance_id),
    )?.exit !== undefined
  ) {
    await waitForRoleProcesses(store, researchId);
    return false;
  }
  await finishResearchRun(
    store,
    researchId,
    research.supervisor_instance_id,
    "unclean_exit",
  );
  return true;
}
