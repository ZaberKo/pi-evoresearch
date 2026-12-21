import {
  SessionManager,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth, type Component } from "@earendil-works/pi-tui";
import { expect, it, vi } from "vitest";
import { showAgents, transcript } from "../src/ui.js";
import { previewTasks } from "./fixtures/tasks.js";

it("omits internal state and strips terminal escape sequences", () => {
  const log = SessionManager.inMemory();
  log.appendCustomEntry("subagent.identity", { id: "private state" });
  log.appendMessage({
    role: "user",
    content: "Inspect \x1b[31mthe code\x1b[0m",
    timestamp: 1,
  });
  expect(transcript(log.getBranch())).toBe("user\nInspect the code");
});

it("browses the preview tree, caches a finished transcript and confirms stops", async () => {
  const manager = previewTasks();
  const entries = vi.spyOn(manager, "entries");
  const stop = vi.spyOn(manager, "stop");
  let panel!: Component & { dispose(): void };
  const done = vi.fn();
  const custom = vi.fn((create: Function) => {
    panel = create(
      { terminal: { rows: 24 }, requestRender: vi.fn() },
      { bold: (s: string) => s, fg: (_: string, s: string) => s },
      {},
      done,
    );
  });
  const ctx = { mode: "tui", ui: { custom } } as unknown as ExtensionContext;
  await showAgents(ctx, manager);
  const key = (data: string) => panel.handleInput!(data);
  const view = () => panel.render(70).join("\n");
  try {
    expect(custom).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ overlay: true }),
    );
    expect(view()).toMatch(/a7xm2q.*b3k9vd.*cj8w61.*d9q4hy/s);
    key("\x1b[B");
    key("\r");
    expect(view()).toContain("Subagent b3k9vd");
    expect(view()).toContain("Both callers reach fetchValue");
    expect(entries).toHaveBeenCalledTimes(1);
    expect(panel.render(24).every((line) => visibleWidth(line) <= 24)).toBe(
      true,
    );
    key("\x1b");
    key("\x1b[A");
    key("\r");
    key("\x1b[6~");
    key("\x1b[6~");
    expect(view()).toContain("cache.set(key, value)");
    expect(view()).toContain("Message from root42");
    // Kitty keyboard protocol reports printable keys as escape sequences.
    key("\x1b[115;1:1u");
    expect(panel.render(70)).toHaveLength(24);
    expect(view()).toContain("Stop subtree a7xm2q? y/n");
    key("\x1b[110;1:1u");
    expect(stop).not.toHaveBeenCalled();
    key("s");
    key("y");
    expect(stop).toHaveBeenCalledWith(manager.rootId, "a7xm2q");
    await vi.waitFor(() => expect(view()).not.toContain("Stopping"));
    key("\x1b");
    expect(view()).toMatch(
      /a7xm2q.*stopped.*cj8w61.*stopped.*d9q4hy.*running/s,
    );
    key("a");
    expect(view()).toContain("Stop all subagents? y/n");
    key("y");
    await vi.waitFor(() => expect(view()).not.toContain("Stopping"));
    expect(manager.all().every((a) => a.status === "stopped")).toBe(true);
    key("\x1b");
    expect(done).toHaveBeenCalledOnce();
  } finally {
    panel.dispose();
  }
});
