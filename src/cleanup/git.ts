import { execFile } from "node:child_process";
import { lstat, realpath, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { lfsOid } from "../git-lfs.js";
import { git } from "../git.js";
import { fail } from "../util.js";

const exec = promisify(execFile);

// Use stdin for long lists of revisions and refs, including on Windows.
async function batch(repo: string, args: string[], lines: string[]) {
  const task = exec("git", ["--no-replace-objects", ...args], {
    cwd: repo,
    encoding: "buffer",
    maxBuffer: 64 * 1024 * 1024,
  });
  task.child.stdin!.on("error", (error) => {
    if ((error as NodeJS.ErrnoException).code !== "EPIPE") task.child.kill();
  });
  task.child.stdin!.end(lines.join("\n") + "\n");
  return (await task).stdout;
}

export type Ref = { name: string; oid: string };
export type Checkout = { path: string; head: string; present: boolean };

export async function removeRefs(repo: string, refs: Ref[]) {
  if (!refs.length) return;
  // Removing large checkouts can take a while. Unlike git branch -D,
  // update-ref would also delete a branch checked out during that time.
  const trees = await git(repo, ["worktree", "list", "--porcelain", "-z"]);
  const checkedOut = new Set(
    trees.split("\0").filter((field) => field.startsWith("branch ")),
  );
  for (const { name } of refs)
    if (checkedOut.has("branch " + name))
      fail(
        `Branch ${name} is now checked out. Switch away from it and retry cleanup.`,
      );
  // One transaction. Abort if a branch or run ref has moved since confirmation.
  await batch(
    repo,
    ["update-ref", "--no-deref", "--stdin"],
    [
      "start",
      ...refs.map(({ name, oid }) => `delete ${name} ${oid}`),
      "prepare",
      "commit",
    ],
  );
}

// Git LFS pointers are small text blobs. Compare content OIDs, not paths or
// Git blob IDs: different pointers may refer to the same local object.
async function lfsObjects(repo: string, revisions?: string[]) {
  const args = [
    "rev-list",
    "--objects",
    "--no-object-names",
    "--filter=object:type=blob",
    "--filter=blob:limit=1024",
    "--filter-provided-objects",
  ];
  const blobs = revisions
    ? await batch(repo, [...args, "--stdin"], revisions)
    : await batch(
        repo,
        [...args, "--all", "--indexed-objects", "--reflog"],
        [],
      );
  const ids = blobs.toString("ascii").trim().split("\n").filter(Boolean);
  const objects = new Set<string>();
  for (let i = 0; i < ids.length; i += 4096) {
    const chunk = ids.slice(i, i + 4096);
    const contents = await batch(repo, ["cat-file", "--batch"], chunk);
    let offset = 0;
    for (const id of chunk) {
      const end = contents.indexOf(10, offset);
      const header = contents.toString("ascii", offset, end);
      const match = /^[0-9a-f]+ blob (\d+)$/.exec(header);
      if (end === -1 || !match || !header.startsWith(id + " "))
        fail("Cannot verify Git objects for LFS cleanup.");
      offset = end + 1;
      const size = Number(match[1]);
      const text = contents.toString("utf8", offset, offset + size);
      offset += size + 1;
      if (contents[offset - 1] !== 10)
        fail("Incomplete Git object during LFS cleanup.");
      // Only delete standard pointers. Also protect extended and legacy pointers.
      const oid = revisions
        ? lfsOid(text)
        : /^oid sha256:([0-9a-f]{64})\r?$/m.exec(text)?.[1];
      if (oid) objects.add(oid);
    }
  }
  return objects;
}

async function standardStorage(repo: string, folder: string) {
  const media = /^LocalMediaDir=(.*)$/m
    .exec(await git(repo, ["lfs", "env"]))?.[1]
    ?.replace(/\r$/, "");
  return (
    !!media && resolve(media) === folder && (await realpath(folder)) === folder
  );
}

// A reset can leave a commit reachable only through the Worker branch's
// reflog, even after automatic worktree removal. Read just those reflogs.
async function workerHistory(repo: string, refs: Ref[]) {
  const tips = new Set(refs.map((ref) => ref.oid));
  const branches = refs
    .filter((r) => r.name.startsWith("refs/heads/"))
    .map((r) => r.name);
  if (branches.length) {
    const log = await batch(
      repo,
      ["rev-list", "--walk-reflogs", "--stdin"],
      branches,
    );
    for (const oid of log.toString("ascii").split("\n")) if (oid) tips.add(oid);
  }
  return tips;
}

// git add writes the LFS content before the first commit. Only inspect
// changed index entries so large inherited trees aren't scanned per Worker.
async function stagedBlobs(tree: Checkout) {
  const diff = await git(tree.path, [
    "diff-index",
    "--cached",
    "--raw",
    "--no-abbrev",
    "--no-renames",
    "--ignore-submodules=all",
    "-z",
    tree.head,
    "--",
  ]);
  const fields = diff.split("\0");
  const blobs = [];
  // Each raw record is a header followed by a NUL-delimited filename.
  for (let i = 0; i < fields.length - 1; i += 2) {
    const [, mode, , oid] = fields[i]!.split(" ");
    if (mode?.startsWith("100") && oid && !/^0+$/.test(oid)) blobs.push(oid);
  }
  return blobs;
}

export async function planLfs(
  repo: string,
  common: string,
  { refs, checkouts }: { refs: Ref[]; checkouts: Checkout[] },
  baselines: string[],
) {
  if (!refs.length) return;
  const folder = join(common, "lfs", "objects");
  if (
    !(await lstat(folder).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    }))
  )
    return;
  // A custom cache can be shared across otherwise unrelated repositories.
  if (!(await standardStorage(repo, folder))) return { skipped: true as const };
  const tips = await workerHistory(repo, refs);
  for (const tree of checkouts) {
    if (!tree.present) continue;
    for (const blob of await stagedBlobs(tree)) tips.add(blob);
  }
  const candidates = await lfsObjects(repo, [
    ...tips,
    ...[...new Set(baselines)].map((oid) => "^" + oid),
  ]);
  return { skipped: false as const, folder, candidates };
}

export async function cleanLfs(
  repo: string,
  plan: Awaited<ReturnType<typeof planLfs>>,
) {
  if (!plan || plan.skipped || !plan.candidates.size) return 0;
  // Compute reachability *after* removing the selected worktrees and refs.
  // Retain every object used by any remaining ref, reflog, checkout or index.
  const protectedObjects = await lfsObjects(repo);
  if (!(await standardStorage(repo, plan.folder)))
    fail("Git LFS storage changed during cleanup.");
  let removed = 0;
  for (const oid of plan.candidates) {
    if (protectedObjects.has(oid)) continue;
    const path = join(plan.folder, oid.slice(0, 2), oid.slice(2, 4), oid);
    try {
      if ((await realpath(path)) !== path) continue;
      await unlink(path);
      removed++;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return removed;
}
