import { useBaselineProject } from "../support/baseline-project.js";
import { resolve } from "node:path";
import type { Worker } from "../../src/protocol/index.js";
import { useWorkerProject } from "../support/worker-project.js";
import { git } from "../support/git.js";

import { validateWorktree } from "../../src/evaluation/worktree.js";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { researchTask } from "../../src/task/index.js";
import { experimentRelativePath } from "../../src/worker-paths.js";
import { createWorktree, head, onlyCompletionChanges } from "../../src/git.js";

const { preparedWorker, worker } = useWorkerProject();
const { fixture } = useBaselineProject();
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
  await expect(validateWorktree(w)).rejects.toThrow("Keep the worktree clean");
  git(w.worktree_path, "add", "src/model.js");
  git(w.worktree_path, "commit", "--quiet", "-m", "implementation");
  expect((await validateWorktree(w)).commit).toBe(await head(w.worktree_path));
});

it("leaves candidate path permissions to the Reviewer, including renames", async () => {
  const { w } = await preparedWorker();
  git(w.worktree_path, "mv", "src/protected.ts", "src/renamed.ts");
  git(w.worktree_path, "commit", "--quiet", "-m", "rename");
  await expect(validateWorktree(w)).resolves.toHaveProperty("commit");
});

it("accepts a tracked directory replaced by a regular file", async () => {
  const { w } = await preparedWorker();
  const source = join(w.worktree_path, "src");
  await rm(source, { recursive: true });
  await writeFile(source, "new implementation\n");
  git(w.worktree_path, "add", "-A", "--", "src");
  git(w.worktree_path, "commit", "--quiet", "-m", "replace source directory");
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
    await writeFile(join(w.worktree_path, "ignore-rules"), "/.evoresearch/\n");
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
  await expect(validateWorktree(w)).rejects.toThrow(
    "Baseline and ancestor records are read-only",
  );
  git(w.worktree_path, "add", ancestor);
  git(w.worktree_path, "commit", "--quiet", "-m", "ancestor");
  await expect(validateWorktree(w)).rejects.toThrow(
    "Baseline and ancestor records are read-only",
  );
});

it("protects uncommitted assignment changes and permits report-only finalization", async () => {
  const { w } = await preparedWorker();
  const before = await validateWorktree(w);
  await writeFile(
    join(w.worktree_path, experimentRelativePath(w), "assignment.md"),
    "changed",
  );
  await expect(validateWorktree(w)).rejects.toThrow("Keep the worktree clean");
  git(w.worktree_path, "restore", experimentRelativePath(w) + "/assignment.md");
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
  await expect(validateWorktree(grandchild)).resolves.toHaveProperty("commit");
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
    join(grandchild.worktree_path, experimentRelativePath(parent), "report.md"),
    "Altered ancestor",
  );
  git(grandchild.worktree_path, "add", experimentRelativePath(parent));
  git(grandchild.worktree_path, "commit", "--quiet", "-m", "mutate ancestor");
  await expect(validateWorktree(grandchild)).rejects.toThrow(
    "Baseline and ancestor records are read-only",
  );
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

it("protects inherited baseline files from Worker edits", async () => {
  const f = await fixture();
  const w = {
    worker_id: "abcdefghijkl",
    worktree_path: join(f.repo, ".evoresearch", "worker"),
    branch: "evo-abcdefghijkl",
    experiment_path: resolve(
      join(f.repo, ".evoresearch", "worker"),
      "evo-abcdefghijkl",
    ),
    parent_commit: await head(f.repo),
  } as Worker;
  await createWorktree(f.task, w);
  await writeFile(join(w.worktree_path, f.branch, "result.json"), "tampered");
  await expect(validateWorktree(w)).rejects.toThrow(
    "Baseline and ancestor records are read-only",
  );
});
