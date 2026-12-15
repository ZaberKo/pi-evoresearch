import { lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { checkIndexFlags, workerBranchHead } from "../evaluation/worktree.js";
import { git } from "../git.js";
import {
  TERMINAL_WORKERS,
  type Research,
  type Worker,
} from "../protocol/index.js";
import { executionProcessState } from "../resources/process-group.js";
import type { Store } from "../store/index.js";
import { workers } from "../store/schema.js";
import { researchTask } from "../task/index.js";
import { errorMessage } from "../util.js";
import { workerPaths } from "../worker-paths.js";
import { listRoleRuntimes, type RoleRuntime } from "./role-runtime.js";

type Candidate = { id: string; finished: number };

async function hasFiles(directory: string): Promise<boolean> {
  try {
    return (await readdir(directory)).length > 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** One queue per Supervisor. Only IDs and finish times survive a collection pass. */
export class WorktreeGc {
  private stopped = false;
  private readonly pending = new Set<string>();
  private readonly retained: Candidate[] = [];
  private readonly repo: string;
  private readonly keep: number;

  constructor(
    private readonly store: Store,
    private readonly research: Research,
  ) {
    this.repo = researchTask(research).repo;
    this.keep = research.config.effective.worktree_gc.keep_last;
    this.seed(false);
  }

  stop() {
    this.stopped = true;
  }

  // Avoid deserializing the entire population (including all results) at shutdown.
  private seed(stopping: boolean) {
    const rows = this.store.orm
      .select({ id: workers.id, status: workers.status })
      .from(workers)
      .where(eq(workers.research_id, this.research.research_id))
      .all();
    for (const { id, status } of rows) {
      const terminal = TERMINAL_WORKERS.has(status);
      if (stopping ? !terminal && status !== "queued" : terminal)
        this.enqueue(id);
    }
  }

  enqueue(workerId: string) {
    this.pending.add(workerId);
  }

  /** Called serially by the scheduler. No filesystem scan between lifecycle events. */
  async collect(
    finishing: (runtime: RoleRuntime) => boolean,
    stopping = false,
  ) {
    if (this.stopped) return;
    const researchId = this.research.research_id;
    if (stopping) {
      // At a graceful stop all role writers have drained. The shutdown transaction
      // will mark the remaining accepted Workers interrupted.
      this.seed(true);
    }
    if (!this.pending.size) return;
    const busy = new Set<string>();
    for (const { runtime } of listRoleRuntimes(this.store, researchId)) {
      if (
        runtime.worker_id &&
        (finishing(runtime) ||
          (runtime.cleanup && runtime.cleanup.status !== "confirmed"))
      )
        busy.add(runtime.worker_id);
    }
    const now = Date.now();
    for (const id of [...this.pending]) {
      if (this.stopped) return;
      if (busy.has(id)) continue;
      this.pending.delete(id);
      const worker = this.store.worker(researchId, id);
      if (!stopping && !TERMINAL_WORKERS.has(worker.status)) continue;
      if (this.retained.some((item) => item.id === id)) continue;
      if (!(await this.eligible(worker))) continue;
      this.retained.push({ id, finished: worker.finished_at ?? now });
      this.retained.sort(
        (a, b) => a.finished - b.finished || a.id.localeCompare(b.id),
      );
      if (this.retained.length <= this.keep) continue;
      const oldest = this.retained.shift()!;
      const victim =
        oldest.id === id ? worker : this.store.worker(researchId, oldest.id);
      // A retained checkout may have been edited or replaced since its admission.
      if (
        victim !== worker &&
        (busy.has(victim.worker_id) ||
          (!TERMINAL_WORKERS.has(victim.status) && !stopping) ||
          !(await this.eligible(victim)))
      )
        continue;
      if (this.stopped) return;
      try {
        await git(this.repo, ["worktree", "remove", victim.worktree_path]);
      } catch (error) {
        this.warn(victim, error);
      }
    }
  }

  private async eligible(worker: Worker): Promise<boolean> {
    const { research_id, worker_id, worktree_path } = worker;
    if (
      research_id !== this.research.research_id ||
      !/^[a-z0-9]+$/.test(worker_id) ||
      worktree_path !==
        workerPaths(this.research.directory, worker_id).worktree_path
    )
      return false;
    const runs = this.store.evaluations(research_id, worker_id);
    try {
      // Never follow a replacement directory into a different research.
      const root = await realpath(this.repo);
      if (
        (await realpath(worktree_path)) !==
          join(root, ".evoresearch", research_id, "worktrees", worker_id) ||
        !(await lstat(join(worktree_path, ".git"))).isFile()
      )
        return false;
      for (const run of runs) {
        if (
          ["starting", "running", "unknown"].includes(run.status) &&
          (await executionProcessState(run)) !== "exited"
        )
          return false;
        if (!run.output_commit && (await hasFiles(run.output_directory)))
          return false;
      }
      const head = await workerBranchHead(worker);
      if (worker.final_commit && head !== worker.final_commit) return false;
      await checkIndexFlags(worker);
      if (
        await git(worktree_path, [
          "status",
          "--porcelain",
          "-z",
          "--untracked-files=normal",
          "--ignore-submodules=none",
        ])
      )
        return false;
      // Ignore rules may cover logs or other evidence in the Worker's own directory.
      return !(await git(worktree_path, [
        "ls-files",
        "--others",
        "-z",
        "--",
        worker.branch + "/",
      ]));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        this.warn(worker, error);
      return false;
    }
  }

  private warn(worker: Worker, error: unknown) {
    if (!this.stopped)
      console.warn(
        `Worktree cleanup skipped for ${worker.worker_id}: ${errorMessage(error)}`,
      );
  }
}
