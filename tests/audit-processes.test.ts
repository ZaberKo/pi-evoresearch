import { spawn } from "node:child_process";
import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import { inspectProcessGroup } from "../src/resources/process-group.js";
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof fs>();
  return {
    ...actual,
    readFile: vi.fn(actual.readFile),
    readdir: vi.fn(actual.readdir),
  };
});
import { executionProcessState } from "../src/resources/process-group.js";
import { processIdentity } from "../src/util.js";
import type { Evaluation } from "../src/protocol/index.js";
import type { Store } from "../src/store/index.js";

const groups: number[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const pid of groups.splice(0)) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
  }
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
  await once(child, "spawn");
  groups.push(child.pid!);
  const start = await processIdentity(child.pid!);
  expect(start).toBeTruthy();
  return { child, start: start! };
}
it("retains an execution lease while descendants survive their registered leader", async () => {
  const { child, start } = await group();
  const closed = once(child, "close");
  child.stdin.end("go\n");
  await closed;
  expect(await processIdentity(child.pid!)).toBeNull();
  // canRelease uses the real OS inspector, even without a live Supervisor.
  const evaluation = {
    pid: child.pid,
    process_start: start,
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
    await inspectProcessGroup(child.pid!, (BigInt(start) + 1n).toString()),
  ).toBe("exited");
  const closed = once(child, "close");
  process.kill(-child.pid!, "SIGKILL");
  await closed;
});

it.each(["ENOENT", "ESRCH"])(
  "treats %s from a disappearing unrelated /proc entry as exited",
  async (code) => {
    vi.spyOn(process, "kill").mockReturnValue(true);
    vi.mocked(fs.readdir).mockResolvedValueOnce(["123456", "999999"] as never);
    const original = await vi.importActual<typeof fs>("node:fs/promises");
    vi.mocked(fs.readFile).mockImplementation((async (path: unknown) => {
      if (path === "/proc/123456/stat")
        return (
          "123456 (bash) Z 1 123456 123456 " + Array(16).fill("0").join(" ")
        );
      if (path === "/proc/999999/stat")
        throw Object.assign(new Error("Process disappeared"), { code });
      throw new Error("Unexpected path");
    }) as typeof fs.readFile);
    try {
      expect(await inspectProcessGroup(123456)).toBe("exited");
    } finally {
      vi.mocked(fs.readFile).mockImplementation(original.readFile);
    }
  },
);

it.skipIf(process.platform !== "linux")(
  "does not treat malformed procfs records as proof that a process has exited",
  async () => {
    vi.spyOn(process, "kill").mockReturnValue(true);
    vi.mocked(fs.readdir).mockResolvedValueOnce(["123456"] as never);
    vi.mocked(fs.readFile).mockResolvedValue("123456 (truncated) S 1");
    expect(await processIdentity(123456)).toBeNull();
    expect(await inspectProcessGroup(123456, "100")).toBe("unknown");
    expect(await inspectProcessGroup(123456)).toBe("unknown");
  },
);
