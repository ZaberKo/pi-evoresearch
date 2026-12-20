import { existsSync } from "node:fs";
import { mkdir, realpath, rename, writeFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  attachmentKey,
  claimAttachment,
  releaseAttachment,
} from "../../src/attachment.js";
import { cleanResearch } from "../../src/cleanup/index.js";
import { checkProject } from "../../src/client.js";
import {
  claimCleanup,
  projectClaim,
  projectIdentity,
} from "../../src/supervisor/project.js";
import { hash } from "../../src/util.js";
import { git } from "../support/git.js";
import { workerFixture, researchFixture } from "../support/research.js";
import { useServiceFixture } from "../support/service.js";

const { repository, database } = useServiceFixture();
async function setup() {
  const { root, repo: path } = await repository();
  const repo = await realpath(path);
  const db = database(root);
  git(repo, "lfs", "install", "--local");
  await writeFile(
    join(repo, ".gitattributes"),
    "*.bin filter=lfs diff=lfs merge=lfs -text\n",
  );
  await writeFile(join(repo, "base.bin"), "baseline");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "baseline");
  const commit = git(repo, "rev-parse", "HEAD");
  const baseline = "evo-baseline-" + commit.slice(0, 7);
  git(repo, "branch", baseline);
  const add = async (
    id: string,
    workerId: string,
    parentResearchId?: string,
  ) => {
    const research = researchFixture(repo, id, commit);
    research.status = "stopped";
    db.createResearch(research, { parentResearchId });
    const worker = workerFixture(research, workerId);
    db.mutate(id, "finished", (m) =>
      db.saveWorker(m, { ...worker, status: "failed" }),
    );
    const path = worker.worktree_path;
    git(repo, "worktree", "add", "-q", "-b", worker.branch, path, commit);
    await writeFile(join(path, "model.bin"), workerId);
    await writeFile(join(path, "shared.bin"), "shared");
    git(path, "add", ".");
    git(path, "commit", "-qm", "worker");
    const ref = `refs/evoresearch/runs/${id}/${workerId}/1`;
    git(path, "update-ref", ref, "HEAD");
    return {
      id,
      workerId,
      path,
      ref,
      branch: worker.branch,
      dir: research.directory,
    };
  };
  const first = await add("aaaaaaaaaaaa", "wwwwwwwwwwww");
  const lfs = (contents: string) => {
    const oid = hash(contents);
    return existsSync(
      join(
        repo,
        ".git",
        "lfs",
        "objects",
        oid.slice(0, 2),
        oid.slice(2, 4),
        oid,
      ),
    );
  };
  const clean = (select: Parameters<typeof cleanResearch>[2]) =>
    cleanResearch(repo, db.path, select);
  return { repo, db, add, first, lfs, clean, baseline, commit };
}

const accept = async (_: string, choices: string[]) => choices[1];
it("detaches only the confirmed research, before deleting its files", async () => {
  const { repo, db, first, add } = await setup();
  const second = await add("bbbbbbbbbbbb", "xxxxxxxxxxxx");
  await claimAttachment(db, first.id);
  const detach = vi.fn(async () => {
    expect(existsSync(first.dir)).toBe(true);
    await releaseAttachment(db, first.id);
  });
  const attachment = { researchId: first.id, detach };
  const choose = (id: string, confirm: boolean) =>
    cleanResearch(
      repo,
      db.path,
      async (title, choices) => {
        if (!choices.includes("Delete permanently"))
          return choices.find((c) => c.startsWith(id));
        expect(title.includes("Detach from research")).toBe(id === first.id);
        return confirm ? "Delete permanently" : "Cancel";
      },
      attachment,
    );
  await choose(first.id, false);
  await choose(second.id, true);
  expect(detach).not.toHaveBeenCalled();
  expect(existsSync(second.dir)).toBe(false);
  await choose(first.id, true);
  expect(detach).toHaveBeenCalledOnce();
  expect(existsSync(first.dir)).toBe(false);
  expect(db.metadata(attachmentKey(first.id))).toBeUndefined();
});

it("leaves the checkout intact if another Pi attached while the confirmation was open", async () => {
  const { clean, db, first } = await setup();
  await expect(
    clean(async () => {
      db.setMetadata(attachmentKey(first.id), {
        pid: process.pid,
        start_identity: null,
        nonce: "other",
      });
      return "Delete permanently";
    }),
  ).rejects.toThrow("/evoresearch detach");
  expect(existsSync(first.path)).toBe(true);
});

it("aborts cleanup if the local viewer cannot detach", async () => {
  const { db, repo, first } = await setup();
  await expect(
    cleanResearch(repo, db.path, accept, {
      researchId: first.id,
      detach: async () => {
        throw new Error("viewer busy");
      },
    }),
  ).rejects.toThrow("viewer busy");
  expect(existsSync(first.path)).toBe(true);
  expect(
    db.metadata("project_cleanup:" + (await projectIdentity(repo))),
  ).toBeUndefined();
});

it("directs users to the project root when Pi is inside the selected directory", async () => {
  const { first, db } = await setup();
  await expect(cleanResearch(first.dir, db.path, accept)).rejects.toThrow(
    `${first.dir}\nReopen Pi at the project root`,
  );
  expect(existsSync(first.path)).toBe(true);
});

it("identifies a Git directory inside the selected research", async () => {
  const { root, repo: path } = await repository();
  const repo = await realpath(path);
  const research = researchFixture(repo);
  research.status = "stopped";
  const db = database(root);
  db.createResearch(research);
  await mkdir(research.directory, { recursive: true });
  const common = join(research.directory, "git-data");
  git(repo, "init", "--quiet", "--separate-git-dir", common);
  await expect(cleanResearch(repo, db.path, accept)).rejects.toThrow(
    `This would delete the Git directory.\n${common}`,
  );
  expect(existsSync(common)).toBe(true);
});

it("protects a Pi database reached through a directory symlink", async () => {
  const { repo: path } = await repository();
  const repo = await realpath(path);
  const research = researchFixture(repo);
  research.status = "stopped";
  const profile = join(repo, "profile");
  const nested = database(research.directory);
  nested.createResearch(research);
  await symlink(research.directory, profile, "junction");
  const select = vi.fn(accept);
  await expect(
    cleanResearch(
      repo,
      join(profile, "agent", "evoresearch", "state.sqlite"),
      select,
    ),
  ).rejects.toThrow(
    `${nested.path}\nMake sure Pi stores its data outside .evoresearch/`,
  );
  expect(select).not.toHaveBeenCalled();
  expect(existsSync(nested.path)).toBe(true);
});

it("skips the picker for one research, defaults to cancel, and rechecks changed refs", async () => {
  const { clean, first, repo, lfs } = await setup();
  const cancel = vi.fn(async (title: string, options: string[]) => {
    expect(title).toContain(first.id);
    expect(title).toContain("1 Worker branch");
    expect(title).toContain("uncommitted");
    expect(options[0]).toBe("Cancel");
    return options[0];
  });
  expect(await clean(cancel)).toContain("cancelled");
  expect(cancel).toHaveBeenCalledOnce();
  await expect(
    clean(async (...args) => {
      git(first.path, "commit", "--allow-empty", "-qm", "changed");
      return accept(...args);
    }),
  ).rejects.toThrow(/changed/);
  expect(git(repo, "show-ref")).toContain(first.ref);
  expect(existsSync(first.path)).toBe(true);
  expect(lfs(first.workerId)).toBe(true);
});

it("only deletes the chosen research, including archived refs and exclusive LFS content", async () => {
  const { add, first, repo, db, clean, lfs, baseline, commit } = await setup();
  const second = await add("bbbbbbbbbbbb", "xxxxxxxxxxxx");
  const owner = "project_owner:" + (await projectIdentity(repo));
  db.setMetadata(owner, second.id);
  git(repo, "branch", "evo-zzzzzzzzzzzz");
  await writeFile(join(first.path, "scratch"), "uncommitted");
  const select = vi.fn(
    async (_: string, choices: string[]) =>
      choices.find((choice) => choice.startsWith(first.id)) ?? choices[1],
  );
  const result = await clean(select);
  expect(select).toHaveBeenCalledTimes(2);
  expect(result).toContain("Removed 1 local Git LFS");
  expect(existsSync(first.dir)).toBe(false);
  expect(existsSync(second.path)).toBe(true);
  expect(db.metadata(owner)).toBe(second.id);
  expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(
    first.path,
  );
  const refs = git(repo, "show-ref");
  expect(refs).not.toContain(first.ref);
  expect(refs).not.toContain(first.branch);
  for (const name of [second.ref, second.branch, baseline, "evo-zzzzzzzzzzzz"])
    expect(refs).toContain(name);
  expect(git(repo, "rev-parse", "HEAD")).toBe(commit);
  expect(lfs(first.workerId)).toBe(false);
  for (const data of ["baseline", "shared", second.workerId])
    expect(lfs(data)).toBe(true);
  expect(db.worker(first.id, first.workerId)).toBeDefined();
  expect(db.metadata("research_cleaned:" + first.id)).toBeUndefined();
  expect(
    (await checkProject(repo, db.path)).map(
      ({ research }) => research.research_id,
    ),
  ).toEqual([second.id]);
  expect(
    (await checkProject(repo, db.path, "attach")).map(
      ({ research }) => research.research_id,
    ),
  ).toEqual([second.id]);
  git(repo, "worktree", "remove", second.path);
  await clean(accept);
  expect(git(repo, "show-ref")).not.toContain(second.branch);
  expect(db.metadata(owner)).toBeUndefined();
  expect(existsSync(join(repo, ".evoresearch"))).toBe(false);
  expect(lfs("shared")).toBe(false);
  expect(lfs("baseline")).toBe(true);
  expect(await clean(accept)).toContain("No saved research");
});

it("protects staged data and archived runs shared with other research, including after rollback", async () => {
  const { add, first, repo, clean, lfs } = await setup();
  const second = await add("bbbbbbbbbbbb", "xxxxxxxxxxxx");
  git(first.path, "reset", "--hard", "HEAD^");
  await writeFile(join(repo, "pending.bin"), first.workerId);
  git(repo, "add", "pending.bin");
  git(repo, "update-ref", second.ref, first.ref);
  await clean(
    async (_, choices) =>
      choices.find((choice) => choice.startsWith(first.id)) ?? choices[1],
  );
  expect(lfs(first.workerId)).toBe(true);
  await clean(accept);
  expect(lfs(first.workerId)).toBe(true);
  expect(lfs(second.workerId)).toBe(false);
});

it("blocks deletion of a fork source alone and allows an explicit all selection", async () => {
  const { add, first, repo, clean, lfs } = await setup();
  const second = await add("bbbbbbbbbbbb", "xxxxxxxxxxxx", first.id);
  await expect(
    clean(async (_, items) => items.find((item) => item.startsWith(first.id))),
  ).rejects.toThrow(/depends on/);
  expect(await clean(async () => undefined)).toContain("cancelled");
  expect(
    await clean(async (_, options) => {
      expect(options[0]).toBe("Cancel");
      return options.length > 2 ? options[1] : undefined;
    }),
  ).toContain("cancelled");
  expect(existsSync(first.path)).toBe(true);
  expect(existsSync(second.path)).toBe(true);
  const other = join(repo, ".evoresearch", "keep");
  await mkdir(other);
  const select = vi.fn(
    async (_: string, items: string[]) =>
      items.find((item) => item.startsWith("All ")) ?? items[1],
  );
  await clean(select);
  expect(select).toHaveBeenCalledTimes(2);
  expect(existsSync(first.dir)).toBe(false);
  expect(existsSync(second.dir)).toBe(false);
  expect(existsSync(other)).toBe(true);
  expect(lfs("shared")).toBe(false);
  expect(lfs("baseline")).toBe(true);
});

it("refuses active research, locked worktrees and concurrent project claims", async () => {
  const { db, first, clean, repo } = await setup();
  db.mutate(first.id, "paused", (m) => {
    m.research.status = "paused";
  });
  await expect(clean(accept)).rejects.toThrow(/Stop research/);
  db.mutate(first.id, "stopped", (m) => {
    m.research.status = "stopped";
  });
  git(repo, "worktree", "lock", first.path);
  await expect(clean(accept)).rejects.toThrow(/locked/);
  git(repo, "worktree", "unlock", first.path);
  const claim = await projectClaim(db, first.id);
  const release = await claimCleanup(db, await projectIdentity(repo));
  expect(() => db.immediate(claim)).toThrow(/being cleaned/);
  await expect(clean(accept)).rejects.toThrow(/being cleaned/);
  release();
  expect(existsSync(first.path)).toBe(true);
});

it("does not follow a substituted research directory", async () => {
  const { first, clean, repo } = await setup();
  const saved = join(repo, "saved");
  await rename(first.dir, saved);
  await symlink(saved, first.dir, "junction");
  await expect(clean(accept)).rejects.toThrow(/linked/);
  expect(existsSync(saved)).toBe(true);
});

it("leaves custom LFS storage alone and still removes the Worker branch", async () => {
  const { clean, first, repo, lfs } = await setup();
  git(repo, "config", "lfs.storage", "../shared-cache");
  const result = await clean(async (title, options) => {
    expect(title).toContain("custom Git LFS storage");
    return accept(title, options);
  });
  expect(result).toContain("left untouched");
  expect(lfs(first.workerId)).toBe(true);
  expect(git(repo, "show-ref")).not.toContain(first.branch);
});

it("refuses to remove a Worker branch checked out elsewhere", async () => {
  const { clean, first, repo } = await setup();
  const path = join(repo, "outside");
  git(repo, "worktree", "move", first.path, path);
  await expect(clean(accept)).rejects.toThrow(/moved/);
  expect(existsSync(path)).toBe(true);
  expect(git(repo, "show-ref")).toContain(first.branch);
});

it("recovers a stale cleanup claim and blocks a pending start once cleaned", async () => {
  const { db, first, clean, repo } = await setup();
  const claim = await projectClaim(db, first.id);
  const key = "project_cleanup:" + (await projectIdentity(repo));
  db.setMetadata(key, { pid: 2147483647, start: "exited" });
  expect(await clean(accept)).toContain("Cleaned 1 research run");
  expect(db.metadata(key)).toBeUndefined();
  expect(() => db.immediate(claim)).toThrow(/directory is missing/);
  const { startSupervisor } = await import("../../src/supervisor/detached.js");
  await expect(startSupervisor(db.path, first.id)).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(existsSync(first.dir)).toBe(false);
});

it("restores the prepared Git state without switching branches or changing the user's work", async () => {
  const { repo, first, clean, add, baseline, commit, lfs } = await setup();
  const second = await add("bbbbbbbbbbbb", "xxxxxxxxxxxx", first.id);
  git(repo, "switch", "-qc", "user-work");
  await writeFile(join(repo, "notes"), "user work");
  git(repo, "add", "notes");
  git(repo, "commit", "-qm", "independent changes");
  await writeFile(join(repo, "local.bin"), "staged user data");
  git(repo, "add", "local.bin");
  await writeFile(join(repo, "notes"), "in progress");
  await writeFile(join(repo, "scratch"), "personal");
  const snapshot = () => ({
    head: git(repo, "rev-parse", "HEAD"),
    branch: git(repo, "symbolic-ref", "HEAD"),
    index: git(repo, "ls-files", "--stage"),
    diff: git(repo, "diff", "--binary"),
    untracked: git(repo, "ls-files", "--others", "--exclude-standard"),
  });
  const before = snapshot();
  await writeFile(join(first.path, "src/ignored.js"), "ignored");
  await writeFile(join(first.path, "src/model.js"), "uncommitted");
  await writeFile(join(first.path, "new.bin"), "only staged by worker");
  git(first.path, "add", "new.bin");
  expect(lfs("only staged by worker")).toBe(true);
  await clean(
    async (_, options) =>
      options.find((o) => o.startsWith("All ")) ?? options[1],
  );
  expect(snapshot()).toEqual(before);
  expect(git(repo, "rev-parse", baseline)).toBe(commit);
  expect(
    git(
      repo,
      "for-each-ref",
      "--format=%(refname)",
      "refs/heads/evo-*",
      "refs/evoresearch/runs/",
    ),
  ).toBe("refs/heads/" + baseline);
  expect(
    git(repo, "worktree", "list", "--porcelain").match(/^worktree /gm),
  ).toHaveLength(1);
  expect(existsSync(join(repo, ".evoresearch"))).toBe(false);
  for (const value of ["baseline", "staged user data"])
    expect(lfs(value)).toBe(true);
  for (const value of [
    first.workerId,
    second.workerId,
    "shared",
    "only staged by worker",
  ])
    expect(lfs(value), value).toBe(false);
});

it("cleans LFS data from a rolled-back Worker commit after automatic worktree removal", async () => {
  const { repo, first, clean, lfs } = await setup();
  await writeFile(join(first.path, "discarded.bin"), "rolled back");
  git(first.path, "add", "discarded.bin");
  git(first.path, "commit", "-qm", "discarded worker change");
  git(first.path, "reset", "--hard", "HEAD^");
  git(repo, "worktree", "remove", first.path);
  expect(lfs("rolled back")).toBe(true);
  await clean(accept);
  expect(lfs("rolled back")).toBe(false);
  expect(lfs("baseline")).toBe(true);
});

it("keeps the current branch intact when it is itself selected for deletion", async () => {
  const { first, repo, clean } = await setup();
  git(repo, "worktree", "remove", first.path);
  git(repo, "switch", "-q", first.branch);
  const before = git(repo, "show-ref");
  await expect(clean(accept)).rejects.toThrow(/current branch/);
  expect(git(repo, "branch", "--show-current")).toBe(first.branch);
  expect(git(repo, "show-ref")).toBe(before);
  expect(existsSync(first.dir)).toBe(true);
});

it("protects a source still used by a fork when the intermediate directory is missing", async () => {
  const { db, repo, first, clean } = await setup();
  const middle = researchFixture(repo, "bbbbbbbbbbbb");
  const last = researchFixture(repo, "cccccccccccc");
  middle.status = last.status = "stopped";
  db.createResearch(middle, { parentResearchId: first.id });
  db.createResearch(last, { parentResearchId: middle.research_id });
  await mkdir(last.directory);
  await expect(
    clean(async (_, items) => items.find((item) => item.startsWith(first.id))),
  ).rejects.toThrow(
    `Research ${last.research_id} still depends on ${first.id}`,
  );
});
