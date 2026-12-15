import { deliveryFile } from "../domain/worker.js";
import type { ResultPoint } from "../domain/frontier.js";
import { diagnosticField, errorPreview } from "../error-text.js";
import {
  MAX_WORKER_OUTPUT_CHARS,
  type Worker,
  type CompletionRecord,
  type WorkerDetails,
  type Page,
} from "../protocol/index.js";
import { workerUpdate } from "./prompts.js";

const inlineResult = "\nResult: ";
const resultOmitted =
  "Result too large to include. Read result.json in sections.";
const diagnosticLimit = 1600;
export function workerReason(error: string) {
  const reason = diagnosticField(
    "Reason",
    errorPreview(error, diagnosticLimit),
  );
  return error.length > diagnosticLimit
    ? reason + "\nCheck last_error in get_worker for details."
    : reason;
}
function responseBlock(text: string) {
  return `\n\nWorker's last response before failure:\n<last_response>\n${text}\n</last_response>`;
}
export function failureResponse(text?: string) {
  if (!text?.trim()) return { full: "", preview: "" };
  const full = responseBlock(text);
  const preview =
    text.length > diagnosticLimit
      ? responseBlock(text.slice(0, diagnosticLimit) + "…") +
        "\nUse get_worker to check last_error for the response."
      : full;
  return { full, preview };
}

export function deliveryNotice(worker: Worker) {
  const reportPath = deliveryFile(worker, "report.md");
  if (!reportPath) throw new Error("Worker delivery requires a final commit");
  const message = workerUpdate(worker, worker.status, `Report: ${reportPath}`);
  if (!worker.result) return message;
  const text = message + inlineResult + JSON.stringify(worker.result);
  return text.length <= MAX_WORKER_OUTPUT_CHARS
    ? text
    : message +
        `\nResult file: ${deliveryFile(worker, "result.json")}\n${resultOmitted}`;
}

/** Compact only the model-facing batch. The stored notices and IDs stay intact. */
export function workerUpdates(
  workers: readonly { item: { kind: string }; text: string }[],
) {
  const count = workers.length;
  if (count === 1) return workers[0]!.text;
  const heading = `Worker updates (${count})`;
  const updates = workers.map(({ text }, i) => `[${i + 1}/${count}] ${text}`);
  let size = updates.reduce(
    (chars, text) => chars + 2 + text.length,
    heading.length,
  );
  if (size > MAX_WORKER_OUTPUT_CHARS) {
    // deliveryNotice ends with a single compact JSON line. Rank the savings,
    // not the messages, so the original delivery order and all IDs survive.
    const hint =
      "\nResult omitted from this batch. Use get_worker for details.";
    const candidates = [];
    for (const [i, { item }] of workers.entries()) {
      if (item.kind !== "result") continue;
      const update = updates[i]!;
      const start = update.lastIndexOf("\n");
      if (start < 0 || !update.startsWith(inlineResult + "{", start)) continue;
      const saving = update.length - start - hint.length;
      if (saving > 0) candidates.push({ i, start, saving });
    }
    for (const { i, start, saving } of candidates.sort(
      (a, b) => b.saving - a.saving,
    )) {
      updates[i] = updates[i]!.slice(0, start) + hint;
      size -= saving;
      if (size <= MAX_WORKER_OUTPUT_CHARS) break;
    }
  }
  return [heading, ...updates].join("\n\n");
}

export function jsonOutput<T>(details: T) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(details) }],
    details,
  };
}

/** Retain every point and the original cursor, even when detailed results do not fit. */
export function frontierToolOutput(page: Page<ResultPoint>) {
  const full = jsonOutput(page);
  if (full.content[0]!.text.length <= MAX_WORKER_OUTPUT_CHARS) return full;
  const compact = jsonOutput({
    ...page,
    items: page.items.map(({ result, ...point }) => ({
      ...point,
      result: {
        primary: result.primary,
        selected_runs: result.selected_runs,
      },
    })),
    auxiliary_omitted:
      "Page too large. Read baseline result.json or use get_worker for auxiliary data.",
  });
  if (compact.content[0]!.text.length <= MAX_WORKER_OUTPUT_CHARS)
    return compact;
  const primaryOnly = jsonOutput({
    ...page,
    items: page.items.map(({ result, ...point }) => ({
      ...point,
      result: { primary: result.primary },
    })),
    primary_only:
      "Page too large. Only primary metrics are shown for each result.",
  });
  if (primaryOnly.content[0]!.text.length <= MAX_WORKER_OUTPUT_CHARS)
    return primaryOnly;
  return jsonOutput({
    ...page,
    items: page.items.map(({ result, ...point }) => point),
    results_omitted:
      "Page too large. Read baseline result.json or call get_worker for each Worker.",
  });
}

export function workerToolOutput(value: WorkerDetails | CompletionRecord) {
  const full = jsonOutput(value);
  if (full.content[0]!.text.length <= MAX_WORKER_OUTPUT_CHARS) return full;
  const { result, ...fields } = value;
  const result_path =
    "experiment" in value
      ? result && deliveryFile(value, "result.json")
      : value.result_path;
  if (result) {
    const compact = jsonOutput({
      ...fields,
      result_path,
      result_omitted: resultOmitted,
    });
    if (compact.content[0]!.text.length <= MAX_WORKER_OUTPUT_CHARS)
      return compact;
  }

  // A long failure message or run history can exceed the limit on its own.
  return jsonOutput({
    result_path,
    worker_id: value.worker_id,
    status: value.status,
    final_commit: value.final_commit,
    branch: value.branch,
    ...("experiment" in value
      ? {
          worktree: value.worktree,
          assignment: value.assignment,
          report: value.report,
          experiment: value.experiment,
          latest_run: value.latest_run,
          run_count: value.runs.length,
          last_error: value.last_error && {
            ...value.last_error,
            message: errorPreview(value.last_error.message, diagnosticLimit),
          },
        }
      : { report_path: value.report_path, worktree_path: value.worktree_path }),
    details_omitted:
      "Worker details exceed the character limit. Only a summary is shown. Read the available files at the paths shown.",
  });
}
