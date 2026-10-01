import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promisify } from "node:util";
const mocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  readdir: vi.fn(),
  probe: vi.fn(),
}));
vi.mock("node:fs/promises", async (load) => ({
  ...(await load<typeof import("node:fs/promises")>()),
  readFile: mocks.readFile,
  readdir: mocks.readdir,
}));
vi.mock("node:child_process", async (load) => ({
  ...(await load<typeof import("node:child_process")>()),
  execFile: Object.assign(vi.fn(), { [promisify.custom]: mocks.probe }),
}));
import {
  inspectPosixGroupListing,
  inspectProcessGroup,
  executionProcessState,
} from "../../src/resources/process-group.js";
import { linuxProcessStat } from "../support/process.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeEach(() =>
  Object.defineProperty(process, "platform", { value: "linux" }),
);
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe("Linux process groups", () => {
  it.each(["ENOENT", "ESRCH"])(
    "ignores unrelated procfs entries that disappear (%s)",
    async (code) => {
      vi.spyOn(process, "kill").mockReturnValue(true);
      mocks.readdir.mockResolvedValue(["123456", "999999"]);
      mocks.readFile.mockImplementation(async (path) => {
        if (path === "/proc/123456/stat")
          return linuxProcessStat(123456, { state: "Z" });
        throw Object.assign(new Error("Process disappeared"), { code });
      });
      expect(await inspectProcessGroup(123456)).toBe("exited");
    },
  );

  it("does not infer group exit from malformed procfs records", async () => {
    vi.spyOn(process, "kill").mockReturnValue(true);
    mocks.readdir.mockResolvedValue(["123456"]);
    mocks.readFile.mockResolvedValue("123456 (truncated) S 1");
    expect(await inspectProcessGroup(123456, "100")).toBe("unknown");
    expect(await inspectProcessGroup(123456)).toBe("unknown");
  });

  it("retains the group when a descendant survives its missing leader", async () => {
    vi.spyOn(process, "kill").mockReturnValue(true);
    mocks.readdir.mockResolvedValue(["123457"]);
    mocks.readFile.mockImplementation(async (path) => {
      if (path === "/proc/123456/stat")
        throw Object.assign(new Error("gone"), { code: "ENOENT" });
      return linuxProcessStat(123457, { group: 123456, session: 123456 });
    });
    expect(await inspectProcessGroup(123456, "100")).toBe("alive");
  });

  it("rejects a reused PID even when the new process has the same group number", async () => {
    mocks.readFile.mockResolvedValue(
      linuxProcessStat(123456, { start: "101" }),
    );
    const kill = vi.spyOn(process, "kill");
    expect(await inspectProcessGroup(123456, "100")).toBe("exited");
    expect(kill).not.toHaveBeenCalled();
    expect(mocks.readdir).not.toHaveBeenCalled();
  });

  it("does not assume ownership of a non-detached group", async () => {
    mocks.readFile.mockResolvedValue(linuxProcessStat(123456, { session: 5 }));
    expect(await inspectProcessGroup(123456, "100")).toBe("unknown");
  });

  it("does not release resources when the process-group probe lacks permission", async () => {
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("denied"), { code: "EPERM" });
    });
    expect(await inspectProcessGroup(123456)).toBe("unknown");
  });
});

describe("macOS process groups", () => {
  it("recognizes live descendants after the group leader has disappeared", () => {
    expect(inspectPosixGroupListing("201 200 S\n202 200 Z\n", 200)).toBe(
      "alive",
    );
    expect(inspectPosixGroupListing("202 200 Z+\n203 300 S\n", 200)).toBe(
      "exited",
    );
  });

  it("does not treat malformed ps output as proof of exit", () => {
    expect(inspectPosixGroupListing("unexpected output\n", 200)).toBe(
      "unknown",
    );
    expect(inspectPosixGroupListing("", 200)).toBe("exited");
  });

  it("uses ps identity and group queries without consulting procfs", async () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    mocks.probe
      .mockResolvedValueOnce({ stdout: "start\n" })
      .mockResolvedValueOnce({ stdout: "201 200 S\n" });
    expect(await inspectProcessGroup(200, "darwin:start")).toBe("alive");
    expect(mocks.probe.mock.calls[1]?.[1]).toEqual([
      "-axo",
      "pid=,pgid=,stat=",
    ]);
    expect(mocks.readFile).not.toHaveBeenCalled();
  });

  it("does not scan a reused macOS PID's group", async () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    mocks.probe.mockResolvedValue({ stdout: "new-start\n" });
    expect(await inspectProcessGroup(200, "darwin:old-start")).toBe("exited");
    expect(mocks.probe).toHaveBeenCalledOnce();
  });
});

it("routes Windows recovery to single-process identity inspection", async () => {
  Object.defineProperty(process, "platform", { value: "win32" });
  vi.spyOn(process, "kill").mockReturnValue(true);
  mocks.probe.mockResolvedValue({ stdout: "100\n" });
  expect(await inspectProcessGroup(123456, "win32:100")).toBe("alive");
  expect(mocks.readdir).not.toHaveBeenCalled();
});

it.each([
  [null, null, "starting", true, "exited"],
  [null, null, "starting", false, "unknown"],
  [123, null, "running", true, "unknown"],
] as const)(
  "keeps incomplete execution registration uncertain (%s, %s, %s)",
  async (pid, process_start_identity, status, neverStarted, expected) => {
    const inspect = vi.fn();
    expect(
      await executionProcessState(
        { pid, process_start_identity, status } as Parameters<
          typeof executionProcessState
        >[0],
        neverStarted,
        inspect,
      ),
    ).toBe(expected);
    expect(inspect).not.toHaveBeenCalled();
  },
);
