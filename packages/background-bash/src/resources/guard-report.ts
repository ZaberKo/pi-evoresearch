import { readFileSync, renameSync, writeFileSync } from "node:fs";
export interface GuardOwner {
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
