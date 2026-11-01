import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { stripVTControlCharacters } from "node:util";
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

it("keeps Pi's display and editor preferences when switching conversation views", async () => {
  const { panel } = panelFixture({
    settings: {
      hideThinkingBlock: true,
      outputPad: 0,
      editorPaddingX: 3,
      autocompleteMaxVisible: 7,
    },
    activateInput: false,
  });
  vi.mocked(client.sessionLog).mockResolvedValue({
    model: null,
    display: null,
    path: "/tmp/session.jsonl",
    system_prompt: null,
    entries: [
      {
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "PRIVATE THOUGHT" },
            { type: "text", text: "PUBLIC REPLY" },
          ],
          stopReason: "stop",
        },
      },
    ],
    total: 1,
    next_before: null,
  });
  const output = () => stripVTControlCharacters(panel.render(120).join("\n"));
  await vi.waitFor(() => expect(output()).toContain("PUBLIC REPLY"));
  expect(output()).not.toContain("PRIVATE THOUGHT");
  expect(panel.editor.getPaddingX()).toBe(3);
  expect(panel.editor.getAutocompleteMaxVisible()).toBe(7);
  panel.handleInput("\x14"); // Pi's thinking toggle remains available.
  expect(output()).toContain("PRIVATE THOUGHT");
  panel.handleInput("c"); // Rebuild the transcript using its other history view.
  await vi.waitFor(() => expect(client.sessionLog).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(output()).toContain("PRIVATE THOUGHT"));
});
