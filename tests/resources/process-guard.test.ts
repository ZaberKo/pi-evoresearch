import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { inspectProcess } from "../../src/process/state.js";
import { waitForProcessExit } from "../support/process.js";
import {
  ProcessGuard,
  type GuardedChild,
} from "../../src/resources/process-guard.js";

const supported = process.platform === "linux" || process.platform === "darwin";
const guards: ProcessGuard[] = [];
const fixtures: ChildProcess[] = [];
const groups: number[] = [];
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const guard = () => {
  const value = new ProcessGuard();
  guards.push(value);
  return value;
};
function capture(child: GuardedChild) {
  let stdout = "",
    stderr = "";
  const errors: Error[] = [];
  child.stdout.on("data", (data) => {
    stdout += data.toString();
  });
  child.stderr.on("data", (data) => {
    stderr += data.toString();
  });
  child.on("error", (error) => errors.push(error));
  const done = new Promise<{ code: number | null; signal: string | null }>(
    (resolve) =>
      child.once("close", (code, signal) => resolve({ code, signal })),
  );
  const started = new Promise<number>((resolve) =>
    child.once("spawn", () => resolve(child.pid!)),
  );
  return {
    done,
    started,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
    errors,
  };
}
afterEach(async () => {
  await Promise.all(
    fixtures.splice(0).map(async (fixture) => {
      if (fixture.exitCode !== null || fixture.signalCode !== null) return;
      const done = once(fixture, "close");
      fixture.kill("SIGKILL");
      await done;
    }),
  );
  await Promise.all(guards.splice(0).map((value) => value.close()));
  for (const pid of groups.splice(0)) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
  }
});

describe.skipIf(!supported)("POSIX process guard", () => {
  it("streams stdout/stderr and preserves nonzero exit codes", async () => {
    const result = capture(
      guard().spawn(
        "bash",
        ["-c", "printf first; printf error >&2; printf second; exit 7"],
        { env: { ...process.env, LC_ALL: "C" } },
      ),
    );
    expect(await result.done).toEqual({ code: 7, signal: null });
    expect(result.stdout).toBe("firstsecond");
    expect(result.stderr).toBe("error");
    expect(result.errors).toEqual([]);
  });

  it("exposes PID before releasing the durable stdin start gate", async () => {
    const child = guard().spawn(
      "bash",
      ["-c", 'read -r gate; test "$gate" = go && printf released'],
      {
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    const result = capture(child);
    expect(await result.started).toBeGreaterThan(0);
    await delay(50);
    expect(result.stdout).toBe("");
    child.stdin!.end("go\n");
    expect((await result.done).code).toBe(0);
    expect(result.stdout).toBe("released");
  });

  it("reports a spawn failure and remains usable", async () => {
    const owner = guard();
    const bad = capture(
      owner.spawn("/definitely-missing-evoresearch-command", []),
    );
    expect((await bad.done).code).not.toBe(0);
    expect(bad.errors[0]?.message).toContain("ENOENT");
    const good = capture(owner.spawn("bash", ["-c", "printf ok"]));
    expect((await good.done).code).toBe(0);
    expect(good.stdout).toBe("ok");
  });

  it("cancels one process group without cancelling another", async () => {
    const owner = guard();
    const first = owner.spawn("bash", ["-c", "sleep 60 & wait"]);
    const second = owner.spawn("bash", ["-c", "sleep 60 & wait"]);
    const a = capture(first),
      b = capture(second);
    const [pidA, pidB] = await Promise.all([a.started, b.started]);
    groups.push(pidA, pidB);
    first.kill();
    expect((await a.done).signal).toBe("SIGKILL");
    await waitForProcessExit(pidA);
    expect(await inspectProcess(pidB)).toBe("alive");
    second.kill();
    await b.done;
    await waitForProcessExit(pidB);
  });

  it("waits for redirected descendants after their shell exits", async () => {
    const result = capture(
      guard().spawn("bash", [
        "-c",
        "sleep 0.3 >/dev/null 2>&1 & printf '%s' $!",
      ]),
    );
    let closed = false;
    void result.done.then(() => {
      closed = true;
    });
    await result.started;
    while (!result.stdout) await delay(5);
    const pid = Number(result.stdout);
    expect(pid).toBeGreaterThan(0);
    await delay(40);
    expect(closed).toBe(false);
    await result.done;
    await waitForProcessExit(pid);
  });

  it("can kill a TERM-resistant descendant after the shell leader exits", async () => {
    const owner = guard();
    const child = owner.spawn("bash", [
      "-c",
      "(trap '' TERM; echo ready; while :; do sleep 60; done) >/dev/null 2>&1 & printf '%s' $!",
    ]);
    const result = capture(child);
    groups.push(await result.started);
    while (!result.stdout) await delay(5);
    const descendant = Number(result.stdout);
    await delay(40);
    child.kill("SIGTERM");
    await delay(40);
    expect(await inspectProcess(descendant)).toBe("alive");
    child.kill("SIGKILL");
    await result.done;
    await waitForProcessExit(descendant);
  });

  it("handles output larger than IPC and stream buffers without loss", async () => {
    const count = 1024 * 1024;
    const result = capture(
      guard().spawn(process.execPath, [
        "-e",
        "process.stdout.write('x'.repeat(" +
          count +
          ")); process.stderr.write('y'.repeat(" +
          count +
          "));",
      ]),
    );
    expect((await result.done).code).toBe(0);
    expect(result.stdout).toBe("x".repeat(count));
    expect(result.stderr).toBe("y".repeat(count));
  });

  it("closes a live invocation and rejects subsequent launches", async () => {
    const owner = guard();
    const result = capture(owner.spawn("bash", ["-c", "sleep 60 & wait"]));
    const pid = await result.started;
    groups.push(pid);
    await owner.close();
    expect((await result.done).signal).toBe("SIGKILL");
    await waitForProcessExit(pid);
    expect(() => owner.spawn("bash", ["-c", "true"])).toThrow("closing");
  });

  it("does not hang shutdown when output is backpressured", async () => {
    const owner = guard();
    const child = owner.spawn(process.execPath, [
      "-e",
      "setInterval(() => process.stdout.write('x'.repeat(65536)), 1)",
    ]);
    child.on("error", () => {});
    const started = new Promise<void>((resolve) =>
      child.once("spawn", resolve),
    );
    await started;
    groups.push(child.pid!);
    await delay(80);
    // Intentionally do not consume stdout: the helper must drain on shutdown.
    await owner.close();
    await waitForProcessExit(child.pid!);
  });

  it("preserves buffered command output while draining during shutdown", async () => {
    const owner = guard();
    const count = 128 * 1024;
    const child = owner.spawn(process.execPath, [
      "-e",
      "require('node:fs').writeSync(1, Buffer.alloc(" +
        count +
        ", 'x')); process.stderr.write('ready'); setInterval(() => {}, 1000);",
    ]);
    child.on("error", () => {});
    // Keep stdout backpressured until the child has written the whole payload.
    await new Promise<void>((resolve) => child.stderr.once("data", resolve));
    groups.push(child.pid!);
    await owner.close();
    let output = "";
    for await (const chunk of child.stdout) output += chunk.toString();
    expect(output).toBe("x".repeat(count));
    await waitForProcessExit(child.pid!);
  });

  it("closes safely if shutdown races a queued launch", async () => {
    const owner = guard();
    const result = capture(owner.spawn("bash", ["-c", "sleep 60"]));
    await owner.close();
    await result.done;
    expect(result.errors[0]?.message).toContain("closing");
  });

  it("kills multiple shells and descendants when their host is SIGKILLed", async () => {
    const moduleUrl = new URL(
      "../../src/resources/process-guard.ts",
      import.meta.url,
    ).href;
    const script = `
      import { ProcessGuard } from ${JSON.stringify(moduleUrl)};
      const guard = new ProcessGuard();
      for (let i = 0; i < 2; i++) {
        const child = guard.spawn("bash", ["-c", "sleep 60 & echo $!; wait"]);
        child.on("error", () => {});
        child.stdout.once("data", data => process.stdout.write(JSON.stringify({ helper: guard.pid, shell: child.pid, descendant: Number(data.toString().trim()) }) + "\\n"));
        child.stderr.resume();
      }
    `;
    const host = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      {
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    fixtures.push(host);
    const records: { helper: number; shell: number; descendant: number }[] = [];
    let buffer = "";
    let stderr = "";
    host.stderr!.on("data", (data) => {
      stderr += data.toString();
    });
    host.stdout!.on("data", (data) => {
      buffer += data.toString();
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const record = JSON.parse(buffer.slice(0, newline));
        records.push(record);
        groups.push(record.shell);
        buffer = buffer.slice(newline + 1);
      }
    });
    await expect
      .poll(
        () => {
          if (host.exitCode !== null)
            throw new Error("Host did not start: " + stderr);
          return records.length;
        },
        { timeout: 5000 },
      )
      .toBe(2);
    host.kill("SIGKILL");
    for (const record of records)
      await Promise.all([
        waitForProcessExit(record.shell),
        waitForProcessExit(record.descendant),
        waitForProcessExit(record.helper),
      ]);
  }, 15000);
});
