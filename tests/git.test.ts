import { resolve } from "node:path";
import { experimentRelativePath } from "../src/worker-paths.js";
import { researchTask } from "../src/task/index.js";
import { researchFixtureDocuments } from "../src/dev/fixture-spec.js";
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
    max_concurrent_workers: null,
    max_proposals: null,
    max_walltime: null,
    max_parallel_evaluations: null,
    evaluation_timeout_seconds: null,
  };
  return {
    research_id: researchId,
    directory: join(root, ".evoresearch", researchId),
    created_at: Date.now(),
    state_version: 0,
    status: "running",
    pause_reason: null,
    worker_launches: 0,
    researcher_refresh_count: 0,
    researcher_session: null,
    researcher_status: "idle",
    api_address: null,
    instance_id: null,
    process_id: null,
    process_start_identity: null,
    last_error: null,
    limits,
    baseline: baselineFixture(root, commit),
    config: mergeConfig(),
    ...researchFixtureDocuments({
      spec: researchSpecFixture({ loss: "min" }, ["observation"]),
      path: join(root, "research.md"),
      raw: "fixture",
      hash: "fixture",
      comparison_hash: "fixed",
      repo: root,
      base_branch: "evo-baseline-" + commit.slice(0, 7),
      title: "Fixture",

      primary: [{ key: "loss", direction: "min", description: "Loss" }],
      auxiliary: [{ key: "observation", description: "Observation" }],
      limits,
    }),
  };
}
function worker(s: Research, workerId = "mnopqrstuvwx"): Worker {
  return {
    worker_id: workerId,
    research_id: s.research_id,
    parent_worker_id: null,
    parent_commit: s.baseline.commit,
    status: "queued",
    description: "Explore the assigned research direction",
    assignment: {
      file_path: resolve(
        resolve(join(s.directory, "worktrees", workerId), "evo-" + workerId),
        "assignment.md",
      ),
      content: "# Proposal",
    },
    worktree_path: join(s.directory, "worktrees", workerId),
    branch: "evo-" + workerId,
    experiment_path: resolve(
      join(s.directory, "worktrees", workerId),
      "evo-" + workerId,
    ),
    created_at: Date.now(),
    finished_at: null,

    final_commit: null,
    candidate_commit: null,
    report: null,
    result: null,
    session: null,
    researcher_session_snapshot: null,
    last_error: null,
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
  researchStateIgnored,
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
  await createWorktree(researchTask(s), w);
  await mkdir(join(w.worktree_path, experimentRelativePath(w)));
  await writeFile(
    join(w.worktree_path, experimentRelativePath(w), "assignment.md"),
    w.assignment.content,
  );
  git(w.worktree_path, "add", experimentRelativePath(w) + "/assignment.md");
  git(w.worktree_path, "commit", "--quiet", "-m", "assignment");
  return { root, repo, s, w };
}

describe("root research-state ignore rules", () => {
  it.each([
    ["/.evoresearch/\n", true],
    [".evoresearch/\n", true],
    ["# state\r\n/.evoresearch/  \r\n", true],
    ["", false],
    ["# /.evoresearch/\n", false],
    ["/.evoresearch/researches/\n", false],
    ["/.evoresearch/*\n", false],
    ["/.evoresearch/\n!/.evoresearch/\n", false],
    ["/.evoresearch/\n!/.evoresearch/\n/.evoresearch/researches/\n", false],
    ["/.EVORESEARCH/\n", false],
  ])("checks the directory itself for %j", (rules, expected) => {
    expect(researchStateIgnored(rules)).toBe(expected);
  });
});

describe("Git identity and permission boundaries", () => {
  it.skipIf(process.platform === "win32")(
    "reuses worktrees whose paths end in whitespace without trimming their identity",
    async () => {
      const { repo, commit } = await repository();
      const s = research(repo, "abcdefghijkl", commit),
        w = worker(s);
      w.worktree_path += ' "quoted"\n ';
      w.experiment_path = join(w.worktree_path, "literal\\directory");
      expect(experimentRelativePath(w)).toBe("literal\\directory");
      await createWorktree(researchTask(s), w);
      await expect(createWorktree(researchTask(s), w)).resolves.toBeUndefined();
    },
  );
  it("preserves Git failures that do not mean a non-ancestor candidate", async () => {
    const { s, w } = await preparedWorker();
    w.parent_commit = "f".repeat(40);
    await expect(validateCandidate(researchTask(s), w)).rejects.toMatchObject({
      code: 128,
    });
  });
  it.each(["another-branch", "detached"])(
    "rejects a Worker on %s even when its code is unchanged",
    async (target) => {
      const { s, w } = await preparedWorker();
      if (target === "detached") git(w.worktree_path, "switch", "--detach");
      else git(w.worktree_path, "switch", "-c", target);
      await expect(validateCandidate(researchTask(s), w, true)).rejects.toThrow(
        "Worker must stay on branch " + w.branch,
      );
      await expect(validateCandidate(researchTask(s), w)).rejects.toThrow(
        "Worker must stay on branch " + w.branch,
      );
      git(w.worktree_path, "switch", w.branch);
      await expect(
        validateCandidate(researchTask(s), w),
      ).resolves.toHaveProperty("commit");
    },
  );
  it("creates a separate worktree and accepts only committed allowed changes", async () => {
    const { s, w } = await preparedWorker();
    expect(git(w.worktree_path, "symbolic-ref", "--short", "HEAD")).toBe(
      "evo-" + w.worker_id,
    );
    await writeFile(
      join(w.worktree_path, "src/model.js"),
      'console.log("improved");\n',
    );
    await expect(validateCandidate(researchTask(s), w)).rejects.toThrow(
      "Commit implementation",
    );
    git(w.worktree_path, "add", "src/model.js");
    git(w.worktree_path, "commit", "--quiet", "-m", "implementation");
    expect((await validateCandidate(researchTask(s), w)).commit).toBe(
      await head(w.worktree_path),
    );
  });
  it("leaves candidate path permissions to the Reviewer, including renames", async () => {
    const { s, w } = await preparedWorker();
    git(w.worktree_path, "mv", "src/protected.ts", "src/renamed.ts");
    git(w.worktree_path, "commit", "--quiet", "-m", "rename");
    await expect(validateCandidate(researchTask(s), w)).resolves.toHaveProperty(
      "commit",
    );
  });
  it("rejects a worktree whose gitignore no longer hides research state", async () => {
    const { s, w } = await preparedWorker();
    await writeFile(join(w.worktree_path, ".gitignore"), "src/ignored.js\n");
    await expect(validateCandidate(researchTask(s), w, true)).rejects.toThrow(
      /must ignore \/\.evoresearch\//,
    );
  });
  it.skipIf(process.platform === "win32")(
    "rejects a symlinked worktree gitignore",
    async () => {
      const { s, w } = await preparedWorker();
      await writeFile(
        join(w.worktree_path, "ignore-rules"),
        "/.evoresearch/\n",
      );
      await rm(join(w.worktree_path, ".gitignore"));
      await symlink("ignore-rules", join(w.worktree_path, ".gitignore"));
      await expect(validateCandidate(researchTask(s), w, true)).rejects.toThrow(
        /regular file/,
      );
    },
  );
  it("treats .gitignore'd files as non-candidate content and protects ancestor records", async () => {
    const { s, w } = await preparedWorker();
    await writeFile(join(w.worktree_path, "src/ignored.js"), "cache output");
    const clean = await validateCandidate(researchTask(s), w);
    await rm(join(w.worktree_path, "src/ignored.js"));
    expect((await validateCandidate(researchTask(s), w)).code_hash).toBe(
      clean.code_hash,
    );
    const ancestor = "evo-abcdefghijkl";
    await mkdir(join(w.worktree_path, ancestor));
    await writeFile(join(w.worktree_path, ancestor, "report.md"), "overwrite");
    await expect(validateCandidate(researchTask(s), w, true)).rejects.toThrow(
      "Ancestor records",
    );
    git(w.worktree_path, "add", ancestor);
    git(w.worktree_path, "commit", "--quiet", "-m", "ancestor");
    await expect(validateCandidate(researchTask(s), w)).rejects.toThrow(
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
    git(w.worktree_path, "config", "core.autocrlf", "true");
    const report = experimentRelativePath(w) + "/report.md";
    await writeFile(
      join(w.worktree_path, report),
      "# Report\r\nMeasured result.\r\n",
    );
    git(w.worktree_path, "add", report);
    git(w.worktree_path, "commit", "--quiet", "-m", "report");
    expect(
      git(w.worktree_path, "diff", "--name-only", "HEAD", "--", report),
    ).toBe("");
    await expect(
      committedRecord(researchTask(s), w, "report.md"),
    ).resolves.toMatchObject({
      text: "# Report\nMeasured result.\n",
    });
    await writeFile(
      join(w.worktree_path, report),
      "# Report\r\nChanged result.\r\n",
    );
    await expect(
      committedRecord(researchTask(s), w, "report.md"),
    ).rejects.toThrow("report.md before completion");
    git(w.worktree_path, "update-index", "--assume-unchanged", "--", report);
    await expect(
      committedRecord(researchTask(s), w, "report.md"),
    ).rejects.toThrow("report.md before completion");
    git(w.worktree_path, "update-index", "--no-assume-unchanged", "--", report);
    git(w.worktree_path, "add", report);
    await expect(
      committedRecord(researchTask(s), w, "report.md"),
    ).rejects.toThrow("report.md before completion");
  });
  it("protects uncommitted assignment changes and preserves code hash across report-only commits", async () => {
    const { s, w } = await preparedWorker();
    const before = await validateCandidate(researchTask(s), w);
    await writeFile(
      join(w.worktree_path, experimentRelativePath(w), "assignment.md"),
      "changed",
    );
    await expect(validateCandidate(researchTask(s), w)).rejects.toThrow(
      "Commit implementation",
    );
    git(
      w.worktree_path,
      "restore",
      experimentRelativePath(w) + "/assignment.md",
    );
    await writeFile(
      join(w.worktree_path, experimentRelativePath(w), "report.md"),
      "Results",
    );
    git(w.worktree_path, "add", experimentRelativePath(w) + "/report.md");
    git(w.worktree_path, "commit", "--quiet", "-m", "report");
    const after = await validateCandidate(researchTask(s), w);
    expect(after.commit).not.toBe(before.commit);
    expect(after.code_hash).toBe(before.code_hash);
  });
});

describe("inherited experiment records", () => {
  it("keeps parent and grandparent records unchanged in independent child worktrees", async () => {
    const { s, w: parent } = await preparedWorker();
    const originalBranch = git(
      researchTask(s).repo,
      "symbolic-ref",
      "--short",
      "HEAD",
    );
    await writeFile(
      join(parent.worktree_path, experimentRelativePath(parent), "report.md"),
      "Parent result",
    );
    git(parent.worktree_path, "add", experimentRelativePath(parent));
    git(parent.worktree_path, "commit", "--quiet", "-m", "parent result");
    await validateCandidate(researchTask(s), parent);
    const child = worker(s, "nopqrstuvwxy");
    child.parent_worker_id = parent.worker_id;
    child.parent_commit = await head(parent.worktree_path);
    await createWorktree(researchTask(s), child);
    expect(git(child.worktree_path, "symbolic-ref", "--short", "HEAD")).toBe(
      "evo-" + child.worker_id,
    );
    expect(await head(child.worktree_path)).toBe(child.parent_commit);
    expect(git(parent.worktree_path, "symbolic-ref", "--short", "HEAD")).toBe(
      "evo-" + parent.worker_id,
    );
    expect(git(researchTask(s).repo, "symbolic-ref", "--short", "HEAD")).toBe(
      originalBranch,
    );
    await mkdir(join(child.worktree_path, experimentRelativePath(child)));
    await writeFile(
      join(child.worktree_path, experimentRelativePath(child), "assignment.md"),
      child.assignment.content,
    );
    await writeFile(
      join(child.worktree_path, experimentRelativePath(child), "report.md"),
      "Child result",
    );
    git(child.worktree_path, "add", experimentRelativePath(child));
    git(child.worktree_path, "commit", "--quiet", "-m", "child result");
    await expect(
      validateCandidate(researchTask(s), child),
    ).resolves.toHaveProperty("commit");
    const grandchild = worker(s, "opqrstuvwxyz");
    grandchild.parent_worker_id = child.worker_id;
    grandchild.parent_commit = await head(child.worktree_path);
    await createWorktree(researchTask(s), grandchild);
    await mkdir(
      join(grandchild.worktree_path, experimentRelativePath(grandchild)),
    );
    await writeFile(
      join(
        grandchild.worktree_path,
        experimentRelativePath(grandchild),
        "assignment.md",
      ),
      grandchild.assignment.content,
    );
    git(grandchild.worktree_path, "add", experimentRelativePath(grandchild));
    git(
      grandchild.worktree_path,
      "commit",
      "--quiet",
      "-m",
      "grandchild assignment",
    );
    await expect(
      validateCandidate(researchTask(s), grandchild),
    ).resolves.toHaveProperty("commit");
    expect(
      await readFile(
        join(
          grandchild.worktree_path,
          experimentRelativePath(parent),
          "report.md",
        ),
        "utf8",
      ),
    ).toBe("Parent result");
    expect(
      await readFile(
        join(
          grandchild.worktree_path,
          experimentRelativePath(child),
          "report.md",
        ),
        "utf8",
      ),
    ).toBe("Child result");
    expect(
      new Set([
        parent.worktree_path,
        child.worktree_path,
        grandchild.worktree_path,
      ]).size,
    ).toBe(3);
    await writeFile(
      join(
        grandchild.worktree_path,
        experimentRelativePath(parent),
        "report.md",
      ),
      "Altered ancestor",
    );
    git(grandchild.worktree_path, "add", experimentRelativePath(parent));
    git(grandchild.worktree_path, "commit", "--quiet", "-m", "mutate ancestor");
    await expect(
      validateCandidate(researchTask(s), grandchild),
    ).rejects.toThrow("Ancestor records are immutable");
  });
});
