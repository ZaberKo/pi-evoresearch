import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as spawn from "../../src/process/spawn.js";
import { startSupervisor } from "../../src/supervisor/detached.js";
import { supervisorFixture } from "../support/supervisor.js";

afterEach(() => vi.restoreAllMocks());

it.each(["bootstrap", "spawn", "signal"])(
  "reports the Supervisor log and original %s startup failure",
  async (failure) => {
    const { store, s } = await supervisorFixture();
    const child = Object.assign(new EventEmitter(), {
      connected: false,
      unref: vi.fn(),
    });
    vi.spyOn(spawn, "spawnRuntimeProcess").mockReturnValue({
      child: child as unknown as ChildProcess,
      start: () => {
        if (failure === "bootstrap")
          child.emit("message", {
            type: "bootstrap_error",
            error: "Provider initialization failed",
          });
        else if (failure === "spawn") child.emit("error", new Error("EACCES"));
        else child.emit("exit", null, "SIGTERM");
      },
    });
    const expected =
      failure === "bootstrap"
        ? "Provider initialization failed"
        : failure === "spawn"
          ? "EACCES"
          : "signal SIGTERM";
    const error = await startSupervisor(store.path, s.research_id).catch(
      (error: Error) => error,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(expected);
    expect((error as Error).message).toContain(
      join(s.directory, "supervisor.log"),
    );
  },
);
