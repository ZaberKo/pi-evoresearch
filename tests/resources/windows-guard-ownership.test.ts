import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ fork: vi.fn(), createJob: vi.fn() }));
vi.mock("node:child_process", async (load) => ({
  ...(await load<typeof import("node:child_process")>()),
  fork: mocks.fork,
}));
vi.mock("../../packages/background-bash/dist/resources/windows-job.js", () => ({
  createWindowsJob: mocks.createJob,
}));
import { ProcessGuard } from "../../src/resources/process-guard.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});
function fixture() {
  Object.defineProperty(process, "platform", { value: "win32" });
  const helper = Object.assign(new EventEmitter(), {
    pid: 123,
    connected: true,
    send: vi.fn((_message, callback) => callback?.(null)),
  });
  const job = {
    assign: vi.fn(),
    terminate: vi.fn(),
    close: vi.fn(),
    activeProcesses: vi.fn(() => 2),
  };
  mocks.fork.mockReturnValue(helper);
  mocks.createJob.mockReturnValue(job);
  const guard = new ProcessGuard({ commandOwner: true });
  const child = guard.spawn("command.exe", []);
  const errors: Error[] = [];
  child.on("error", (error) => errors.push(error));
  return { guard, child, helper, job, errors };
}
it("assigns the relay before sending commands and waits for redirected descendants", async () => {
  vi.useFakeTimers();
  const f = fixture();
  await Promise.resolve();
  expect(f.job.assign).toHaveBeenCalledWith(123);
  expect(f.job.assign.mock.invocationCallOrder[0]).toBeLessThan(
    f.helper.send.mock.invocationCallOrder[0]!,
  );
  f.helper.emit("message", {
    type: "close",
    id: f.child.id,
    code: 7,
    signal: null,
  });
  await vi.advanceTimersByTimeAsync(100);
  expect(f.child.closed).toBe(false);
  f.job.activeProcesses.mockReturnValue(1);
  await vi.advanceTimersByTimeAsync(25);
  expect(f.child.closed).toBe(true);
  const stopping = f.guard.close();
  f.job.activeProcesses.mockReturnValue(0);
  f.helper.emit("close", 1);
  await stopping;
  expect(f.errors).toEqual([]);
  expect(f.job.close).toHaveBeenCalledOnce();
});
it("does not acknowledge cancellation until the entire Job is empty", async () => {
  vi.useFakeTimers();
  const f = fixture();
  await Promise.resolve();
  const stopping = f.guard.close();
  expect(f.job.terminate).toHaveBeenCalledOnce();
  f.helper.emit("close", 1);
  await vi.advanceTimersByTimeAsync(100);
  expect(f.child.closed).toBe(false);
  f.job.activeProcesses.mockReturnValue(0);
  await vi.advanceTimersByTimeAsync(25);
  await stopping;
  expect(f.child.closed).toBe(true);
  expect(f.errors).toEqual([]);
});
it("records unconfirmed cleanup when native inspection fails", async () => {
  const f = fixture();
  await Promise.resolve();
  const stopping = f.guard.close();
  const rejected = expect(stopping).rejects.toThrow("query failed");
  f.job.activeProcesses.mockImplementation(() => {
    throw new Error("query failed");
  });
  f.helper.emit("close", 1);
  await rejected;
  expect(f.errors[0]).toMatchObject({ code: "PROCESS_EXIT_UNCONFIRMED" });
  expect(f.job.close).toHaveBeenCalledOnce();
});
it("still terminates descendants after an unexpected relay crash", async () => {
  const f = fixture();
  await Promise.resolve();
  f.job.activeProcesses.mockReturnValue(0);
  f.helper.emit("close", 1);
  await f.guard.close();
  expect(f.job.terminate).toHaveBeenCalled();
  expect(f.errors[0]).toMatchObject({ code: "COMMAND_RELAY_EXITED" });
});
it("bounds Job cleanup even when the wall clock stops advancing", async () => {
  vi.useFakeTimers();
  vi.spyOn(Date, "now").mockReturnValue(0);
  const f = fixture();
  await Promise.resolve();
  const stopping = f.guard.close();
  const rejected = expect(stopping).rejects.toThrow(
    "Windows command Job cleanup timed out",
  );
  f.helper.emit("close", 1);
  await vi.advanceTimersByTimeAsync(5_000);
  await rejected;
  expect(f.errors[0]).toMatchObject({ code: "PROCESS_EXIT_UNCONFIRMED" });
  expect(f.job.close).toHaveBeenCalledOnce();
});
