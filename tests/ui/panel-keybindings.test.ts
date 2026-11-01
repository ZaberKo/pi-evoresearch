import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { stripVTControlCharacters } from "node:util";
import {
  CompactionSummaryMessageComponent,
  initTheme,
} from "@earendil-works/pi-coding-agent";
import {
  getKeybindings,
  setKeybindings,
  KeybindingsManager,
  TUI_KEYBINDINGS,
} from "@earendil-works/pi-tui";
import * as client from "../../src/client.js";
import { panelFixture } from "../support/panel.js";

vi.mock("../../src/client.js", async (original) => ({
  ...(await original<typeof client>()),
  snapshot: vi.fn(),
  sessionLog: vi.fn(),
  command: vi.fn(),
  get: vi.fn(),
}));
beforeEach(() => vi.resetAllMocks());
afterEach(() => vi.restoreAllMocks());

it.each([
  { bindings: {}, key: "ctrl+o", input: "\x0f", editing: false },
  {
    bindings: { "app.tools.expand": "ctrl+e" },
    key: "ctrl+e",
    input: "\x05",
    editing: false,
  },
  {
    bindings: { "app.tools.expand": "ctrl+e" },
    key: "ctrl+e",
    input: "\x05",
    editing: true,
  },
] as const)(
  "uses the panel's $key for native hints and expansion (editing=$editing)",
  async ({ bindings, key, input, editing }) => {
    const previous = getKeybindings();
    const unrelated = new KeybindingsManager(TUI_KEYBINDINGS);
    setKeybindings(unrelated);
    initTheme("dark", false);
    const originalSummary = new CompactionSummaryMessageComponent({
      role: "compactionSummary",
      tokensBefore: 49135,
      summary: "SAVED SUMMARY",
      timestamp: Date.now(),
    });
    expect(
      stripVTControlCharacters(originalSummary.render(120).join("\n")),
    ).toContain("( to expand)");
    const { panel, keys } = panelFixture({
      bindings,
      activateInput: editing,
    });
    const output = () => stripVTControlCharacters(panel.render(120).join("\n"));
    vi.mocked(client.sessionLog).mockResolvedValue({
      model: null,
      display: null,
      path: "/tmp/session.jsonl",
      system_prompt: null,
      entries: [
        { type: "compaction", tokensBefore: 49135, summary: "SAVED SUMMARY" },
        { type: "branch_summary", fromId: "parent", summary: "BRANCH BODY" },
        {
          message: {
            role: "user",
            content:
              '<skill name="research" location="/tmp/SKILL.md">\nSKILL BODY\n</skill>\n\nCurrent task',
          },
        },
      ],
      total: 3,
      next_before: null,
    });
    try {
      await vi.waitFor(() => expect(output()).toContain("Compacted from"));
      expect(getKeybindings()).toBe(keys);
      expect(
        output().match(
          new RegExp(`\\(${key.replace("+", "\\+")} to expand\\)`, "g"),
        ),
      ).toHaveLength(3);
      expect(output()).not.toContain("( to expand)");
      expect(output()).not.toContain("SAVED SUMMARY");
      panel.handleInput(input);
      expect(output()).toContain("SAVED SUMMARY");
      expect(output()).toContain("BRANCH BODY");
      expect(output()).toContain("SKILL BODY");
      if (!editing) expect(output()).toContain(key + " collapse");
      panel.handleInput(input);
      expect(output()).not.toContain("SAVED SUMMARY");
      panel.dispose();
      expect(getKeybindings()).toBe(unrelated);
    } finally {
      panel.dispose();
      setKeybindings(previous);
    }
  },
);
