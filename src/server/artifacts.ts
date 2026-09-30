import { open } from "node:fs/promises";
import type { Store } from "../store/index.js";
import { experimentRelativePath } from "../worker-paths.js";
import { researchTask } from "../task/index.js";
import { git, readAt } from "../git.js";
import { fail } from "../util.js";

async function readRecordedLogTail(
  path: string,
  bytes: number,
  limit = 1024 * 1024,
): Promise<string> {
  const file = await open(path, "r");
  try {
    if ((await file.stat()).size < bytes)
      fail("Recorded execution log has been truncated");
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
      if (!bytesRead) fail("Recorded execution log has been truncated");
      offset += bytesRead;
    }
    const text = buffer.toString("utf8");
    return bytes > limit ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    await file.close();
  }
}

/** Resolve an artifact from the requested snapshot and its recorded evidence boundary. */
export async function readArtifact(
  store: Store,
  researchId: string,
  options: {
    workerId: string;
    seq?: number;
    kind: string | null;
    evaluationId: string | null;
  },
): Promise<string> {
  const snapshot = store.snapshot(researchId, options.seq);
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
    text = await readAt(
      researchTask(snapshot.research).repo,
      worker.final_commit,
      experimentRelativePath(worker) +
        (options.kind === "result" ? "/result.json" : "/report.md"),
    );
  } else if (options.kind === "diff") {
    const commit = worker.final_commit ?? worker.candidate_commit;
    if (!commit) fail("No committed candidate at this point", "not_found");
    text = await git(researchTask(snapshot.research).repo, [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      worker.parent_commit,
      commit,
      "--",
    ]);
  } else if (options.kind === "log") {
    const visible = snapshot.evaluations.filter(
      (item) => item.worker_id === options.workerId,
    );
    const evaluation =
      options.evaluationId === null
        ? visible.at(-1)
        : visible.find((item) => item.evaluation_id === options.evaluationId);
    if (!evaluation)
      fail("No matching execution for this Worker at this point", "not_found");
    const mark = store.watermarkedSession(
      researchId,
      "log:" + evaluation.evaluation_id,
      snapshot.as_of_seq,
    );
    if (!mark) fail("No recorded log at this point", "not_found");
    text = await readRecordedLogTail(mark.path, mark.bytes);
  } else fail("Unknown artifact kind");
  return text.slice(0, 1024 * 1024);
}
