import { afterEach, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (load) => ({
  ...(await load<typeof import("node:child_process")>()),
  spawn,
}));
import { terminateWindowsProcessTree } from "../../src/process/windows.js";
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  spawn.mockReset();
});
it("reports uncertain tree cleanup when taskkill cannot start, even after attempting the leader", async () => {
  const killer = new EventEmitter();
  spawn.mockReturnValue(killer);
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  const terminating = terminateWindowsProcessTree(12345, "SIGTERM");
  killer.emit("error", new Error("taskkill missing"));
  await expect(terminating).rejects.toThrow(
    "descendant cleanup is unconfirmed",
  );
  expect(kill).toHaveBeenCalledWith(12345, "SIGTERM");
});

it("reports taskkill nonzero exit and stderr while the target is still alive", async () => {
  const killer = Object.assign(new EventEmitter(), {
    stderr: new PassThrough(),
  });
  spawn.mockReturnValue(killer);
  vi.spyOn(process, "kill").mockReturnValue(true);
  const stopping = terminateWindowsProcessTree(12345, "SIGKILL");
  killer.stderr.write("Access denied");
  killer.emit("close", 5);
  await expect(stopping).rejects.toThrow(
    "taskkill failed (exit 5): Access denied",
  );
});

it("does not mistake a vanished leader for confirmed descendant cleanup", async () => {
  const killer = new EventEmitter();
  spawn.mockReturnValue(killer);
  vi.spyOn(process, "kill").mockImplementation(() => {
    throw Object.assign(new Error("gone"), { code: "ESRCH" });
  });
  const stopping = terminateWindowsProcessTree(12345, "SIGKILL");
  killer.emit("close", 128);
  await expect(stopping).rejects.toThrow("taskkill failed (exit 128)");
});

it("bounds a hung taskkill and reports the timeout", async () => {
  vi.useFakeTimers();
  const killer = Object.assign(new EventEmitter(), { kill: vi.fn() });
  spawn.mockReturnValue(killer);
  try {
    const stopping = terminateWindowsProcessTree(12345, "SIGKILL");
    const result = expect(stopping).rejects.toThrow(
      "did not finish within 5 seconds",
    );
    await vi.advanceTimersByTimeAsync(5000);
    await result;
    expect(killer.kill).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("cancels its timeout after taskkill confirms completion", async () => {
  vi.useFakeTimers();
  const killer = Object.assign(new EventEmitter(), { kill: vi.fn() });
  spawn.mockReturnValue(killer);
  const stopping = terminateWindowsProcessTree(12345, "SIGKILL");
  killer.emit("close", 0);
  await stopping;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(killer.kill).not.toHaveBeenCalled();
  expect(spawn).toHaveBeenCalledWith(
    expect.stringMatching(/System32\\taskkill\.exe$/),
    ["/F", "/T", "/PID", "12345"],
    expect.objectContaining({ windowsHide: true }),
  );
});

it("does not erase a spawn error when the failed taskkill also emits close", async () => {
  const killer = new EventEmitter();
  spawn.mockReturnValue(killer);
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  const stopping = terminateWindowsProcessTree(12345, "SIGTERM");
  killer.emit("error", new Error("launch denied"));
  killer.emit("close", 0);
  await expect(stopping).rejects.toMatchObject({
    code: "PROCESS_TERMINATION_FAILED",
    message: expect.stringContaining("launch denied"),
  });
  expect(kill).toHaveBeenCalledExactlyOnceWith(12345, "SIGTERM");
});

it("reports synchronous launch failure even when the leader fallback succeeds", async () => {
  spawn.mockImplementation(() => {
    throw new Error("spawn denied");
  });
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  await expect(
    terminateWindowsProcessTree(12345, "SIGTERM"),
  ).rejects.toMatchObject({
    code: "PROCESS_TERMINATION_FAILED",
    message: expect.stringContaining("descendant cleanup is unconfirmed"),
  });
  expect(kill).toHaveBeenCalledExactlyOnceWith(12345, "SIGTERM");
});
