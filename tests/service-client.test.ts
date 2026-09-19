import { resolve } from "node:path";
import { experimentRelativePath } from "../src/worker-paths.js";
import { researchTask, researchDocuments } from "../src/task/index.js";
import { researchFixtureDocuments } from "../src/dev/fixture-spec.js";
import {
  researchSpecFixture,
  researchSpecDocument,
} from "../src/dev/fixture-spec.js";
import { startServer } from "../src/server/index.js";
import { baselineFixture } from "./helpers/baseline.js";
import { readMetrics } from "../src/evaluation/metrics.js";
import { afterEach, describe, it, expect } from "vitest";
import {
  mkdtemp,
  mkdir,
  rm,
  writeFile,
  readFile,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store/index.js";
import { mergeConfig } from "../src/config/index.js";
import type { Research, Worker } from "../src/protocol/index.js";
import { hash } from "../src/util.js";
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
    max_workers: null,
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
    researcher_generation: 0,
    researcher_session: null,
    researcher_status: "idle",
    api_address: null,
    instance_id: null,
    process_id: null,
    process_start_identity: null,
    last_error: null,
    limits,
    baseline: baselineFixture(root, commit),
    config: mergeConfig(),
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
function worker(s: Research, workerId = "mnopqrstuvwx"): Worker {
  return {
    worker_id: workerId,
    research_id: s.research_id,
    parent_worker_id: null,
    parent_commit: s.baseline.commit,
    status: "queued",
    description: "Explore the assigned research direction",
    assignment: {
      file_path: resolve(
        resolve(join(s.directory, "worktrees", workerId), "evo-" + workerId),
        "assignment.md",
      ),
      content: "# Proposal",
    },
    worktree_path: join(s.directory, "worktrees", workerId),
    branch: "evo-" + workerId,
    experiment_path: resolve(
      join(s.directory, "worktrees", workerId),
      "evo-" + workerId,
    ),
    created_at: Date.now(),
    finished_at: null,

    final_commit: null,
    candidate_commit: null,
    report: null,
    result: null,
    session: null,
    researcher_session_snapshot: null,
    last_error: null,
    runner_token: "test",
  };
}
function database(root: string) {
  const store = new Store(join(root, "agent", "evoresearch", "state.sqlite"));
  stores.push(store);
  return store;
}

import { execFileSync } from "node:child_process";
import {
  createWorktree,
  validateCandidate,
  safePath,
  head,
} from "../src/git.js";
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

import { ResearchService, type Actor } from "../src/supervisor/service.js";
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
    epoch: 0,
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
async function passReview(
  f: Awaited<ReturnType<typeof serviceFixture>>,
  key = "review-1",
) {
  f.service.updateWorker(f.w.worker_id, { status: "reviewing" });
  const candidate = await f.service.candidate(f.w.worker_id);
  return f.service.acceptReview(
    f.w.worker_id,
    {
      candidate_commit: candidate.commit,
      code_hash: candidate.code_hash,

      feedback: "Faithful",
      session: null,
    },
    key,
  );
}
async function successfulExecution(
  f: Awaited<ReturnType<typeof serviceFixture>>,
) {
  await passReview(f);
  const result = await f.service.beginEvaluation(
    f.w.worker_id,
    "node src/model.js",
    "run-1",
  );
  const e = result.result;
  f.service.evaluationProcess(
    e.evaluation_id,
    999999999,
    "test-exited-process",
  );
  await mkdir(e.output_directory, { recursive: true });
  await writeFile(
    join(e.output_directory, "metrics.json"),
    JSON.stringify({
      primary: { loss: 0 },
      auxiliary: { observation: ["stable", true] },
    }),
  );
  await f.service.finishEvaluation(e.evaluation_id, 0, null, "finish-1");
  return e;
}

import {
  checkTask,
  reloadConfig,
  resumeResearch,
  reserveResearchDirectory,
  statePath,
} from "../src/client.js";
import { parseTaskText } from "../src/task/index.js";
import { runCli } from "../src/cli.js";
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
afterEach(() => {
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
  it("keeps Pi defaults separate from explicit role choices through reload and model changes", async () => {
    const f = await serviceFixture(),
      connection = profile(f);
    await writeFile(
      join(f.root, "agent", "evoresearch", "config.json"),
      JSON.stringify({
        roles: { worker: { model: "faux/explicit", thinking: "off" } },
      }),
    );
    f.db.mutate(f.s.research_id, "test_start_defaults", (m) => {
      m.research.config.pi_model_defaults = {
        model: "faux/host-a",
        thinking: "high",
      };
    });
    await mkdir(join(f.repo, ".pi"), { recursive: true });
    await writeFile(
      join(f.repo, ".pi/settings.json"),
      JSON.stringify({
        defaultProvider: "faux",
        defaultModel: "host-b",
        defaultThinkingLevel: "medium",
      }),
    );
    const reloaded = await reloadConfig(connection);
    expect(reloaded.result.pi_model_defaults).toEqual({
      model: "faux/host-a",
      thinking: "high",
    });
    expect(reloaded.result.effective.roles.researcher).toEqual({});
    expect(reloaded.result.effective.roles.worker).toEqual({
      model: "faux/explicit",
      thinking: "off",
    });
    await expect(
      reloadConfig({ ...connection, token: "invalid" }),
    ).rejects.toThrow("administrator");
  });

  it("reloads this research's configuration without storing a Worker copy", async () => {
    const f = await serviceFixture(),
      connection = profile(f);
    await writeFile(
      join(f.root, "agent", "evoresearch", "config.json"),
      JSON.stringify({
        llm: { max_concurrent_requests: 9 },
        roles: { worker: { model: "faux/new" } },
      }),
    );
    const reloaded = await reloadConfig(connection);
    expect(reloaded.result.effective.llm.max_concurrent_requests).toBe(9);
    expect(reloaded.result.effective.roles.worker.model).toBe("faux/new");
    expect(
      f.db.getResearch(f.s.research_id).config.effective.roles.worker.model,
    ).toBe("faux/new");
    expect(f.db.worker(f.s.research_id, f.w.worker_id)).not.toHaveProperty(
      "source",
    );
  });
  it("does not change another research when reloading user-level configuration", async () => {
    const f = await serviceFixture(),
      connection = profile(f),
      other = research(f.repo, "bcdefghijklm", f.s.baseline.commit);
    other.config.effective.roles.worker.model = "faux/keep";
    f.db.createResearch(other);
    const before = f.db.getResearch(other.research_id);
    await writeFile(
      join(f.root, "agent", "evoresearch", "config.json"),
      JSON.stringify({
        llm: { max_concurrent_requests: 1 },
        roles: { worker: { model: "faux/new" } },
      }),
    );
    await reloadConfig(connection);
    expect(f.db.getResearch(other.research_id)).toEqual(before);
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
    const server = await startServer(f.db, f.service);
    servers.push(server);
    const accepted = await resumeResearch(
      { ...connection, address: server.address },
      file,
    );
    await rm(file);
    expect(f.db.getResearch(f.s.research_id).limits.max_proposals).toBe(10);
    expect(f.db.getResearch(f.s.research_id).worker_launches).toBe(1);
    expect(f.db.getResearch(f.s.research_id).status).toBe("running");
    expect(
      f.db.setting<{ raw: string; hash: string }>(
        "budget_source:" + f.s.research_id + ":" + accepted.commit_seq,
      ),
    ).toMatchObject({ raw: revised, hash: hash(revised) });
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
    const server = await startServer(f.db, f.service);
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
    await writeFile(join(collision, "task.md"), "old task");
    const ids = ["abcdefghijkl", "bcdefghijklm"];
    const result = await reserveResearchDirectory(
      db,
      parent,
      () => ids.shift()!,
    );
    expect(result.research_id).toBe("bcdefghijklm");
    expect(await readFile(join(collision, "task.md"), "utf8")).toBe("old task");
  });
  it("validates unknown commands and malformed arguments before opening state or spawning a Supervisor", async () => {
    const root = await directory();
    process.env.PI_CODING_AGENT_DIR = join(root, "untouched-agent");
    await expect(runCli(["not-a-command"])).rejects.toThrow("Unknown command");
    await expect(
      runCli(["message", "research", "invalid-mode", "text"]),
    ).rejects.toThrow("queue|steer");
    await expect(
      runCli(["config", "research", "bad-subcommand"]),
    ).rejects.toThrow("Use config");
    await expect(readFile(statePath())).rejects.toMatchObject({
      code: "ENOENT",
    });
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
  const server = await startServer(f.db, f.service);
  servers.push(server);
  await expect(
    resumeResearch({ ...connection, address: server.address }, file),
  ).resolves.toMatchObject({ commit_seq: expect.any(Number) });
  expect(f.db.getResearch(f.s.research_id).limits.max_proposals).toBe(5);
});
