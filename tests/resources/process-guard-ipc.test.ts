import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
const fork = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (load) => ({
  ...(await load<typeof import("node:child_process")>()),
  fork,
}));
import { ProcessGuard } from "../../src/resources/process-guard.js";
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const windows = () =>
  Object.defineProperty(process, "platform", { value: "win32" });
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.restoreAllMocks();
  fork.mockReset();
});
it("does not reject Windows guard startup and retains its private IPC child API", async () => {
  windows();
  const helper = Object.assign(new EventEmitter(), {
    pid: 22222,
    connected: true,
    send: vi.fn((_message, callback) => callback?.(null)),
  });
  fork.mockReturnValue(helper);
  const guard = new ProcessGuard();
  const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  helper.emit("message", {
    type: "warning",
    message:
      "Windows Job Object unavailable; using best-effort taskkill cleanup",
  });
  expect(warning).toHaveBeenCalledWith(expect.stringContaining("best-effort"), {
    code: "EVORESEARCH_PROCESS_GUARD",
  });
  const command = guard.spawn("bash.exe", ["-c", "echo hi"]);
  const errors: Error[] = [];
  command.on("error", (error) => errors.push(error));
  await Promise.resolve();
  helper.emit("message", { type: "spawn", id: command.id, pid: 12345 });
  expect(command.pid).toBe(12345);
  command.kill("SIGTERM");
  expect(helper.send).toHaveBeenCalledWith(
    { type: "kill", id: command.id, signal: "SIGTERM" },
    expect.any(Function),
  );
  helper.emit("message", {
    type: "close",
    id: command.id,
    code: 0,
    signal: null,
  });
  const closing = guard.close();
  helper.emit("close", 0);
  await closing;
  expect(errors).toEqual([]);
  expect(fork.mock.calls[0]?.[2]).toMatchObject({
    detached: true,
    windowsHide: true,
  });
});
