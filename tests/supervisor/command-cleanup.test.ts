import { expect, it, vi } from "vitest";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { git } from "../../src/git.js";
import { startSupervisor } from "../../src/supervisor/detached.js";
import { inspectProcess } from "../../src/process/state.js";
import { processIdentity } from "../../src/process/identity.js";
import { reconcileStoppedResearch } from "../../src/supervisor/recovery.js";
import {
  supervisorRunKey,
  type SupervisorRun,
} from "../../src/supervisor/run-record.js";
import { supervisorFixture } from "../support/supervisor.js";
import { workerFixture } from "../support/research.js";

it.skipIf(process.platform === "win32").each(["stop", "kill"] as const)(
  "cleans a Supervisor-owned Git hook on %s before recording or recovering shutdown",
  async (mode) => {
    const f = await supervisorFixture();
    await git(f.root, ["config", "user.name", "Fixture"]);
    await git(f.root, ["config", "user.email", "fixture@example.test"]);
    await writeFile(join(f.root, "seed"), "fixture");
    await git(f.root, ["add", "seed"]);
    await git(f.root, ["commit", "--quiet", "-m", "fixture"]);
    const commit = (await git(f.root, ["rev-parse", "HEAD"])).trim();
    const marker = join(f.root, "checkout.pid");
    const hook = join(f.root, ".git", "hooks", "post-checkout");
    await writeFile(hook, `#!/bin/sh\necho $$ > '${marker}'\nsleep 60\n`);
    await chmod(hook, 0o755);
    f.store.mutate(f.s.research_id, "hook_fixture", (m) => {
      m.research.baseline.commit = commit;
      m.research.status = "paused";
      m.research.pause_reason = "user";
      m.research.researcher_status = "failed";
      f.store.saveWorker(m, { ...f.w, status: "interrupted" });
    });
    f.store.mutate(f.s.research_id, "hook_worker", (m) =>
      f.store.saveWorker(m, workerFixture(m.research, "hook-worker")),
    );
    let ownerPid: number | null = null;
    let ownerStart: string | null = null;
    f.onCleanup(async () => {
      if (
        ownerPid &&
        (await inspectProcess(ownerPid, ownerStart)) !== "exited"
      ) {
        try {
          process.kill(ownerPid, "SIGTERM");
        } catch {}
      }
      await vi.waitFor(
        async () => {
          if (ownerPid)
            expect(await inspectProcess(ownerPid, ownerStart)).toBe("exited");
        },
        { timeout: 15_000 },
      );
      await reconcileStoppedResearch(f.store, f.s.research_id);
    });
    await startSupervisor(f.store.path, f.s.research_id);
    const research = f.store.getResearch(f.s.research_id);
    ownerPid = research.supervisor_pid;
    ownerStart = research.supervisor_start_identity;
    const key = supervisorRunKey(
      f.s.research_id,
      research.supervisor_instance_id!,
    );
    const run = f.store.metadata<SupervisorRun>(key)!;
    expect(run.guard).toMatchObject({
      pid: expect.any(Number),
      start_identity: expect.any(String),
      cleanup: { status: "pending" },
    });
    let hookPid = 0;
    await vi.waitFor(
      async () => {
        hookPid = Number((await readFile(marker, "utf8")).trim());
        expect(hookPid).toBeGreaterThan(0);
      },
      { timeout: 10_000 },
    );
    const hookStart = await processIdentity(hookPid);
    expect(hookStart).not.toBeNull();
    if (mode === "kill") process.kill(ownerPid!, "SIGKILL");
    else {
      const response = await fetch(research.supervisor_url + "/api/commands", {
        method: "POST",
        headers: {
          Authorization:
            "Bearer " + f.store.issueToken(f.s.research_id, "admin"),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ command: "stop", request_id: "stop-hook" }),
      });
      expect(response.status).toBe(200);
    }
    await vi.waitFor(
      async () => {
        expect(await inspectProcess(ownerPid, ownerStart)).toBe("exited");
      },
      { timeout: 15_000 },
    );
    await reconcileStoppedResearch(f.store, f.s.research_id);
    expect(await inspectProcess(hookPid, hookStart)).toBe("exited");
    expect(f.store.metadata<SupervisorRun>(key)).toMatchObject({
      guard: { cleanup: { status: "confirmed" } },
      exit: { reason: mode === "stop" ? "user_stop" : "unclean_exit" },
    });
    expect(f.store.worker(f.s.research_id, "hook-worker").status).toBe(
      "interrupted",
    );
  },
  60_000,
);
