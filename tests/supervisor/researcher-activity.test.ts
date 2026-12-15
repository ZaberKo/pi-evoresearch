import {
  writeRoleRuntime,
  type RoleRuntime,
} from "../../src/supervisor/role-runtime.js";
import { expect, it } from "vitest";
import { supervisorFixture } from "../support/supervisor.js";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { reference } from "../../src/pi/context.js";

async function fixture() {
  const f = await supervisorFixture();
  const actor = {
    role: "researcher" as const,
    token: f.store.issueToken(f.s.research_id, "researcher"),
    nonce: "current-researcher",
  };
  writeRoleRuntime(f.store, f.s.research_id, "researcher", {
    ...actor,
    pid: process.pid,
    start_identity: null,
    launched_at: Date.now(),
    exited_at: null,
  } satisfies RoleRuntime);
  let sequence = 0;
  const report = (status: string, nonce = actor.nonce) =>
    f.internal.dispatch(`activity-${++sequence}`, "researcher_activity", {
      actor: { ...actor, nonce },
      status,
    });
  return { ...f, actor, report };
}

it("records activity while research is paused, without duplicate events", async () => {
  const f = await fixture();
  f.store.mutate(f.s.research_id, "pause_fixture", (m) => {
    m.research.status = "paused";
  });
  await f.report("running");
  const busy = f.store.getResearch(f.s.research_id);
  expect(busy.researcher_status).toBe("running");
  expect(busy.status).toBe("paused");
  await f.report("running");
  expect(f.store.getResearch(f.s.research_id).state_version).toBe(
    busy.state_version,
  );
  await f.report("idle");
  expect(f.store.getResearch(f.s.research_id).researcher_status).toBe("idle");
});

it.each(["starting", "api_error", "failed", "stopped"] as const)(
  "does not let late activity overwrite %s",
  async (status) => {
    const f = await fixture();
    f.store.mutate(f.s.research_id, "status_fixture", (m) => {
      m.research.researcher_status = status;
    });
    await f.report("idle");
    await f.report("running");
    expect(f.store.getResearch(f.s.research_id).researcher_status).toBe(status);
  },
);

it("rejects stale processes and invalid activity values", async () => {
  const f = await fixture();
  await expect(f.report("idle", "previous-researcher")).rejects.toThrow(
    "stale",
  );
  await expect(f.report("ready")).rejects.toThrow(
    "Invalid Researcher activity",
  );
  expect(f.store.getResearch(f.s.research_id).researcher_status).toBe("idle");
});

it.each(["running", "idle", "failed", "api_error", "stopped"] as const)(
  "saving a native session preserves %s",
  async (status) => {
    const f = await fixture();
    await mkdir(f.s.directory, { recursive: true });
    const manager = SessionManager.create(
      f.s.directory,
      join(f.root, "agent", "sessions"),
    );
    manager.appendMessage({
      role: "user",
      content: "Research",
      timestamp: Date.now(),
    });
    manager.appendMessage(fauxAssistantMessage("Recorded progress"));
    const ref = reference(manager);
    f.store.mutate(f.s.research_id, "status_fixture", (m) => {
      m.research.researcher_status = status;
    });
    await f.internal.dispatch("saved-session", "session", {
      actor: f.actor,
      session: ref,
    });
    const saved = f.store.getResearch(f.s.research_id);
    expect(saved.researcher_session).toEqual(ref);
    expect(saved.researcher_status).toBe(status);
  },
);
