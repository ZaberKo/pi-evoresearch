import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { Store } from "../../src/store/index.js";
import { researchFixture } from "../support/research.js";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("../../src/process/spawn.js", () => ({ spawnRuntimeProcess: spawn }));
import { startSupervisor } from "../../src/supervisor/detached.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  spawn.mockReset();
});

it.each(["ready", "exit", "disconnect"] as const)(
  "waits for delayed Supervisor startup until %s rather than killing a slow launch",
  async (outcome) => {
    const root = await mkdtemp(join(tmpdir(), "evo-slow-startup-"));
    const store = new Store(join(root, "state.sqlite"));
    const research = researchFixture(root);
    await mkdir(research.directory, { recursive: true });
    store.createResearch(research);
    const events = new EventEmitter();
    const child = Object.assign(events, {
      connected: true,
      exitCode: null as number | null,
      signalCode: null,
      kill: vi.fn(),
      unref: vi.fn(),
      disconnect() {
        this.connected = false;
        events.emit("disconnect");
      },
    });
    let started!: () => void;
    const starting = new Promise<void>((resolve) => {
      started = resolve;
    });
    spawn.mockReturnValue({ child, start: started });
    try {
      vi.useFakeTimers();
      let settled = false;
      const pending = startSupervisor(store.path, research.research_id)
        .then(
          () => undefined,
          (error: Error) => error,
        )
        .finally(() => {
          settled = true;
        });
      await starting;
      await vi.advanceTimersByTimeAsync(65_000);
      expect(settled).toBe(false);
      expect(child.kill).not.toHaveBeenCalled();
      if (outcome === "ready")
        child.emit("message", { type: "supervisor_ready" });
      else if (outcome === "exit") {
        child.exitCode = 1;
        child.emit("exit", 1, null);
      } else child.disconnect();
      const result = await pending;
      if (outcome === "ready") expect(result).toBeUndefined();
      else
        expect(result?.message).toContain(
          outcome === "exit"
            ? "exited during startup"
            : "disconnected before readiness",
        );
      expect(child.unref).toHaveBeenCalledOnce();
      expect(child.kill).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
