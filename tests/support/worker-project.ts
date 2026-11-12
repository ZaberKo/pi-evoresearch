import { git } from "./git.js";
import { researchFixture, workerFixture } from "./research.js";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";

import type { Research } from "../../src/protocol/index.js";
import { researchTask } from "../../src/task/index.js";
import { experimentRelativePath } from "../../src/worker-paths.js";

import { createWorktree } from "../../src/git.js";

/** Own Git repositories for low-level Git and Worker worktree checks. */
export function useWorkerProject() {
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

  const research = researchFixture;
  const worker = (s: Research, id = "a01b89cdefgh") => workerFixture(s, id);

  async function repository() {
    const root = await directory(),
      repo = join(root, "repo");
    await mkdir(join(repo, "src"), { recursive: true });
    git(repo, "init", "--quiet");
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "test@example.invalid");
    await writeFile(join(repo, "src/model.js"), 'console.log("initial");\n');
    await writeFile(join(repo, "src/protected.ts"), "// protected\n");
    await writeFile(
      join(repo, ".gitignore"),
      "src/ignored.js\n.evoresearch/\n",
    );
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
  return { directory, repository, preparedWorker, research, worker };
}
