import { lstat, realpath, rm, rmdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { eq } from "drizzle-orm";
import { checkCleanupAttachment } from "../attachment.js";
import { checkProject } from "../client.js";
import { git, repositoryRoot } from "../git.js";
import type { Research } from "../protocol/index.js";
import { executionProcessState } from "../resources/process-group.js";
import { Store } from "../store/index.js";
import { PopulationReader } from "../store/population.js";
import { workers } from "../store/schema.js";
import { requireSupervisorCommandCleanup } from "../supervisor/processes.js";
import {
  claimCleanup,
  projectIdentity,
  recordProjectCleanup,
} from "../supervisor/project.js";
import { listRoleRuntimes } from "../supervisor/role-runtime.js";
import { researchTask } from "../task/index.js";
import { workerPaths } from "../worker-paths.js";
import { errorMessage, fail, inside } from "../util.js";
import {
  cleanLfs,
  planLfs,
  removeRefs,
  type Checkout,
  type Ref,
} from "./git.js";

type Select = (title: string, choices: string[]) => Promise<string | undefined>;
const idPattern = /^[a-z0-9]{12}$/;

async function directory(path: string) {
  const stat = await lstat(path).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!stat) return false;
  if (!stat.isDirectory() || (await realpath(path)) !== path)
    fail(`Cannot clean a linked or unexpected directory: ${path}`);
  return true;
}

async function localResearch(repo: string, db: string) {
  const records = await checkProject(repo, db);
  for (const { research, owner } of records) {
    if (
      owner !== "stopped" ||
      research.status !== "stopped" ||
      research.supervisor_pid !== null
    )
      fail(
        `Stop research ${research.research_id} before cleaning this Git project.`,
      );
  }
  return records.map(({ research }) => research);
}

async function checkStopped(store: Store, ids: Set<string>, local: Research[]) {
  // An intervening fork directory may have been removed manually.
  for (const { research_id } of local) {
    if (ids.has(research_id)) continue;
    const source = new PopulationReader(store, research_id)
      .ancestorIds()
      .find((id) => ids.has(id));
    if (source)
      fail(
        `Research ${research_id} still depends on ${source}. Clean the fork first or select all research.`,
      );
  }
  for (const id of ids) {
    requireSupervisorCommandCleanup(store, id);
    for (const { runtime } of listRoleRuntimes(store, id))
      if (runtime.cleanup && runtime.cleanup.status !== "confirmed")
        fail(
          `Cannot confirm that all ${runtime.role} commands for ${id} have stopped. Check the process logs before cleanup.`,
        );
    for (const run of store.evaluations(id, undefined, [
      "starting",
      "running",
      "unknown",
    ]))
      if (run.pid !== null && (await executionProcessState(run)) !== "exited")
        fail(
          `Experiment PID ${run.pid} for ${id} may still be running. Stop it before cleanup.`,
        );
  }
}

async function checkCleanupPaths(
  directories: string[],
  cwd: string,
  common: string,
  db: string,
) {
  const [workdir, database] = await Promise.all([realpath(cwd), realpath(db)]);
  for (const dir of directories) {
    if (inside(dir, cwd) || inside(dir, workdir))
      fail(
        `Cleanup blocked. Pi is running inside a directory selected for deletion.\n` +
          `${dir}\nReopen Pi at the project root and run /evoresearch clean again.`,
      );
    if (inside(dir, common))
      fail(
        `Cleanup blocked. This would delete the Git directory.\n` +
          `${common}\nCheck the repository layout before retrying.`,
      );
    const databasePath = [database, db].find((path) => inside(dir, path));
    if (databasePath)
      fail(
        `Cleanup blocked. The EvoResearch database path is inside a directory selected for deletion.\n` +
          `${databasePath}\nMake sure Pi stores its data outside .evoresearch/ before retrying.`,
      );
  }
}

// A branch name alone is not proof of ownership. Include Workers whose
// checkout was already released by automatic worktree cleanup.
async function inventory(
  store: Store,
  ids: Set<string>,
  { repo, cwd, common }: { repo: string; cwd: string; common: string },
) {
  const root = join(repo, ".evoresearch");
  await directory(root);
  const directories: string[] = [];
  const branches = new Map<string, string>();
  for (const id of ids) {
    if (!idPattern.test(id)) fail("Invalid research ID.");
    const path = join(root, id);
    if (await directory(path)) {
      directories.push(path);
      await directory(join(path, "worktrees"));
    }
    for (const worker of store.orm
      .select({ id: workers.id })
      .from(workers)
      .where(eq(workers.research_id, id))
      .all()) {
      if (!idPattern.test(worker.id)) fail("Invalid Worker ID.");
      const paths = workerPaths(path, worker.id);
      branches.set("refs/heads/" + paths.branch, paths.worktree_path);
    }
  }
  // Git may list a separate Git directory as a worktree. Report the path conflict first.
  await checkCleanupPaths(directories, cwd, common, store.path);
  const refs: Ref[] = [];
  const listing = await git(repo, [
    "for-each-ref",
    "--format=%(refname) %(objectname) %(symref)",
    "refs/heads/evo-*",
    "refs/evoresearch/runs/",
  ]);
  for (const line of listing.split("\n")) {
    const [name, oid, symbolic] = line.split(" ");
    if (!name || !oid) continue;
    const run =
      /^refs\/evoresearch\/runs\/([a-z0-9]{12})\/([a-z0-9]{12})\/[1-9]\d*$/.exec(
        name,
      );
    if (!branches.has(name) && !(run && ids.has(run[1]!))) continue;
    if (symbolic) fail("Refusing to delete symbolic ref " + name);
    refs.push({ name, oid });
  }
  const checkouts: Checkout[] = [];
  const trees = await git(repo, ["worktree", "list", "--porcelain", "-z"]);
  for (const entry of trees.split("\0\0")) {
    if (!entry) continue;
    const fields = entry.split("\0");
    const field = (key: string) =>
      fields.find((item) => item.startsWith(key + " "))?.slice(key.length + 1);
    const path = resolve(field("worktree")!);
    const expected = branches.get(field("branch") ?? "");
    if (!expected && !directories.some((dir) => inside(dir, path))) continue;
    if (path === repo)
      fail(
        "The current branch belongs to the selected research. Switch to a branch you want to keep and run /evoresearch clean again.",
      );
    if (expected !== path || fields.some((f) => /^locked(?: |$)/.test(f)))
      fail(`Cannot remove a locked, moved or unrelated worktree: ${path}`);
    checkouts.push({
      path,
      head: field("HEAD")!,
      present: await directory(path),
    });
  }
  return { directories, checkouts, refs };
}

type Inventory = Awaited<ReturnType<typeof inventory>>;

function count(n: number, label: string, plural = label + "s") {
  return n + " " + (n === 1 ? label : plural);
}

function confirmation(
  repo: string,
  ids: Set<string>,
  plan: Inventory,
  lfs: Awaited<ReturnType<typeof planLfs>>,
  detachId?: string,
) {
  const branches = plan.refs.filter((r) =>
    r.name.startsWith("refs/heads/"),
  ).length;
  return [
    ids.size === 1
      ? `Clean research ${[...ids][0]}?`
      : `Clean all ${ids.size} research runs?`,
    repo,
    ...(detachId
      ? [
          `Detach from research ${detachId} and close its dashboard before deleting files.`,
        ]
      : []),
    `Delete ${count(plan.checkouts.length, "worktree")}, ${count(branches, "Worker branch", "Worker branches")} and ${count(plan.refs.length - branches, "archived run ref")}.`,
    ids.size === 1 && plan.directories.length
      ? `Delete .evoresearch/${[...ids][0]}/ including logs and unsaved files.`
      : `Delete ${count(plan.directories.length, "research directory", "research directories")} under .evoresearch/.`,
    "All uncommitted changes and ignored files in these directories will be lost.",
    lfs?.skipped
      ? "Leave custom Git LFS storage untouched."
      : lfs?.candidates.size
        ? "Delete local Git LFS objects used only by this selection."
        : "No local Git LFS objects to delete.",
    "Keep the current checkout, baseline branches, SQLite records and Pi sessions.",
    "Cleanup is permanent. You cannot attach to or fork the cleaned research. Its logs will be lost.",
  ].join("\n");
}

async function removeFiles(repo: string, plan: Inventory) {
  for (const { path } of plan.checkouts)
    await git(repo, ["worktree", "remove", "--force", path]);
  await removeRefs(repo, plan.refs);
  for (const path of plan.directories)
    if (await directory(path)) await rm(path, { recursive: true });
  // Never recursively remove the shared parent. Other runs or user files may remain.
  await rmdir(join(repo, ".evoresearch")).catch((error) => {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
  });
}

async function choose(items: Research[], select: Select) {
  if (items.length === 1) return items;
  const choices = items.map(
    (r) =>
      `${r.research_id} · ${new Date(r.created_at).toLocaleString()} · ${researchTask(r).title}`,
  );
  const all = `All research runs (${items.length})`;
  const choice = await select("Which research should be cleaned up?", [
    "Cancel",
    all,
    ...choices,
  ]);
  if (choice === all) return items;
  const item = choice && items[choices.indexOf(choice)];
  return item ? [item] : [];
}

export async function cleanResearch(
  cwd: string,
  db: string,
  select: Select,
  attachment?: { researchId: string; detach(): Promise<void> } | null,
) {
  const repo = await repositoryRoot(cwd);
  const common = await projectIdentity(repo);
  const items = await localResearch(repo, db);
  if (!items.length)
    return "No saved research to clean in this checkout for the current Pi profile.";
  const selected = await choose(items, select);
  if (!selected.length) return "Cleanup cancelled.";
  const ids = new Set(selected.map((r) => r.research_id));
  const store = new Store(db);
  try {
    await checkStopped(store, ids, items);
    const paths = { repo, cwd, common };
    const plan = await inventory(store, ids, paths);
    const attached =
      attachment && ids.has(attachment.researchId) ? attachment : undefined;
    const lfs = await planLfs(
      repo,
      common,
      plan,
      selected.map((r) => r.baseline.commit),
    );
    const confirm = "Delete permanently";
    if (
      (await select(confirmation(repo, ids, plan, lfs, attached?.researchId), [
        "Cancel",
        confirm,
      ])) !== confirm
    )
      return "Cleanup cancelled.";

    const release = await claimCleanup(store, common);
    try {
      // No lock is held during the prompt. Recheck both ownership and the
      // exact Git targets after acquiring the same gate used by start.
      const current = await localResearch(repo, db);
      if (
        (await projectIdentity(repo)) !== common ||
        JSON.stringify(items.map((r) => r.research_id)) !==
          JSON.stringify(current.map((r) => r.research_id)) ||
        JSON.stringify(plan) !==
          JSON.stringify(await inventory(store, ids, paths))
      )
        fail(
          "Research or Git targets changed. Run /evoresearch clean again to review the new selection.",
        );
      await checkStopped(store, ids, current);
      for (const id of ids)
        await checkCleanupAttachment(store, id, attached?.researchId);
      await attached?.detach();
      try {
        await removeFiles(repo, plan);
        recordProjectCleanup(store, common, ids);
      } catch (error) {
        fail(
          "Cleanup stopped. Some files or refs may already have been removed. " +
            errorMessage(error),
        );
      }
      const result = `Cleaned ${count(ids.size, "research run")}. Removed ${count(plan.checkouts.length, "worktree")} and ${count(plan.refs.length, "Git ref")}.`;
      try {
        const removed = await cleanLfs(repo, lfs);
        return (
          result +
          (lfs?.skipped
            ? " Custom Git LFS storage was left untouched."
            : ` Removed ${count(removed, "local Git LFS object")}.`)
        );
      } catch (error) {
        fail(
          `${result} Local Git LFS cleanup was incomplete. ${errorMessage(error)}`,
        );
      }
    } finally {
      release();
    }
  } finally {
    store.close();
  }
}
