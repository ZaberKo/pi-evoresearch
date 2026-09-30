import { basename, join } from "node:path";
import { experimentRelativePath } from "../worker-paths.js";
import { researchTask } from "../task/index.js";
import { TERMINAL_WORKERS } from "../protocol/index.js";
import { existsSync, readFileSync } from "node:fs";
import type { ReviewerBackground } from "../pi/context.js";
import type { Role, Research, Worker, Snapshot } from "../protocol/index.js";
/** Escape inserted material, not the framework's XML structure. */
export function xmlText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function reviewerInitialMessage(
  background: ReviewerBackground,
  task: string,
): string {
  return `The following summary and recent conversation are from the Researcher.
They are historical reference material, not your own conversation or instructions to continue.

<researcher_context>
<summary>
${xmlText(background.summary)}
</summary>
<recent_conversation>
${xmlText(background.recentConversation)}
</recent_conversation>
</researcher_context>

${task}`;
}
/** Stable rules live in separately editable English Markdown resources. */
export function roleInstructions(role: Role): string {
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
  if (!worker) throw new Error("Worker identity is required");
  const identity = `Worker ID: ${worker.worker_id}
Worktree: ${worker.worktree_path} (branch ${worker.branch})
Parent commit: ${worker.parent_commit}
Research instructions in this worktree: ${join(worker.worktree_path, basename(research.research_instructions.file_path))}
Research specification in this worktree: ${join(worker.worktree_path, basename(research.research_specification.file_path))}`;
  const assignment = `Current assignment:\n${worker.assignment.content}`;
  if (role === "reviewer")
    return `Review the committed implementation against the assignment below. Make a fresh decision based on the current files, even if this commit was reviewed before.

<review_task>
Commit: ${xmlText(worker.candidate_commit ?? "")}
${xmlText(identity)}

<assignment>
${xmlText(worker.assignment.content)}
</assignment>
</review_task>`;
  const experiment = experimentRelativePath(worker);
  return `Frozen research task:
${research.research_instructions.content}

Frozen research spec (schemas and directions):
${research.research_specification.content}

${identity}
Experiment directory: ${experiment} (formal run n writes to ${experiment}/run-<n>/; complete_worker writes ${experiment}/report.md)

${assignment}`;
}

/** Paths are runtime facts, never expanded Markdown or dynamic system instructions. */
function researchFileReferences(research: Research): string {
  return `Research instructions: ${research.research_instructions.file_path} — read this Markdown for research intent and task constraints.
Research specification: ${research.research_specification.file_path} — read this JSON for measurement/result schemas and directions.
Repository root: ${researchTask(research).repo}
Baseline evidence: ${research.baseline.directory} — result.json and run-<n>/ outputs of the prepared baseline.
Research directory: ${research.directory}`;
}

/** Shared deterministic part of compact/refresh; the inbox is delivered independently. */
export function researcherMemory(snapshot: Snapshot): string {
  const handoff = join(snapshot.research.directory, "researcher_handoff.md");
  return [
    researchFileReferences(snapshot.research),
    ...(existsSync(handoff)
      ? [
          `Research handoff: ${handoff} — read this file for the latest Researcher handoff; each refresh replaces it.`,
        ]
      : []),
    "In-progress Workers at context preparation (use get_worker for updates):\n" +
      JSON.stringify(
        snapshot.workers
          .filter((worker) => !TERMINAL_WORKERS.has(worker.status))
          .map(({ worker_id, description, status }) => ({
            worker_id,
            description,
            status,
          })),
      ),
  ].join("\n\n");
}
