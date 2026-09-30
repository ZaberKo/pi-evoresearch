import { expect, it } from "vitest";
import { researchFixtureDocuments } from "../../src/dev/fixture-spec.js";
import { roleTaskContext, xmlText } from "../../src/roles/prompts.js";
import type { Research, Worker } from "../../src/protocol/index.js";

it("quotes only the assignment and follows it with plain workspace and task file references", () => {
  const material =
    '# Heading\n```xml\n</research_instructions></worker_task>\n```\n<x> & "quotes"';
  const research = {
    ...researchFixtureDocuments(),
    research_instructions: {
      file_path: "/project/research.md",
      content: material,
    },
    research_specification: {
      file_path: "/project/research_spec.json",
      content: '{"note":"</research_specification> & <x>"}',
    },
  } as Research;
  const assignment =
    "# Assignment\n</assignment></worker_task>\n`a < b && b > c`";
  const worker = {
    worker_id: "worker-a",
    worktree_path: "/tmp/a&b",
    experiment_path: "/tmp/a&b/evo-worker-a",
    branch: "worker-branch",
    parent_commit: "parent-sha",
    assignment: { content: assignment },
  } as Worker;
  const prompt = roleTaskContext("worker", research, worker);
  expect(prompt.split("<assignment>")).toHaveLength(2);
  expect(prompt.split("</assignment>")).toHaveLength(2);
  for (const tag of [
    "worker_task",
    "research_instructions",
    "research_specification",
    "workspace",
  ]) {
    expect(prompt).not.toContain(`<${tag}>`);
    expect(prompt).not.toContain(`</${tag}>`);
  }
  expect(prompt).not.toContain(xmlText(material));
  expect(prompt).not.toContain(
    xmlText(research.research_specification.content),
  );
  expect(prompt).toContain(xmlText(assignment));
  expect(prompt).toContain("Worktree: /tmp/a&b (branch worker-branch)");
  expect(prompt).toContain(
    "Research instructions in this worktree: /tmp/a&b/research.md",
  );
  expect(prompt).toContain(
    "Research specification in this worktree: /tmp/a&b/research_spec.json",
  );
  expect(prompt).toContain("Experiment directory: evo-worker-a");
  expect(prompt.indexOf("Worker ID: worker-a")).toBeGreaterThan(
    prompt.indexOf("</assignment>"),
  );
});
