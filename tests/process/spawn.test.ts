import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
const fork = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (load) => ({
  ...(await load<typeof import("node:child_process")>()),
  fork,
}));
import { spawnRuntimeProcess } from "../../src/process/spawn.js";
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const windows = () =>
  Object.defineProperty(process, "platform", { value: "win32" });
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.restoreAllMocks();
  fork.mockReset();
});
it.each(["role", "supervisor"] as const)(
  "hides the Windows console for background %s processes",
  (entry) => {
    windows();
    fork.mockReturnValue(new EventEmitter());
    spawnRuntimeProcess(entry, { detached: entry === "supervisor" });
    expect(fork.mock.calls[0]?.[2]).toMatchObject({
      detached: entry === "supervisor",
      windowsHide: true,
    });
  },
);
