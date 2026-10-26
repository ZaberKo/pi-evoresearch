import {
  readGuardCleanup,
  roleGuardReport,
  type GuardCleanup,
} from "../resources/guard-report.js";
import { like } from "drizzle-orm";
import type { Research } from "../protocol/index.js";
import { Store } from "../store/index.js";
import { metadata } from "../store/schema.js";
import { sleep } from "../util.js";
import { inspectProcess } from "../process/state.js";
import { supervisorRunKey, type SupervisorRun } from "./run-record.js";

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
  const instance = owner.supervisor_instance_id;
  const runKey = instance ? supervisorRunKey(researchId, instance) : null;
  const supervisorGuard = runKey
    ? store.metadata<SupervisorRun>(runKey)?.guard
    : undefined;
  if (supervisorGuard)
    runtimes.push({
      pid: supervisorGuard.pid,
      start_identity: supervisorGuard.start_identity,
      role: "Supervisor ProcessGuard",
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
        "Previous Agent process exit could not be confirmed (" +
          pending.map(({ role, pid }) => role + " PID " + pid).join(", ") +
          "). Wait for shutdown and check access to these processes before restarting this research.",
      );
    runtimes = pending;
    await sleep(50);
  }
  await reconcileRoleCleanup(store, researchId);
  if (runKey && supervisorGuard) {
    const cleanup =
      supervisorGuard.cleanup.status === "confirmed"
        ? supervisorGuard.cleanup
        : readGuardCleanup(
            roleGuardReport(
              owner.directory,
              "supervisor",
              researchId,
              instance!,
            ),
            supervisorGuard.pid,
          );
    store.immediate(() => {
      const current = store.metadata<SupervisorRun>(runKey);
      if (
        current?.guard?.pid === supervisorGuard.pid &&
        current.guard.start_identity === supervisorGuard.start_identity &&
        (current.guard.cleanup.status !== cleanup.status ||
          current.guard.cleanup.error !== cleanup.error)
      )
        store.setMetadata(runKey, {
          ...current,
          guard: { ...current.guard, cleanup },
        });
    });
  }
}

/** Unconfirmed cleanup remains readable, but cannot hand repository writers over. */
export function requireSupervisorCommandCleanup(
  store: Store,
  researchId: string,
): void {
  const instance = store.getResearch(researchId).supervisor_instance_id;
  const cleanup = instance
    ? store.metadata<SupervisorRun>(supervisorRunKey(researchId, instance))
        ?.guard?.cleanup
    : undefined;
  if (cleanup?.status === "unconfirmed")
    throw new Error(
      "Previous Supervisor repository command cleanup is unconfirmed. " +
        (cleanup.error ?? "Inspect its ProcessGuard cleanup receipt."),
    );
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
