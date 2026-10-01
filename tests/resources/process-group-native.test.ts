import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import {
  inspectProcessGroup,
  executionProcessState,
} from "../../src/resources/process-group.js";
import { processIdentity } from "../../src/process/identity.js";
import type { Evaluation } from "../../src/protocol/index.js";
const groups: number[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const pid of groups.splice(0)) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
  }
  await Promise.all(
    children.splice(0).map(async (child) => {
      if (child.exitCode === null && child.signalCode === null)
        await once(child, "close");
    }),
  );
});
async function group() {
  const child = spawn(
    "bash",
    ["--noprofile", "--norc", "-c", "read gate; sleep 20 >/dev/null 2>&1 &"],
    {
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  children.push(child);
  await once(child, "spawn");
  groups.push(child.pid!);
  const start = await processIdentity(child.pid!);
  expect(start).toBeTruthy();
  return { child, start: start! };
}
describe.skipIf(!["linux", "darwin"].includes(process.platform))(
  "native process-group recovery",
  () => {
    it("retains an execution lease while descendants survive their registered leader", async () => {
      const { child, start } = await group();
      const closed = once(child, "close");
      child.stdin.end("go\n");
      await closed;
      expect(await processIdentity(child.pid!)).toBeNull();
      const evaluation = {
        pid: child.pid,
        process_start_identity: start,
        status: "running",
      } as Evaluation;
      expect(await executionProcessState(evaluation)).toBe("alive");
      process.kill(-child.pid!, "SIGKILL");
      await expect.poll(() => executionProcessState(evaluation)).toBe("exited");
    });
    it("does not attribute a reused leader PID to an older execution", async () => {
      const { child, start } = await group();
      expect(await inspectProcessGroup(child.pid!, start)).toBe("alive");
      expect(
        await inspectProcessGroup(child.pid!, "different-recorded-identity"),
      ).toBe("exited");
      const closed = once(child, "close");
      process.kill(-child.pid!, "SIGKILL");
      await closed;
    });
  },
);
