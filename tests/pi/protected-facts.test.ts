import { researchFixtureDocuments } from "../../src/dev/fixture-spec.js";
import { join } from "node:path";
import { expect, it } from "vitest";
import { researcherMemory, roleTaskContext } from "../../src/roles/prompts.js";
import type { Snapshot } from "../../src/protocol/index.js";
it.each(["worker", "reviewer"] as const)(
  "%s task context identifies local task files without population state",
  (role) => {
    const assignment =
      "Implement this proposal\n\n`a < b && x > 0`\n\n$1 $ARGUMENTS {{{worker_id}}} {{#x}}text{{/x}}\n| A | B |\n|---|---|";
    const research = {
      ...researchFixtureDocuments({
        repo: "/project",
        path: join("/project", "custom_research.md"),
      }),
      directory: "/research-secret",
      last_error: { message: "unrelated error" },
    } as unknown as Snapshot["research"];
    const worker = {
      worker_id: "abcdefghijkl",
      worktree_path: "/worktree",
      branch: "evo-abcdefghijkl",
      experiment_path: "/worktree/evo-abcdefghijkl",
      parent_commit: "parent",
      assignment: { content: assignment },
    } as import("../../src/protocol/index.js").Worker;
    const context = roleTaskContext(role, research, worker);
    if (role === "worker") {
      expect(context).toContain(research.research_instructions.content);
      expect(context).toContain(research.research_specification.content);
    } else {
      expect(context).not.toContain(research.research_instructions.content);
      expect(context).not.toContain(research.research_specification.content);
    }
    expect(context).toContain(
      role === "reviewer"
        ? assignment
            .replaceAll("&", "&amp;")
            .replaceAll("<", "&lt;")
            .replaceAll(">", "&gt;")
        : assignment,
    );
    expect(context).toContain(join("/worktree", "custom_research.md"));
    expect(context).toContain(join("/worktree", "custom_research_spec.json"));
    expect(context).not.toContain(research.research_instructions.file_path);
    expect(context).not.toContain(research.research_specification.file_path);
    expect(context).toContain("/worktree");
    expect(context).not.toContain("/research-secret");
    expect(context).not.toContain("unrelated error");
    expect(context).not.toContain("list_completed_workers");
  },
);

it("Researcher memory contains only file references and in-progress Worker summaries", () => {
  const research = {
    directory: "/research",
    baseline: { directory: "/project/evo-baseline-abcdef0" },
    research_instructions: {
      file_path: "/project/custom.md",
      content: "SECRET FULL MARKDOWN",
    },
    research_specification: {
      file_path: "/project/custom_spec.json",
      content: "SECRET SPEC",
    },
  } as unknown as Snapshot["research"];
  const snapshot = {
    research,
    workers: [
      {
        worker_id: "active",
        description: "Try cache",
        status: "running",
        assignment: { content: "FULL ASSIGNMENT" },
      },
      { worker_id: "queued", description: "Try batching", status: "queued" },
      {
        worker_id: "done",
        description: "Old completed proposal",
        status: "completed",
      },
      {
        worker_id: "failed",
        description: "Old failed proposal",
        status: "failed",
      },
    ],
    messages: [{ text: "PENDING NOTIFICATION" }],
  } as unknown as Snapshot;
  // Use the ordinary persisted task fixture so repository metadata remains valid.
  Object.assign(
    research,
    researchFixtureDocuments({
      repo: "/project",
      path: "/project/custom.md",
      raw: "SECRET FULL MARKDOWN",
    }),
  );
  const memory = researcherMemory(snapshot);
  expect(memory).toContain('"worker_id":"active"');
  expect(memory).toContain('"worker_id":"queued"');
  for (const text of [
    "SECRET FULL MARKDOWN",
    "FULL ASSIGNMENT",
    "PENDING NOTIFICATION",
    "Old completed",
    "Old failed",
  ])
    expect(memory).not.toContain(text);
  const initial = roleTaskContext("researcher", research);
  expect(initial).toContain(research.research_instructions.file_path);
  expect(initial).toContain("Baseline evidence: /project/evo-baseline-abcdef0");
  expect(initial).not.toContain("SECRET FULL MARKDOWN");
  expect(initial).not.toContain('"worker_id"');
});
