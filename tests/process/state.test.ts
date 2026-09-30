import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promisify } from "node:util";

const mocks = vi.hoisted(() => ({ probe: vi.fn(), readFile: vi.fn() }));
const { probe } = mocks;
vi.mock("node:child_process", async (load) => ({
  ...(await load<typeof import("node:child_process")>()),
  execFile: Object.assign(vi.fn(), { [promisify.custom]: mocks.probe }),
}));
vi.mock("node:fs/promises", async (load) => ({
  ...(await load<typeof import("node:fs/promises")>()),
  readFile: mocks.readFile,
}));
import { inspectProcess } from "../../src/process/state.js";
import { linuxProcessStat } from "../support/process.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "linux" });
});
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it.each(["Z", "Z+"])(
  "does not treat a macOS zombie (%s) as a live process",
  async (state) => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    probe.mockResolvedValue({ stdout: state + "\n" });
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    expect(await inspectProcess(12345, "darwin:old")).toBe("exited");
    expect(kill).not.toHaveBeenCalled();
  },
);

it("still verifies the identity of a live macOS process", async () => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  probe
    .mockResolvedValueOnce({ stdout: "S+\n" })
    .mockResolvedValueOnce({ stdout: "start\n" });
  expect(await inspectProcess(12345, "darwin:start")).toBe("alive");
});

it("does not infer macOS process death from failed ps probes", async () => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  probe.mockRejectedValue(new Error("ps failed"));
  vi.spyOn(process, "kill").mockReturnValue(true);
  expect(await inspectProcess(12345, "darwin:old")).toBe("unknown");
});

it.each([
  ["ESRCH", "exited"],
  ["EPERM", "unknown"],
] as const)(
  "handles a Windows PID probe failure (%s) without launching PowerShell",
  async (code, expected) => {
    Object.defineProperty(process, "platform", { value: "win32" });
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("PID probe failed"), { code });
    });
    expect(await inspectProcess(12345, "win32:100")).toBe(expected);
    expect(probe).not.toHaveBeenCalled();
  },
);

it.each([
  ["win32:100", "alive"],
  ["win32:99", "exited"],
  [null, "unknown"],
] as const)(
  "verifies a surviving Windows PID against its recorded identity (%s)",
  async (identity, expected) => {
    Object.defineProperty(process, "platform", { value: "win32" });
    vi.spyOn(process, "kill").mockReturnValue(true);
    probe.mockResolvedValue({ stdout: "100\r\n" });
    expect(await inspectProcess(12345, identity)).toBe(expected);
    expect(probe).toHaveBeenCalledOnce();
  },
);

it.each([true, false])(
  "rechecks Windows PID presence after an unavailable identity (still present: %s)",
  async (present) => {
    Object.defineProperty(process, "platform", { value: "win32" });
    const kill = vi.spyOn(process, "kill").mockReturnValueOnce(true);
    kill.mockImplementation(() => {
      if (present) return true;
      throw Object.assign(new Error("Process exited"), { code: "ESRCH" });
    });
    probe.mockRejectedValue(new Error("Metadata unavailable"));
    expect(await inspectProcess(12345, "win32:100")).toBe(
      present ? "unknown" : "exited",
    );
    expect(kill).toHaveBeenCalledTimes(2);
  },
);

describe("single-process inspection boundaries", () => {
  it.each([null, 0, -1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "does not query an absent or invalid PID (%s)",
    async (pid) => {
      const kill = vi.spyOn(process, "kill");
      expect(await inspectProcess(pid)).toBe(
        pid === null ? "exited" : "unknown",
      );
      expect(kill).not.toHaveBeenCalled();
      expect(mocks.readFile).not.toHaveBeenCalled();
      expect(probe).not.toHaveBeenCalled();
    },
  );

  it.each(["Z", "X"])(
    "treats Linux state %s as exited without a PID probe",
    async (state) => {
      mocks.readFile.mockResolvedValue(linuxProcessStat(12345, { state }));
      const kill = vi.spyOn(process, "kill");
      expect(await inspectProcess(12345, "100")).toBe("exited");
      expect(kill).not.toHaveBeenCalled();
    },
  );

  it.each(["ENOENT", "ESRCH"])(
    "trusts Linux disappearance (%s)",
    async (code) => {
      mocks.readFile.mockRejectedValue(
        Object.assign(new Error("gone"), { code }),
      );
      const kill = vi.spyOn(process, "kill");
      expect(await inspectProcess(12345, "100")).toBe("exited");
      expect(kill).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["100", "alive"],
    ["99", "exited"],
    [null, "unknown"],
  ] as const)(
    "requires a matching Linux creation identity (%s)",
    async (identity, expected) => {
      mocks.readFile.mockResolvedValue(linuxProcessStat(12345));
      vi.spyOn(process, "kill").mockReturnValue(true);
      expect(await inspectProcess(12345, identity)).toBe(expected);
    },
  );

  it("uses only PID existence when no identity was requested", async () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    vi.spyOn(process, "kill").mockReturnValue(true);
    expect(await inspectProcess(12345)).toBe("alive");
    expect(probe).not.toHaveBeenCalled();
  });

  it.each(["EACCES", "malformed"])(
    "does not infer ownership from unreadable Linux metadata (%s)",
    async (failure) => {
      if (failure === "malformed")
        mocks.readFile.mockResolvedValue("12345 (truncated) S 1");
      else
        mocks.readFile.mockRejectedValue(
          Object.assign(new Error("denied"), { code: failure }),
        );
      vi.spyOn(process, "kill").mockReturnValue(true);
      expect(await inspectProcess(12345, "100")).toBe("unknown");
    },
  );

  it("does not mistake Linux permission failure for proof of exit", async () => {
    mocks.readFile.mockRejectedValue(
      Object.assign(new Error("denied"), { code: "EACCES" }),
    );
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("denied"), { code: "EPERM" });
    });
    expect(await inspectProcess(12345)).toBe("unknown");
  });

  it("checks macOS creation identity even when its initial status query fails", async () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    probe
      .mockRejectedValueOnce(new Error("status unavailable"))
      .mockResolvedValueOnce({ stdout: "start\n" });
    expect(await inspectProcess(12345, "darwin:start")).toBe("alive");
    expect(mocks.readFile).not.toHaveBeenCalled();
  });
});
