import { git } from "../../src/git.js";
import { vi, afterEach, expect, it } from "vitest";
import { join } from "node:path";
import { processIdentity } from "../../src/process/identity.js";
import { supervisorFixture, researchFixture } from "../support/supervisor.js";

afterEach(() => vi.restoreAllMocks());

it("claims one research per Git project atomically, including linked worktrees", async () => {
  const { projectClaim, projectIdentity } = await import(
    "../../src/supervisor/project.js"
  );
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
  store.createResearch(other);
  const first = await projectClaim(store, s.research_id);
  const second = await projectClaim(store, other.research_id);
  const identity = await processIdentity(process.pid);
  store.mutate(s.research_id, "claim", (m) => {
    first();
    m.research.process_id = process.pid;
    m.research.process_start_identity = identity;
    return {};
  });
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
    m.research.process_id = null;
    m.research.process_start_identity = null;
    return {};
  });
  const afterStop = await projectClaim(store, other.research_id);
  // The former owner can restart while the challenger is awaiting startup.
  store.mutate(s.research_id, "restart", (m) => {
    m.research.process_id = process.pid;
    m.research.process_start_identity = identity;
    return {};
  });
  expect(() =>
    store.mutate(other.research_id, "claim", () => {
      afterStop();
      return {};
    }),
  ).toThrow("Another research is starting");
  store.mutate(s.research_id, "stop", (m) => {
    m.research.process_id = null;
    m.research.process_start_identity = null;
    return {};
  });
  const freshClaim = await projectClaim(store, other.research_id);
  store.mutate(other.research_id, "claim", () => {
    freshClaim();
    return {};
  });
});

it("checks and reconciles only the selected Git project, retaining abnormal-exit warnings", async () => {
  const { checkProject } = await import("../../src/client.js");
  const { root, store, s } = await supervisorFixture();
  const unrelated = await supervisorFixture();
  const other = researchFixture(unrelated.root, "mnopqrstuvwx");
  other.instance_id = "other-old";
  other.process_id = 2147483647;
  store.createResearch(other);
  store.mutate(s.research_id, "old_owner", (m) => {
    m.research.instance_id = "old";
    m.research.process_id = 2147483647;
    return {};
  });
  const saved = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  try {
    const checked = await checkProject(root);
    expect(
      checked.map((r) => [r.research.research_id, r.owner, r.unclean]),
    ).toEqual([[s.research_id, "stopped", true]]);
    expect(store.getResearch(s.research_id).process_id).toBeNull();
    expect(store.getResearch(other.research_id).process_id).toBe(2147483647);
    expect((await checkProject(root))[0]!.unclean).toBe(true);
  } finally {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
  }
});
