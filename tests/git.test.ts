import {
  researchSpecFixture,
  researchSpecDocument,
} from "../src/dev/fixture-spec.js";
import { baselineFixture } from "./helpers/baseline.js";
import { afterEach, describe, it, expect } from "vitest";
import {
  mkdtemp,
  mkdir,
  rm,
  writeFile,
  readFile,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store/index.js";
import { mergeConfig } from "../src/config/index.js";
import type { Research, Worker } from "../src/protocol/index.js";
import { hash } from "../src/util.js";
const roots: string[] = [];
const stores: Store[] = [];
async function directory() {
  const root = await mkdtemp(join(tmpdir(), "evo-review-"));
  roots.push(root);
  return root;
}
afterEach(async () => {
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {}
  }
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});
function research(
  root: string,
  researchId = "abcdefghijkl",
  commit = "a".repeat(40),
): Research {
  const limits = {
    max_workers: null,
    max_proposals: null,
    max_walltime: null,
    max_parallel_evaluations: null,
    evaluation_timeout_seconds: null,
  };
  return {
    research_id: researchId,
    directory: join(root, ".evoresearch", researchId),
    created_at: Date.now(),
    state_seq: 0,
    status: "running",
    pause_reason: null,
    accepted_proposals: 0,
    researcher_epoch: 0,
    researcher_session: null,
    researcher_status: "idle",
    address: null,
    instance_id: null,
    owner_pid: null,
    owner_start: null,
    last_error: null,
    limits,
    baseline: baselineFixture(root, commit),
    config: mergeConfig(),
    task: {
      spec: researchSpecFixture({ loss: "min" }, ["observation"]),
      path: join(root, "research.md"),
      raw: "fixture",
      hash: "fixture",
      comparison_hash: "fixed",
      repo: root,
      base_branch: "evo-baseline-" + commit.slice(0, 7),
      title: "Fixture",
      goal: "Minimize loss",
      primary: [{ key: "loss", direction: "min", description: "Loss" }],
      auxiliary: [{ key: "observation", description: "Observation" }],
      limits,
    },
  };
}
function worker(s: Research, workerId = "mnopqrstuvwx"): Worker {
  return {
    worker_id: workerId,
    research_id: s.research_id,
    parent_worker_id: null,
    parent_commit: s.baseline.commit,
    status: "queued",
    assignment: "# Proposal",
    assignment_hash: hash("# Proposal"),
    assignment_title: "Proposal",
    worktree: join(s.directory, "worktrees", workerId),
    branch: "evo-" + workerId,
    record_directory: "evo-" + workerId,
    created_at: Date.now(),
    completed_at: null,

    completed_seq: null,
    final_commit: null,
    candidate_commit: null,
    code_hash: null,
    report_path: null,
    metrics: null,
    session: null,
    source: {
      session: null,
      state_seq: 1,
      assignment_hash: hash("# Proposal"),
      config: s.config.effective,
    },
    error: null,
    runner_token: "test",
  };
}
function database(root: string) {
  const store = new Store(join(root, "state.sqlite"));
  stores.push(store);
  return store;
}

import { execFileSync } from "node:child_process";
import {
  createWorktree,
  validateCandidate,
  committedRecord,
  safePath,
  head,
} from "../src/git.js";
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
async function repository() {
  const root = await directory(),
    repo = join(root, "repo");
  await mkdir(join(repo, "src"), { recursive: true });
  git(repo, "init", "--quiet");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.invalid");
  await writeFile(join(repo, "src/model.js"), 'console.log("initial");\n');
  await writeFile(join(repo, "src/protected.ts"), "// protected\n");
  await writeFile(join(repo, ".gitignore"), "src/ignored.js\n.evoresearch/\n");
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", "seed");
  return { root, repo, commit: git(repo, "rev-parse", "HEAD") };
}
async function preparedWorker() {
  const { root, repo, commit } = await repository();
  const s = research(repo, "abcdefghijkl", commit),
    w = worker(s);
  await createWorktree(s.task, w);
  await mkdir(join(w.worktree, w.record_directory));
  await writeFile(
    join(w.worktree, w.record_directory, "assignment.md"),
    w.assignment,
  );
  git(w.worktree, "add", w.record_directory + "/assignment.md");
  git(w.worktree, "commit", "--quiet", "-m", "assignment");
  return { root, repo, s, w };
}

describe("Git identity and permission boundaries", () => {
  it.each(["another-branch", "detached"])(
    "rejects a Worker on %s even when its code is unchanged",
    async (target) => {
      const { s, w } = await preparedWorker();
      if (target === "detached") git(w.worktree, "switch", "--detach");
      else git(w.worktree, "switch", "-c", target);
      await expect(validateCandidate(s.task, w, true)).rejects.toThrow(
        "Worker must stay on branch " + w.branch,
      );
      await expect(validateCandidate(s.task, w)).rejects.toThrow(
        "Worker must stay on branch " + w.branch,
      );
      git(w.worktree, "switch", w.branch);
      await expect(validateCandidate(s.task, w)).resolves.toHaveProperty(
        "commit",
      );
    },
  );
  it("creates a separate worktree and accepts only committed allowed changes", async () => {
    const { s, w } = await preparedWorker();
    expect(git(w.worktree, "symbolic-ref", "--short", "HEAD")).toBe(
      "evo-" + w.worker_id,
    );
    await writeFile(
      join(w.worktree, "src/model.js"),
      'console.log("improved");\n',
    );
    await expect(validateCandidate(s.task, w)).rejects.toThrow(
      "Commit implementation",
    );
    git(w.worktree, "add", "src/model.js");
    git(w.worktree, "commit", "--quiet", "-m", "implementation");
    expect((await validateCandidate(s.task, w)).commit).toBe(
      await head(w.worktree),
    );
  });
  it("leaves candidate path permissions to the Reviewer, including renames", async () => {
    const { s, w } = await preparedWorker();
    git(w.worktree, "mv", "src/protected.ts", "src/renamed.ts");
    git(w.worktree, "commit", "--quiet", "-m", "rename");
    await expect(validateCandidate(s.task, w)).resolves.toHaveProperty(
      "commit",
    );
  });
  it("treats .gitignore'd files as non-candidate content and protects ancestor records", async () => {
    const { s, w } = await preparedWorker();
    await writeFile(join(w.worktree, "src/ignored.js"), "cache output");
    const clean = await validateCandidate(s.task, w);
    await rm(join(w.worktree, "src/ignored.js"));
    expect((await validateCandidate(s.task, w)).code_hash).toBe(
      clean.code_hash,
    );
    const ancestor = "evo-abcdefghijkl";
    await mkdir(join(w.worktree, ancestor));
    await writeFile(join(w.worktree, ancestor, "report.md"), "overwrite");
    await expect(validateCandidate(s.task, w, true)).rejects.toThrow(
      "Ancestor records",
    );
    git(w.worktree, "add", ancestor);
    git(w.worktree, "commit", "--quiet", "-m", "ancestor");
    await expect(validateCandidate(s.task, w)).rejects.toThrow(
      "Ancestor records",
    );
  });
  it("rejects symlink escape even when the target does not exist", async () => {
    const root = await directory();
    await symlink("/not-present-outside-file", join(root, "link"));
    await expect(safePath(root, "link")).rejects.toThrow("Symlink escapes");
    await expect(safePath(root, "link/child", false)).rejects.toThrow(
      "Symlink escapes",
    );
  });
  it("allows internal symlinks and rejects traversal before file access", async () => {
    const root = await directory();
    await mkdir(join(root, "data"));
    await writeFile(join(root, "data/value"), "ok");
    await symlink("data", join(root, "alias"));
    expect(await readFile(await safePath(root, "alias/value"), "utf8")).toBe(
      "ok",
    );
    await expect(safePath(root, "../outside", false)).rejects.toThrow(
      "escapes",
    );
  });
  it("accepts a clean CRLF checkout while rejecting unstaged and staged report edits", async () => {
    const { s, w } = await preparedWorker();
    git(w.worktree, "config", "core.autocrlf", "true");
    const report = w.record_directory + "/report.md";
    await writeFile(
      join(w.worktree, report),
      "# Report\r\nMeasured result.\r\n",
    );
    git(w.worktree, "add", report);
    git(w.worktree, "commit", "--quiet", "-m", "report");
    expect(git(w.worktree, "diff", "--name-only", "HEAD", "--", report)).toBe(
      "",
    );
    await expect(
      committedRecord(s.task, w, "report.md"),
    ).resolves.toMatchObject({
      text: "# Report\nMeasured result.\n",
    });
    await writeFile(
      join(w.worktree, report),
      "# Report\r\nChanged result.\r\n",
    );
    await expect(committedRecord(s.task, w, "report.md")).rejects.toThrow(
      "report.md before completion",
    );
    git(w.worktree, "update-index", "--assume-unchanged", "--", report);
    await expect(committedRecord(s.task, w, "report.md")).rejects.toThrow(
      "report.md before completion",
    );
    git(w.worktree, "update-index", "--no-assume-unchanged", "--", report);
    git(w.worktree, "add", report);
    await expect(committedRecord(s.task, w, "report.md")).rejects.toThrow(
      "report.md before completion",
    );
  });
  it("protects uncommitted assignment changes and preserves code hash across report-only commits", async () => {
    const { s, w } = await preparedWorker();
    const before = await validateCandidate(s.task, w);
    await writeFile(
      join(w.worktree, w.record_directory, "assignment.md"),
      "changed",
    );
    await expect(validateCandidate(s.task, w)).rejects.toThrow(
      "Commit implementation",
    );
    git(w.worktree, "restore", w.record_directory + "/assignment.md");
    await writeFile(
      join(w.worktree, w.record_directory, "report.md"),
      "Results",
    );
    git(w.worktree, "add", w.record_directory + "/report.md");
    git(w.worktree, "commit", "--quiet", "-m", "report");
    const after = await validateCandidate(s.task, w);
    expect(after.commit).not.toBe(before.commit);
    expect(after.code_hash).toBe(before.code_hash);
  });
});

describe("inherited experiment records", () => {
  it("keeps parent and grandparent records unchanged in independent child worktrees", async () => {
    const { s, w: parent } = await preparedWorker();
    const originalBranch = git(s.task.repo, "symbolic-ref", "--short", "HEAD");
    await writeFile(
      join(parent.worktree, parent.record_directory, "report.md"),
      "Parent result",
    );
    git(parent.worktree, "add", parent.record_directory);
    git(parent.worktree, "commit", "--quiet", "-m", "parent result");
    await validateCandidate(s.task, parent);
    const child = worker(s, "nopqrstuvwxy");
    child.parent_worker_id = parent.worker_id;
    child.parent_commit = await head(parent.worktree);
    await createWorktree(s.task, child);
    expect(git(child.worktree, "symbolic-ref", "--short", "HEAD")).toBe(
      "evo-" + child.worker_id,
    );
    expect(await head(child.worktree)).toBe(child.parent_commit);
    expect(git(parent.worktree, "symbolic-ref", "--short", "HEAD")).toBe(
      "evo-" + parent.worker_id,
    );
    expect(git(s.task.repo, "symbolic-ref", "--short", "HEAD")).toBe(
      originalBranch,
    );
    await mkdir(join(child.worktree, child.record_directory));
    await writeFile(
      join(child.worktree, child.record_directory, "assignment.md"),
      child.assignment,
    );
    await writeFile(
      join(child.worktree, child.record_directory, "report.md"),
      "Child result",
    );
    git(child.worktree, "add", child.record_directory);
    git(child.worktree, "commit", "--quiet", "-m", "child result");
    await expect(validateCandidate(s.task, child)).resolves.toHaveProperty(
      "commit",
    );
    const grandchild = worker(s, "opqrstuvwxyz");
    grandchild.parent_worker_id = child.worker_id;
    grandchild.parent_commit = await head(child.worktree);
    await createWorktree(s.task, grandchild);
    await mkdir(join(grandchild.worktree, grandchild.record_directory));
    await writeFile(
      join(grandchild.worktree, grandchild.record_directory, "assignment.md"),
      grandchild.assignment,
    );
    git(grandchild.worktree, "add", grandchild.record_directory);
    git(
      grandchild.worktree,
      "commit",
      "--quiet",
      "-m",
      "grandchild assignment",
    );
    await expect(validateCandidate(s.task, grandchild)).resolves.toHaveProperty(
      "commit",
    );
    expect(
      await readFile(
        join(grandchild.worktree, parent.record_directory, "report.md"),
        "utf8",
      ),
    ).toBe("Parent result");
    expect(
      await readFile(
        join(grandchild.worktree, child.record_directory, "report.md"),
        "utf8",
      ),
    ).toBe("Child result");
    expect(
      new Set([parent.worktree, child.worktree, grandchild.worktree]).size,
    ).toBe(3);
    await writeFile(
      join(grandchild.worktree, parent.record_directory, "report.md"),
      "Altered ancestor",
    );
    git(grandchild.worktree, "add", parent.record_directory);
    git(grandchild.worktree, "commit", "--quiet", "-m", "mutate ancestor");
    await expect(validateCandidate(s.task, grandchild)).rejects.toThrow(
      "Ancestor records are immutable",
    );
  });
});
