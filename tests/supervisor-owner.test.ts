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
