import { lstat, mkdtemp, open, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commitIdentity, git, head, readAt, safePath } from "../git.js";
import type { Evaluation, Worker } from "../protocol/index.js";
import { executeCommand, spawnCommand } from "../resources/commands.js";
import { fail } from "../util.js";
import { isAncestor } from "./run-files.js";
import { runDirectories } from "../worker-paths.js";

/** A real Git reference keeps both the outputs and their code ancestor reachable. */
export function runOutputRef(run: Evaluation): string {
  if (
    ![run.research_id, run.worker_id].every((id) =>
      /^[a-z0-9_-]+$/i.test(id),
    ) ||
    !Number.isSafeInteger(run.run_number) ||
    run.run_number < 1
  )
    fail("Invalid run archive identity");
  return `refs/evoresearch/runs/${run.research_id}/${run.worker_id}/${run.run_number}`;
}

/** Verify recorded output commits before inheriting an approval. */
export async function validateRunOutputCommit(
  worker: Worker,
  run: Evaluation,
  saved: string,
  repo = worker.worktree_path,
): Promise<string> {
  const [directory] = runDirectories(worker, [run]);
  if (!directory || worker.research_id !== run.research_id)
    fail("Run belongs to another Worker");
  const ancestry = (
    await git(repo, ["rev-list", "--parents", "-n", "1", saved])
  )
    .trim()
    .split(" ");
  if (ancestry.length !== 2)
    fail("Saved run must have exactly one parent commit");
  const parent = ancestry[1]!;
  if (!(await isAncestor(repo, run.code_commit, parent)))
    fail("Saved run does not descend from its approved code commit");
  const paths = (
    await git(repo, [
      "diff-tree",
      "--no-commit-id",
      "--name-only",
      "--no-renames",
      "-r",
      "-z",
      parent,
      saved,
    ])
  )
    .split("\0")
    .filter(Boolean);
  if (!paths.length || paths.some((path) => !path.startsWith(directory + "/")))
    fail("Saved run commit changes files outside its run directory");
  return parent;
}

async function assertRegularFiles(root: string, path: string): Promise<number> {
  const absolute = await safePath(root, path);
  const stat = await lstat(absolute);
  if (stat.isSymbolicLink())
    fail("Run outputs must not contain symbolic links: " + path);
  if (stat.isFile()) return 1;
  if (!stat.isDirectory()) fail("Run outputs must be regular files: " + path);
  let count = 0;
  for (const name of await readdir(absolute))
    count += await assertRegularFiles(root, path + "/" + name);
  return count;
}

/** Archive a finished run with a validated worktree before releasing its write freeze. Never stages other files. */
export async function archiveRunOutputs(
  worker: Worker,
  run: Evaluation,
  launchHead: string,
): Promise<string | null> {
  const [directory] = runDirectories(worker, [run]);
  if (!directory || worker.research_id !== run.research_id)
    fail("Run belongs to another Worker");
  const cwd = worker.worktree_path;
  const ref = runOutputRef(run);
  const branch = (await git(cwd, ["symbolic-ref", "--short", "HEAD"])).trim();
  if (branch !== worker.branch)
    fail("Worker branch changed during the experiment");
  let exists = false;
  try {
    await git(cwd, ["rev-parse", "--verify", "--quiet", ref]);
    exists = true;
  } catch (error) {
    if ((error as { code?: unknown }).code !== 1) throw error;
  }
  if (exists)
    fail("Run output reference already exists; saving will not be retried");
  if ((await head(cwd)) !== launchHead)
    fail("HEAD changed during the experiment; cannot save run outputs");
  if (
    (
      await git(cwd, ["ls-tree", launchHead, "--", ":(literal)" + directory])
    ).trim()
  )
    fail("Run directory already existed at the launch HEAD");
  try {
    await lstat(join(cwd, directory));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (!(await assertRegularFiles(cwd, directory))) return null;
  const temporary = await mkdtemp(join(tmpdir(), "evoresearch-run-index-"));
  const env = { ...process.env, GIT_INDEX_FILE: join(temporary, "index") };
  const indexedGit = async (args: string[]) =>
    (
      await executeCommand("git", args, {
        cwd,
        env,
        maxBuffer: 32 * 1024 * 1024,
      })
    ).stdout;
  try {
    await indexedGit(["read-tree", launchHead]);
    // -f records all outputs even when a general repository ignore rule matches.
    await indexedGit(["add", "-f", "--", ":(literal)" + directory]);
    const tree = (await indexedGit(["write-tree"])).trim();
    const entries = (
      await git(cwd, [
        "ls-tree",
        "-r",
        "-z",
        tree,
        "--",
        ":(literal)" + directory,
      ])
    )
      .split("\0")
      .filter(Boolean);
    if (
      !entries.length ||
      entries.some((entry) => !/^100(?:644|755) blob /.test(entry))
    )
      fail(
        "Run output must contain regular files, not nested repositories or links",
      );
    const commit = (
      await git(cwd, [
        ...(await commitIdentity(cwd)),
        "commit-tree",
        tree,
        "-p",
        launchHead,
        "-m",
        `Save run-${run.run_number} outputs for Worker ${worker.worker_id}`,
      ])
    ).trim();
    // Keep saved outputs reachable after a later reset. Failed saves are not resumed.
    await git(cwd, ["update-ref", ref, commit, "0".repeat(commit.length)]);
    await finishArchive(cwd, worker.branch, directory, launchHead, commit);
    return commit;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

async function finishArchive(
  cwd: string,
  branch: string,
  directory: string,
  parent: string,
  output: string,
): Promise<void> {
  const stagedSinceParent = await git(cwd, [
    "diff",
    "--cached",
    "--name-only",
    "-z",
    parent,
    "--",
    ":(literal)" + directory,
  ]);
  if (
    stagedSinceParent &&
    (await git(cwd, [
      "diff",
      "--cached",
      "--name-only",
      "-z",
      output,
      "--",
      ":(literal)" + directory,
    ]))
  )
    fail(
      "Staged run files changed while saving outputs",
    );
  const current = await head(cwd);
  if (current !== parent) fail("HEAD moved away from the run being saved");
  await git(cwd, ["update-ref", "refs/heads/" + branch, output, parent]);
  // This updates only the run's index entries. Code and unrelated staging survive unchanged.
  await git(cwd, ["reset", "--quiet", output, "--", ":(literal)" + directory]);
}

function archivedPath(
  worker: Worker,
  run: Evaluation,
  filename: string,
): string {
  if (
    !filename ||
    filename.includes("/") ||
    filename.includes("\\") ||
    filename === "." ||
    filename === ".."
  )
    fail("Invalid run output filename");
  const [directory] = runDirectories(worker, [run]);
  if (!directory || !run.output_commit) fail("Run outputs have not been saved");
  return directory + "/" + filename;
}

/** Small structured output, with Git LFS content resolved rather than returning its pointer. */
export async function readRunFile(
  repo: string,
  worker: Worker,
  run: Evaluation,
  filename: string,
): Promise<string> {
  const path = archivedPath(worker, run, filename);
  const text = await readAt(repo, run.output_commit!, path);
  const oid = lfsOid(text);
  if (!oid) return text;
  const content = await localLfsTail(repo, oid, 32 * 1024 * 1024);
  if (content.size > content.tail.length)
    fail("Run output is too large to read as structured text");
  return content.tail.toString("utf8");
}

function lfsOid(text: string): string | undefined {
  return /^version https:\/\/git-lfs.github.com\/spec\/v1\r?\noid sha256:([a-f0-9]{64})\r?\nsize \d+\r?\n?$/.exec(
    text,
  )?.[1];
}

/** Read archived logs after a reset, without loading an unbounded log into memory. */
export async function readRunLog(
  repo: string,
  worker: Worker,
  run: Evaluation,
  limit = 1024 * 1024,
): Promise<string> {
  if (!Number.isSafeInteger(limit) || limit < 1) fail("Invalid log limit");
  const path = archivedPath(worker, run, "execution.log");
  const object = (
    await git(repo, ["rev-parse", run.output_commit + ":" + path])
  ).trim();
  const { tail, size } = await commandTail(
    repo,
    ["cat-file", "blob", object],
    Math.max(limit, 1024),
  );
  const oid = size <= 1024 ? lfsOid(tail.toString("utf8")) : undefined;
  if (!oid)
    return tailText(
      tail.subarray(Math.max(0, tail.length - limit)),
      size,
      limit,
    );
  const content = await localLfsTail(repo, oid, limit);
  return tailText(content.tail, content.size, limit);
}

/** Read only locally archived objects; viewing a log must never download from a remote. */
async function localLfsTail(
  repo: string,
  oid: string,
  limit: number,
): Promise<{ tail: Buffer; size: number }> {
  const environment = await git(repo, ["lfs", "env"]);
  const media = /^LocalMediaDir=(.*)$/m
    .exec(environment)?.[1]
    ?.replace(/\r$/, "");
  if (!media) fail("Git LFS did not report its local object directory");
  const file = await open(
    join(media, oid.slice(0, 2), oid.slice(2, 4), oid),
    "r",
  );
  try {
    const size = (await file.stat()).size;
    const tail = Buffer.alloc(Math.min(size, limit));
    let offset = 0;
    while (offset < tail.length) {
      const { bytesRead } = await file.read(
        tail,
        offset,
        tail.length - offset,
        size - tail.length + offset,
      );
      if (!bytesRead) fail("Local archived log is incomplete");
      offset += bytesRead;
    }
    return { tail, size };
  } finally {
    await file.close();
  }
}

function tailText(buffer: Buffer, size: number, limit: number): string {
  const text = buffer.toString("utf8");
  return size > limit ? text.slice(text.indexOf("\n") + 1) : text;
}

function commandTail(
  repo: string,
  args: string[],
  limit: number,
): Promise<{ tail: Buffer; size: number }> {
  return new Promise((resolve, reject) => {
    const child = spawnCommand("git", args, { cwd: repo });
    child.stdin!.on("error", reject);
    child.stdin!.end();
    let tail: Buffer = Buffer.alloc(0),
      size = 0,
      error = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      size += chunk.length;
      tail = Buffer.concat([tail, chunk]);
      if (tail.length > limit) tail = tail.subarray(tail.length - limit);
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      error = (error + chunk.toString()).slice(-4096);
    });
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve({ tail, size })
        : reject(new Error("Cannot read archived log: " + error)),
    );
  });
}
