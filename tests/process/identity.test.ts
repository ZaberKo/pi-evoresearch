import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promisify } from "node:util";
const mocks = vi.hoisted(() => ({ readFile: vi.fn(), probe: vi.fn() }));
vi.mock("node:fs/promises", async (load) => ({
  ...(await load<typeof import("node:fs/promises")>()),
  readFile: mocks.readFile,
}));
vi.mock("node:child_process", async (load) => ({
  ...(await load<typeof import("node:child_process")>()),
  execFile: Object.assign(vi.fn(), { [promisify.custom]: mocks.probe }),
}));
import {
  parseLinuxProcessStat,
  processIdentity,
} from "../../src/process/identity.js";
import { linuxProcessStat } from "../support/process.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeEach(() =>
  Object.defineProperty(process, "platform", { value: "linux" }),
);
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.resetAllMocks();
});

describe("creation identity", () => {
  it("reads procfs fields after the complete parenthesized name and preserves large start times", () => {
    expect(
      parseLinuxProcessStat(
        linuxProcessStat(201, {
          name: "name ) with\n spaces",
          group: 200,
          session: 200,
          start: "9007199254740993",
        }),
        201,
      ),
    ).toEqual({
      state: "S",
      processGroup: 200,
      sessionId: 200,
      start: "9007199254740993",
    });
  });

  it.each([
    ["different PID", linuxProcessStat(202)],
    ["truncated fields", "201 (name) S 1"],
    ["nonnumeric start", linuxProcessStat(201, { start: "not-a-time" })],
    [
      "unsafe group",
      linuxProcessStat(201, { group: Number.MAX_SAFE_INTEGER + 1 }),
    ],
    ["invalid state", linuxProcessStat(201, { state: "broken" })],
  ])("rejects malformed Linux identity data: %s", (_name, text) => {
    expect(parseLinuxProcessStat(text, 201)).toBeNull();
  });

  it("loads a Linux start time without converting it to a lossy number", async () => {
    mocks.readFile.mockResolvedValue(
      linuxProcessStat(201, { start: "9007199254740993" }),
    );
    expect(await processIdentity(201)).toBe("9007199254740993");
    expect(mocks.readFile).toHaveBeenCalledWith("/proc/201/stat", "utf8");
  });

  it("uses a locale-stable macOS start time without procfs", async () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    mocks.probe.mockResolvedValue({ stdout: "  Thu Oct 1 12:34:56 2026\n" });
    expect(await processIdentity(201)).toBe("darwin:Thu Oct 1 12:34:56 2026");
    expect(mocks.probe).toHaveBeenCalledWith(
      "/bin/ps",
      ["-p", "201", "-o", "lstart="],
      expect.objectContaining({
        env: expect.objectContaining({ LC_ALL: "C" }),
        timeout: 2000,
      }),
    );
    expect(mocks.readFile).not.toHaveBeenCalled();
  });

  it("uses a trusted Windows PowerShell path and preserves native creation ticks", async () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    mocks.probe.mockResolvedValue({ stdout: "638900000000000000\r\n" });
    expect(await processIdentity(201)).toBe("win32:638900000000000000");
    expect(mocks.probe.mock.calls[0]?.[0]).toMatch(
      /System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/,
    );
    expect(mocks.probe.mock.calls[0]?.[2]).toMatchObject({
      timeout: 5000,
      windowsHide: true,
    });
  });

  it.each(["", "invalid ticks"])(
    "does not fabricate a Windows identity from %j",
    async (stdout) => {
      Object.defineProperty(process, "platform", { value: "win32" });
      mocks.probe.mockResolvedValue({ stdout });
      expect(await processIdentity(201)).toBeNull();
    },
  );

  it.each([0, -1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid PID %s without OS access",
    async (pid) => {
      expect(await processIdentity(pid)).toBeNull();
      expect(mocks.readFile).not.toHaveBeenCalled();
      expect(mocks.probe).not.toHaveBeenCalled();
    },
  );
});
