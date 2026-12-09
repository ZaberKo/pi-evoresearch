import { basename, dirname, join, resolve } from "node:path";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";

interface GuardOwner {
  pid: number;
  start_identity: string | null;
}

/** One receipt per launch. A missing receipt
 * never proves cleanup: SIGKILL cannot run JavaScript exit handlers. */
export interface GuardReport {
  launch: string;
  pid: number;
  confirmed: boolean;
  errors: string[];
  owner?: GuardOwner;
}
export interface GuardReportTarget {
  path: string;
  launch: string;
  owner?: GuardOwner;
}
export function writeGuardReport(
  target: GuardReportTarget,
  report: Omit<GuardReport, "launch" | "owner">,
): void {
  const temporary = target.path + ".tmp";
  writeFileSync(
    temporary,
    JSON.stringify({ ...report, launch: target.launch, owner: target.owner }),
    { mode: 0o600 },
  );
  renameSync(temporary, target.path);
}
export function readGuardReport(
  target: GuardReportTarget,
  pid?: number,
): GuardReport | undefined {
  try {
    const report = JSON.parse(readFileSync(target.path, "utf8")) as GuardReport;
    if (
      report.launch !== target.launch ||
      !Number.isSafeInteger(report.pid) ||
      report.pid <= 0 ||
      (pid !== undefined && report.pid !== pid) ||
      typeof report.confirmed !== "boolean" ||
      !Array.isArray(report.errors) ||
      !report.errors.every((error) => typeof error === "string") ||
      (report.confirmed && report.errors.length !== 0)
    )
      return;
    return report;
  } catch {
    return;
  }
}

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
