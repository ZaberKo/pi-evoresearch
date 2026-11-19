import type { RoleRuntime } from "../../src/supervisor/role-runtime.js";
import { expect, it } from "vitest";
import { copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { RunnerOptions } from "../../src/runner/main.js";
import { reference } from "../../src/pi/context.js";
import { usageScopeType } from "../../src/pi/usage.js";
import { ResearchUsageReader } from "../../src/server/research-usage.js";
import {
  researcherContextKey,
  type ResearcherContext,
} from "../../src/supervisor/researcher-context.js";
import { supervisorFixture, deferred } from "../support/supervisor.js";

async function nativeSession(root: string, cwd: string, billed = false) {
  await mkdir(cwd, { recursive: true });
  const manager = SessionManager.create(cwd, join(root, "agent", "sessions"));
  manager.appendCustomEntry(usageScopeType, {
    session_id: manager.getSessionId(),
  });
  if (billed)
    manager.appendUsage("research_summary", "faux", "test", {
      input: 100,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 120,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    });
  manager.appendMessage({
    role: "user",
    content: "Accepted task",
    timestamp: Date.now(),
  });
  return reference(manager);
}

it.each(["researcher", "worker", "reviewer"] as const)(
  "indexes %s initialization diagnostics and preserves the role's usable context",
  async (role) => {
    const started = deferred<RunnerOptions>(),
      drain = deferred<void>();
    const f = await supervisorFixture({
      runRole: async (options) => {
        started.resolve(options);
        await drain.promise;
      },
    });
    f.onCleanup(() => drain.resolve());
    const source = await nativeSession(f.root, f.s.directory);
    f.store.mutate(f.s.research_id, "source_fixture", (m) => {
      m.research.researcher_session = source;
    });
    const transition: ResearcherContext = {
      request_id: "reload-source",
      kind: "reload",
      source,
      notice: "Continue the research from its saved context",
    };
    f.store.setMetadata(researcherContextKey(f.s.research_id), transition);
    if (role === "reviewer")
      f.supervisor.service.startReview(
        f.w.worker_id,
        { commit: f.w.parent_commit },
        "review-round",
        "reviewer-one",
      );
    await f.internal.launch(
      role,
      role === "researcher" ? undefined : f.w.worker_id,
      role === "reviewer" ? "review-round" : undefined,
      role === "reviewer" ? { commit: f.w.parent_commit } : undefined,
    );
    const options = await started.promise;
    const actor = {
      role,
      token: options.token,
      nonce: options.nonce,
      ...(role === "researcher" ? {} : { worker_id: f.w.worker_id }),
    };
    const diagnostic = await nativeSession(
      f.root,
      role === "researcher" ? f.s.directory : f.w.worktree_path,
      true,
    );
    await f.internal.dispatch("initialization-diagnostic", "session", {
      actor,
      session: diagnostic,
      initialization_failed: true,
    });
    expect(f.store.researchSessionPaths(f.s.research_id)).toEqual(
      expect.arrayContaining([source.file_path, diagnostic.file_path]),
    );
    expect(
      await new ResearchUsageReader().read(
        f.store.researchSessionPaths(f.s.research_id),
      ),
    ).toMatchObject({
      input: 100,
      output: 20,
      total_tokens: 120,
      incomplete: false,
    });
    const snapshot = f.store.snapshot(f.s.research_id);
    expect(
      await new ResearchUsageReader().readHistory(
        f.store.researchSessionReferences(f.s.research_id, snapshot.as_of_seq),
        snapshot.timing.recorded_at,
      ),
    ).toMatchObject({ total_tokens: 120, incomplete: false });
    expect(f.store.getResearch(f.s.research_id)).toMatchObject({
      researcher_session: source,
      researcher_refresh_count: 0,
    });
    expect(f.store.metadata(researcherContextKey(f.s.research_id))).toEqual(
      transition,
    );
    const target =
      role === "researcher"
        ? "researcher"
        : role === "worker"
          ? f.w.worker_id
          : "review:review-round";
    expect(
      f.store.metadata<RoleRuntime>(
        "runtime:" + f.s.research_id + ":" + target,
      ),
    ).toMatchObject({ session: diagnostic });
    if (role === "worker")
      expect(f.store.worker(f.s.research_id, f.w.worker_id).session).toEqual(
        diagnostic,
      );
    if (role === "reviewer")
      expect(
        f.store.reviews(f.s.research_id, f.w.worker_id)[0]!.session,
      ).toEqual(diagnostic);
    await expect(
      f.internal.dispatch("invalid-flag", "session", {
        actor,
        session: diagnostic,
        initialization_failed: false,
      }),
    ).rejects.toThrow("Invalid initialization diagnostic flag");
    if (role === "researcher") {
      const alias = {
        ...diagnostic,
        file_path: diagnostic.file_path + ".copy.jsonl",
      };
      await copyFile(diagnostic.file_path, alias.file_path);
      await expect(
        f.internal.dispatch("changed-session-path", "session", {
          actor,
          session: alias,
          initialization_failed: true,
        }),
      ).rejects.toThrow("session file identity is immutable");
      expect(f.store.researchSessionPaths(f.s.research_id)).not.toContain(
        alias.file_path,
      );
      expect(
        f.store.metadata<RoleRuntime>(
          "runtime:" + f.s.research_id + ":researcher",
        ),
      ).toMatchObject({ session: diagnostic });
      await f.internal.dispatch("failed-attempt", "failed", {
        actor,
        error: "Billed summary failed",
      });
      f.supervisor.service.resume("retry-initialization");
      expect(
        f.store.metadata<ResearcherContext>(
          researcherContextKey(f.s.research_id),
        ),
      ).toMatchObject({ kind: "reload", source, notice: transition.notice });
      expect(f.store.getResearch(f.s.research_id).researcher_session).toEqual(
        source,
      );
    }
  },
);

it("keeps an unapplied reload's source when its failed Researcher attempt is published", async () => {
  const started = deferred<RunnerOptions>(),
    drain = deferred<void>();
  const f = await supervisorFixture({
    runRole: async (options) => {
      started.resolve(options);
      await drain.promise;
    },
  });
  f.onCleanup(() => drain.resolve());
  const source = await nativeSession(f.root, f.s.directory);
  f.store.setMetadata(researcherContextKey(f.s.research_id), {
    request_id: "reload-source",
    kind: "reload",
    source,
  } satisfies ResearcherContext);
  await f.internal.launch("researcher");
  const options = await started.promise;
  const actor = {
    role: "researcher",
    token: options.token,
    nonce: options.nonce,
  };
  const diagnostic = await nativeSession(f.root, f.s.directory, true);
  await f.internal.dispatch("diagnostic", "session", {
    actor,
    session: diagnostic,
    initialization_failed: true,
  });
  expect(f.store.getResearch(f.s.research_id).researcher_session).toBeNull();
  await f.internal.dispatch("failed", "failed", {
    actor,
    error: "Summary failed",
  });
  f.supervisor.service.resume("retry-reload");
  expect(
    f.store.metadata<ResearcherContext>(researcherContextKey(f.s.research_id)),
  ).toMatchObject({ kind: "reload", source });
  expect(f.store.getResearch(f.s.research_id).researcher_refresh_count).toBe(0);
});
