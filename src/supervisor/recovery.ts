import { and, eq, inArray, isNull } from "drizzle-orm";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { TERMINAL_WORKERS } from "../protocol/index.js";
import { isReviewActive } from "../domain/review.js";
import { Store } from "../store/index.js";
import { rpcCalls, llmRequests } from "../store/schema.js";
import { researchOwnerState, waitForRoleProcesses } from "./processes.js";
import { executionProcessState } from "../resources/process-group.js";
import {
  discardGuardReceipt,
  supervisorGuardReceipts,
} from "../resources/guard-report.js";
import { supervisorRunKey, type SupervisorRun } from "./run-record.js";
import { listRoleRuntimes, writeRoleRuntime } from "./role-runtime.js";
import { lastSessionActivity } from "../pi/session-reader.js";
import { recordedLaunchResult } from "../pi/launch-context.js";
import {
  rollbackWorkerLaunch,
  mayHaveUndeliveredLaunch,
} from "./worker-launches.js";
import { errorMessage, fail } from "../util.js";

/** Drain old writers, then close unfinished records atomically. No work is replayed. */
export async function finishResearchRun(
  store: Store,
  researchId: string,
  instance: string,
  reason: NonNullable<SupervisorRun["exit"]>["reason"],
): Promise<boolean> {
  const key = supervisorRunKey(researchId, instance);
  // Another check/start may finish this instance while process probes
  // await I/O. Never overwrite its completed exit receipt or a new reload.
  const current = () =>
    store.getResearch(researchId).supervisor_instance_id === instance &&
    store.metadata<SupervisorRun>(key)?.exit === undefined;
  if (!current()) return false;
  // Capture evidence before waiting: orphan shutdown and repair can write new
  // records at detection time, which must not inflate the interrupted duration.
  if (
    reason === "unclean_exit" &&
    !store.metadata<SupervisorRun>(key)?.last_activity_at
  ) {
    const lastActivity = await lastSessionActivity(
      store.researchSessionPaths(researchId),
      store.snapshot(researchId).timing.recorded_at,
      Date.now(),
    );
    // Evidence capture is separate from outcome repair: a failed repair must not
    // count cancellation output written by its own previous drain attempt.
    store.immediate(() => {
      if (!current()) return;
      const run = store.metadata<SupervisorRun>(key);
      if (!run?.last_activity_at)
        store.setMetadata(key, {
          ...run,
          started_at: run?.started_at ?? null,
          last_activity_at: new Date(lastActivity).toISOString(),
        } satisfies SupervisorRun);
    });
  }
  if (!current()) return false;
  await waitForRoleProcesses(store, researchId);
  if (!current()) return false;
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
  return store.batch((mutate) => {
    if (!current()) return false;
    closeRunRecords(
      store,
      mutate,
      researchId,
      instance,
      reason,
      cancelledRequests,
    );
    return true;
  });
}

/** Synchronous database repair; all effects and the exit receipt commit together. */
function closeRunRecords(
  store: Store,
  mutate: Store["mutate"],
  researchId: string,
  instance: string | null,
  reason: NonNullable<SupervisorRun["exit"]>["reason"],
  cancelledRequests: string[],
  startupError?: string,
): void {
  const key = instance ? supervisorRunKey(researchId, instance) : null;
  const recordedAt = new Date().toISOString();
  const message =
    startupError ??
    (reason === "normal_exit"
      ? "Supervisor exited normally; unfinished work was stopped."
      : reason === "user_stop"
        ? "The user stopped this research; unfinished work was stopped and recorded."
        : reason === "supervisor_error"
          ? "Supervisor stopped after an internal error; unfinished work was stopped. Inspect the recorded research error before loading saved progress."
          : "The previous Supervisor process is gone without a completed shutdown record. The exact cause and interruption time are unknown.");
  for (const evaluation of store.evaluations(researchId)) {
    if (!["starting", "running"].includes(evaluation.status)) continue;
    mutate(researchId, "evaluation_interrupted", (m) => {
      store.saveEvaluation(m, {
        ...evaluation,
        status: "unknown",
        error: [
          evaluation.error,
          message + " Verify process termination and outcome evidence.",
        ]
          .filter(Boolean)
          .join("\n"),
      });
    });
  }
  for (const review of store.reviews(researchId)) {
    if (!isReviewActive(review)) continue;
    mutate(researchId, "review_interrupted", (m) => {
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
    // The launch gate prevents creating worktrees/processes before this return.
    // Once all role writers have exited, an unconfirmed queued proposal can be
    // withdrawn in the same transaction as the rest of shutdown/recovery.
    if (
      mayHaveUndeliveredLaunch(worker) &&
      worker.researcher_session_snapshot &&
      recordedLaunchResult(
        worker.researcher_session_snapshot,
        store.getResearch(researchId).directory,
        store.proposalRequest(researchId, worker.worker_id),
      ) !== "succeeded"
    ) {
      mutate(
        researchId,
        "worker_launch_failed",
        (m) => rollbackWorkerLaunch(store, m, worker),
        "launch-failed:" + worker.worker_id,
      );
      continue;
    }
    if (TERMINAL_WORKERS.has(worker.status)) continue;
    mutate(researchId, "worker_interrupted", (m) => {
      store.saveWorker(m, {
        ...worker,
        status: "interrupted",
        last_error: {
          source: "supervisor",
          operation:
            reason !== "unclean_exit" ? "shutdown" : "reconcile_interruption",
          occurred_at: recordedAt,
          message:
            (worker.last_error ? worker.last_error.message + "\n" : "") +
            message +
            (worker.status === "queued"
              ? " This assignment had not started."
              : " Inspect the saved worktree, session and experiment before continuing."),
        },
      });
    });
  }
  mutate(researchId, "supervisor_closed", (m) => {
    const closedAt = new Date().toISOString();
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
    for (const { target, runtime } of listRoleRuntimes(store, researchId)) {
      if (!runtime.done)
        writeRoleRuntime(store, researchId, target, {
          ...runtime,
          done: true,
          error: [runtime.error, message].filter(Boolean).join("\n"),
        });
    }
    m.research.supervisor_url = null;
    m.research.supervisor_pid = null;
    m.research.supervisor_start_identity = null;
    m.research.researcher_status = "stopped";
    m.research.status = "stopped";
    store.revokeResearchTokens(researchId);
    if (reason === "unclean_exit" || startupError)
      m.research.last_error = {
        source: "supervisor",
        operation: startupError ? "startup" : "reconcile_interruption",
        occurred_at: recordedAt,
        message: [m.research.last_error?.message, message]
          .filter(Boolean)
          .join("\n"),
      };
    const run = key ? store.metadata<SupervisorRun>(key) : undefined;
    if (run?.guard?.cleanup.status === "unconfirmed") {
      const explanation =
        run.guard.cleanup.error ?? "Supervisor command cleanup is unconfirmed";
      m.research.last_error = m.research.last_error
        ? {
            ...m.research.last_error,
            message: m.research.last_error.message + "\n" + explanation,
          }
        : {
            source: "supervisor",
            operation: "cleanup",
            occurred_at: recordedAt,
            message: explanation,
          };
    }
    if (key)
      store.setMetadata(key, {
        ...run,
        started_at: run?.started_at ?? null,
        exit: { reason, recorded_at: closedAt },
      } satisfies SupervisorRun);
    return {
      supervisor_instance_id: instance,
      reason,
      recorded_at: closedAt,
    };
  });
}

/** Record a confirmed failed launch without manufacturing a Supervisor run.
 * A competing launch/change wins the fence. */
export function finishUnstartedResearch(
  store: Store,
  researchId: string,
  version: number,
  error: string,
): boolean {
  return store.batch((mutate) => {
    const research = store.getResearch(researchId);
    if (
      research.supervisor_instance_id ||
      research.supervisor_pid ||
      research.state_version !== version
    )
      return false;
    closeRunRecords(
      store,
      mutate,
      researchId,
      null,
      "normal_exit",
      [],
      "Research startup failed: " + error,
    );
    return true;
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
  return finishResearchRun(
    store,
    researchId,
    research.supervisor_instance_id,
    "unclean_exit",
  );
}

/** Acknowledge missing or inconclusive evidence for one stopped Supervisor run. */
export async function confirmResearchCleanup(
  path: string,
  researchId: string,
  confirm: (details: {
    instance: string;
    pid: number;
    error?: string;
  }) => Promise<boolean>,
): Promise<"confirmed" | "already-confirmed" | "cancelled"> {
  if (!/^[a-z0-9]{12}$/.test(researchId)) fail("Invalid research_id");
  if (!existsSync(path))
    fail("No saved researches. Run /evoresearch start first.");
  const store = new Store(path);
  try {
    const research = store.getResearch(researchId);
    const instance = research.supervisor_instance_id;
    if (!instance) fail("This research has no Supervisor run to confirm.");
    if ((await researchOwnerState(research)) !== "stopped")
      fail("Supervisor exit has not been confirmed. Stop the research first.");

    await reconcileStoppedResearch(store, researchId);
    const key = supervisorRunKey(researchId, instance);
    const stoppedRun = () => {
      const current = store.getResearch(researchId);
      const run = store.metadata<SupervisorRun>(key);
      if (current.supervisor_instance_id !== instance)
        fail("The Supervisor instance changed. Run confirm-cleanup again.");
      if (
        current.status !== "stopped" ||
        current.supervisor_pid !== null ||
        !run?.exit
      )
        fail(
          "This Supervisor has not finished stopping. Try again after shutdown.",
        );
      return run;
    };
    const run = stoppedRun();
    if (
      run.manual_cleanup_confirmed_at ||
      run.guard?.cleanup.status === "confirmed"
    )
      return "already-confirmed";
    const guard = run.guard;
    if (guard?.cleanup.status !== "unconfirmed")
      fail("There is no unconfirmed Supervisor cleanup for this research.");

    for (const evaluation of store.evaluations(researchId, undefined, [
      "starting",
      "running",
      "unknown",
    ])) {
      if (
        evaluation.pid !== null &&
        (await executionProcessState(evaluation)) !== "exited"
      )
        fail(
          `Experiment process PID ${evaluation.pid} may still be running. Check it before confirming cleanup.`,
        );
    }
    if (
      !(await confirm({ instance, pid: guard.pid, error: guard.cleanup.error }))
    )
      return "cancelled";
    stoppedRun();
    await waitForRoleProcesses(store, researchId);
    return store.immediate(() => {
      const current = stoppedRun();
      if (
        current.manual_cleanup_confirmed_at ||
        current.guard?.cleanup.status === "confirmed"
      )
        return "already-confirmed";
      if (
        current.guard?.pid !== guard.pid ||
        current.guard.start_identity !== guard.start_identity ||
        current.guard.cleanup.status !== "unconfirmed"
      )
        fail(
          "The Supervisor cleanup record changed. Run confirm-cleanup again.",
        );
      if (current.guard.cleanup.error !== guard.cleanup.error)
        fail(
          "Cleanup details changed while confirmation was open. Run confirm-cleanup again to review the latest result. " +
            (current.guard.cleanup.error ?? ""),
        );
      store.setMetadata(key, {
        ...current,
        manual_cleanup_confirmed_at: new Date().toISOString(),
      } satisfies SupervisorRun);
      return "confirmed";
    });
  } finally {
    store.close();
  }
}

/** A guard can write its receipt even when its owner dies before publishing the run. */
export async function discardUnregisteredSupervisorReceipts(
  store: Store,
): Promise<void> {
  for await (const {
    path,
    researchId,
    instance,
    owner,
  } of supervisorGuardReceipts(store.path)) {
    const key = supervisorRunKey(researchId, instance);
    if (
      store.metadata(key) !== undefined ||
      (await researchOwnerState({
        supervisor_pid: owner.pid,
        supervisor_start_identity: owner.start_identity,
      })) !== "stopped"
    )
      continue;
    // The owner might have registered the run while the process probe awaited I/O.
    if (store.metadata(key) === undefined)
      discardGuardReceipt({ path, temporary: true });
  }
}

interface RecoveryReport {
  researchId: string;
  project: string;
  error?: string;
}

/** Scan the Pi profile's saved research without requiring a project checkout. */
export async function reconcileInterruptedResearches(path: string) {
  if (!existsSync(path)) return [];
  const store = new Store(path);
  try {
    await discardUnregisteredSupervisorReceipts(store);
    const results: RecoveryReport[] = [];
    for (const research of store.researches()) {
      const instance = research.supervisor_instance_id;
      if (!instance) continue;
      const researchId = research.research_id;
      const project = dirname(research.research_instructions.file_path);
      try {
        const run = store.metadata<SupervisorRun>(
          supervisorRunKey(researchId, instance),
        );
        if (!run?.exit && (await reconcileStoppedResearch(store, researchId)))
          results.push({ researchId, project });
      } catch (error) {
        results.push({ researchId, project, error: errorMessage(error) });
      }
    }
    return results;
  } finally {
    store.close();
  }
}
