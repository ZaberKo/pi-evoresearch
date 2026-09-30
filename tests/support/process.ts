import { expect } from "vitest";
import { inspectProcess } from "../../src/process/state.js";

/** Generate the kernel fields consumed by our procfs adapters. */
export function linuxProcessStat(
  pid: number,
  options: {
    state?: string;
    group?: number;
    session?: number;
    start?: string;
    name?: string;
  } = {},
): string {
  return (
    `${pid} (${options.name ?? "command"}) ` +
    [
      options.state ?? "S",
      "1",
      String(options.group ?? pid),
      String(options.session ?? pid),
      ...Array(15).fill("0"),
      options.start ?? "100",
    ].join(" ")
  );
}

/** Unknown cleanup must fail rather than silently count as an exited process. */
export async function waitForProcessExit(pid: number): Promise<void> {
  await expect
    .poll(() => inspectProcess(pid), { timeout: 5000 })
    .toBe("exited");
}
