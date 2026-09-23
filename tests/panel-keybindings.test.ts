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
  TuiAltScreen,
  getKeybindings,
  setKeybindings,
  type Terminal,
  type TuiMouseEvent,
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
  fullscreen = false,
  readOnly = false,
) {
  initTheme("dark", false);
  const keys = new KeybindingsManager(bindings);
  setKeybindings(keys);
  let terminalInput: ((input: string) => void) | undefined;
  const Screen = fullscreen ? TuiAltScreen : TuiMainScreen;
  const tui = new Screen({
    columns: 120,
    rows: 45,
    kittyProtocolActive: false,
    start(onInput) {
      terminalInput = onInput;
    },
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
      readOnly,
    } as client.Connection,
    vi.fn(),
    undefined,
    keys,
  );
  panels.push(panel);
  panel.handleInput("2");
  return {
    panel,
    keys,
    tui,
    data,
    terminalInput: (input: string) => terminalInput?.(input),
  };
}
describe("research panel keyboard routing", () => {
  it("navigates with arrows and numbers only outside text input, preserving drafts", () => {
    const { panel } = setup();
    panel.handleInput("1234567");
    panel.handleInput("\x1b[D");
    expect(panel.editor.getText()).toBe("1234567");
    expect(panel.editor.getCursor().col).toBe(6);
    panel.handleInput("\x1b");
    panel.handleInput("\x1b[D");
    expect(panel.render(120).join("\n")).toContain("[1 Population]");
    panel.handleInput("\x1b[D");
    expect(panel.render(120).join("\n")).toContain("[7 Reviewer]");
    panel.handleInput("\x1b[C");
    expect(panel.render(120).join("\n")).toContain("[1 Population]");
    panel.handleInput("2");
    expect(panel.editor.focused).toBe(true);
    expect(panel.editor.getText()).toBe("1234567");
    expect(client.command).not.toHaveBeenCalled();
  });
  it("clicks wrapped tabs and the editor and scrolls conversation history with the wheel", async () => {
    const { panel } = setup();
    await vi.waitFor(() => expect(client.sessionLog).toHaveBeenCalled());
    const click = (x: number, y: number) =>
      panel.handleMouse({
        type: "click",
        button: "left",
        x,
        y,
        screenX: x,
        screenY: y,
        width: 32,
        height: 45,
        shift: false,
        alt: false,
        ctrl: false,
      });
    let lines = panel.render(32);
    const reviewerRow = lines.findIndex((line) => line.includes("7 Reviewer"));
    expect(reviewerRow).toBeGreaterThan(1);
    expect(
      click(lines[reviewerRow]!.indexOf("7 Reviewer"), reviewerRow),
    ).toEqual({ handled: true });
    expect(panel.render(32).join("\n")).toContain("[7 Reviewer]");
    lines = panel.render(32);
    const researcherRow = lines.findIndex((line) =>
      line.includes("2 Researcher"),
    );
    click(lines[researcherRow]!.indexOf("2 Researcher"), researcherRow);
    expect(panel.editor.focused).toBe(true);
    await vi.waitFor(async () => {
      await panel.refresh();
      expect(panel.render(120).join("\n")).toContain("History 99");
    });
    panel.handleMouse({ type: "wheel", wheelDelta: -10 } as TuiMouseEvent);
    expect(panel.render(120).join("\n")).not.toContain("History 99");
    panel.editor.setText("Mouse draft");
    lines = panel.render(120);
    click(
      1,
      lines.findIndex((line) => line.includes("Mouse draft")),
    );
    expect(panel.editor.focused).toBe(true);
    expect(client.command).not.toHaveBeenCalled();
  });
  it("receives terminal mouse clicks through Pi's fullscreen dispatcher", async () => {
    const { panel, tui, terminalInput } = setup({}, true);
    panel.handleInput("\x1b");
    panel.handleInput("1");
    tui.addChild(panel);
    tui.setFocus(panel);
    tui.start();
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
      // SGR mouse press/release, one-based terminal column 20 and row 2.
      terminalInput("\x1b[<0;20;2M");
      terminalInput("\x1b[<0;20;2m");
      await vi.waitFor(() =>
        expect(panel.render(120).join("\n")).toContain("[2 Researcher]"),
      );
      expect(panel.editor.focused).toBe(true);
    } finally {
      tui.stop();
    }
  });
  it("displays persisted startup failures on the Population page", async () => {
    const { panel, data } = setup();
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
    expect(panel.render(120).join("\n")).toContain("Researcher failed");
    expect(panel.render(120).join("\n")).toContain("/evoresearch resume");
  });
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
        panel.handleInput("\x1b");
        panel.handleInput("1");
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
    panel.handleInput("\x1b"); // Browse history
    panel.handleInput("\x11");
    expect(vi.mocked(client.command).mock.calls.length).toBe(calls);
    expect(panel.editor.getText()).toBe("Keep draft");
    expect(panel.editor.focused).toBe(false);
    panel.handleInput("\r");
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
    panel.handleInput("\x1b");
    panel.handleInput("1");
    panel.handleInput("\x06");
    panel.editor.setText("worker filter");
    reject(new Error("Disconnected"));
    await vi.waitFor(() => expect(panel.editor.disableSubmit).toBe(false));
    expect(panel.editor.getText()).toBe("worker filter");
    panel.handleInput("\x1b");
    panel.handleInput("2");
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
  it("gives remapped editor keys and Researcher plugin shortcuts while editing", () => {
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
    panel.handleInput("\x1b");
    panel.handleInput("1");
    panel.handleInput("\x06");
    panel.editor.setText("worker filter");
    panel.handleInput("\x1b");
    panel.handleInput("2");
    expect(panel.editor.getText()).toBe("Researcher draft");
    panel.handleInput("\x1b");
    panel.handleInput("\x1b[5~");
    panel.handleInput("\x1b[1;5F");
    expect(panel.editor.getText()).toBe("Researcher draft");
    panel.handleInput("\r");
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
    panel.handleInput("\x1b");
    panel.handleInput("\x1b[5~");
    expect(panel.render(120).join("\n")).not.toContain("History 99");
    panel.handleInput("\x1b[1;5F");
    expect(panel.render(120).join("\n")).toContain("History 99");
    const toggle = vi.spyOn(ConversationView.prototype, "setHideThinking");
    panel.handleInput("\x14");
    expect(toggle).toHaveBeenLastCalledWith(true);
    panel.handleInput("\r");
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

it("focuses Researcher immediately and reserves numbers and arrows for editing until Escape", () => {
  const { panel } = setup();
  expect(panel.editor.focused).toBe(true);
  panel.handleInput("1234567");
  panel.handleInput("\x1b[D");
  panel.handleInput("x");
  expect(panel.editor.getText()).toBe("123456x7");
  expect(panel.render(120).join("\n")).toContain("[2 Researcher]");
  panel.handleInput("\x1b");
  panel.handleInput("\x1b[C");
  expect(panel.render(120).join("\n")).toContain("[3 Worker]");
  panel.handleInput("2");
  expect(panel.editor.focused).toBe(true);
  expect(panel.editor.getText()).toBe("123456x7");
});

it("shows stopped Researcher history without an editable input or message submission", async () => {
  const { panel } = setup({}, false, true);
  await panel.refresh();
  expect(panel.render(120).join("\n")).toContain(
    "Stopped research · read only",
  );
  panel.handleInput("\r");
  panel.handleInput("Cannot send this");
  expect(panel.editor.focused).toBe(false);
  expect(panel.editor.getText()).toBe("");
  panel.editor.onSubmit?.("Cannot bypass read-only mode");
  expect(client.command).not.toHaveBeenCalled();
  panel.handleInput("\x1b[C");
  expect(panel.render(120).join("\n")).toContain("[3 Worker]");
});
