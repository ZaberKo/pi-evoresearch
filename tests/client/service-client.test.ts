import {
  getGlobalDispatcher,
  MockAgent,
  Response,
  setGlobalDispatcher,
} from "undici";
import * as localHttp from "../../src/local-http.js";
import { researchFixture as research } from "../support/research.js";
import {
  mkdir,
  mkdtemp,
  realpath,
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
import * as attachment from "../../src/attachment.js";

import { claimCleanup, projectIdentity } from "../../src/supervisor/project.js";
import { researchSpecFixture } from "../../src/dev/fixture-spec.js";

import { startServer } from "../../src/server/index.js";
import { Store } from "../../src/store/index.js";
import { researchDocuments, researchTask } from "../../src/task/index.js";
import { experimentRelativePath } from "../../src/worker-paths.js";

import { subagentsPackagePath } from "../support/research-session.js";
const roots: string[] = [];
const stores: Store[] = [];
const servers: Awaited<ReturnType<typeof startServer>>[] = [];
async function directory() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "evo-review-")));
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
  service.markWorkerStarted(w.worker_id);
  return { root, repo, db, s, service, actor, w, source, assignment };
}

import {
  attachResearch,
  command,
  reserveResearchDirectory,
  resumeResearch,
  snapshot,
  startResearch,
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
  it("attaches, reads and stops when Pi's global dispatcher cannot reach the Supervisor", async () => {
    const f = await serviceFixture();
    profile(f);
    const onStop = vi.fn();
    const server = await startServer(f.db, f.service, {
      apiOnly: true,
      onStop,
    });
    servers.push(server);
    f.db.mutate(f.s.research_id, "owner_ready", (m) => {
      m.research.supervisor_pid = process.pid;
      m.research.supervisor_url = server.address;
    });

    const previous = getGlobalDispatcher();
    const blocked = new MockAgent();
    blocked.disableNetConnect();
    setGlobalDispatcher(blocked);
    try {
      const connection = await attachResearch(f.repo, f.s.research_id);
      expect((await snapshot(connection)).research.research_id).toBe(
        f.s.research_id,
      );
      await command(connection, "stop");
      expect(onStop).toHaveBeenCalledOnce();
      expect(getGlobalDispatcher()).toBe(blocked);
    } finally {
      setGlobalDispatcher(previous);
      await blocked.close();
    }
  });

  it("keeps a new research stopped until its Supervisor claims ownership", async () => {
    const f = await serviceFixture();
    profile(f);
    await writeFile(
      join(f.root, "agent", "settings.json"),
      JSON.stringify({ packages: [subagentsPackagePath] }),
    );
    const task = researchTask(f.s);
    git(f.repo, "switch", "-c", task.base_branch);
    await writeFile(task.path, concrete(f));
    await writeFile(
      join(f.repo, "research_spec.json"),
      f.s.research_specification.content,
    );
    const baseline = join(f.repo, task.base_branch);
    await mkdir(join(baseline, "run-1"), { recursive: true });
    await writeFile(
      join(baseline, "run-1", "metrics.json"),
      JSON.stringify({
        primary: { loss: 100 },
        auxiliary: { observation: null },
      }),
    );
    await writeFile(
      join(baseline, "result.json"),
      JSON.stringify({
        primary: { loss: 100 },
        auxiliary: { observation: [null] },
        selected_runs: [1],
      }),
    );
    git(f.repo, "add", ".");
    git(f.repo, "commit", "--quiet", "-m", "prepared baseline");

    const claim = vi
      .spyOn(attachment, "claimAttachment")
      .mockImplementationOnce(async (store, researchId) => {
        expect(store.getResearch(researchId)).toMatchObject({
          status: "stopped",
          researcher_status: "stopped",
          supervisor_instance_id: null,
          supervisor_pid: null,
        });
        // Simulate Pi disappearing after publication and before the daemon exists.
        throw new Error("Frontend exits before launch");
      });
    await expect(
      startResearch(f.repo, { defaults: { model: "test/model" } }),
    ).rejects.toThrow("Frontend exits before launch");
    expect(claim).toHaveBeenCalledOnce();
    expect(
      f.db.researches().find((s) => s.research_id !== f.s.research_id),
    ).toMatchObject({ status: "stopped", researcher_status: "stopped" });
  });
  it.each(["running", "stopped"] as const)(
    "rejects a missing local directory before claiming a %s research",
    async (status) => {
      const f = await serviceFixture();
      profile(f);
      f.db.mutate(f.s.research_id, "status", (m) => {
        m.research.status = status;
      });
      await rm(f.s.directory, { recursive: true });
      const claim = vi.spyOn(attachment, "claimAttachment");
      await expect(
        attachResearch(join(f.repo, "src"), f.s.research_id),
      ).rejects.toThrow(`${f.s.directory}\nCheck the project and research ID`);
      expect(claim).not.toHaveBeenCalled();
    },
  );
  it.each(["in progress", "finished"])(
    "releases the attachment when cleanup is %s before opening the saved view",
    async (phase) => {
      const f = await serviceFixture();
      profile(f);
      f.db.mutate(f.s.research_id, "saved", (m) => {
        m.research.status = "stopped";
      });
      const common = await projectIdentity(f.repo);
      const claim = attachment.claimAttachment;
      let release: (() => void) | undefined;
      vi.spyOn(attachment, "claimAttachment").mockImplementationOnce(
        async (store, id) => {
          const claimed = await claim(store, id);
          if (phase === "finished")
            await rm(f.s.directory, { recursive: true });
          else release = await claimCleanup(f.db, common);
          return claimed;
        },
      );
      try {
        await expect(attachResearch(f.repo, f.s.research_id)).rejects.toThrow(
          phase === "finished" ? f.s.directory : "being cleaned",
        );
        expect(f.db.metadata(attachmentKey(f.s.research_id))).toBeUndefined();
      } finally {
        release?.();
      }
    },
  );
  it("rejects a local directory with the ID of a research in another project", async () => {
    const f = await serviceFixture();
    profile(f);
    const other = await repository();
    await mkdir(join(other.repo, ".evoresearch", f.s.research_id), {
      recursive: true,
    });
    await expect(attachResearch(other.repo, f.s.research_id)).rejects.toThrow(
      "No matching record",
    );
    expect(f.db.metadata(attachmentKey(f.s.research_id))).toBeUndefined();
  });
  it("rejects attaching to a saved research held by another Pi", async () => {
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
    await expect(attachResearch(f.repo, f.s.research_id)).rejects.toThrow(
      "another Pi",
    );
    expect(f.db.getResearch(f.s.research_id).status).toBe("stopped");
    expect(f.db.getResearch(f.s.research_id).supervisor_instance_id).toBeNull();
  });
  it("does not issue an admin token if the directory disappears during the readiness check", async () => {
    const f = await serviceFixture();
    profile(f);
    f.db.mutate(f.s.research_id, "owner_ready", (m) => {
      m.research.supervisor_pid = process.pid;
      m.research.supervisor_url = "http://127.0.0.1:12345";
      m.research.supervisor_instance_id = "live-instance";
    });
    const issue = vi.spyOn(Store.prototype, "issueToken");
    vi.spyOn(localHttp, "fetchLocal").mockImplementationOnce(async () => {
      await rm(f.s.directory, { recursive: true });
      return Response.json({
        research_id: f.s.research_id,
        supervisor_instance_id: "live-instance",
      });
    });
    await expect(attachResearch(f.repo, f.s.research_id)).rejects.toThrow(
      f.s.directory,
    );
    expect(issue).not.toHaveBeenCalled();
    expect(f.db.metadata(attachmentKey(f.s.research_id))).toBeUndefined();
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
    vi.spyOn(localHttp, "fetchLocal").mockImplementationOnce(async () => {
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
    await expect(attachResearch(f.repo, f.s.research_id)).rejects.toThrow(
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
    vi.spyOn(localHttp, "fetchLocal").mockRejectedValue(
      new Error("Disconnected"),
    );
    await expect(attachResearch(f.repo, f.s.research_id)).rejects.toThrow(
      "Disconnected",
    );
    expect(f.db.metadata(attachmentKey(f.s.research_id))).toEqual(recorded);
    await releaseAttachment(f.db, f.s.research_id);
  });
  it("reports the Supervisor address and log when its readiness response is invalid", async () => {
    const f = await serviceFixture();
    profile(f);
    f.db.mutate(f.s.research_id, "owner_ready", (m) => {
      m.research.supervisor_pid = process.pid;
      m.research.supervisor_url = "http://127.0.0.1:12345";
    });
    vi.spyOn(localHttp, "fetchLocal").mockResolvedValueOnce(
      new Response("null"),
    );
    const error = await attachResearch(f.repo, f.s.research_id).catch(
      (error: Error) => error,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(
      "Supervisor readiness verification failed",
    );
    expect((error as Error).message).toContain("http://127.0.0.1:12345");
    expect((error as Error).message).toContain(
      join(f.s.directory, "supervisor.log"),
    );
    expect(f.db.metadata(attachmentKey(f.s.research_id))).toBeUndefined();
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
          parseTaskText(initial, file, researchSpecFixture().raw, f.repo),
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
      "Research limits have changed",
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
          parseTaskText(initial, file, researchSpecFixture().raw, f.repo),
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
    const result = await reserveResearchDirectory(db, parent, () =>
      ids.shift()!,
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
    raw = concrete(f);
  f.db.mutate(f.s.research_id, "concrete_task", (m) => {
    Object.assign(
      m.research,
      researchDocuments(
        parseTaskText(raw, file, researchSpecFixture().raw, f.repo),
      ),
    );
    m.research.status = "paused";
  });
  await writeFile(
    join(f.repo, "research_spec.json"),
    researchSpecFixture().raw,
  );
  await writeFile(
    file,
    raw.replace("base_branch:", "max_proposals: 5\nbase_branch:"),
  );
  const server = await startServer(f.db, f.service, { apiOnly: true });
  servers.push(server);
  await expect(
    resumeResearch(
      { ...connection, address: server.address },
      join(alias, "research.md"),
    ),
  ).resolves.toMatchObject({ commit_seq: expect.any(Number) });
  expect(f.db.getResearch(f.s.research_id).limits.max_proposals).toBe(5);
});
