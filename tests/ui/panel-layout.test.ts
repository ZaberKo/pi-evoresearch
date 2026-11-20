import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as pi from "@earendil-works/pi-coding-agent";
import * as client from "../../src/client.js";
import { panelFixture } from "../support/panel.js";
import { mergeConfig } from "../../src/config/index.js";
import {
  CURSOR_MARKER,
  visibleWidth,
  stripTerminalSequences,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";

vi.mock("@earendil-works/pi-coding-agent", async (original) => ({
  ...(await original<typeof pi>()),
  copyToClipboard: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../src/client.js", async (original) => ({
  ...(await original<typeof client>()),
  snapshot: vi.fn(),
  sessionLog: vi.fn(),
  command: vi.fn(),
  get: vi.fn(),
}));
beforeEach(() => vi.resetAllMocks());
afterEach(() => vi.restoreAllMocks());

describe("Research panel layout", () => {
  it("shows unlimited LLM concurrency in the status bar", async () => {
    const { panel, data } = panelFixture({ activateInput: false });
    data.llm = { active: 6, queued: 0, limit: null };
    await panel.refresh();
    expect(stripTerminalSequences(panel.render(120).join("\n"))).toContain(
      "LLM 6/∞",
    );
  });
  it("shows total recorded tokens and input-weighted cache hit rate only on the Agents overview", async () => {
    const { panel, data } = panelFixture({ activateInput: false });
    data.usage = {
      input: 500,
      output: 100,
      cache_read: 1500,
      cache_write: 0,
      total_tokens: 2100,
      cache_hit_rate: 0.75,
      incomplete: false,
    };
    await panel.refresh();
    panel.handleInput("\x1b");
    expect(panel.render(120).join("\n")).toContain(
      "Tokens 2.1k (cache hit 75.0%)",
    );
    data.prior = {
      elapsed: 3_600_000,
      estimated: false,
      usage: {
        input: 2000,
        output: 100,
        cache_read: 0,
        cache_write: 0,
        total_tokens: 2100,
        cache_hit_rate: 0,
        incomplete: false,
      },
    };
    const clock = vi
      .spyOn(Date, "now")
      .mockReturnValue(data.research.created_at + 60_000);
    try {
      await panel.refresh();
      for (const width of [120, 40]) {
        const summary = stripTerminalSequences(panel.render(width).join("\n"));
        expect(summary).toContain("Research time 1h 1m");
        expect(summary).toContain("Tokens 4.2k (cache hit 37.5%)");
      }
    } finally {
      clock.mockRestore();
    }
    panel.handleInput("2");
    expect(panel.render(120).join("\n")).not.toContain("cache hit");
  });

  it("shows captured thinkingLevel and per-role compaction in Settings", async () => {
    const { panel, data } = panelFixture({ activateInput: false });
    data.research.config = mergeConfig({
      roles: {
        researcher: {
          thinkingLevel: "max",
          compaction: { reserveTokens: 32768 },
        },
      },
    });
    data.research.config.pi_model_defaults = {
      model: "fixture/default",
      thinkingLevel: "high",
    };
    await panel.refresh();
    panel.handleInput("\x1b");
    panel.handleInput("3");
    const rendered = stripTerminalSequences(panel.render(120).join("\n"));
    expect(rendered).toContain('"thinkingLevel": "high"');
    expect(rendered).toContain('"thinkingLevel": "max"');
    expect(rendered).toContain('"reserveTokens": 32768');
    expect(rendered).toContain('"worker": {}');
    expect(rendered).not.toContain('"thinking":');
    expect(rendered).not.toContain("Context settings");
    panel.handleInput("\x1b[6~");
    expect(stripTerminalSequences(panel.render(120).join("\n"))).toContain(
      "Dashboard (current attachment)",
    );
  });

  it("shows the attachment Dashboard settings without exposing login credentials", async () => {
    const { panel } = panelFixture({
      activateInput: false,
      dashboardConfig: {
        host: "research.example.com",
        port: 41000,
        tls: null,
        basic_auth: { username: "hidden-user", password: "hidden-password" },
      },
    });
    await panel.refresh();
    panel.handleInput("\x1b");
    panel.handleInput("3");
    panel.render(120);
    panel.handleInput("\x1b[6~");
    const rendered = stripTerminalSequences(panel.render(120).join("\n"));
    expect(rendered).toContain("research.example.com");
    expect(rendered).toContain('"port": 41000');
    expect(rendered).toContain('"basic_auth": true');
    expect(rendered).not.toContain("hidden-user");
    expect(rendered).not.toContain("hidden-password");
  });

  it("uses foreground selection for headers and Agents while preserving Population and Settings surfaces", async () => {
    const { panel, theme } = panelFixture({ activateInput: false });
    await panel.refresh();
    panel.handleInput("\x1b");
    const background = vi.fn((_color: string, text: string) => text);
    theme.bg = background;
    let lines = panel.render(120).join("\n");
    expect(lines).toContain("[1 Agents]");
    expect(lines).toContain("› Researcher");
    expect(background).not.toHaveBeenCalled();
    panel.handleInput("2");
    panel.render(120);
    expect(background).toHaveBeenCalledWith(
      "selectedBg",
      expect.stringContaining("Baseline"),
    );
    background.mockClear();
    panel.handleInput("3");
    panel.render(120);
    expect(background).toHaveBeenCalledWith(
      "userMessageBg",
      expect.stringContaining("Task limits"),
    );
  });

  it.each([false, true])(
    "keeps output following across resize and input toggles (fullscreen=%s)",
    async (fullscreen) => {
      const { panel, tui } = panelFixture({
        fullscreen: fullscreen,
        activateInput: false,
      });
      await vi.waitFor(() =>
        expect(panel.render(120).join("\n")).toContain("History 99"),
      );
      panel.handleInput("\r");
      panel.editor.setText("Draft, not submitted");
      Object.assign(tui.terminal, { rows: 16, columns: 64 });
      let lines = panel.render(64);
      expect(lines).toHaveLength(16);
      expect(lines.join("\n")).toContain("History 99");
      expect(lines.join("\n")).toContain("Draft, not submitted");
      expect(lines.join("\n")).toContain("INPUT");
      const headerRow = lines.findIndex((line) => line.includes("[Context]"));
      const sessionRow = headerRow + 1;
      expect(headerRow).toBeGreaterThanOrEqual(0);
      expect(lines[sessionRow]).toBe("Session: /tmp/session.jsonl");
      panel.handleMouse({ type: "wheel", wheelDelta: -20 } as TuiMouseEvent);
      lines = panel.render(64);
      expect(lines.join("\n")).not.toContain("History 99");
      expect(lines[sessionRow]).toBe("Session: /tmp/session.jsonl");
      panel.handleInput("\x1b");
      Object.assign(tui.terminal, { rows: 24, columns: 80 });
      lines = panel.render(80);
      expect(lines).toHaveLength(24);
      expect(lines.join("\n")).not.toContain("History 99");
      expect(lines.join("\n")).toContain("↑ scrolled up");
      panel.handleInput("\x1b[1;5F");
      expect(panel.render(80).join("\n")).toContain("History 99");
      expect(client.command).not.toHaveBeenCalled();
    },
  );

  it("keeps an editable cursor and status dock in a very short terminal", async () => {
    const { panel, tui } = panelFixture();
    await vi.waitFor(() =>
      expect(panel.render(120).join("\n")).toContain("History 99"),
    );
    panel.editor.setText("A multiline draft\n".repeat(12) + "CURSOR HERE");
    Object.assign(tui.terminal, { rows: 8, columns: 40 });
    const lines = panel.render(40);
    expect(lines).toHaveLength(8);
    expect(lines.some((line) => line.includes(CURSOR_MARKER))).toBe(true);
    expect(lines.join("\n")).toContain("INPUT");
    expect(lines.every((line) => visibleWidth(line) <= 40)).toBe(true);
    expect(client.command).not.toHaveBeenCalled();
  });

  it("displays persisted startup failures on the Agents overview", async () => {
    const { panel, data } = panelFixture();
    data.research.researcher_status = "failed";
    data.research.last_error = {
      source: "researcher",
      operation: "run",
      occurred_at: new Date().toISOString(),
      message: "Runtime agent definition has unknown fields: completionGuard.",
    };
    panel.handleInput("\x1b");
    panel.handleInput("1");
    await vi.waitFor(() =>
      expect(panel.render(120).join("\n")).toContain("completionGuard"),
    );
    expect(panel.render(120).join("\n")).toContain("Researcher ! failed");
    expect(panel.render(120).join("\n")).toContain("/evoresearch resume");
  });

  it("fills the terminal viewport on all three pages", async () => {
    const { panel } = panelFixture({ activateInput: false });
    await vi.waitFor(() => expect(client.snapshot).toHaveBeenCalled());
    for (let page = 1; page <= 3; page++) {
      panel.handleInput(String(page));
      const lines = panel.render(120);
      expect(lines).toHaveLength(45);
      expect(lines.some((line) => line.includes("Esc return"))).toBe(true);
    }
  });
});
