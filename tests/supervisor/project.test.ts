import { checkProject } from "../../src/client.js";
import { git } from "../../src/git.js";
import { vi, afterEach, expect, it } from "vitest";
import { mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { processIdentity } from "../../src/process/identity.js";
import { supervisorFixture } from "../support/supervisor.js";
import { researchFixture } from "../support/research.js";
import * as processes from "../../src/supervisor/processes.js";

afterEach(() => vi.restoreAllMocks());

it("claims one research per Git project atomically, including linked worktrees", async () => {
  const { projectClaim, projectIdentity } =
    await import("../../src/supervisor/project.js");
  const { root, store, s } = await supervisorFixture();
  await git(root, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "init",
  ]);
  const linked = join(root, "linked");
  await git(root, ["worktree", "add", "--detach", linked]);
  expect(await projectIdentity(linked)).toBe(await projectIdentity(root));
  const other = researchFixture(linked, "mnopqrstuvwx");
  await mkdir(other.directory, { recursive: true });
  store.createResearch(other);
  const first = await projectClaim(store, s.research_id);
  const second = await projectClaim(store, other.research_id);
  const identity = await processIdentity(process.pid);
  store.mutate(s.research_id, "claim", (m) => {
    first();
    m.research.supervisor_pid = process.pid;
    m.research.supervisor_start_identity = identity;
    return {};
  });
  expect(await checkProject(linked, store.path)).toContainEqual(
    expect.objectContaining({
      owner: "alive",
      research: expect.objectContaining({ research_id: s.research_id }),
    }),
  );
  expect(
    (await checkProject(linked, store.path, "attach")).map(
      ({ research }) => research.research_id,
    ),
  ).toEqual([other.research_id]);
  expect(() =>
    store.mutate(other.research_id, "claim", () => {
      second();
      return {};
    }),
  ).toThrow("Another research is starting");
  await expect(projectClaim(store, other.research_id)).rejects.toThrow(
    "already has a running research",
  );
  store.mutate(s.research_id, "stop", (m) => {
    m.research.supervisor_pid = null;
    m.research.supervisor_start_identity = null;
    return {};
  });
  const afterStop = await projectClaim(store, other.research_id);
  // The former owner can restart while the challenger is awaiting startup.
  store.mutate(s.research_id, "restart", (m) => {
    m.research.supervisor_pid = process.pid;
    m.research.supervisor_start_identity = identity;
    return {};
  });
  expect(() =>
    store.mutate(other.research_id, "claim", () => {
      afterStop();
      return {};
    }),
  ).toThrow("Another research is starting");
  store.mutate(s.research_id, "stop", (m) => {
    m.research.supervisor_pid = null;
    m.research.supervisor_start_identity = null;
    return {};
  });
  const freshClaim = await projectClaim(store, other.research_id);
  store.mutate(other.research_id, "claim", () => {
    freshClaim();
    return {};
  });
});

it("checks and reconciles only the selected Git project, retaining abnormal-exit warnings", async () => {
  const { root, store, s } = await supervisorFixture();
  const unrelated = await supervisorFixture();
  const other = researchFixture(unrelated.root, "mnopqrstuvwx");
  other.supervisor_instance_id = "other-old";
  other.supervisor_pid = 2147483647;
  store.createResearch(other);
  store.mutate(s.research_id, "old_owner", (m) => {
    m.research.supervisor_instance_id = "old";
    m.research.supervisor_pid = 2147483647;
    return {};
  });
  const saved = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  try {
    const checked = await checkProject(root);
    expect(
      checked.map((r) => [r.research.research_id, r.owner, r.unclean]),
    ).toEqual([[s.research_id, "stopped", true]]);
    expect(store.getResearch(s.research_id).supervisor_pid).toBeNull();
    expect(store.getResearch(other.research_id).supervisor_pid).toBe(
      2147483647,
    );
    expect((await checkProject(root))[0]!.unclean).toBe(true);
  } finally {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
  }
});

it("blocks an unknown previous owner without claiming it is running", async () => {
  const { projectClaim } = await import("../../src/supervisor/project.js");
  const { root, store, s } = await supervisorFixture();
  const other = researchFixture(root, "mnopqrstuvwx");
  store.createResearch(other);
  const claim = await projectClaim(store, s.research_id);
  store.immediate(claim);
  vi.spyOn(processes, "researchOwnerState").mockResolvedValue("unknown");
  await expect(projectClaim(store, other.research_id)).rejects.toThrow(
    `Cannot confirm that research ${s.research_id}`,
  );
});

it("lists only local research directories with matching stored roots, newest research first", async () => {
  const { root, store, s } = await supervisorFixture();
  const nested = join(root, "src");
  await mkdir(nested);
  const older = researchFixture(root, "000000000001");
  older.created_at = s.created_at - 1000;
  store.createResearch(older);
  await mkdir(older.directory);
  const unrelated = researchFixture(nested, "cccccccccccc");
  store.createResearch(unrelated);
  await mkdir(join(root, ".evoresearch", unrelated.research_id));
  await mkdir(join(root, ".evoresearch", "dddddddddddd"));
  await mkdir(join(root, ".evoresearch", "keep"));
  const records = await checkProject(nested, store.path);
  expect(records.map(({ research }) => research.research_id)).toEqual([
    s.research_id,
    older.research_id,
  ]);
});

it("does not offer research from a previous repository at the same path", async () => {
  const { root, store } = await supervisorFixture();
  const repo = join(root, "project");
  await mkdir(repo);
  await git(repo, ["init", "--quiet"]);
  const source = researchFixture(repo, "old000000001");
  source.status = "stopped";
  source.supervisor_instance_id = "previous";
  store.createResearch(source);
  await mkdir(source.directory, { recursive: true });
  await rename(repo, join(root, "backup"));
  await mkdir(repo);
  await git(repo, ["init", "--quiet"]);
  expect(await checkProject(repo, store.path)).toEqual([]);
  expect(store.hasResearch(source.research_id)).toBe(true);
});

it("still checks the active project owner after its research directory disappears", async () => {
  const { projectClaim } = await import("../../src/supervisor/project.js");
  const { root, store, s } = await supervisorFixture();
  const claim = await projectClaim(store, s.research_id);
  const identity = await processIdentity(process.pid);
  store.mutate(s.research_id, "claim", (m) => {
    claim();
    m.research.supervisor_pid = process.pid;
    m.research.supervisor_start_identity = identity;
  });
  await rename(s.directory, join(root, "backup"));
  expect(await checkProject(root, store.path)).toMatchObject([
    { owner: "alive" },
  ]);
  expect(await checkProject(root, store.path, "attach")).toEqual([]);
  store.mutate(s.research_id, "stop", (m) => {
    m.research.supervisor_pid = null;
    m.research.supervisor_start_identity = null;
    m.research.status = "stopped";
  });
  expect(await checkProject(root, store.path)).toEqual([]);
  expect(await checkProject(root, store.path, "attach")).toEqual([]);
});
