import { AssistantActivity } from "../src/delegation/activity.js";
import { Store } from "../src/store/index.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closedReference,
  durableSessionReference,
  roleMailbox,
  runRole,
} from "../src/runner/main.js";
const roots: string[] = [];
function manager() {
  const root = mkdtempSync(join(tmpdir(), "evo-lifecycle-"));
  roots.push(root);
  return SessionManager.create(root, join(root, "sessions"));
}
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
describe("native role lifecycle boundaries", () => {
  it("does not acknowledge an inbox entry before Pi creates the native JSONL file", async () => {
    const session = manager();
    const inbox = session.appendCustomMessageEntry(
      "evoresearch-inbox",
      "User steer",
      true,
      { message_ids: ["message-one"] },
    );
    expect(await durableSessionReference(session)).toBeNull();
    session.appendMessage(fauxAssistantMessage("I received the steer."));
    const persisted = await durableSessionReference(session);
    expect(persisted?.leaf_id).toBe(session.getLeafId());
    expect(readFileSync(persisted!.path, "utf8")).toContain(inbox);
  });
  it("fixes dispatch before a whole unresolved tool batch, not after its first result", () => {
    const session = manager();
    const user = session.appendMessage({
      role: "user",
      content: "Explore then propose",
      timestamp: Date.now(),
    });
    session.appendMessage(
      fauxAssistantMessage(
        [
          fauxToolCall("read", { path: "a" }, { id: "a" }),
          fauxToolCall("launch_worker", {}, { id: "b" }),
        ],
        { stopReason: "toolUse" },
      ),
    );
    session.appendMessage({
      role: "toolResult",
      toolCallId: "a",
      toolName: "read",
      content: [{ type: "text", text: "evidence" }],
      isError: false,
      timestamp: Date.now(),
    });
    expect(closedReference(session).leaf_id).toBe(user);
    const last = session.appendMessage({
      role: "toolResult",
      toolCallId: "b",
      toolName: "launch_worker",
      content: [{ type: "text", text: "accepted" }],
      isError: false,
      timestamp: Date.now(),
    });
    expect(closedReference(session).leaf_id).toBe(last);
  });
  it("keeps Reviewer from consuming Worker compact commands", () => {
    expect(roleMailbox("reviewer", "worker-a")).toBeNull();
    expect(roleMailbox("worker", "worker-a")).toBe("worker-a");
    expect(roleMailbox("researcher")).toBe("researcher");
  });
  it("uses observed helper delivery and native idle instead of an elapsed quiet window", () => {
    const activity = new AssistantActivity(() => undefined);
    expect(activity.ready(true)).toBe(true);
    expect(activity.ready(false)).toBe(false);
    activity.toolCall("agent-call", "Agent", {});
    expect(activity.ready(true)).toBe(false);
    activity.toolResult(
      "agent-call",
      "Agent",
      { agentId: "a", status: "completed" },
      [],
      false,
    );
    expect(activity.ready(true)).toBe(true);
  });
});

it("closes the role database when startup fails before creating a Session", async () => {
  const root = mkdtempSync(join(tmpdir(), "evo-startup-failure-"));
  roots.push(root);
  const closed = vi.spyOn(Store.prototype, "close");
  try {
    await expect(
      runRole({
        role: "researcher",
        researchId: "missing",
        dbPath: join(root, "state.sqlite"),
        token: "explicit-token",
        nonce: "explicit-nonce",
      }),
    ).rejects.toThrow();
    expect(closed).toHaveBeenCalledTimes(1);
  } finally {
    closed.mockRestore();
  }
});

it("rejects implicit environment or argv identity before opening a database", async () => {
  const closed = vi.spyOn(Store.prototype, "close");
  vi.stubEnv("EVORESEARCH_RUNNER_TOKEN", "must-not-be-used");
  try {
    await expect(
      runRole({
        role: "researcher",
        researchId: "missing",
        dbPath: "/must-not-be-opened.sqlite",
        token: "",
        nonce: "",
      }),
    ).rejects.toThrow("provided explicitly");
    expect(closed).not.toHaveBeenCalled();
  } finally {
    closed.mockRestore();
    vi.unstubAllEnvs();
  }
});
