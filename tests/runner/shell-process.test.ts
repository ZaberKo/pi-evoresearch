import { afterEach, expect, it, vi } from "vitest";
import {
  ProcessGuard,
  type GuardedChild,
} from "../../src/resources/process-guard.js";

const inspection = vi.hoisted(() => ({ unknown: false }));
vi.mock(
  "../../packages/background-bash/dist/resources/process-group.js",
  async (load) => {
    const actual =
      await load<
        typeof import("../../packages/background-bash/dist/resources/process-group.js")
      >();
    return {
      ...actual,
      inspectProcessGroup: (
        ...args: Parameters<typeof actual.inspectProcessGroup>
      ) =>
        inspection.unknown
          ? Promise.resolve("unknown" as const)
          : actual.inspectProcessGroup(...args),
    };
  },
);
import { executeShell } from "../../src/runner/shell-process.js";

const guards: ProcessGuard[] = [];
afterEach(async () => {
  inspection.unknown = false;
  await Promise.all(guards.splice(0).map((guard) => guard.close()));
  vi.restoreAllMocks();
});
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

it("drains pending log writes before rejecting an uncertain process-group result", async () => {
  inspection.unknown = true;
  let started!: () => void, finish!: () => void;
  const writing = new Promise<void>((resolve) => {
    started = resolve;
  });
  const release = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let written = false,
    settled = false;
  const running = executeShell({
    args: ["-c", "printf buffered"],
    cwd: process.cwd(),
    env: { ...process.env, LC_ALL: "C" },
    waitForGroup: true,
    killGraceMs: 0,
    onData() {},
    async writeOutput() {
      started();
      await release;
      written = true;
    },
  });
  const observed = running.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  try {
    await writing;
    await delay(70);
    expect(settled).toBe(false);
  } finally {
    finish();
  }
  await expect(running).rejects.toThrow("Cannot confirm");
  await observed;
  expect(written).toBe(true);
});

it("routes cancellation and escalation through guarded command ownership", async () => {
  const guard = new ProcessGuard();
  guards.push(guard);
  const spawn = guard.spawn.bind(guard);
  const signals: NodeJS.Signals[] = [];
  vi.spyOn(guard, "spawn").mockImplementation((...args) => {
    const child: GuardedChild = spawn(...args);
    const kill = child.kill.bind(child);
    vi.spyOn(child, "kill").mockImplementation((signal = "SIGKILL") => {
      signals.push(signal);
      return kill(signal);
    });
    return child;
  });
  const controller = new AbortController();
  const result = await executeShell({
    args: ["-c", "trap '' TERM; printf ready; sleep 60"],
    cwd: process.cwd(),
    env: { ...process.env, LC_ALL: "C" },
    guard,
    signal: controller.signal,
    killGraceMs: 5,
    onData(data) {
      if (data.toString().includes("ready")) controller.abort();
    },
  });
  expect(result.exitCode).toBeNull();
  expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
});

it("preserves a log write failure and terminates the running command", async () => {
  const guard = new ProcessGuard();
  guards.push(guard);
  await expect(
    executeShell({
      args: ["-c", "printf log; sleep 60"],
      cwd: process.cwd(),
      env: { ...process.env, LC_ALL: "C" },
      guard,
      killGraceMs: 0,
      onData() {},
      async writeOutput() {
        await delay(10);
        throw new Error("Execution log write failed");
      },
    }),
  ).rejects.toThrow("Execution log write failed");
});

it("drains guarded output buffered behind a slow log writer before returning", async () => {
  const guard = new ProcessGuard();
  guards.push(guard);
  let output = "";
  const result = await executeShell({
    args: [
      "-c",
      "printf first; sleep 0.02; printf second; sleep 0.02; printf third",
    ],
    cwd: process.cwd(),
    env: { ...process.env, LC_ALL: "C" },
    guard,
    onData() {},
    async writeOutput(chunk) {
      await delay(100);
      output += chunk.toString();
    },
  });
  expect(result.exitCode).toBe(0);
  expect(output).toBe("firstsecondthird");
});

it("does not immediately time out a shell whose configured limit exceeds Node's timer range", async () => {
  const result = await executeShell({
    args: ["-c", "sleep 0.1; printf completed"],
    cwd: process.cwd(),
    env: { ...process.env, LC_ALL: "C" },
    timeout: () => 35 * 24 * 60 * 60,
    killGraceMs: 0,
    onData() {},
  });
  expect(result).toMatchObject({ exitCode: 0, timedOut: false });
});
