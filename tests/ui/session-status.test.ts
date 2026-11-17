import { expect, it } from "vitest";
import {
  SessionManager,
  initTheme,
  getMarkdownTheme,
  type AgentSession,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { sessionStatusLines } from "../../src/ui/session-status.js";
import { recordSessionDisplay } from "../../src/pi/session-display.js";
import { surface } from "../../src/ui/style.js";
// Use both installed native palettes to exercise foreground/background resets.
import { theme as nativeTheme } from "../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";

const theme = { fg: (_: string, value: string) => value } as Theme;
const base = {
  theme,
  width: 160,
  role: "Reviewer abc123",
  status: "reviewing",
  mode: "read only" as const,
  following: true,
  recordedModel: null,
};
it("uses the selected live session's model, context, thinking and queue", () => {
  const session = {
    sessionManager: SessionManager.inMemory(),
    model: { provider: "selected", id: "review-model", contextWindow: 100000 },
    thinkingLevel: "high",
    pendingMessageCount: 2,
    isCompacting: true,
    getContextUsage: () => ({
      tokens: 90000,
      contextWindow: 100000,
      percent: 90,
    }),
  } as unknown as AgentSession;
  recordSessionDisplay(session.sessionManager, session);
  const text = sessionStatusLines({ ...base, session }).join("\n");
  expect(text).toContain("Reviewer abc123");
  expect(text).toContain("compacting");
  expect(text).toContain("READ ONLY");
  expect(text).toContain("review-model");
  expect(text).toContain("think:high");
  expect(text).toContain("context 90.0k/100.0k (90%)");
  expect(text).toContain("TPS: —");
  expect(text).toContain("2 queued messages");
  expect(text).not.toContain("saved session");
});
it("uses saved model changes and marks unavailable live context instead of guessing from defaults", () => {
  const text = sessionStatusLines({
    ...base,
    following: false,
    recordedModel: "saved/new-model",
  }).join("\n");
  expect(text).toContain("saved/new-model");
  expect(text).toContain("saved session");
  expect(text).toContain("context unavailable");
  expect(text).toContain("↑ scrolled up");
  expect(sessionStatusLines(base).join("\n")).toContain("model unavailable");
});
it("keeps ANSI themed status rows within the available terminal width", () => {
  initTheme("dark", false);
  const colored = {
    fg: (_: string, value: string) => getMarkdownTheme().heading(value),
  } as Theme;
  const rows = sessionStatusLines({ ...base, theme: colored, width: 28 });
  expect(rows).toHaveLength(2);
  expect(rows.every((row) => visibleWidth(row) <= 28)).toBe(true);
  expect(rows[0]).not.toBe(stripTerminalSequences(rows[0]!));
});
it("keeps model, thinking and context together at normal and compact widths", () => {
  const recordedDisplay = {
    model: "zai/glm-5.3",
    model_name: "GLM-5.3",
    thinking_level: "max",
    response_speed: {
      tokens_per_second: 42.3,
      estimated: true,
      streaming: true,
    },
    context_usage: { tokens: 12000, contextWindow: 1000000, percent: 1.2 },
  };
  for (const width of [60, 80, 120, 180]) {
    const [identity, metrics] = sessionStatusLines({
      ...base,
      width,
      recordedDisplay,
      responseSpeed: recordedDisplay.response_speed,
      live: true,
    });
    expect(identity).toMatch(/^ READ ONLY {3}◆ Reviewer abc123/);
    expect(identity).toContain("reviewing");
    expect(metrics).toMatch(/^ GLM-5\.3 {3}think:max/);
    expect(metrics).toContain(width >= 80 ? "12.0k/1.0M" : "1% ctx");
    expect(metrics).toMatch(/TPS: 42\.3 tok\/s $/);
  }
});

it("clears transient speed and compacting state when showing a saved session", () => {
  const text = sessionStatusLines({
    ...base,
    status: "interrupted",
    isCompacting: true,
    recordedDisplay: {
      model: "saved/model",
      model_name: "Saved Model",
      thinking_level: "high",
      context_usage: { tokens: 12000, contextWindow: 100000, percent: 12 },
    },
    responseSpeed: {
      tokens_per_second: 42,
      estimated: true,
      streaming: true,
    },
  }).join("\n");
  expect(text).toContain("Saved Model");
  expect(text).toContain("12.0k/100.0k");
  expect(text).toContain("TPS: —");
  expect(text).toContain("interrupted");
  expect(text).not.toContain("compacting");
});

it.each(["dark", "light"])(
  "keeps input mode and continuous surfaces at narrow widths in %s",
  (palette) => {
    initTheme(palette, false);
    for (const width of [20, 28, 60, 100, 160]) {
      const rows = sessionStatusLines({
        ...base,
        theme: nativeTheme,
        width,
        role: "Reviewer 很长的研究名称 abc123456789",
        status: "waiting for experiment",
      });
      expect(rows.every((row) => visibleWidth(row) === width)).toBe(true);
      expect(stripTerminalSequences(rows[0]!)).toContain("READ ONLY");
      // Track the native Theme's SGR commands: every visible span, including
      // ellipses produced by truncation, must retain an enclosing background.
      for (const row of [
        ...rows,
        surface(nativeTheme, "A very long selected row", 12, true),
      ]) {
        let painted = false;
        for (const token of row.match(/\x1b\[[0-9;]*m|[^\x1b]+/g) ?? []) {
          if (token.startsWith("\x1b[")) {
            const operation = Number(token.slice(2, -1).split(";")[0]);
            if (operation === 0 || operation === 49) painted = false;
            else if (operation === 48) painted = true;
          } else expect(painted, "Unpainted text: " + token).toBe(true);
        }
        expect(painted).toBe(false);
      }
    }
  },
);
