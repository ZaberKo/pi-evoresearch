import { join } from "node:path";
import { promptTemplate } from "./templates.js";
import { experimentRelativePath } from "../worker-paths.js";
import { researchTask } from "../task/index.js";
import { TERMINAL_WORKERS } from "../protocol/index.js";
import { existsSync, readFileSync } from "node:fs";
import type { Role, Research, Worker, Snapshot } from "../protocol/index.js";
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
  return promptTemplate(role === "reviewer" ? "reviewer-task" : "worker-task", {
    task: research.research_instructions.content,
    spec: research.research_specification.content,
    worker_id: worker.worker_id,
    worktree: worker.worktree_path,
    branch: worker.branch,
    parent_commit: worker.parent_commit,
    candidate_commit: worker.candidate_commit,
    experiment: experimentRelativePath(worker),
    assignment: worker.assignment.content,
  });
}

/** Paths are runtime facts, never expanded Markdown or dynamic system instructions. */
function researchFileReferences(research: Research): string {
  return promptTemplate("research-files", {
    instructions: research.research_instructions.file_path,
    specification: research.research_specification.file_path,
    repository: researchTask(research).repo,
    directory: research.directory,
  });
}

/** Shared deterministic part of compact/refresh; the inbox is delivered independently. */
export function researcherMemory(snapshot: Snapshot): string {
  const handoff = join(snapshot.research.directory, "researcher_handoff.md");
  return promptTemplate("researcher-memory", {
    files: researchFileReferences(snapshot.research),
    handoff: existsSync(handoff)
      ? promptTemplate("handoff-reference", { path: handoff })
      : "",
    workers: JSON.stringify(
      snapshot.workers
        .filter((worker) => !TERMINAL_WORKERS.has(worker.status))
        .map(({ worker_id, description, status }) => ({
          worker_id,
          description,
          status,
        })),
    ),
  });
}
