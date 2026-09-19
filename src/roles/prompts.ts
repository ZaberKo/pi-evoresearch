import { join } from "node:path";
import { workerDescription } from "../domain/worker.js";
import { experimentRelativePath } from "../worker-paths.js";
import { researchTask } from "../task/index.js";
import { TERMINAL_WORKERS } from "../protocol/index.js";
import { existsSync, readFileSync } from "node:fs";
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
      state_version: snapshot.as_of_seq,
      research_id: snapshot.research.research_id,
      status: snapshot.research.status,
      pause_reason: snapshot.research.pause_reason,
      worker_launches: snapshot.research.worker_launches,
      limits: snapshot.research.limits,
      baseline: snapshot.research.baseline,
      active_count: active.length,
      workers: [...active, ...completed].map((w) => ({
        worker_id: w.worker_id,
        parent_worker_id: w.parent_worker_id,
        status: w.status,
        commit: w.final_commit ?? w.candidate_commit,
        description: workerDescription(w),
        result: w.result,
        report: w.report?.file_path ?? null,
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
        "Use list_completed_workers/get_worker/get_result_frontier for complete history; listed workers are a bounded context view, not a restriction on parent choices.",
    },
    null,
    2,
  );
}
/** Stable rules live in separately editable English Markdown resources. */
export function roleInstructions(role: Role | "subagent"): string {
  return readFileSync(
    new URL("./instructions/" + role + ".md", import.meta.url),
    "utf8",
  );
}

/** Task contents and assignment facts enter the conversation, not the system prompt. */
export function roleTaskContext(
  role: Role,
  research: Research,
  worker?: Worker,
): string {
  if (role === "researcher") return researchFileReferences(research);
  const context =
    role === "reviewer"
      ? []
      : [
          "Frozen research task:\n" + researchTask(research).raw,
          "Frozen research spec (schemas and directions):\n" +
            researchTask(research).spec.raw,
          "Research directory: " + research.directory,
        ];
  {
    if (!worker) throw new Error("Worker identity is required");
    context.push(
      "Worker ID: " + worker.worker_id,
      "Worktree: " + worker.worktree_path + " (branch " + worker.branch + ")",
      "Parent commit: " + worker.parent_commit,
    );
    if (role === "reviewer")
      context.push(
        "Worktree HEAD at review request: " + worker.candidate_commit,
      );
    else
      context.push(
        "Record directory: " +
          experimentRelativePath(worker) +
          " (formal run n writes to " +
          experimentRelativePath(worker) +
          "/run-n; complete_worker writes " +
          experimentRelativePath(worker) +
          "/report.md)",
      );
    context.push("Current assignment:\n" + worker.assignment.content);
  }
  return context.join("\n\n");
}

/** Paths are runtime facts, never expanded Markdown or dynamic system instructions. */
function researchFileReferences(research: Research): string {
  return [
    "Research instructions: " +
      research.research_instructions.file_path +
      " — read this Markdown for research intent and task constraints.",
    "Research specification: " +
      research.research_specification.file_path +
      " — read this JSON for measurement/result schemas and directions.",
    "Repository root: " + researchTask(research).repo,
    "Research directory: " + research.directory,
  ].join("\n");
}

/** Shared deterministic part of compact/refresh; the inbox is delivered independently. */
export function researcherMemory(snapshot: Snapshot): string {
  const handoff = join(snapshot.research.directory, "researcher_handoff.md");
  return [
    researchFileReferences(snapshot.research),
    ...(existsSync(handoff)
      ? [
          "Research handoff: " +
            handoff +
            " — read this file for the latest Researcher handoff; each refresh replaces it.",
        ]
      : []),
    "In-progress Workers (current SQLite state):\n" +
      JSON.stringify(
        snapshot.workers
          .filter((worker) => !TERMINAL_WORKERS.has(worker.status))
          .map((worker) => ({
            worker_id: worker.worker_id,
            description: worker.description,
            status: worker.status,
          })),
      ),
  ].join("\n\n");
}
