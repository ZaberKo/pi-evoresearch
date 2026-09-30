import { afterEach, expect, it, vi } from "vitest";
import { promisify } from "node:util";

const probe = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (load) => ({
  ...(await load<typeof import("node:child_process")>()),
  execFile: Object.assign(vi.fn(), { [promisify.custom]: probe }),
}));
import { researchOwnerState } from "../src/supervisor/lifecycle.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.restoreAllMocks();
  probe.mockReset();
});

it.each(["Z", "Z+"])(
  "does not treat a macOS zombie (%s) as a live owner",
  async (state) => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    probe.mockResolvedValue({ stdout: state + "\n" });
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    expect(
      await researchOwnerState({
        process_id: 12345,
        process_start_identity: "darwin:old",
      }),
    ).toBe("stopped");
    expect(kill).not.toHaveBeenCalled();
  },
);

it("still verifies the identity of a live macOS owner", async () => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  probe
    .mockResolvedValueOnce({ stdout: "S+\n" })
    .mockResolvedValueOnce({ stdout: "start\n" });
  expect(
    await researchOwnerState({
      process_id: 12345,
      process_start_identity: "darwin:start",
    }),
  ).toBe("alive");
});

it("does not infer macOS owner death from failed ps probes", async () => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  probe.mockRejectedValue(new Error("ps failed"));
  vi.spyOn(process, "kill").mockReturnValue(true);
  expect(
    await researchOwnerState({
      process_id: 12345,
      process_start_identity: "darwin:old",
    }),
  ).toBe("unknown");
});

it.each([
  ["ESRCH", "stopped"],
  ["EPERM", "unknown"],
] as const)(
  "handles a Windows PID probe failure (%s) without launching PowerShell",
  async (code, expected) => {
    Object.defineProperty(process, "platform", { value: "win32" });
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("PID probe failed"), { code });
    });
    expect(
      await researchOwnerState({
        process_id: 12345,
        process_start_identity: "win32:100",
      }),
    ).toBe(expected);
    expect(probe).not.toHaveBeenCalled();
  },
);

it.each([
  ["win32:100", "alive"],
  ["win32:99", "stopped"],
  [null, "unknown"],
] as const)(
  "verifies a surviving Windows PID against its recorded identity (%s)",
  async (identity, expected) => {
    Object.defineProperty(process, "platform", { value: "win32" });
    vi.spyOn(process, "kill").mockReturnValue(true);
    probe.mockResolvedValue({ stdout: "100\r\n" });
    expect(
      await researchOwnerState({
        process_id: 12345,
        process_start_identity: identity,
      }),
    ).toBe(expected);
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
    expect(
      await researchOwnerState({
        process_id: 12345,
        process_start_identity: "win32:100",
      }),
    ).toBe(present ? "unknown" : "stopped");
    expect(kill).toHaveBeenCalledTimes(2);
  },
);
