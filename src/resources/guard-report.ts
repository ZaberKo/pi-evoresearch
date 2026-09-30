import { join } from "node:path";
import { readFileSync, renameSync, writeFileSync } from "node:fs";

/** One receipt per role launch, alongside its process log. A missing receipt
 * never proves cleanup: SIGKILL cannot run JavaScript exit handlers. */
export interface GuardReport {
  launch: string;
  pid: number;
  confirmed: boolean;
  errors: string[];
}
export interface GuardReportTarget {
  path: string;
  launch: string;
}
export function writeGuardReport(
  target: GuardReportTarget,
  report: Omit<GuardReport, "launch">,
): void {
  const temporary = target.path + ".tmp";
  writeFileSync(
    temporary,
    JSON.stringify({ ...report, launch: target.launch }),
    { mode: 0o600 },
  );
  renameSync(temporary, target.path);
}
export function readGuardReport(
  target: GuardReportTarget,
  pid: number,
): GuardReport | undefined {
  try {
    const report = JSON.parse(readFileSync(target.path, "utf8")) as GuardReport;
    if (
      report.launch !== target.launch ||
      report.pid !== pid ||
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

export interface GuardCleanup {
  status: "pending" | "confirmed" | "unconfirmed";
  error?: string;
}

export function roleGuardReport(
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
): GuardCleanup {
  const report = readGuardReport(target, pid);
  return report?.confirmed
    ? { status: "confirmed" }
    : {
        status: "unconfirmed",
        error:
          `ProcessGuard PID ${pid}: ` +
          (report?.errors.join("; ") ||
            `cleanup could not be confirmed from ${target.path}`),
      };
}
