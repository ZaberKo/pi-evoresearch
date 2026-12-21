import {
  SessionManager,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth, type Component } from "@earendil-works/pi-tui";
import { expect, it, vi } from "vitest";
import type {
  AgentManager,
  Info,
} from "../../packages/subagents/src/runtime-types.js";
import { showAgents } from "../../packages/subagents/src/ui.js";

it("browses a task tree, reuses a finished transcript and confirms subtree stops", async () => {
  const agent = (id: string, parent_id: string): Info => ({
    id,
    parent_id,
    agent_type: "reviewer",
    description: "Review " + id,
    status: "idle",
    started: 0,
    ended: 1000,
    tokens: 3,
    session_id: id,
    cwd: process.cwd(),
    model: "test",
    effort: "low",
  });
  const rootId = "root01";
  const agents = [
    agent("first1", rootId),
    agent("second", rootId),
    agent("nested", "first1"),
  ];
  const log = SessionManager.inMemory();
  log.appendCustomEntry("subagent.identity", { id: "private state" });
  log.appendMessage({
    role: "user",
    content: "Inspect \x1b[31mthe code\x1b[0m",
    timestamp: 1,
  });
  const entries = vi.fn(() => log.getBranch());
  const stop = vi.fn(async () => {});
  const manager = {
    rootId,
    all: () => agents,
    entries,
    stop,
    status: () => agents.slice(0, 2),
  } as unknown as AgentManager;
  let panel!: Component & { dispose(): void };
  const done = vi.fn();
  const ctx = {
    mode: "tui",
    ui: {
      custom: (create: Function) => {
        panel = create(
          { terminal: { rows: 14 }, requestRender: vi.fn() },
          { bold: (s: string) => s, fg: (_: string, s: string) => s },
          {},
          done,
        );
      },
    },
  } as unknown as ExtensionContext;
  await showAgents(ctx, manager);
  const key = (data: string) => panel.handleInput!(data);
  const view = () => panel.render(70).join("\n");
  try {
    expect(view()).toMatch(/first1.*nested.*second/s);
    key("\x1b[B");
    key("\r");
    expect(view()).toContain("Subagent nested");
    expect(view()).toContain("Inspect the code");
    expect(view()).not.toContain("private state");
    expect(entries).toHaveBeenCalledTimes(1);
    expect(panel.render(24).every((line) => visibleWidth(line) <= 24)).toBe(
      true,
    );
    key("\x1b");
    key("s");
    expect(view()).toContain("Stop nested");
    key("n");
    expect(stop).not.toHaveBeenCalled();
    key("s");
    key("y");
    expect(stop).toHaveBeenCalledWith(rootId, "nested");
    await vi.waitFor(() => expect(view()).not.toContain("Stopping"));
    key("a");
    key("y");
    expect(stop.mock.calls.slice(1)).toEqual([
      [rootId, "first1"],
      [rootId, "second"],
    ]);
  } finally {
    panel.dispose();
  }
});
