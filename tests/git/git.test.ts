import { useWorkerProject } from "../support/worker-project.js";
import { git } from "../support/git.js";

import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { researchTask } from "../../src/task/index.js";
import { experimentRelativePath } from "../../src/worker-paths.js";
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

const { directory, repository, preparedWorker, research, worker } =
  useWorkerProject();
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

it("rejects symlink escape even when the target does not exist", async () => {
  const root = await directory();
  await symlink("/not-present-outside-file", join(root, "link"));
  await expect(safePath(root, "link")).rejects.toThrow("Symlink escapes");
  await expect(safePath(root, "/not-present-outside-file")).rejects.toThrow(
    `Path escapes workspace: /not-present-outside-file. Use a path inside ${root}.`,
  );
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
  await expect(safePath(root, "../outside", false)).rejects.toThrow("escapes");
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

it("separates missing assignment diagnostics from the recovery instructions", async () => {
  const { s, w } = await preparedWorker();
  await rm(join(w.experiment_path, "assignment.md"), { force: true });
  await expect(
    committedRecord(researchTask(s), w, "assignment.md"),
  ).rejects.toThrow(
    /Cannot read committed .*assignment\.md\.[^]*\n<raw_error>\nENOENT[^]*\n<\/raw_error>$/,
  );
});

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
