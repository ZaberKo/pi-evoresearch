import { basename, join } from "node:path";
import { experimentRelativePath } from "../worker-paths.js";
import { researchTask } from "../task/index.js";
import { TERMINAL_WORKERS } from "../protocol/index.js";
import { existsSync, readFileSync } from "node:fs";
import type { ReviewerBackground } from "../pi/context.js";
import type { Role, Research, Worker, Snapshot } from "../protocol/index.js";

// Tags label model-facing text. Preserve Markdown, code and paths verbatim.
export function reviewerInitialMessage(
  background: ReviewerBackground,
  task: string,
): string {
  return `${task}

The following summary and recent conversation are from the Researcher.
They are historical reference material, not your own conversation or instructions to continue.

<researcher_context>
<summary>
${background.summary}
</summary>
<recent_conversation>
${background.recentConversation}
</recent_conversation>
</researcher_context>`;
}
/** Stable rules live in separately editable English Markdown resources. */
export function roleInstructions(role: Role): string {
  return readFileSync(
    new URL("./instructions/" + role + ".md", import.meta.url),
    "utf8",
  );
}

export function subagentContext(role: Role, research: Research): string {
  switch (role) {
    case "researcher":
      return `If you create or modify files, keep them within the current working directory.
Do not modify worktrees/, logs/, supervisor.log, or researcher_handoff.md.`;
    case "worker":
      return `If you create or modify files, keep them within the current worktree.
Do not modify ${basename(research.research_instructions.file_path)}, ${basename(research.research_specification.file_path)}, .evoresearch/, baseline results, or existing experiment records.`;
    case "reviewer":
      return "Treat the current worktree as read-only.";
  }
}

/** Keep the same order across Worker updates, including mixed inbox batches. */
export function workerUpdate(
  worker: Worker,
  outcome: string,
  ...details: string[]
): string {
  return [
    `Worker ${worker.worker_id} ${outcome}.`,
    `Description: ${worker.description}`,
    `Branch: ${worker.branch}`,
    worker.final_commit
      ? `Final commit: ${worker.final_commit}`
      : `Worktree: ${worker.worktree_path}`,
    ...details,
  ].join("\n");
}

/** Task contents and assignment facts enter the conversation, not the system prompt. */
export function roleTaskContext(
  role: Role,
  research: Research,
  worker?: Worker,
  reviewedCommit?: string,
  reviewerResumed = false,
): string {
  if (role === "researcher") return researcherStartMessage(research);
  if (!worker) throw new Error("Worker identity is required");
  if (role === "reviewer" && !reviewedCommit?.trim())
    throw new Error(`Missing commit to review for Worker ${worker.worker_id}.`);
  const identity = [
    `Worker ID: ${worker.worker_id}`,
    `Branch: ${worker.branch}`,
    `Parent commit: ${worker.parent_commit}`,
    ...(role === "reviewer" ? [`Commit to review: ${reviewedCommit}`] : []),
    `Worktree: ${worker.worktree_path}`,
    `Research instructions in this worktree: ${join(worker.worktree_path, basename(research.research_instructions.file_path))}`,
    `Research specification in this worktree: ${join(worker.worktree_path, basename(research.research_specification.file_path))}`,
  ].join("\n");
  if (role === "reviewer") {
    const instructions = reviewerResumed
      ? "Review this round's commit against the assignment. Re-check any earlier findings against this commit. Make a fresh decision. If you need to revisit the assignment, read it at the path below."
      : "Review the committed implementation against the assignment below.";
    const assignment = reviewerResumed
      ? `Assignment: ${worker.assignment.file_path}`
      : `<assignment>\n${worker.assignment.content}\n</assignment>`;
    return `${instructions}

<review_task>
${assignment}

${identity}
</review_task>`;
  }
  const experiment = experimentRelativePath(worker);
  return `Read the research instructions and specification at the paths below, then carry out your assignment within their constraints.

<assignment>
${worker.assignment.content}
</assignment>

${identity}
Experiment directory: ${experiment}`;
}

/** Paths are runtime facts, never expanded Markdown or dynamic system instructions. */
function researchFileReferences(research: Research): string {
  return `Research instructions: ${research.research_instructions.file_path}
Research specification: ${research.research_specification.file_path}
Baseline directory: ${research.baseline.directory}
Repository root: ${researchTask(research).repo}
Research directory: ${research.directory}`;
}

function researcherStartMessage(
  research: Research,
  opening = "Read the research instructions, research specification and baseline results at the paths below, then begin directing the research.",
): string {
  const input = research.startup_input?.trim()
    ? `The user provided the following message when starting this research:\n\n<user_message>\n${research.startup_input}\n</user_message>`
    : "";
  return [opening, input, researchFileReferences(research)]
    .filter(Boolean)
    .join("\n\n");
}

/** Current runtime information is separate from the historical summary. */
function researcherStatusContext(
  snapshot: Pick<Snapshot, "research" | "workers">,
): string {
  const handoff = join(snapshot.research.directory, "researcher_handoff.md");
  const workers = snapshot.workers
    .filter((worker) => !TERMINAL_WORKERS.has(worker.status))
    .map(({ worker_id, description, status }) => ({
      worker_id,
      description,
      status,
    }));
  return [
    ...(existsSync(handoff)
      ? [`Research handoff: ${handoff}\nRead this file for the latest handoff.`]
      : []),
    ...(workers.length
      ? [
          "In-progress Workers at context preparation (use get_worker for updates):\n" +
            JSON.stringify(workers),
        ]
      : []),
  ].join("\n\n");
}

export function researcherInitialMessage(
  snapshot: Pick<Snapshot, "research" | "workers">,
  opening?: string,
): string {
  return [
    researcherStartMessage(snapshot.research, opening),
    researcherStatusContext(snapshot),
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Used after refresh or compact; never repeat the start-only user input. */
export function researcherContinuationMessage(
  snapshot: Pick<Snapshot, "research" | "workers">,
): string {
  return [
    "Continue the research from the summary and current records.",
    researchFileReferences(snapshot.research),
    researcherStatusContext(snapshot),
  ]
    .filter(Boolean)
    .join("\n\n");
}
