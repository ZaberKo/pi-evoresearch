import {
  databaseGuardReport,
  discardGuardReceipt,
  legacyGuardReport,
  readGuardCleanup,
  readGuardReport,
  type GuardCleanup,
  type GuardCleanupResult,
} from "../resources/guard-report.js";
import type { Research } from "../protocol/index.js";
import { Store } from "../store/index.js";
import { sleep } from "../util.js";
import { inspectProcess } from "../process/state.js";
import { supervisorRunKey, type SupervisorRun } from "./run-record.js";
import {
  listRoleRuntimes,
  readRoleRuntime,
  writeRoleRuntime,
  type RoleRuntime,
} from "./role-runtime.js";

function recoverGuardCleanup(
  store: Store,
  directory: string,
  role: string,
  identity: string,
  launch: string,
  pid: number,
): GuardCleanupResult {
  return readGuardCleanup(
    databaseGuardReport(store.path, role, identity, launch),
    pid,
    legacyGuardReport(directory, role, identity, launch),
  );
}

function mergeGuardCleanup(previous: GuardCleanup, result: GuardCleanupResult) {
  const { cleanup, receipt } = result;
  if (
    previous.status === "confirmed" ||
    (previous.status === "unconfirmed" &&
      cleanup.status === "unconfirmed" &&
      !receipt) ||
    (previous.status === cleanup.status && previous.error === cleanup.error)
  )
    return previous;
  return cleanup;
}

function needsGuardCleanupUpdate(
  previous: GuardCleanup,
  result: GuardCleanupResult,
) {
  return (
    result.receipt?.temporary ||
    mergeGuardCleanup(previous, result) !== previous
  );
}

const unregisteredCleanup = {
  status: "unconfirmed",
  error:
    "Agent startup ended before ProcessGuard registration was saved; cleanup could not be verified",
} satisfies GuardCleanup;

async function recoverUnregisteredRoleReceipt(
  store: Store,
  research: Research,
  runtime: RoleRuntime,
): Promise<GuardCleanupResult | undefined> {
  // The role's PID is persisted before it can launch its Guard.
  if (!runtime.pid) return;
  const target = databaseGuardReport(
    store.path,
    runtime.role,
    runtime.worker_id ?? research.research_id,
    runtime.nonce,
  );
  const report = readGuardReport(target);
  if (
    !report ||
    (await researchOwnerState(research)) !== "stopped" ||
    (await inspectProcess(report.pid)) !== "exited"
  )
    return;
  const details = report.errors.join("; ");
  return {
    // Its PID was never registered. Retain diagnostics without confirming cleanup.
    cleanup: {
      ...unregisteredCleanup,
      error: details
        ? unregisteredCleanup.error + ". ProcessGuard reported: " + details
        : unregisteredCleanup.error,
    },
    receipt: { path: target.path, temporary: true },
  };
}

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
  let runtimes = listRoleRuntimes(store, researchId).flatMap(({ runtime }) => {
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
  const supervisorGuard =
    runKey && store.metadata<SupervisorRun>(runKey)?.guard;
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
  if (instance && runKey && supervisorGuard) {
    const result = recoverGuardCleanup(
      store,
      owner.directory,
      "supervisor",
      researchId,
      instance,
      supervisorGuard.pid,
    );
    if (!needsGuardCleanupUpdate(supervisorGuard.cleanup, result)) return;
    const recorded = store.immediate(() => {
      const current = store.metadata<SupervisorRun>(runKey);
      if (
        current?.guard?.pid !== supervisorGuard.pid ||
        current.guard.start_identity !== supervisorGuard.start_identity
      )
        return false;
      const cleanup = mergeGuardCleanup(current.guard.cleanup, result);
      if (cleanup !== current.guard.cleanup)
        store.setMetadata(runKey, {
          ...current,
          guard: { ...current.guard, cleanup },
        });
      return true;
    });
    if (recorded) discardGuardReceipt(result.receipt);
  }
}

/** Unconfirmed cleanup remains readable, but cannot hand repository writers over. */
export function requireSupervisorCommandCleanup(
  store: Store,
  researchId: string,
): void {
  const instance = store.getResearch(researchId).supervisor_instance_id;
  const run = instance
    ? store.metadata<SupervisorRun>(supervisorRunKey(researchId, instance))
    : undefined;
  const cleanup = run?.guard?.cleanup;
  if (cleanup?.status === "unconfirmed" && !run?.manual_cleanup_confirmed_at)
    throw new Error(
      "Previous Supervisor repository command cleanup is unconfirmed. " +
        (cleanup.error ?? "Inspect its ProcessGuard cleanup receipt.") +
        ` Verify that all Git, shell and experiment processes from this research have stopped, then run /evoresearch force-unlock ${researchId}.`,
    );
}

/** Re-read receipts after recovery or a slow cleanup, without replaying work. */
export async function reconcileRoleCleanup(
  store: Store,
  researchId: string,
  liveNonces?: ReadonlySet<string>,
): Promise<void> {
  const research = store.getResearch(researchId);
  for (const { target, runtime } of listRoleRuntimes(store, researchId)) {
    if (
      liveNonces?.has(runtime.nonce) ||
      !runtime.cleanup ||
      (liveNonces && runtime.cleanup.status === "confirmed")
    )
      continue;
    let result: GuardCleanupResult = { cleanup: unregisteredCleanup };
    if (runtime.guard_pid) {
      result = recoverGuardCleanup(
        store,
        research.directory,
        runtime.role,
        runtime.worker_id ?? researchId,
        runtime.nonce,
        runtime.guard_pid,
      );
    } else if (!liveNonces) {
      result =
        (await recoverUnregisteredRoleReceipt(store, research, runtime)) ??
        result;
    }
    if (!needsGuardCleanupUpdate(runtime.cleanup, result)) continue;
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
    const recorded = store.immediate(() => {
      const latest = readRoleRuntime(store, researchId, target);
      if (
        latest?.nonce !== runtime.nonce ||
        latest.pid !== runtime.pid ||
        latest.start_identity !== runtime.start_identity ||
        latest.guard_pid !== runtime.guard_pid ||
        latest.guard_start_identity !== runtime.guard_start_identity ||
        !latest.cleanup
      )
        return false;
      if (!runtime.guard_pid && result.receipt) {
        // A live or successor Supervisor can still be handling role registration.
        const owner = store.getResearch(researchId);
        if (
          owner.supervisor_instance_id !== research.supervisor_instance_id ||
          owner.supervisor_pid !== research.supervisor_pid ||
          owner.supervisor_start_identity !== research.supervisor_start_identity
        )
          return false;
      }
      const cleanup = mergeGuardCleanup(latest.cleanup, result);
      if (cleanup !== latest.cleanup)
        writeRoleRuntime(store, researchId, target, { ...latest, cleanup });
      return true;
    });
    if (recorded) discardGuardReceipt(result.receipt);
  }
}
