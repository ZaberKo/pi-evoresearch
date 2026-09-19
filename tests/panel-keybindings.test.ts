import { researchFixtureDocuments } from "../src/dev/fixture-spec.js";
import { baselineFixture } from "./helpers/baseline.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CustomEditor,
  getSelectListTheme,
  initTheme,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  TuiMainScreen,
  getKeybindings,
  setKeybindings,
  type Terminal,
} from "@earendil-works/pi-tui";
// Inspect the installed Pi defaults in tests; runtime receives this manager from Pi.
import { KeybindingsManager } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { ResearchPanel } from "../src/ui/panel.js";
import { ConversationView } from "../src/ui/conversation.js";
import * as client from "../src/client.js";
import type { Snapshot } from "../src/protocol/index.js";

vi.mock("../src/client.js", async (original) => ({
  ...(await original<typeof client>()),
  snapshot: vi.fn(),
  sessionLog: vi.fn(),
  command: vi.fn(),
}));
vi.mock("../src/supervisor/embedded.js", () => ({
  getOwnedSession: () => undefined,
}));
const originalKeys = getKeybindings();
const panels: ResearchPanel[] = [];
afterEach(() => {
  for (const panel of panels.splice(0)) panel.dispose();
  setKeybindings(originalKeys);
  vi.restoreAllMocks();
  vi.clearAllMocks();
});
function setup(
  bindings: ConstructorParameters<typeof KeybindingsManager>[0] = {},
) {
  initTheme("dark", false);
  const keys = new KeybindingsManager(bindings);
  setKeybindings(keys);
  const tui = new TuiMainScreen({
    columns: 120,
    rows: 45,
    kittyProtocolActive: false,
    start() {},
    stop() {},
    async drainInput() {},
    write() {},
    moveBy() {},
    hideCursor() {},
    showCursor() {},
    clearLine() {},
    clearFromCursor() {},
    clearScreen() {},
    setTitle() {},
    setProgress() {},
  } as Terminal);
  const data = {
    task: { title: "Keys", primary: [] },
    research: {
      baseline: baselineFixture("/tmp"),
      research_id: "r",
      ...researchFixtureDocuments({ title: "Keys", primary: [] }),
      status: "running",
    },
    workers: [],
    reviews: [],
    evaluations: [],
    messages: [],
    as_of_seq: 1,
    llm: { active: 0, queued: 0, limit: 4 },
  } as unknown as Snapshot;
  vi.mocked(client.snapshot).mockResolvedValue(data);
  vi.mocked(client.sessionLog).mockResolvedValue({
    entries: [
      {
        message: {
          ...fauxAssistantMessage([
            { type: "thinking", thinking: "THINKING EVIDENCE" },
            {
              type: "text",
              text: Array.from({ length: 100 }, (_, i) => `History ${i}`).join(
                "\n\n",
              ),
            },
          ]),
        },
      },
    ],
    total: 1,
    next_before: null,
    path: "/tmp/session.jsonl",
    system_prompt: "System",
  });
  vi.mocked(client.command).mockResolvedValue({ commit_seq: 2 });
  const panel = new ResearchPanel(
    tui,
    { fg: (_: string, text: string) => text } as Theme,
    {
      research: data.research,
      address: "http://127.0.0.1",
      token: "test",
    } as client.Connection,
    vi.fn(),
    undefined,
    keys,
  );
  panels.push(panel);
  panel.handleInput("\x1bOQ"); // F2
  return { panel, keys, tui };
}
describe("research panel keyboard routing", () => {
  it("preserves native cursor movement and paging in Researcher input and filters", () => {
    const { panel, keys, tui } = setup();
    const native = new CustomEditor(
      tui,
      { borderColor: (s) => s, selectList: getSelectListTheme() },
      keys,
    );
    const draft = Array.from(
      { length: 30 },
      (_, i) => `line ${i} two words`,
    ).join("\n");
    for (const filtering of [false, true]) {
      if (filtering) {
        panel.handleInput("\x1bOP");
        panel.handleInput("\x06");
      }
      panel.editor.setText(draft);
      native.setText(draft);
      panel.editor.render(100);
      native.render(100);
      for (const key of [
        "\x1b[1;5D",
        "\x1b[1;5C",
        "\x1b[1;5H",
        "\x1b[1;5F",
        "\x1b[5~",
        "\x1b[6~",
        "\x06",
      ]) {
        panel.handleInput(key);
        native.handleInput(key);
        expect(panel.editor.getCursor()).toEqual(native.getCursor());
        expect(panel.editor.getText()).toBe(native.getText());
      }
    }
  });
  it("uses Enter for steer and the configured follow-up binding for queue, never sending while browsing", async () => {
    const { panel } = setup({ "app.message.followUp": "ctrl+q" });
    panel.editor.setText("Steer request");
    panel.handleInput("\r");
    await vi.waitFor(() =>
      expect(client.command).toHaveBeenCalledWith(
        expect.anything(),
        "message",
        { text: "Steer request", mode: "steer" },
      ),
    );
    await vi.waitFor(() => expect(panel.editor.disableSubmit).toBe(false));
    panel.editor.setText("Queued request");
    panel.handleInput("\x11");
    await vi.waitFor(() =>
      expect(client.command).toHaveBeenCalledWith(
        expect.anything(),
        "message",
        { text: "Queued request", mode: "queue" },
      ),
    );
    await vi.waitFor(() => expect(panel.editor.disableSubmit).toBe(false));
    const calls = vi.mocked(client.command).mock.calls.length;
    panel.editor.setText("Keep draft");
    panel.handleInput("\x1b[21~"); // F10
    panel.handleInput("\r");
    panel.handleInput("\x11");
    expect(vi.mocked(client.command).mock.calls.length).toBe(calls);
    expect(panel.editor.getText()).toBe("Keep draft");
    expect(panel.editor.focused).toBe(false);
    panel.handleInput("\x1b[21~");
    expect(panel.editor.focused).toBe(true);
  });
  it.each([
    ["alt+enter", "\x1b\r"],
    ["ctrl+q", "\x11"],
  ] as const)(
    "queues with the %s binding used by Pi on different platforms",
    async (binding, input) => {
      const { panel } = setup({ "app.message.followUp": binding });
      panel.editor.setText("Platform queue");
      panel.handleInput(input);
      await vi.waitFor(() =>
        expect(client.command).toHaveBeenCalledWith(
          expect.anything(),
          "message",
          { text: "Platform queue", mode: "queue" },
        ),
      );
      expect(panel.editor.getText()).toBe("");
    },
  );
  it("restores a failed submission to the Researcher draft without overwriting a Worker filter", async () => {
    const { panel } = setup();
    let reject!: (error: Error) => void;
    vi.mocked(client.command).mockReturnValue(
      new Promise((_, fail) => {
        reject = fail;
      }),
    );
    panel.editor.setText("Undelivered message");
    panel.handleInput("\r");
    panel.handleInput("\x1bOP");
    panel.handleInput("\x06");
    panel.editor.setText("worker filter");
    reject(new Error("Disconnected"));
    await vi.waitFor(() => expect(panel.editor.disableSubmit).toBe(false));
    expect(panel.editor.getText()).toBe("worker filter");
    panel.handleInput("\x1bOQ");
    expect(panel.editor.getText()).toBe("Undelivered message");
  });
  it("shows the platform's configured follow-up key and honors a remapped submit key", async () => {
    const { panel, keys } = setup({ "tui.input.submit": "f4" });
    expect(panel.render(120).join("\n")).toContain(
      keys.getKeys("app.message.followUp").join("/"),
    );
    panel.editor.setText("Remapped submit");
    panel.handleInput("\x1bOS");
    await vi.waitFor(() =>
      expect(client.command).toHaveBeenCalledWith(
        expect.anything(),
        "message",
        { text: "Remapped submit", mode: "steer" },
      ),
    );
    expect(panel.editor.focused).toBe(true);
  });
  it("gives remapped editor keys and Researcher plugin shortcuts priority over F-key navigation", () => {
    const { panel } = setup({ "tui.editor.cursorWordLeft": "f3" });
    panel.editor.setText("one two");
    panel.handleInput("\x1bOR");
    expect(panel.editor.getCursor().col).toBe(4);
    const shortcut = vi.fn((input: string) => input === "\x1bOS");
    panel.editor.onExtensionShortcut = shortcut;
    panel.handleInput("\x1bOS");
    expect(shortcut).toHaveBeenCalledOnce();
    expect(panel.editor.focused).toBe(true);
    expect(panel.editor.getText()).toBe("one two");
  });
  it("keeps Researcher draft separate from a Worker filter and preserves it across history focus", () => {
    const { panel } = setup();
    panel.editor.setText("Researcher draft");
    panel.handleInput("\x1bOP");
    panel.handleInput("\x06");
    panel.editor.setText("worker filter");
    panel.handleInput("\x1bOQ");
    expect(panel.editor.getText()).toBe("Researcher draft");
    panel.handleInput("\x1b[21~");
    panel.handleInput("\x1b[5~");
    panel.handleInput("\x1b[1;5F");
    expect(panel.editor.getText()).toBe("Researcher draft");
    panel.handleInput("\x1b[21~");
    expect(panel.editor.focused).toBe(true);
  });
  it("scrolls history only in browse focus and restores native thinking visibility with Ctrl+T", async () => {
    const { panel } = setup();
    await vi.waitFor(() => expect(client.sessionLog).toHaveBeenCalled());
    await vi.waitFor(() =>
      expect(panel.render(120).join("\n")).toContain("History 99"),
    );
    panel.handleInput("\x1b[5~");
    expect(panel.render(120).join("\n")).toContain("History 99");
    panel.handleInput("\x1b[21~");
    panel.handleInput("\x1b[5~");
    expect(panel.render(120).join("\n")).not.toContain("History 99");
    panel.handleInput("\x1b[1;5F");
    expect(panel.render(120).join("\n")).toContain("History 99");
    const toggle = vi.spyOn(ConversationView.prototype, "setHideThinking");
    panel.handleInput("\x14");
    expect(toggle).toHaveBeenLastCalledWith(true);
    panel.handleInput("\x1b[21~");
    panel.handleInput("\x14");
    expect(toggle).toHaveBeenLastCalledWith(false);
    expect(panel.editor.getText()).toBe("");
  });
  it("uses native thinking components for both existing and newly received messages", () => {
    const { tui } = setup();
    const view = new ConversationView(tui, "/tmp");
    const message = fauxAssistantMessage([
      { type: "thinking", thinking: "PRIVATE THOUGHT" },
      { type: "text", text: "Answer" },
    ]);
    view.reset([{ message: message as unknown as Record<string, unknown> }]);
    const output = () =>
      view.components.flatMap((c) => c.render(100)).join("\n");
    expect(output()).toContain("PRIVATE THOUGHT");
    view.setHideThinking(true);
    expect(output()).not.toContain("PRIVATE THOUGHT");
    view.event({ type: "message_start", message });
    expect(output()).not.toContain("PRIVATE THOUGHT");
    view.setHideThinking(false);
    expect(output()).toContain("PRIVATE THOUGHT");
    view.dispose();
  });
});
