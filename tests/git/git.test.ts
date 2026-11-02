import { validateWorktree } from "../../src/evaluation/worktree.js";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { mergeConfig } from "../../src/config/index.js";
import {
  researchFixtureDocuments,
  researchSpecFixture,
} from "../../src/dev/fixture-spec.js";
import type { Research, Worker } from "../../src/protocol/index.js";
import { researchTask } from "../../src/task/index.js";
import { experimentRelativePath } from "../../src/worker-paths.js";
import { baselineFixture } from "../support/baseline.js";
const roots: string[] = [];
async function directory() {
  const root = await mkdtemp(join(tmpdir(), "evo-review-"));
  roots.push(root);
  return root;
}
afterEach(async () => {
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
    supervisor_url: null,
    supervisor_instance_id: null,
    supervisor_pid: null,
    supervisor_start_identity: null,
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
function worker(s: Research, workerId = "a01b89cdefgh"): Worker {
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

    report: null,
    result: null,
    session: null,
    researcher_session_snapshot: null,
    last_error: null,
  };
}

import { execFileSync } from "node:child_process";
import {
  committedRecord,
  createWorktree,
  removeWorkerWorktree,
  head,
  onlyCompletionChanges,
  readAt,
  readCommittedText,
  researchStateIgnored,
  safePath,
} from "../../src/git.js";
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

it("removes both Git registration and branch when a Worker path goes through a directory link", async () => {
  const { root, repo, commit } = await repository();
  const actual = join(root, "actual"),
    alias = join(root, "alias");
  await mkdir(actual);
  await symlink(
    actual,
    alias,
    process.platform === "win32" ? "junction" : "dir",
  );
  const task = researchTask(research(repo, "abcdefghijkl", commit));
  const w = {
    ...worker(research(repo, "abcdefghijkl", commit)),
    worktree_path: join(alias, "worker"),
  };
  await createWorktree(task, w);
  await removeWorkerWorktree(task, w);
  expect(
    git(repo, "for-each-ref", "--format=%(refname)", "refs/heads/" + w.branch),
  ).toBe("");
  expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(
    "actual/worker",
  );
  await expect(readFile(join(actual, "worker", ".git"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("resolves committed LFS text locally without changing raw reads or fetching missing objects", async () => {
  const { repo } = await repository();
  git(repo, "lfs", "install", "--local");
  await writeFile(
    join(repo, ".gitattributes"),
    "*.json filter=lfs diff=lfs merge=lfs -text\n",
  );
  const text = '{"measurement": 1}\n';
  await writeFile(join(repo, "document.json"), text);
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "save structured text with LFS");
  const commit = await head(repo);
  const pointer = await readAt(repo, commit, "document.json");
  expect(pointer).toContain("version https://git-lfs.github.com/spec/v1");
  expect(await readCommittedText(repo, commit, "document.json")).toBe(text);

  const oid = /oid sha256:([a-f0-9]{64})/.exec(pointer)![1]!;
  const media = /^LocalMediaDir=(.*)$/m.exec(git(repo, "lfs", "env"))![1]!;
  await rm(join(media, oid.slice(0, 2), oid.slice(2, 4), oid));
  git(repo, "config", "lfs.url", "http://127.0.0.1:1/never-fetch");
  await expect(
    readCommittedText(repo, commit, "document.json"),
  ).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await readFile(join(repo, "document.json"), "utf8")).toBe(text);
  expect(await readAt(repo, commit, "document.json")).toBe(pointer);
});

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
    const { w } = await preparedWorker();
    w.parent_commit = "f".repeat(40);
    await expect(validateWorktree(w)).rejects.toMatchObject({
      code: 128,
    });
  });
  it.each(["another-branch", "detached"])(
    "rejects a Worker on %s even when its code is unchanged",
    async (target) => {
      const { w } = await preparedWorker();
      if (target === "detached") git(w.worktree_path, "switch", "--detach");
      else git(w.worktree_path, "switch", "-c", target);
      await expect(validateWorktree(w)).rejects.toThrow(
        "Worker must stay on branch " + w.branch,
      );
      git(w.worktree_path, "switch", w.branch);
      await expect(validateWorktree(w)).resolves.toHaveProperty("commit");
    },
  );
  it("creates a separate worktree and accepts only committed allowed changes", async () => {
    const { w } = await preparedWorker();
    expect(git(w.worktree_path, "symbolic-ref", "--short", "HEAD")).toBe(
      "evo-" + w.worker_id,
    );
    await writeFile(
      join(w.worktree_path, "src/model.js"),
      'console.log("improved");\n',
    );
    await expect(validateWorktree(w)).rejects.toThrow(
      "Keep the worktree clean",
    );
    git(w.worktree_path, "add", "src/model.js");
    git(w.worktree_path, "commit", "--quiet", "-m", "implementation");
    expect((await validateWorktree(w)).commit).toBe(
      await head(w.worktree_path),
    );
  });
  it("leaves candidate path permissions to the Reviewer, including renames", async () => {
    const { w } = await preparedWorker();
    git(w.worktree_path, "mv", "src/protected.ts", "src/renamed.ts");
    git(w.worktree_path, "commit", "--quiet", "-m", "rename");
    await expect(validateWorktree(w)).resolves.toHaveProperty("commit");
  });
  it("rejects a worktree whose gitignore no longer hides research state", async () => {
    const { w } = await preparedWorker();
    await writeFile(join(w.worktree_path, ".gitignore"), "src/ignored.js\n");
    await expect(validateWorktree(w)).rejects.toThrow(
      /must ignore \/\.evoresearch\//,
    );
  });
  it.skipIf(process.platform === "win32")(
    "rejects a symlinked worktree gitignore",
    async () => {
      const { w } = await preparedWorker();
      await writeFile(
        join(w.worktree_path, "ignore-rules"),
        "/.evoresearch/\n",
      );
      await rm(join(w.worktree_path, ".gitignore"));
      await symlink("ignore-rules", join(w.worktree_path, ".gitignore"));
      await expect(validateWorktree(w)).rejects.toThrow(/regular file/);
    },
  );
  it("treats .gitignore'd files as non-candidate content and protects ancestor records", async () => {
    const { w } = await preparedWorker();
    await writeFile(join(w.worktree_path, "src/ignored.js"), "cache output");
    const clean = await validateWorktree(w);
    await rm(join(w.worktree_path, "src/ignored.js"));
    expect((await validateWorktree(w)).commit).toBe(clean.commit);
    const ancestor = "evo-abcdefghijkl";
    await mkdir(join(w.worktree_path, ancestor));
    await writeFile(join(w.worktree_path, ancestor, "report.md"), "overwrite");
    await expect(validateWorktree(w)).rejects.toThrow("Ancestor records");
    git(w.worktree_path, "add", ancestor);
    git(w.worktree_path, "commit", "--quiet", "-m", "ancestor");
    await expect(validateWorktree(w)).rejects.toThrow("Ancestor records");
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
    ).rejects.toThrow("report.md before continuing");
    git(w.worktree_path, "update-index", "--assume-unchanged", "--", report);
    await expect(
      committedRecord(researchTask(s), w, "report.md"),
    ).rejects.toThrow("report.md before continuing");
    git(w.worktree_path, "update-index", "--no-assume-unchanged", "--", report);
    git(w.worktree_path, "add", report);
    await expect(
      committedRecord(researchTask(s), w, "report.md"),
    ).rejects.toThrow("report.md before continuing");
  });
  it("protects uncommitted assignment changes and permits report-only finalization", async () => {
    const { w } = await preparedWorker();
    const before = await validateWorktree(w);
    await writeFile(
      join(w.worktree_path, experimentRelativePath(w), "assignment.md"),
      "changed",
    );
    await expect(validateWorktree(w)).rejects.toThrow(
      "Keep the worktree clean",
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
    const after = await validateWorktree(w);
    expect(after.commit).not.toBe(before.commit);
    expect(await onlyCompletionChanges(w, before.commit, after.commit)).toBe(
      true,
    );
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
    await validateWorktree(parent);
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
    await expect(validateWorktree(child)).resolves.toHaveProperty("commit");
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
    await expect(validateWorktree(grandchild)).resolves.toHaveProperty(
      "commit",
    );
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
    await expect(validateWorktree(grandchild)).rejects.toThrow(
      "Ancestor records are immutable",
    );
  });
});

it("does not let ignore rules hide uncommitted experiment evidence from review or completion", async () => {
  const { w } = await preparedWorker();
  const run = experimentRelativePath(w) + "/run-1";
  await writeFile(
    join(w.worktree_path, ".gitignore"),
    "/.evoresearch/\n*.pt\n",
  );
  git(w.worktree_path, "add", ".gitignore");
  git(w.worktree_path, "commit", "-qm", "project ignores checkpoints");
  await mkdir(join(w.worktree_path, run));
  await writeFile(join(w.worktree_path, run, "checkpoint.pt"), "must be saved");
  await expect(validateWorktree(w, [run])).resolves.toHaveProperty("commit");
  await expect(validateWorktree(w)).rejects.toThrow("run-1/checkpoint.pt");
});

it.each(["src/model.js", "old-evidence"])(
  "detects both sides when %s is moved into a writable run",
  async (source) => {
    const { w } = await preparedWorker();
    const currentRun = experimentRelativePath(w) + "/run-2";
    if (source === "old-evidence") {
      source = experimentRelativePath(w) + "/run-1/metrics.json";
      await mkdir(join(w.worktree_path, experimentRelativePath(w), "run-1"));
      await writeFile(join(w.worktree_path, source), "{}");
      git(w.worktree_path, "add", source);
      git(w.worktree_path, "commit", "-qm", "preserve prior run");
    }
    await mkdir(join(w.worktree_path, currentRun));
    git(w.worktree_path, "mv", source, currentRun + "/moved");
    await expect(validateWorktree(w, [currentRun])).rejects.toThrow(source);
  },
);

it("allows completion records but rejects implementation edits followed by reverts", async () => {
  const { w } = await preparedWorker();
  const before = await head(w.worktree_path);
  const directory = experimentRelativePath(w);
  for (const name of ["report.md", "result.json"]) {
    await writeFile(join(w.worktree_path, directory, name), "record");
    git(w.worktree_path, "add", directory);
    git(w.worktree_path, "commit", "-qm", "save completion record");
  }
  git(
    w.worktree_path,
    "commit",
    "--allow-empty",
    "-qm",
    "empty evidence checkpoint",
  );
  const saved = await head(w.worktree_path);
  expect(await onlyCompletionChanges(w, before, saved)).toBe(true);
  expect(await onlyCompletionChanges(w, saved, saved)).toBe(true);
  await writeFile(join(w.worktree_path, "src/model.js"), "changed");
  git(w.worktree_path, "add", "src/model.js");
  git(w.worktree_path, "commit", "-qm", "change implementation");
  git(
    w.worktree_path,
    "restore",
    "--source=" + saved,
    "--staged",
    "--worktree",
    "src/model.js",
  );
  git(w.worktree_path, "commit", "-qm", "restore implementation");
  expect(
    await onlyCompletionChanges(w, before, await head(w.worktree_path)),
  ).toBe(false);
  expect(
    await onlyCompletionChanges(w, await head(w.worktree_path), before),
  ).toBe(false);
});

it("rejects merged completion histories even when only the report changed", async () => {
  const { w } = await preparedWorker();
  const before = await head(w.worktree_path);
  const report = experimentRelativePath(w) + "/report.md";
  git(w.worktree_path, "switch", "-c", "evidence-side");
  await writeFile(join(w.worktree_path, report), "report");
  git(w.worktree_path, "add", report);
  git(w.worktree_path, "commit", "-qm", "side report");
  git(w.worktree_path, "switch", w.branch);
  git(
    w.worktree_path,
    "merge",
    "--no-ff",
    "-qm",
    "merge evidence",
    "evidence-side",
  );
  expect(
    await onlyCompletionChanges(w, before, await head(w.worktree_path)),
  ).toBe(false);
});

it.skipIf(process.platform === "win32")(
  "rejects linked artifacts before and after commit while allowing internal source links",
  async () => {
    const { w } = await preparedWorker();
    await writeFile(
      join(w.worktree_path, ".gitignore"),
      "/.evoresearch/\ncache/\n",
    );
    await symlink("model.js", join(w.worktree_path, "src/model-alias.js"));
    git(w.worktree_path, "add", ".gitignore", "src/model-alias.js");
    git(w.worktree_path, "commit", "-qm", "source link and ignored cache");
    await expect(validateWorktree(w)).resolves.toHaveProperty("commit");
    await mkdir(join(w.worktree_path, "cache"));
    await writeFile(
      join(w.worktree_path, "cache/checkpoint.pt"),
      "checkpoint bytes",
    );
    const run = experimentRelativePath(w) + "/run-1";
    await mkdir(join(w.worktree_path, run));
    await symlink(
      "../../cache/checkpoint.pt",
      join(w.worktree_path, run, "checkpoint.pt"),
    );
    await expect(validateWorktree(w, [run])).rejects.toThrow(
      "Worker record files must not be symlinks",
    );
    git(w.worktree_path, "add", run);
    git(w.worktree_path, "commit", "-qm", "only a link was archived");
    await expect(validateWorktree(w)).rejects.toThrow(
      "Worker record files must not be symlinks",
    );
    git(w.worktree_path, "rm", run + "/checkpoint.pt");
    git(w.worktree_path, "commit", "-qm", "remove invalid link");
    await symlink(
      "../cache",
      join(w.worktree_path, experimentRelativePath(w), "run-2"),
    );
    git(w.worktree_path, "add", experimentRelativePath(w) + "/run-2");
    git(w.worktree_path, "commit", "-qm", "linked run directory");
    await expect(validateWorktree(w)).rejects.toThrow(
      "Worker record files must not be symlinks",
    );
  },
);

it("rejects staged changes even when the worktree content was restored to HEAD", async () => {
  const { w } = await preparedWorker();
  const path = join(w.worktree_path, "src/model.js");
  const original = await readFile(path, "utf8");
  await writeFile(path, "staged unreviewed implementation\n");
  git(w.worktree_path, "add", "src/model.js");
  await writeFile(path, original);
  expect(git(w.worktree_path, "diff", "HEAD", "--", "src/model.js")).toBe("");
  await expect(validateWorktree(w)).rejects.toThrow("src/model.js");
});
