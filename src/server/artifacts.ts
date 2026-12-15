import { hasResearchDirectory } from "../research-directory.js";
import { open } from "node:fs/promises";
import type { Store } from "../store/index.js";
import { experimentRelativePath } from "../worker-paths.js";
import { researchTask } from "../task/index.js";
import { readCommittedText } from "../git.js";
import { fail } from "../util.js";
import { readRunLog } from "../evaluation/run-archive.js";
import { isResearchStopped } from "../domain/research.js";
import { PopulationReader } from "../store/population.js";

async function readLogTail(path: string, limit = 1024 * 1024): Promise<string> {
  const file = await open(path, "r");
  try {
    const bytes = (await file.stat()).size;
    const length = Math.min(bytes, limit);
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await file.read(
        buffer,
        offset,
        length - offset,
        bytes - length + offset,
      );
      if (!bytesRead) fail("Execution log changed while being read");
      offset += bytesRead;
    }
    const text = buffer.toString("utf8");
    return bytes > limit ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    await file.close();
  }
}

/** Resolve evidence belonging to the requested snapshot; intermediate log output is not archived. */
export async function readArtifact(
  store: Store,
  researchId: string,
  options: {
    workerId: string;
    seq?: number;
    kind: string | null;
    evaluationId: string | null;
  },
  population = new PopulationReader(store, researchId),
): Promise<string> {
  const snapshot = population.snapshot(options.seq);
  const worker = snapshot.workers.find(
    (item) => item.worker_id === options.workerId,
  );
  if (!worker) fail("Unknown historical worker", "not_found");
  let text: string;
  if (options.kind === "assignment") text = worker.assignment.content;
  else if (options.kind === "report" || options.kind === "result") {
    if (options.kind === "result" && !worker.result)
      fail("This Worker has no submitted measured result", "not_found");
    if (!worker.report || !worker.final_commit)
      fail("No report at this point", "not_found");
    if (!hasResearchDirectory(store.paths(worker.research_id).directory))
      return options.kind === "report"
        ? worker.report.content
        : JSON.stringify(worker.result, null, 2);
    text = await readCommittedText(
      researchTask(snapshot.research).repo,
      worker.final_commit,
      experimentRelativePath(worker) +
        (options.kind === "result" ? "/result.json" : "/report.md"),
    );
  } else if (options.kind === "log") {
    if (!hasResearchDirectory(store.paths(worker.research_id).directory))
      fail(
        "The research directory is missing. The execution log is unavailable.",
        "not_found",
      );
    const visible = snapshot.evaluations.filter(
      (item) => item.worker_id === options.workerId,
    );
    const evaluation =
      options.evaluationId === null
        ? visible.at(-1)
        : visible.find((item) => item.evaluation_id === options.evaluationId);
    if (!evaluation)
      fail("No matching execution for this Worker at this point", "not_found");
    if (
      options.seq !== undefined &&
      !(
        ["succeeded", "failed"].includes(evaluation.status) &&
        evaluation.output_commit
      ) &&
      !(
        evaluation.status === "unknown" &&
        (worker.research_id !== researchId ||
          isResearchStopped(snapshot.research))
      )
    )
      fail(
        "Log output was not saved for this historical point. View the completed run or return to Live.",
        "not_found",
      );
    try {
      text = evaluation.output_commit
        ? await readRunLog(
            researchTask(snapshot.research).repo,
            worker,
            evaluation,
          )
        : await readLogTail(evaluation.log_path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        fail("No execution log is available for this run", "not_found");
      throw error;
    }
  } else fail("Unknown artifact kind");
  return text;
}
