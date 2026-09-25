import { expect, it } from "vitest";
import {
  initTheme,
  getMarkdownTheme,
  type AgentSession,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { sessionStatusLines } from "../src/ui/session-status.js";
import { surface } from "../src/ui/style.js";
// Use both installed native palettes to exercise foreground/background resets.
import { theme as nativeTheme } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";

const theme = { fg: (_: string, value: string) => value } as Theme;
const base = {
  theme,
  width: 160,
  role: "Reviewer · abc123",
  status: "reviewing",
  mode: "read only" as const,
  following: true,
  recordedModel: null,
};
it("uses the selected live session's model, context, thinking and queue", () => {
  const session = {
    model: { provider: "selected", id: "review-model" },
    thinkingLevel: "high",
    pendingMessageCount: 2,
    isCompacting: true,
    getContextUsage: () => ({
      tokens: 90000,
      contextWindow: 100000,
      percent: 90,
    }),
  } as unknown as AgentSession;
  const text = sessionStatusLines({ ...base, session }).join("\n");
  expect(text).toContain("Reviewer · abc123");
  expect(text).toContain("● compacting");
  expect(text).toContain("READ ONLY");
  expect(text).toContain("selected/review-model");
  expect(text).toContain("thinking high");
  expect(text).toContain("context ≈90.0k/100.0k (90%)");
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
  expect(text).toContain("history · Ctrl+End latest");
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

it.each(["dark", "light"])(
  "keeps input mode and continuous surfaces at narrow widths in %s",
  (palette) => {
    initTheme(palette, false);
    for (const width of [20, 28, 60, 100, 160]) {
      const rows = sessionStatusLines({
        ...base,
        theme: nativeTheme,
        width,
        role: "Reviewer · 很长的研究名称 abc123456789",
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
