import { afterEach, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
const mocks = vi.hoisted(() => ({ spawn: vi.fn(), shell: vi.fn() }));
vi.mock("node:child_process", async (load) => ({
  ...(await load<typeof import("node:child_process")>()),
  spawn: mocks.spawn,
}));
vi.mock("@earendil-works/pi-coding-agent", async (load) => ({
  ...(await load<typeof import("@earendil-works/pi-coding-agent")>()),
  getShellConfig: mocks.shell,
}));
import { SHELL_COMMAND_ENV_VAR } from "@earendil-works/pi-coding-agent";
import { executeShell } from "../../src/runner/shell-process.js";
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const windows = () =>
  Object.defineProperty(process, "platform", { value: "win32" });
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.restoreAllMocks();
  vi.resetAllMocks();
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
it("passes a long Git Bash script through the environment and waits for registration", async () => {
  windows();
  const shellArgs = ["-c", "Pi environment launcher"];
  mocks.shell.mockReturnValue({
    shell: "C:\\Program Files\\Git\\bin\\bash.exe",
    args: shellArgs,
    commandTransport: "env",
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
  const startGate = 'read go && test "$go" = go && eval "$1"';
  const longLine = "# " + "x".repeat(12_000);
  const script = "printf 'done'\n" + longLine;
  const env = { PATH: "C:\\Tools" };
  const running = executeShell({
    args: ["--noprofile", "--norc", "-c", startGate, "evoresearch", script],
    cwd: "C:\\repo",
    env,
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
  expect(mocks.spawn.mock.calls[0]?.[1]).toEqual([
    "--noprofile",
    "--norc",
    ...shellArgs,
    "evoresearch",
  ]);
  expect(mocks.spawn.mock.calls[0]?.[2]).toMatchObject({
    detached: false,
    windowsHide: true,
    env: {
      ...env,
      [SHELL_COMMAND_ENV_VAR]:
        "set -- 'printf '\\''done'\\''\n" + longLine + "'\n" + startGate,
    },
  });
  expect(env).toEqual({ PATH: "C:\\Tools" });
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
