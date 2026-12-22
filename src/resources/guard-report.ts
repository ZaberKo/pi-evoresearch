import { basename, dirname, join, resolve } from "node:path";
import { unlinkSync } from "node:fs";
import { readdir } from "node:fs/promises";

import {
  readGuardReport,
  type GuardReportTarget,
} from "@zaberchann/pi-background-bash/process";
export {
  readGuardReport,
  writeGuardReport,
  type GuardReportTarget,
  type GuardReport,
} from "@zaberchann/pi-background-bash/process";

/** Only Supervisor receipts carry the process that could publish their run. */
export async function* supervisorGuardReceipts(database: string) {
  const directory = dirname(resolve(database));
  const prefix = basename(database) + ".guard-supervisor-";
  let files: string[];
  try {
    files = await readdir(directory);
  } catch {
    return;
  }
  for (const name of files) {
    if (!name.startsWith(prefix)) continue;
    const match = /^([a-z0-9]{12})-([a-z0-9]{12})\.cleanup\.json$/.exec(
      name.slice(prefix.length),
    );
    if (!match) continue;
    const researchId = match[1]!;
    const instance = match[2]!;
    const path = join(directory, name);
    const owner = readGuardReport({ path, launch: instance })?.owner;
    if (
      !owner ||
      !Number.isSafeInteger(owner.pid) ||
      owner.pid <= 0 ||
      (owner.start_identity !== null &&
        typeof owner.start_identity !== "string")
    )
      continue;
    yield { path, researchId, instance, owner };
  }
}

export interface GuardCleanup {
  status: "pending" | "confirmed" | "unconfirmed";
  error?: string;
}

export interface GuardCleanupResult {
  cleanup: GuardCleanup;
  receipt?: { path: string; temporary: boolean };
}

export function databaseGuardReport(
  database: string,
  role: string,
  identity: string,
  launch: string,
): GuardReportTarget {
  return {
    path: resolve(
      `${database}.guard-${role}-${identity}-${launch}.cleanup.json`,
    ),
    launch,
  };
}

/** Guards started by older versions still write alongside their process logs. */
export function legacyGuardReport(
  directory: string,
  role: string,
  identity: string,
  launch: string,
): GuardReportTarget {
  return {
    path: join(directory, "logs", `${role}-${identity}-${launch}.cleanup.json`),
    launch,
  };
}

export function readGuardCleanup(
  target: GuardReportTarget,
  pid: number,
  legacy?: GuardReportTarget,
): GuardCleanupResult {
  const current = readGuardReport(target, pid);
  const report = current ?? (legacy && readGuardReport(legacy, pid));
  const reportPath = !current && report && legacy ? legacy.path : target.path;
  return {
    receipt: report
      ? { path: reportPath, temporary: current !== undefined }
      : undefined,
    cleanup: report?.confirmed
      ? { status: "confirmed" }
      : {
          status: "unconfirmed",
          error:
            `ProcessGuard PID ${pid}: ` +
            (report?.errors.join("; ") ||
              `cleanup could not be confirmed from ${reportPath}`),
        },
  };
}

/** Remove a consumed receipt or one from a guard that never registered. */
export function discardGuardReceipt(
  receipt: GuardCleanupResult["receipt"],
): void {
  if (!receipt?.temporary) return;
  try {
    unlinkSync(receipt.path);
  } catch {
    // Another reader may already have removed it. A leftover receipt is safe to retry.
  }
}
