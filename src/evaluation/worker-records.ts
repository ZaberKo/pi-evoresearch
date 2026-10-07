import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  commitIdentity,
  git,
  head,
  onlyCompletionChanges,
  readCommittedText,
  safePath,
} from "../git.js";
import type { ExperimentResult, Worker } from "../protocol/index.js";
import { experimentRelativePath } from "../worker-paths.js";
import { fail } from "../util.js";

/** Save framework-owned completion documents without staging other Worker files. */
export async function saveWorkerRecords(
  worker: Worker,
  expectedHead: string,
  reportText: string,
  result: ExperimentResult | null,
) {
  const cwd = worker.worktree_path;
  const reportPath = experimentRelativePath(worker) + "/report.md";
  const resultPath = result
    ? experimentRelativePath(worker) + "/result.json"
    : null;
  const paths = resultPath ? [resultPath, reportPath] : [reportPath];
  // Resolve both paths before materializing either file.
  const reportFile = await safePath(cwd, reportPath, false);
  const resultFile = resultPath ? await safePath(cwd, resultPath, false) : null;
  if ((await head(cwd)) !== expectedHead)
    fail("Worker HEAD changed before recording the result and report.");
  const report = reportText.replace(/\r\n/g, "\n").replace(/\n?$/, "\n");
  await writeFile(reportFile, report);
  if (resultFile)
    await writeFile(resultFile, JSON.stringify(result, null, 2) + "\n");
  // These framework-owned documents must be saved even under broad project
  // ignore rules, just like the run outputs. Never force-add other paths.
  await git(cwd, ["add", "-f", "--", ...paths]);
  if ((await git(cwd, ["status", "--porcelain", "--", ...paths])).trim())
    await git(cwd, [
      ...(await commitIdentity(cwd)),
      "commit",
      "--quiet",
      "--only",
      "-m",
      (result
        ? "Record result and report for Worker "
        : "Record report for Worker ") + worker.worker_id,
      "--",
      ...paths,
    ]);
  const commit = await head(cwd);
  const changed = (
    await git(cwd, [
      "diff",
      "--no-renames",
      "--name-only",
      "-z",
      expectedHead,
      commit,
      "--",
    ])
  )
    .split("\0")
    .filter(Boolean);
  if (
    changed.some((path) => !paths.includes(path)) ||
    !(await onlyCompletionChanges(worker, expectedHead, commit))
  )
    fail("Worker HEAD changed while recording the result and report.");
  const savedReport = await readCommittedText(cwd, commit, reportPath);
  if (savedReport.replace(/\r\n/g, "\n") !== report)
    fail("Committed report changed while recording completion");
  if (
    resultPath &&
    !isDeepStrictEqual(
      JSON.parse(await readCommittedText(cwd, commit, resultPath)),
      result,
    )
  )
    fail("Committed result changed while recording completion");
  return {
    commit,
    report: {
      file_path: join(worker.experiment_path, "report.md"),
      content: savedReport,
    },
    reportPath,
    resultPath,
  };
}
