import {
  readGuardCleanup,
  roleGuardReport,
  type GuardCleanup,
} from "../resources/guard-report.js";
import { and, eq, inArray, isNull, like } from "drizzle-orm";
import type { Research } from "../protocol/index.js";
import { TERMINAL_WORKERS } from "../protocol/index.js";
import { Store } from "../store/index.js";
import { mailbox, requests, settings } from "../store/schema.js";
import { processIdentity, parseLinuxProcessStat, sleep } from "../util.js";
import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ResearchService } from "./service.js";

export interface SupervisorRun {
  instance_id: string;
  state: "running" | "closed";
  started_at: string | null;
  exit?: {
    reason: "normal_exit" | "user_stop" | "unclean_exit";
    recorded_at: string;
  };
}
export const supervisorRunKey = (researchId: string, instance: string) =>
  "supervisor_run:" + researchId + ":" + instance;

export async function researchOwnerState(
  research: Pick<Research, "process_id" | "process_start_identity">,
): Promise<"alive" | "stopped" | "unknown"> {
  if (!research.process_id) return "stopped";
  if (process.platform === "win32") {
    // Most historical roles and guards are already gone. Avoid starting a
    // PowerShell process for each of them; surviving PIDs still need identity
    // verification below so PID reuse cannot keep a research occupied.
    try {
      process.kill(research.process_id, 0);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH"
        ? "stopped"
        : "unknown";
    }
  }
  // An orphaned detached process can remain as a zombie until PID 1 reaps it.
  // kill(pid, 0) succeeds for zombies, but they cannot own a running research.
  if (process.platform === "linux") {
    try {
      const parsed = parseLinuxProcessStat(
        await readFile(`/proc/${research.process_id}/stat`, "utf8"),
        research.process_id,
      );
      if (parsed?.state === "Z" || parsed?.state === "X") return "stopped";
    } catch (error) {
      if (
        ["ENOENT", "ESRCH"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      )
        return "stopped";
    }
  }
  if (process.platform === "darwin") {
    try {
      const { stdout } = await promisify(execFile)(
        "/bin/ps",
        ["-p", String(research.process_id), "-o", "stat="],
        { env: { ...process.env, LC_ALL: "C" }, timeout: 2000 },
      );
      if (["Z", "X"].includes(stdout.trim().charAt(0))) return "stopped";
    } catch {
      // An unsuccessful probe is not evidence of exit. Identity/kill below
      // still distinguishes a missing process from an inaccessible one.
    }
  }
  const actual = await processIdentity(research.process_id);
  if (actual !== null && research.process_start_identity !== null)
    return actual === research.process_start_identity ? "alive" : "stopped";
  try {
    process.kill(research.process_id, 0);
    return "unknown";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH"
      ? "stopped"
      : "unknown";
  }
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
    .from(settings)
    .where(like(settings.key, "runtime:" + researchId + ":%"))
    .all()
    .flatMap((row) => {
      const runtime = row.data as {
        pid?: number | null;
        start?: string | null;
        role?: string;
        guard_pid?: number;
        guard_start?: string | null;
      };
      // Injected test runners share their Supervisor's process and have no
      // independent writer to drain. Production roles always have another PID.
      return [
        ...(runtime.pid && runtime.pid !== owner.process_id
          ? [
              {
                pid: runtime.pid,
                start: runtime.start ?? null,
                role: runtime.role ?? "Agent",
              },
            ]
          : []),
        ...(runtime.guard_pid
          ? [
              {
                pid: runtime.guard_pid,
                start: runtime.guard_start ?? null,
                role: (runtime.role ?? "Agent") + " ProcessGuard",
              },
            ]
          : []),
      ];
    });
  const deadline = Date.now() + timeoutMs;
  while (runtimes.length) {
    const pending = [];
    for (const runtime of runtimes)
      if (
        (await researchOwnerState({
          process_id: runtime.pid,
          process_start_identity: runtime.start,
        })) !== "stopped"
      )
        pending.push(runtime);
    if (!pending.length) break;
    if (Date.now() >= deadline)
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
    .from(settings)
    .where(like(settings.key, "runtime:" + researchId + ":%"))
    .all()) {
    const runtime = row.data as {
      nonce: string;
      role: string;
      worker_id?: string;
      pid?: number | null;
      start?: string | null;
      guard_pid?: number;
      guard_start?: string | null;
      cleanup?: GuardCleanup;
    };
    if (
      liveNonces.has(runtime.nonce) ||
      !runtime.cleanup ||
      runtime.cleanup.status === "confirmed" ||
      !runtime.guard_pid
    )
      continue;
    const cleanup = readGuardCleanup(
      roleGuardReport(
        research.directory,
        runtime.role,
        runtime.worker_id ?? researchId,
        runtime.nonce,
      ),
      runtime.guard_pid,
    );
    if (
      runtime.cleanup.status === "unconfirmed" &&
      cleanup.status === "unconfirmed"
    )
      continue;
    if (
      runtime.pid &&
      (await researchOwnerState({
        process_id: runtime.pid,
        process_start_identity: runtime.start ?? null,
      })) !== "stopped"
    )
      continue;
    if (
      (await researchOwnerState({
        process_id: runtime.guard_pid,
        process_start_identity: runtime.guard_start ?? null,
      })) !== "stopped"
    )
      continue;
    const current = store.setting<typeof runtime>(row.key);
    if (
      current?.nonce !== runtime.nonce ||
      current.cleanup?.status === cleanup.status
    )
      continue;
    store.mutate(researchId, "agent_cleanup_" + cleanup.status, () => {
      store.setSetting(row.key, { ...current, cleanup });
      return {
        role: runtime.role,
        worker_id: runtime.worker_id,
        error: cleanup.error,
      };
    });
  }
}

/** Persist interruption facts only. This function never starts an Agent or command.
 * Each entity has its own event; the final closed marker is written only after
 * every record and log boundary succeeded. A crash halfway through is retryable.
 */
export async function finishResearchRun(
  store: Store,
  researchId: string,
  instance: string,
  reason: "normal_exit" | "user_stop" | "unclean_exit",
): Promise<void> {
  const key = supervisorRunKey(researchId, instance);
  // Another check/start may finish this instance while process or log probes
  // await I/O. Never overwrite its closed record or a newly prepared reload.
  const current = () =>
    store.getResearch(researchId).instance_id === instance &&
    store.setting<SupervisorRun>(key)?.state !== "closed";
  if (!current()) return;
  await waitForRoleProcesses(store, researchId);
  if (!current()) return;
  const service = new ResearchService(store, researchId);
  const owner = store.getResearch(researchId);
  const cancelledRequests: string[] = [];
  const inspectedOwners = new Map<string, boolean>();
  for (const request of store.orm
    .select()
    .from(requests)
    .where(
      and(
        eq(requests.research_id, researchId),
        inArray(requests.state, ["active", "queued"]),
      ),
    )
    .all()) {
    const identity = request.owner_pid + ":" + request.owner_start;
    if (!inspectedOwners.has(identity)) {
      const belongsToClosingHost =
        reason !== "unclean_exit" &&
        request.owner_pid === owner.process_id &&
        request.owner_start === owner.process_start_identity;
      inspectedOwners.set(
        identity,
        belongsToClosingHost ||
          (await researchOwnerState({
            process_id: request.owner_pid,
            process_start_identity: request.owner_start,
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
  await service.captureLogs(true);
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
        .update(requests)
        .set({ state: "cancelled", ended_at: Date.now() })
        .where(
          and(
            eq(requests.research_id, researchId),
            inArray(requests.id, cancelledRequests),
            inArray(requests.state, ["active", "queued"]),
          ),
        )
        .run();
    store.orm
      .update(mailbox)
      .set({
        finished_at: Date.now(),
        error: message,
        error_code: "request_cancelled",
      })
      .where(
        and(eq(mailbox.research_id, researchId), isNull(mailbox.finished_at)),
      )
      .run();
    for (const row of store.orm
      .select()
      .from(settings)
      .where(like(settings.key, "runtime:" + researchId + ":%"))
      .all()) {
      const runtime = row.data as Record<string, unknown>;
      if (!runtime.done)
        store.setSetting(row.key, { ...runtime, done: true, error: message });
    }
    m.research.api_address = null;
    m.research.process_id = null;
    m.research.process_start_identity = null;
    m.research.researcher_status = "stopped";
    if (reason === "unclean_exit")
      m.research.last_error = {
        source: "supervisor",
        operation: "reconcile_interruption",
        occurred_at: recordedAt,
        message,
      };
    const run = store.setting<SupervisorRun>(key);
    store.setSetting(key, {
      instance_id: instance,
      started_at: run?.started_at ?? null,
      state: "closed",
      exit: { reason, recorded_at: recordedAt },
    } satisfies SupervisorRun);
    return { instance_id: instance, reason, recorded_at: recordedAt };
  });
}

export async function reconcileStoppedResearch(
  store: Store,
  researchId: string,
): Promise<boolean> {
  const research = store.getResearch(researchId);
  if (
    !research.instance_id ||
    (await researchOwnerState(research)) !== "stopped"
  )
    return false;
  if (
    store.setting<SupervisorRun>(
      supervisorRunKey(researchId, research.instance_id),
    )?.state === "closed"
  ) {
    await waitForRoleProcesses(store, researchId);
    return false;
  }
  await finishResearchRun(
    store,
    researchId,
    research.instance_id,
    "unclean_exit",
  );
  return true;
}
