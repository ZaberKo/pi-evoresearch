import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  attachmentKey,
  claimAttachment,
  releaseAttachment,
} from "../../src/attachment.js";
import { mergeConfig } from "../../src/config/index.js";
import {
  researchFixtureDocuments,
  researchSpecFixture,
} from "../../src/dev/fixture-spec.js";
import type { Research } from "../../src/protocol/index.js";
import { startServer } from "../../src/server/index.js";
import { Store } from "../../src/store/index.js";
import { researchDocuments, researchTask } from "../../src/task/index.js";
import { experimentRelativePath } from "../../src/worker-paths.js";
import { baselineFixture } from "../support/baseline.js";
const roots: string[] = [];
const stores: Store[] = [];
const servers: Awaited<ReturnType<typeof startServer>>[] = [];
async function directory() {
  const root = await mkdtemp(join(tmpdir(), "evo-review-"));
  roots.push(root);
  return root;
}
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {}
  }
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});
function research(
  root: string,
  researchId = "abcdefghijkl",
  commit = "a".repeat(40),
): Research {
  const limits = {
    max_concurrent_workers: null,
    max_proposals: null,
    max_walltime: null,
    max_parallel_evaluations: null,
    evaluation_timeout_seconds: null,
  };
  return {
    research_id: researchId,
    directory: join(root, ".evoresearch", researchId),
    created_at: Date.now(),
    state_version: 0,
    status: "running",
    pause_reason: null,
    worker_launches: 0,
    researcher_refresh_count: 0,
    researcher_session: null,
    researcher_status: "idle",
    supervisor_url: null,
    supervisor_instance_id: null,
    supervisor_pid: null,
    supervisor_start_identity: null,
    last_error: null,
    limits,
    baseline: baselineFixture(root, commit),
    config: mergeConfig({ dashboard_port: 0 }),
    ...researchFixtureDocuments({
      spec: researchSpecFixture({ loss: "min" }, ["observation"]),
      path: join(root, "research.md"),
      raw: "fixture",
      hash: "fixture",
      comparison_hash: "fixed",
      repo: root,
      base_branch: "evo-baseline-" + commit.slice(0, 7),
      title: "Fixture",

      primary: [{ key: "loss", direction: "min", description: "Loss" }],
      auxiliary: [{ key: "observation", description: "Observation" }],
      limits,
    }),
  };
}
function database(root: string) {
  const store = new Store(join(root, "agent", "evoresearch", "state.sqlite"));
  stores.push(store);
  return store;
}

import { execFileSync } from "node:child_process";
import { createWorktree } from "../../src/git.js";
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
async function repository() {
  const root = await directory(),
    repo = join(root, "repo");
  await mkdir(join(repo, "src"), { recursive: true });
  git(repo, "init", "--quiet");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.invalid");
  await writeFile(join(repo, "src/model.js"), 'console.log("initial");\n');
  await writeFile(join(repo, "src/protected.ts"), "// protected\n");
  await writeFile(join(repo, ".gitignore"), "src/ignored.js\n.evoresearch/\n");
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", "seed");
  return { root, repo, commit: git(repo, "rev-parse", "HEAD") };
}

import { ResearchService, type Actor } from "../../src/supervisor/service.js";
async function serviceFixture(maxProposals: number | null = null) {
  const { root, repo, commit } = await repository();
  const db = database(root),
    s = research(repo, "abcdefghijkl", commit);
  s.limits.max_proposals = maxProposals;
  db.createResearch(s);
  await mkdir(s.directory, { recursive: true });
  const assignment = "# Improve\n\n## Proposal\nImplement the proposal";
  const service = new ResearchService(db, s.research_id);
  const actor: Actor = {
    role: "researcher",

    token: db.issueToken(s.research_id, "researcher"),
  };
  const source = null;
  const accepted = await service.launch(
    null,
    assignment,
    "Explore the assigned research direction",
    source,
    "launch-1",
    actor,
  );
  const w = db.worker(s.research_id, accepted.result.worker_id);
  await createWorktree(researchTask(s), w);
  await mkdir(join(w.worktree_path, experimentRelativePath(w)));
  await writeFile(
    join(w.worktree_path, experimentRelativePath(w), "assignment.md"),
    w.assignment.content,
  );
  git(w.worktree_path, "add", experimentRelativePath(w) + "/assignment.md");
  git(w.worktree_path, "commit", "--quiet", "-m", "assignment");
  service.updateWorker(w.worker_id, { status: "running" });
  return { root, repo, db, s, service, actor, w, source, assignment };
}

import {
  attachResearch,
  loadResearch,
  reserveResearchDirectory,
  resumeResearch,
  stopResearch,
} from "../../src/client.js";
import { parseTaskText } from "../../src/task/index.js";
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
afterEach(() => {
  vi.restoreAllMocks();
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
});
function profile(f: Awaited<ReturnType<typeof serviceFixture>>) {
  process.env.PI_CODING_AGENT_DIR = join(f.root, "agent");
  return {
    research: f.s,
    address: "http://127.0.0.1:12345",
    token: f.db.issueToken(f.s.research_id, "admin"),
  };
}
function concrete(f: Awaited<ReturnType<typeof serviceFixture>>, front = "") {
  return `---
repo: "${f.repo}"
base_branch: "${researchTask(f.s).base_branch}"
${front}---
# Fixture
## Research task
Evaluate the prepared model.
### Goal
Minimize held-out loss.
## Objectives and observations
### Primary objectives
- Minimize \`loss\`.
### Auxiliary observables
- Record \`observation\`.
## Modification scope
Only modify \`src/**\` and \`evo-*/**\`.
Do not modify \`src/protected.ts\`.
## Evaluation
### Method
Use fixed data.
Full experiment command:
\`\`\`sh
node src/model.js
\`\`\`
### Outputs
Write metrics.json into the output directory with primary and auxiliary objects.
`;
}
describe("client control boundaries", () => {
  it("rejects loading a saved research held by another Pi before restarting it", async () => {
    const f = await serviceFixture();
    profile(f);
    f.db.mutate(f.s.research_id, "saved", (m) => {
      m.research.status = "stopped";
    });
    f.db.setMetadata(attachmentKey(f.s.research_id), {
      pid: process.pid,
      start: null,
      nonce: "other-pi",
    });
    await expect(loadResearch(f.s.research_id)).rejects.toThrow("another Pi");
    expect(f.db.getResearch(f.s.research_id).status).toBe("stopped");
    expect(f.db.getResearch(f.s.research_id).supervisor_instance_id).toBeNull();
  });
  it("does not issue a new token when shutdown finishes during attach", async () => {
    const f = await serviceFixture();
    profile(f);
    f.db.mutate(f.s.research_id, "owner_ready", (m) => {
      m.research.supervisor_pid = process.pid;
      m.research.supervisor_url = "http://127.0.0.1:12345";
      m.research.supervisor_instance_id = "live-instance";
    });
    const issue = vi.spyOn(Store.prototype, "issueToken");
    vi.spyOn(globalThis, "fetch").mockImplementationOnce(async () => {
      f.db.mutate(f.s.research_id, "supervisor_closed", (m) => {
        m.research.status = "stopped";
        m.research.supervisor_url = null;
        m.research.supervisor_pid = null;
        f.db.revokeResearchAdminTokens(f.s.research_id);
      });
      return new Response(
        JSON.stringify({
          research_id: f.s.research_id,
          supervisor_instance_id: "live-instance",
        }),
      );
    });
    await expect(attachResearch(f.s.research_id)).rejects.toThrow(
      "changed while attaching",
    );
    expect(issue).not.toHaveBeenCalled();
    expect(f.db.metadata(attachmentKey(f.s.research_id))).toBeUndefined();
  });
  it("preserves an existing attachment when a reconnect fails", async () => {
    const f = await serviceFixture();
    profile(f);
    await claimAttachment(f.db, f.s.research_id);
    const recorded = f.db.metadata(attachmentKey(f.s.research_id));
    f.db.mutate(f.s.research_id, "owner_ready", (m) => {
      m.research.supervisor_pid = process.pid;
      m.research.supervisor_url = "http://127.0.0.1:12345";
    });
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Disconnected"));
    await expect(attachResearch(f.s.research_id)).rejects.toThrow(
      "Disconnected",
    );
    expect(f.db.metadata(attachmentKey(f.s.research_id))).toEqual(recorded);
    await releaseAttachment(f.db, f.s.research_id);
  });
  it("does not stop a restarted research through an old attachment", async () => {
    const f = await serviceFixture(),
      connection = profile(f);
    f.db.mutate(f.s.research_id, "new_instance", (m) => {
      m.research.supervisor_instance_id = "restarted-instance";
    });
    await expect(stopResearch(connection)).rejects.toThrow("instance changed");
    expect(f.db.getResearch(f.s.research_id).status).toBe("running");
  });
  it("preserves actual accepted budget Markdown after the editable source disappears", async () => {
    const f = await serviceFixture(),
      connection = profile(f),
      file = join(f.repo, "research.md"),
      initial = concrete(f);
    f.db.mutate(f.s.research_id, "concrete_task", (m) => {
      Object.assign(
        m.research,
        researchDocuments(
          parseTaskText(initial, file, researchSpecFixture().raw),
        ),
      );
      m.research.status = "paused";
    });
    const revised = concrete(f, "max_proposals: 10\n");
    await writeFile(file, revised);
    await writeFile(
      join(f.repo, "research_spec.json"),
      researchSpecFixture().raw,
    );
    const server = await startServer(f.db, f.service, { apiOnly: true });
    servers.push(server);
    const savedConfig = structuredClone(
      f.db.getResearch(f.s.research_id).config,
    );
    await writeFile(
      join(f.root, "agent", "evoresearch", "config.json"),
      JSON.stringify({ llm: { max_concurrent_requests: 99 } }),
    );
    const accepted = await resumeResearch(
      { ...connection, address: server.address },
      file,
    );
    expect(f.db.getResearch(f.s.research_id).config).toEqual(savedConfig);
    await rm(file);
    expect(f.db.getResearch(f.s.research_id).limits.max_proposals).toBe(10);
    expect(f.db.getResearch(f.s.research_id).worker_launches).toBe(1);
    expect(f.db.getResearch(f.s.research_id).status).toBe("running");
    expect(
      f.db.snapshot(f.s.research_id, accepted.commit_seq).research.limits
        .max_proposals,
    ).toBe(10);
    expect(
      f.db.db
        .prepare("SELECT key FROM metadata WHERE key LIKE 'budget_source:%'")
        .all(),
    ).toEqual([]);
    expect(f.db.messages(f.s.research_id).at(-1)).toMatchObject({
      kind: "resume",
    });
    expect(JSON.stringify(f.db.messages(f.s.research_id).at(-1))).toContain(
      "Task limits updated",
    );
    expect(
      f.db.getResearch(f.s.research_id).research_instructions.content,
    ).toBe(initial);
  });
  it("rejects a budget file that changes objectives instead of silently replacing the task", async () => {
    const f = await serviceFixture(),
      connection = profile(f),
      file = join(f.repo, "research.md"),
      initial = concrete(f);
    f.db.mutate(f.s.research_id, "concrete_task", (m) => {
      Object.assign(
        m.research,
        researchDocuments(
          parseTaskText(initial, file, researchSpecFixture().raw),
        ),
      );
    });
    await writeFile(
      join(f.repo, "research_spec.json"),
      researchSpecFixture().raw,
    );
    await writeFile(file, initial.replace("- Minimize", "- Maximize"));
    f.service.pause();
    const server = await startServer(f.db, f.service, { apiOnly: true });
    servers.push(server);
    await expect(
      resumeResearch({ ...connection, address: server.address }, file),
    ).rejects.toThrow("preserve");
  });
  it("reserves a fresh research directory without overwriting colliding task evidence", async () => {
    const root = await directory(),
      db = database(root),
      parent = join(root, "researches");
    await mkdir(parent);
    const collision = join(parent, "abcdefghijkl");
    await mkdir(collision);
    await writeFile(join(collision, "research.md"), "old task");
    const ids = ["abcdefghijkl", "bcdefghijklm"];
    const result = await reserveResearchDirectory(
      db,
      parent,
      () => ids.shift()!,
    );
    expect(result.research_id).toBe("bcdefghijklm");
    expect(await readFile(join(collision, "research.md"), "utf8")).toBe(
      "old task",
    );
  });
});

it("resumes changed limits with a repository alias without requiring a clean preparation checkout", async () => {
  const f = await serviceFixture(),
    connection = profile(f);
  const alias = join(f.root, "repository-alias");
  await symlink(f.repo, alias, "dir");
  const file = join(f.repo, "research.md"),
    raw = concrete(f).replace(f.repo, alias);
  f.db.mutate(f.s.research_id, "concrete_task", (m) => {
    Object.assign(
      m.research,
      researchDocuments(parseTaskText(raw, file, researchSpecFixture().raw)),
    );
    m.research.status = "paused";
  });
  await writeFile(
    join(f.repo, "research_spec.json"),
    researchSpecFixture().raw,
  );
  await writeFile(file, raw.replace("repo:", "max_proposals: 5\nrepo:"));
  const server = await startServer(f.db, f.service, { apiOnly: true });
  servers.push(server);
  await expect(
    resumeResearch({ ...connection, address: server.address }, file),
  ).resolves.toMatchObject({ commit_seq: expect.any(Number) });
  expect(f.db.getResearch(f.s.research_id).limits.max_proposals).toBe(5);
});
