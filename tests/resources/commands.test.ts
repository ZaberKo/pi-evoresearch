import { afterEach, expect, it } from "vitest";
import { ProcessGuard } from "../../src/resources/process-guard.js";
import {
  executeCommand,
  withCommandGuard,
} from "../../src/resources/commands.js";

const guards: ProcessGuard[] = [];
afterEach(async () => {
  await Promise.all(guards.splice(0).map((guard) => guard.close()));
});
function guarded<T>(work: () => T): T {
  const guard = new ProcessGuard();
  guards.push(guard);
  return withCommandGuard(guard, work);
}

it.each([false, true])(
  "preserves UTF-8 output, cwd, environment and exit-code errors (guarded: %s)",
  async (managed) => {
    const work = async () => {
      const result = await executeCommand(
        process.execPath,
        [
          "-e",
          "process.stdout.write(process.cwd() + ':' + process.env.EVO_COMMAND_TEST + ':研究'); process.stderr.write('diagnostic');",
        ],
        {
          cwd: process.cwd(),
          env: { ...process.env, EVO_COMMAND_TEST: "yes" },
        },
      );
      expect(result).toEqual({
        stdout: process.cwd() + ":yes:研究",
        stderr: "diagnostic",
      });
      await expect(
        executeCommand(process.execPath, [
          "-e",
          "process.stdout.write('partial'); process.stderr.write('original error'); process.exit(37);",
        ]),
      ).rejects.toMatchObject({
        code: 37,
        stdout: "partial",
        stderr: "original error",
      });
    };
    await (managed ? guarded(work) : work());
  },
);

it("limits collected command output and terminates the overproducing process", async () => {
  await expect(
    guarded(() =>
      executeCommand(
        process.execPath,
        [
          "-e",
          "process.stdout.write('x'.repeat(1024)); setInterval(() => {}, 1000)",
        ],
        { maxBuffer: 16 },
      ),
    ),
  ).rejects.toMatchObject({
    code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
    stdout: "x".repeat(16),
  });
});

it("separates concurrent owners and reports missing executables without hanging", async () => {
  const first = new ProcessGuard();
  const second = new ProcessGuard();
  guards.push(first, second);
  const waiting = withCommandGuard(first, () =>
    executeCommand(process.execPath, ["-e", "setInterval(() => {}, 1000)"]),
  );
  const settled = waiting.catch((error: Error) => error);
  const other = withCommandGuard(second, () =>
    executeCommand(process.execPath, [
      "-e",
      "setTimeout(() => console.log('other owner'), 100)",
    ]),
  );
  await first.close();
  expect(await settled).toBeInstanceOf(Error);
  await expect(
    withCommandGuard(first, () =>
      executeCommand(process.execPath, ["-e", "process.exit(0)"]),
    ),
  ).rejects.toThrow("closing");
  await expect(other).resolves.toMatchObject({ stdout: "other owner\n" });
  await expect(
    withCommandGuard(second, () =>
      executeCommand("evoresearch-missing-command-7c8f", []),
    ),
  ).rejects.toMatchObject({ code: "ENOENT" });
});
