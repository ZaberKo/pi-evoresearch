import { TERMINAL_WORKERS } from "../protocol/index.js";
import { readFileSync } from "node:fs";
import type { Role, Research, Worker, Snapshot } from "../protocol/index.js";
export function facts(snapshot: Snapshot): string {
  const active = snapshot.workers.filter(
    (w) => !TERMINAL_WORKERS.has(w.status),
  );
  const completed = snapshot.workers
    .filter((w) => w.status === "completed")
    .slice(-30);
  return JSON.stringify(
    {
      state_seq: snapshot.as_of_seq,
      research_id: snapshot.research.research_id,
      status: snapshot.research.status,
      pause_reason: snapshot.research.pause_reason,
      accepted_proposals: snapshot.research.accepted_proposals,
      limits: snapshot.research.limits,
      active_count: active.length,
      workers: [...active, ...completed].map((w) => ({
        worker_id: w.worker_id,
        parent_worker_id: w.parent_worker_id,
        status: w.status,
        commit: w.final_commit ?? w.candidate_commit,
        assignment: w.assignment_title,
        metrics: w.metrics,
        report: w.report_path,
      })),
      pending_messages: snapshot.messages
        .filter((m) => !m.acknowledged_at)
        .map((m) => ({
          message_id: m.message_id,
          worker_id: m.worker_id,
          kind: m.kind,
          text: m.text,
        })),
      query:
        "Use list_workers/get_worker/get_result_frontier for complete history; listed workers are a bounded context view, not a restriction on parent choices.",
    },
    null,
    2,
  );
}
/** Stable rules live in separately editable English Markdown resources. */
export function roleInstructions(role: Role | "explore"): string {
  return readFileSync(
    new URL("./instructions/" + role + ".md", import.meta.url),
    "utf8",
  );
}

/** Variable task facts enter the conversation once, not the system prompt. */
export function roleTaskContext(
  role: Role,
  research: Research,
  worker?: Worker,
): string {
  const context = [
    "Frozen research task:\n" + research.task.raw,
    "Research directory: " + research.directory,
  ];
  if (role !== "researcher") {
    if (!worker) throw new Error("Worker identity is required");
    context.push(
      "Worker ID: " + worker.worker_id,
      "Parent commit: " + worker.parent_commit,
    );
    if (role === "reviewer")
      context.push(
        "Worktree HEAD at review request: " + worker.candidate_commit,
      );
    else context.push("Report path: " + worker.record_directory + "/report.md");
    context.push("Current assignment:\n" + worker.assignment);
  }
  return context.join("\n\n");
}
