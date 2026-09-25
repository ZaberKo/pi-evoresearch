import { afterEach, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  fork: vi.fn(),
  exec: vi.fn(),
  shell: vi.fn(),
}));
vi.mock("node:child_process", async (load) => {
  const actual = await load<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const execFile = Object.assign(vi.fn(), { [promisify.custom]: mocks.exec });
  return { ...actual, spawn: mocks.spawn, fork: mocks.fork, execFile };
});
vi.mock("@earendil-works/pi-coding-agent", async (load) => ({
  ...(await load<typeof import("@earendil-works/pi-coding-agent")>()),
  getShellConfig: mocks.shell,
}));
import { ProcessGuard } from "../src/resources/process-guard.js";
import {
  inspectProcessGroup,
  terminateProcessTree,
} from "../src/resources/process-group.js";
import { processIdentity } from "../src/util.js";
import { executeShell } from "../src/runner/shell-process.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const windows = () =>
  Object.defineProperty(process, "platform", { value: "win32" });
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.restoreAllMocks();
  vi.clearAllMocks();
});
function child() {
  const processChild = Object.assign(new EventEmitter(), {
    pid: 12345,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new PassThrough(),
  });
  // A real ChildProcess close cannot leave its pipe writers open. Preserve
  // buffered readable data, but end both mock pipes so consumers can drain them.
  processChild.once("close", () => {
    processChild.stdout.end();
    processChild.stderr.end();
  });
  return processChild;
}
it("uses native Pi Git Bash selection and awaits registration before releasing Windows input", async () => {
  windows();
  mocks.shell.mockReturnValue({
    shell: "C:\\Program Files\\Git\\bin\\bash.exe",
    args: ["-c"],
  });
  const processChild = child();
  let input = "";
  processChild.stdin.on("data", (data) => {
    input += data;
  });
  mocks.spawn.mockReturnValue(processChild);
  let release!: () => void;
  const registration = new Promise<void>((resolve) => {
    release = resolve;
  });
  const seen: string[] = [];
  const running = executeShell({
    args: ["-c", "read go; printf done"],
    cwd: "C:\\repo",
    env: {},
    shellPath: "custom-bash",
    releaseInput: "go\n",
    beforeStart: () => registration,
    onData: (chunk) => seen.push(chunk.toString()),
    waitForGroup: true,
  });
  processChild.emit("spawn");
  expect(input).toBe("");
  release();
  await Promise.resolve();
  await Promise.resolve();
  expect(input).toBe("go\n");
  processChild.stdout.write("partial");
  processChild.stderr.write("warning");
  processChild.emit("close", 0);
  await expect(running).resolves.toMatchObject({ exitCode: 0 });
  expect(mocks.shell).toHaveBeenCalledWith("custom-bash");
  expect(mocks.spawn.mock.calls[0]?.[0]).toBe(
    "C:\\Program Files\\Git\\bin\\bash.exe",
  );
  expect(mocks.spawn.mock.calls[0]?.[2]).toMatchObject({
    detached: false,
    windowsHide: true,
  });
  expect(seen).toEqual(["partial", "warning"]);
});
it("transports legacy WSL bash scripts over stdin, including quoted positional arguments", async () => {
  windows();
  mocks.shell.mockReturnValue({
    shell: "C:\\Windows\\System32\\bash.exe",
    args: ["-s"],
    commandTransport: "stdin",
  });
  const processChild = child();
  let input = "";
  processChild.stdin.on("data", (data) => {
    input += data;
  });
  mocks.spawn.mockReturnValue(processChild);
  const running = executeShell({
    args: ["-c", 'printf "%s" "$1"', "evoresearch", "quote'and space"],
    cwd: "C:\\repo",
    env: {},
    onData() {},
  });
  processChild.emit("spawn");
  await Promise.resolve();
  await Promise.resolve();
  expect(input).toBe("set -- 'quote'\\''and space'\nprintf \"%s\" \"$1\"\n");
  processChild.emit("close", 0);
  await expect(running).resolves.toMatchObject({ exitCode: 0 });
  expect(mocks.spawn.mock.calls[0]?.[1]).toEqual(["-s"]);
});
it.each(["abort", "timeout"])(
  "cancels Windows shells with trusted taskkill for %s",
  async (kind) => {
    windows();
    mocks.shell.mockReturnValue({ shell: "bash.exe", args: ["-c"] });
    const processChild = child();
    mocks.spawn.mockImplementation((command: string) => {
      if (command.endsWith("taskkill.exe")) {
        const killer = new EventEmitter();
        queueMicrotask(() => {
          killer.emit("close", 0);
          processChild.emit("close", null);
        });
        return killer;
      }
      return processChild;
    });
    const controller = new AbortController();
    const running = executeShell({
      args: ["-c", "sleep 30"],
      cwd: "C:\\repo",
      env: {},
      onData() {},
      signal: controller.signal,
      timeout: () => (kind === "timeout" ? 0.01 : undefined),
      killGraceMs: 100,
    });
    processChild.emit("spawn");
    await Promise.resolve();
    if (kind === "abort") controller.abort();
    await expect(running).resolves.toMatchObject({
      exitCode: null,
      timedOut: kind === "timeout",
    });
    const call = mocks.spawn.mock.calls.find((args) =>
      args[0].endsWith("taskkill.exe"),
    );
    expect(call?.[1]).toEqual(["/F", "/T", "/PID", "12345"]);
    expect(call?.[2]).toMatchObject({ windowsHide: true });
  },
);
it("uses Windows creation times to distinguish PID reuse without POSIX process group probes", async () => {
  windows();
  mocks.exec.mockResolvedValue({ stdout: "638900000000000000\r\n" });
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  await expect(processIdentity(12345)).resolves.toBe(
    "win32:638900000000000000",
  );
  await expect(inspectProcessGroup(12345, "win32:older")).resolves.toBe(
    "exited",
  );
  await expect(
    inspectProcessGroup(12345, "win32:638900000000000000"),
  ).resolves.toBe("alive");
  expect(kill.mock.calls).toEqual([
    [12345, 0],
    [12345, 0],
  ]);
  expect(mocks.exec.mock.calls[0]?.[0]).toMatch(
    /System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/,
  );
  mocks.exec.mockRejectedValue(new Error("Process metadata unavailable"));
  await expect(inspectProcessGroup(12345, "win32:old")).resolves.toBe(
    "unknown",
  );
  kill.mockImplementation(() => {
    throw Object.assign(new Error("gone"), { code: "ESRCH" });
  });
  await expect(inspectProcessGroup(12345)).resolves.toBe("exited");
});
it("does not reject Windows guard startup and retains its private IPC child API", async () => {
  windows();
  const helper = Object.assign(new EventEmitter(), {
    pid: 22222,
    connected: true,
    send: vi.fn((_message, callback) => callback?.(null)),
  });
  mocks.fork.mockReturnValue(helper);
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
  expect(mocks.fork.mock.calls[0]?.[2]).toMatchObject({ detached: false });
});
it("reports uncertain tree cleanup when taskkill cannot start, even after attempting the leader", async () => {
  windows();
  const killer = new EventEmitter();
  mocks.spawn.mockReturnValue(killer);
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  const terminating = terminateProcessTree(12345, "SIGTERM");
  killer.emit("error", new Error("taskkill missing"));
  await expect(terminating).rejects.toThrow(
    "descendant cleanup is unconfirmed",
  );
  expect(kill).toHaveBeenCalledWith(12345, "SIGTERM");
});

it("reports taskkill nonzero exit and stderr while the target is still alive", async () => {
  windows();
  const killer = Object.assign(new EventEmitter(), {
    stderr: new PassThrough(),
  });
  mocks.spawn.mockReturnValue(killer);
  vi.spyOn(process, "kill").mockReturnValue(true);
  const stopping = terminateProcessTree(12345);
  killer.stderr.write("Access denied");
  killer.emit("close", 5);
  await expect(stopping).rejects.toThrow(
    "taskkill failed (exit 5): Access denied",
  );
});

it("accepts a taskkill race when the process has already exited", async () => {
  windows();
  const killer = new EventEmitter();
  mocks.spawn.mockReturnValue(killer);
  vi.spyOn(process, "kill").mockImplementation(() => {
    throw Object.assign(new Error("gone"), { code: "ESRCH" });
  });
  const stopping = terminateProcessTree(12345);
  killer.emit("close", 128);
  await expect(stopping).resolves.toBeUndefined();
});

it.each([true, false])(
  "only confirms command-owner shutdown when Job protection was enabled (%s)",
  async (enabled) => {
    windows();
    const helper = Object.assign(new EventEmitter(), {
      pid: 22222,
      connected: true,
      send: vi.fn((_message, callback) => callback?.(null)),
    });
    mocks.fork.mockReturnValue(helper);
    const guard = new ProcessGuard({ commandOwner: true });
    helper.emit("message", { type: "protection", enabled });
    const command = guard.spawn("bash.exe", ["-c", "echo hi"]);
    const errors: Error[] = [];
    command.on("error", (error) => errors.push(error));
    await Promise.resolve();
    const stopping = guard.close();
    helper.emit("close", 0);
    await stopping;
    expect(command.closed).toBe(true);
    expect(errors).toHaveLength(enabled ? 0 : 1);
    if (!enabled)
      expect(errors[0]).toMatchObject({ code: "PROCESS_EXIT_UNCONFIRMED" });
    expect(mocks.fork.mock.calls[0]?.[1]).toEqual(["--command-owner"]);
  },
);

it("bounds a hung taskkill and reports the timeout", async () => {
  windows();
  vi.useFakeTimers();
  const killer = Object.assign(new EventEmitter(), { kill: vi.fn() });
  mocks.spawn.mockReturnValue(killer);
  try {
    const stopping = terminateProcessTree(12345);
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

it("surfaces termination failure while the shell remains alive, without claiming completion", async () => {
  windows();
  mocks.shell.mockReturnValue({ shell: "bash.exe", args: ["-c"] });
  const processChild = child();
  const killer = Object.assign(new EventEmitter(), {
    stderr: new PassThrough(),
  });
  mocks.spawn.mockImplementation((command: string) =>
    command.endsWith("taskkill.exe") ? killer : processChild,
  );
  vi.spyOn(process, "kill").mockReturnValue(true);
  const controller = new AbortController();
  const failed = vi.fn();
  const running = executeShell({
    args: ["-c", "sleep 30"],
    cwd: "C:\\repo",
    env: {},
    signal: controller.signal,
    onData() {},
    onTerminationError: failed,
  });
  const rejection = expect(running).rejects.toThrow("Access denied");
  processChild.emit("spawn");
  await Promise.resolve();
  controller.abort();
  killer.stderr.write("Access denied");
  killer.emit("close", 5);
  await vi.waitFor(() =>
    expect(failed).toHaveBeenCalledWith(
      expect.objectContaining({ code: "PROCESS_TERMINATION_FAILED" }),
    ),
  );
  processChild.emit("close", null);
  await rejection;
});
