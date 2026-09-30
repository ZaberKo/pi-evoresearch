import { expect, it, vi } from "vitest";
import { ProcessGuard } from "../../src/resources/process-guard.js";
import { terminateProcessTree } from "../../src/resources/process-group.js";

// These need real Windows: mocked Win32 calls cannot prove kernel cleanup.
it.skipIf(process.platform !== "win32").each(["command", "close", "force"])(
  "retains redirected descendants until Windows cleanup completes (%s)",
  async (ending) => {
    const warning = vi.spyOn(process, "emitWarning");
    const guard = new ProcessGuard();
    let descendant = 0;
    const errors: Error[] = [];
    try {
      const command = guard.spawn(process.execPath, [
        "-e",
        `
        const { spawn } = require('node:child_process');
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true, detached: true });
        child.on('spawn', () => { console.log(child.pid); child.unref(); });
      `,
      ]);
      command.on("error", (error) => errors.push(error));
      let output = "";
      let closed = false;
      command.stdout.on("data", (data) => {
        output += data.toString();
      });
      const done = new Promise<void>((resolve) =>
        command.once("close", () => {
          closed = true;
          resolve();
        }),
      );
      await vi.waitFor(() => expect(Number(output.trim())).toBeGreaterThan(0), {
        timeout: 10000,
      });
      descendant = Number(output.trim());
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(closed).toBe(false);
      expect(warning).not.toHaveBeenCalledWith(
        expect.stringContaining("Windows Job Object unavailable"),
        expect.anything(),
      );
      const sibling = guard.spawn(process.execPath, [
        "-e",
        "setInterval(()=>{},1000)",
      ]);
      sibling.on("error", (error) => errors.push(error));
      await vi.waitFor(() => expect(sibling.pid).toBeGreaterThan(0));
      if (ending === "command") command.kill();
      else {
        if (ending === "force") process.kill(guard.pid!, "SIGKILL");
        await guard.close();
      }
      await done;
      await vi.waitFor(
        () => expect(() => process.kill(descendant, 0)).toThrow(),
        { timeout: 5000 },
      );
      if (ending === "command") {
        expect(() => process.kill(sibling.pid!, 0)).not.toThrow();
        expect(errors).toEqual([]);
      }
    } finally {
      await guard.close();
      if (descendant) await terminateProcessTree(descendant).catch(() => {});
      warning.mockRestore();
    }
  },
  20000,
);

it.skipIf(process.platform !== "win32")(
  "waits for natural Windows descendant exit without killing it",
  async () => {
    const guard = new ProcessGuard();
    try {
      const child = guard.spawn(process.execPath, [
        "-e",
        `
      const {spawn} = require('node:child_process');
      const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},500)'], {stdio:'ignore', detached:true});
      child.on('spawn', () => { console.log(child.pid); child.unref(); });
    `,
      ]);
      const errors: Error[] = [];
      child.on("error", (error) => errors.push(error));
      let output = "";
      child.stdout.on("data", (data) => {
        output += data;
      });
      await new Promise<void>((resolve) =>
        child.once("close", () => resolve()),
      );
      expect(errors).toEqual([]);
      expect(() => process.kill(Number(output.trim()), 0)).toThrow();
    } finally {
      await guard.close();
    }
  },
  15000,
);
