import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { ProcessGuard } from "../src/resources/process-guard.js";
import { terminateProcessTree } from "../src/resources/process-group.js";

// This must run on real Windows: a mocked Win32 API cannot prove kernel cleanup.
it.skipIf(process.platform !== "win32").each(["close", "force"])(
  "kills descendants whose immediate parent exited when the guard ends (%s)",
  async (ending) => {
    const warning = vi.spyOn(process, "emitWarning");
    const guard = new ProcessGuard();
    let descendant = 0;
    try {
      const script = `
        const { spawn } = require('node:child_process');
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          stdio: 'ignore', windowsHide: true
        });
        child.on('spawn', () => { console.log(child.pid); child.unref(); });
      `;
      const command = guard.spawn(process.execPath, ["-e", script]);
      let output = "";
      command.stdout.on("data", (data) => {
        output += data.toString();
      });
      await once(command, "close");
      descendant = Number(output.trim());
      expect(descendant).toBeGreaterThan(0);
      expect(warning).not.toHaveBeenCalledWith(
        expect.stringContaining("Windows Job Object unavailable"),
        expect.anything(),
      );
      expect(() => process.kill(descendant, 0)).not.toThrow();
      if (ending === "force") process.kill(guard.pid!, "SIGKILL");
      await guard.close();
      await vi.waitFor(
        () => {
          expect(() => process.kill(descendant, 0)).toThrow();
        },
        { timeout: 5000, interval: 50 },
      );
    } finally {
      if (descendant) terminateProcessTree(descendant);
      await guard.close();
      warning.mockRestore();
    }
  },
);
