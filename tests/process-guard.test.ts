import { afterEach, describe, expect, it } from "vitest";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import {
  ProcessGuard,
  type GuardedChild,
} from "../src/resources/process-guard.js";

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
async function alive(pid: number) {
  try {
    if (process.platform === "linux") {
      const text = await readFile("/proc/" + pid + "/stat", "utf8");
      return !["Z", "X"].includes(
        text.slice(text.lastIndexOf(")") + 2).split(" ")[0]!,
      );
    }
    return !execFileSync("ps", ["-o", "stat=", "-p", String(pid)], {
      encoding: "utf8",
    })
      .trim()
      .startsWith("Z");
  } catch {
    return false;
  }
}
async function waitGone(pid: number) {
  const deadline = Date.now() + 5000;
  while (await alive(pid)) {
    if (Date.now() > deadline)
      throw new Error("Process survived cleanup: " + pid);
    await delay(20);
  }
}
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) fixture.kill("SIGKILL");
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
    await waitGone(pidA);
    expect(await alive(pidB)).toBe(true);
    second.kill();
    await b.done;
    await waitGone(pidB);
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
    await waitGone(pid);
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
    expect(await alive(descendant)).toBe(true);
    child.kill("SIGKILL");
    await result.done;
    await waitGone(descendant);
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
    await waitGone(pid);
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
    await waitGone(child.pid!);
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
    await waitGone(child.pid!);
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
      "../src/resources/process-guard.ts",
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
    const deadline = Date.now() + 5000;
    while (records.length < 2) {
      if (Date.now() > deadline || host.exitCode !== null)
        throw new Error("Host did not start: " + stderr);
      await delay(20);
    }
    host.kill("SIGKILL");
    for (const record of records)
      await Promise.all([
        waitGone(record.shell),
        waitGone(record.descendant),
        waitGone(record.helper),
      ]);
  }, 15000);
});
