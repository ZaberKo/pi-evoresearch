import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  initTheme,
  SessionManager,
  type ExtensionAPI,
  type ExtensionContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  getKeybindings,
  setKeybindings,
  KeybindingsManager,
  TUI_KEYBINDINGS,
  stripTerminalSequences,
  visibleWidth,
  type TUI,
  type Component,
} from "@earendil-works/pi-tui";
import { expect, it, vi, onTestFinished } from "vitest";
import { Conversation, Transcript } from "../src/conversation.js";
import { registerPanel } from "../src/dock.js";
import { fit, highlight } from "../src/presentation.js";
import { showAgents } from "../src/ui.js";
import { previewTasks } from "./fixtures/tasks.js";

initTheme("dark");
const bindings = new KeybindingsManager({
  ...TUI_KEYBINDINGS,
  "app.tools.expand": { defaultKeys: ["ctrl+o"] },
});
const tui = { requestRender: vi.fn() } as unknown as TUI;
const plain = {
  fg: (_: string, s: string) => s,
  bg: (_: string, s: string) => s,
  bold: (s: string) => s,
} as unknown as Theme;

it("hides internal entries, strips terminal controls and folds long tool output", () => {
  const log = SessionManager.inMemory();
  log.appendCustomEntry("subagent.identity", { id: "private state" });
  log.appendCustomMessageEntry("hidden", "hidden text", false);
  log.appendMessage({
    role: "user",
    content: "Inspect \x1b[31mthe code\x1b[0m",
    timestamp: 1,
  });
  const call = fauxToolCall("custom_tool", { path: "cache.ts" });
  log.appendMessage(fauxAssistantMessage(call, { stopReason: "toolUse" }));
  log.appendMessage({
    role: "toolResult",
    toolName: call.name,
    toolCallId: call.id,
    isError: false,
    timestamp: 2,
    content: [
      {
        type: "text",
        text: Array.from({ length: 20 }, (_, i) => `Line ${i}`).join("\n"),
      },
    ],
  });
  const transcript = new Transcript(tui, process.cwd());
  for (const entry of log.getBranch()) transcript.append(entry);
  const view = (expanded: boolean) => {
    transcript.setExpanded(expanded);
    return stripTerminalSequences(transcript.render(64).join("\n"));
  };
  expect(view(false)).toMatch(/Inspect the code.*custom_tool.*cache.ts/s);
  expect(view(false)).not.toMatch(/private state|hidden text/);
  expect(view(false)).not.toContain("Line 19");
  expect(view(true)).toContain("Line 19");
});

it("hides the agent IDs and any added instructions around a task", () => {
  for (const extra of ["", "Treat the current worktree as read-only.\n"]) {
    const log = SessionManager.inMemory();
    log.appendMessage({
      role: "user",
      content: `<subagent_context>\nID: abc123\nParent ID: def456\n${extra}</subagent_context>\n<task>\nInspect the cache\n</task>`,
      timestamp: 1,
    });
    const transcript = new Transcript(tui, process.cwd());
    for (const entry of log.getBranch()) transcript.append(entry);
    const text = stripTerminalSequences(transcript.render(80).join("\n"));
    expect(text.trim()).toBe("Inspect the cache");
  }
});

it("follows new messages only while reading the end of the conversation", () => {
  const log = SessionManager.inMemory();
  const message = (content: string) =>
    log.appendMessage({ role: "user", content, timestamp: 1 });
  const manager = {
    liveLeaf: () => log.getLeafId(),
    entries: vi.fn(() => log.getBranch()),
  };
  const agent = previewTasks().all()[0]!;
  const panel = new Conversation();
  const render = () => panel.render(manager, agent, tui, 50, 3).join("\n");
  message("first");
  message("second");
  expect(render()).toContain("second");
  render();
  expect(manager.entries).toHaveBeenCalledTimes(1);
  panel.scroll(-Infinity);
  message("third");
  expect(render()).toContain("first");
  panel.scroll(Infinity);
  expect(render()).toContain("third");
  message("fourth");
  expect(render()).toContain("fourth");
  panel.scroll(-1);
  expect(panel.view.isFollowingEnd).toBe(false);
  panel.render(manager, agent, tui, 50, 100);
  expect(panel.view.isFollowingEnd).toBe(true);
  message("fifth");
  expect(render()).toContain("fifth");
});

async function open() {
  const manager = previewTasks();
  const entries = vi.spyOn(manager, "entries");
  const stop = vi.spyOn(manager, "stop");
  let panel!: Component & { dispose(): void };
  const done = vi.fn();
  const terminal = { rows: 24 };
  const custom = vi.fn((create: Function) => {
    panel = create({ terminal, requestRender: vi.fn() }, plain, bindings, done);
  });
  const ctx = { mode: "tui", ui: { custom } } as unknown as ExtensionContext;
  await showAgents(ctx, manager);
  const key = (data: string) => panel.handleInput!(data);
  const view = (width = 75) =>
    stripTerminalSequences(panel.render(width).join("\n"));
  return { manager, entries, stop, panel, key, view, terminal, done };
}

it("keeps selection across split, full and compact layouts and caches finished sessions", async () => {
  const { manager, panel, view, key, entries, done, terminal } = await open();
  try {
    expect(view()).toMatch(/a7xm2q.*b3k9vd.*cj8w61.*d9q4hy/s);
    expect(entries).not.toHaveBeenCalled();
    key("\x1b[B");
    expect(view(104)).toContain("Both callers reach fetchValue");
    expect(view(132)).toContain("Both callers reach fetchValue");
    expect(entries).toHaveBeenCalledTimes(1);
    key("\r");
    expect(view(132)).toContain("[Esc] Tasks");
    expect(view(132)).not.toContain("[ctrl+end] Latest");
    key("\x1b[B");
    expect(view(132)).toContain("Subagents 2/8");
    key("\x1b[A");
    expect(view()).toContain("Both callers reach fetchValue");
    key("\x1b");
    expect(done).not.toHaveBeenCalled();
    expect(view()).toContain("Subagents 2/8");
    manager.all()[1]!.description = "中🚀\n".repeat(35);
    for (const width of [20, 38, 72, 103, 104, 144]) {
      terminal.rows = 12;
      const lines = panel.render(width);
      expect(lines).toHaveLength(12);
      expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
    }
    key("\x1b");
    expect(done).toHaveBeenCalledOnce();
  } finally {
    panel.dispose();
  }
});

it("requires explicit stop scope and preserves unrelated inactive sessions", async () => {
  const { panel, manager, stop, key, view } = await open();
  try {
    expect(view(105)).toContain(
      "[↑↓] Select   [PgUp/PgDn] Page   [Enter] Read   [S] Stop selected or all   [Esc] Back",
    );
    expect(view(75)).toContain("[S] Stop   [Esc] Back");
    key(" ");
    key("a");
    expect(view()).not.toContain("Confirm");
    key("s");
    expect(view()).toContain("› Cancel");
    expect(view()).toContain("─ Stop tasks ─");
    expect(view()).toContain(
      "Stop a7xm2q and 2 subtasks  Fix duplicate cache writes",
    );
    key("\r");
    key("s");
    key("\x1b[B");
    key("\x1b");
    expect(stop).not.toHaveBeenCalled();
    key("s");
    key("\x1b[B");
    key("\r");
    expect(stop).toHaveBeenCalledWith(manager.rootId, "a7xm2q");
    await vi.waitFor(() => expect(view()).not.toContain("Stopping"));
    expect(
      manager
        .all()
        .slice(0, 3)
        .every((a) => a.status === "stopped"),
    ).toBe(true);
    key("s");
    key("\x1b[B");
    key("\r");
    await vi.waitFor(() => expect(view()).not.toContain("Stopping"));
    expect(manager.all().map((a) => a.status)).toEqual([
      "stopped",
      "stopped",
      "stopped",
      "stopped",
      "idle",
      "failed",
      "interrupted",
      "stopped",
    ]);
  } finally {
    panel.dispose();
  }
});

it("does not apply a stale stop menu when the branch grows", async () => {
  const { panel, manager, stop, key, view } = await open();
  try {
    key("s");
    key("\x1b[B");
    manager.all().push({ ...manager.all()[1]!, id: "new001" });
    key("\r");
    expect(view()).toContain("Tasks changed");
    expect(stop).not.toHaveBeenCalled();
  } finally {
    panel.dispose();
  }
});

it("presents one result heading and preserves unrecognized message content", () => {
  const render = (s: string) => {
    const log = SessionManager.inMemory();
    log.appendCustomMessageEntry("subagent.completion", s, true);
    const view = new Transcript(tui, process.cwd());
    view.append(log.getBranch()[0]!);
    return stripTerminalSequences(view.render(65).join("\n"));
  };
  const text = render("Subagent abc123 finished.\nCheck output\n**OK**");
  expect(text.match(/abc123/g)).toHaveLength(1);
  expect(text).toContain("Check output");
  expect(text).toContain("OK");
  expect(render("Other format")).toContain("Other format");
});

function previewDock(history = false) {
  const api = { registerCommand: vi.fn(), getSettings: () => ({}) };
  const manager = previewTasks(history);
  const panel = registerPanel(api as unknown as ExtensionAPI);
  const command = api.registerCommand.mock.calls[0]![1].handler;
  const editor = {
    getText: vi.fn(() => ""),
    isShowingAutocomplete: vi.fn(() => false),
  };
  const screen = {
    terminal: { rows: 36, columns: 80 },
    requestRender: vi.fn(),
    getFocusedComponent: vi.fn<() => object>(() => editor),
  };
  let input!: (data: string) => { consume: boolean } | undefined;
  let widget!: Component & { dispose(): void };
  let full!: Component & { dispose(): void };
  const unsubscribe = vi.fn();
  const ui = {
    setWidget: vi.fn((_key, create, _options) => {
      widget = create(screen, plain);
    }),
    getEditorText: editor.getText,
    onTerminalInput(handler: typeof input) {
      input = handler;
      return unsubscribe;
    },
    custom: vi.fn(
      (create: Function) =>
        new Promise((resolve) => {
          full = create(screen, plain, bindings, (id: string) => {
            full.dispose();
            resolve(id);
          });
        }),
    ),
  };
  panel.mount({ ui, mode: "tui" } as unknown as ExtensionContext, manager);
  const render = (width = 105) => widget.render(width).join("\n");
  return {
    manager,
    editor,
    screen,
    ui,
    command,
    toggle: () =>
      widget.handleMouse!({ type: "click", button: "left", y: 0 } as Parameters<
        NonNullable<Component["handleMouse"]>
      >[0]),
    render,
    input,
    widget,
    unsubscribe,
    refresh: panel.refresh,
    full: () => full,
  };
}

it("shows running roots only and keeps the same selection through tree and conversation", async () => {
  const { input, render, widget, ui, full, unsubscribe } = previewDock();
  try {
    expect(ui.setWidget.mock.calls[0]![2].placement).toBe("belowEditor");
    expect(render()).toContain("(+2)");
    expect(render()).not.toContain("Trace concurrent");
    expect(input("\r")).toBeUndefined();
    expect(input("\x1b[B")).toEqual({ consume: true });
    expect(render()).toContain("[Enter] Expand");
    input("\r");
    expect(render()).toContain("Trace concurrent");
    input("\x1b[B");
    input("\r");
    expect(full().render(80).join("")).toContain("Trace concurrent");
    full().handleInput!("\x1b");
    expect(full().render(80).join("")).toContain("[Enter] Read");
    full().handleInput!("\x1b");
    await vi.waitFor(() => expect(render()).toContain("▸ Subagents"));
    expect(render()).not.toContain("Trace concurrent");
  } finally {
    widget.dispose();
  }
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it("leaves typing, completion, history and dialogs to Pi and supports mouse selection", async () => {
  const {
    input,
    editor,
    screen,
    render,
    widget,
    toggle,
    manager,
    refresh,
    command,
    full,
  } = previewDock();
  try {
    render();
    editor.getText.mockReturnValueOnce("draft");
    expect(input("\x1b[B")).toBeUndefined();
    screen.getFocusedComponent.mockReturnValueOnce({});
    expect(input("\x1b[B")).toBeUndefined();
    editor.isShowingAutocomplete.mockReturnValueOnce(true);
    expect(input("\x1b[B")).toBeUndefined();
    expect(input("\x1b[A")).toBeUndefined();
    toggle();
    expect(render()).toContain("[Enter] View");
    expect(input("/")).toBeUndefined();
    expect(input("\r")).toBeUndefined();
    editor.getText.mockReturnValue("draft");
    widget.handleMouse!({ type: "click", button: "left", y: 2 } as Parameters<
      NonNullable<Component["handleMouse"]>
    >[0]);
    expect(render()).toMatch(/›.*Trace concurrent.*explorer.*Idle/);
    expect(input("\r")).toBeUndefined();
    editor.getText.mockReturnValue("");
    for (const width of [22, 40, 90])
      expect(widget.render(width).every((s) => visibleWidth(s) <= width)).toBe(
        true,
      );
    toggle();
    manager.all().forEach((a) => (a.status = "idle"));
    refresh();
    expect(render()).toBe("");
    const opened = command();
    expect(full().render(80).join("\n")).toContain(
      "Fix duplicate cache writes",
    );
    full().handleInput!("\x1b");
    await opened;
    expect(render()).toBe("");
  } finally {
    widget.dispose();
  }
});

it("recolors existing subagent messages when Pi switches theme", () => {
  const log = SessionManager.inMemory();
  log.appendCustomMessageEntry(
    "subagent.message",
    "Message from abc123:\nHello",
    true,
  );
  const view = new Transcript(tui, process.cwd());
  view.append(log.getBranch()[0]!);
  const dark = view.render(50).join("\n");
  expect(stripTerminalSequences(dark)).toContain("Message from abc123");
  try {
    initTheme("light");
    view.invalidate();
    const light = view.render(50).join("\n");
    expect(light).not.toBe(dark);
    expect(stripTerminalSequences(light)).toEqual(stripTerminalSequences(dark));
  } finally {
    initTheme("dark");
  }
});

it("leaves page keys to Pi until full screen and pages through the entire tree", async () => {
  const { toggle, render, input, widget, full, screen } = previewDock(true);
  screen.terminal.columns = 132;
  try {
    toggle();
    expect(render()).toContain("1–9/72");
    expect(render()).toMatch(/› ● Fix duplicate cache writes/);
    for (const key of ["\x1b[6~", "\x1b[5~"])
      expect(input(key)).toBeUndefined();
    expect(render()).toMatch(/› ● Fix duplicate cache writes/);
    for (let i = 0; i < 9; i++) input("\x1b[B");
    expect(render()).toContain("2–10/72");
    expect(render(132)).toMatch(/gpt-6\.2-sol +medium/);
    screen.terminal.rows = 12;
    expect(render(65)).toContain("8–10/72");
    screen.terminal.rows = 36;
    expect(render(132)).toContain("› ✓ Check key normalization");
    input("\r");
    const panel = full();
    const view = () => panel.render(132).join("\n");
    expect(view()).toContain("10/72");
    panel.handleInput!("\x1b[6~");
    expect(view()).toContain("42/72");
    panel.handleInput!("\x1b[5~");
    expect(view()).toContain("10/72");
    for (let i = 0; i < 5; i++) panel.handleInput!("\x1b[6~");
    expect(view()).toContain("72/72");
    expect(view()).toContain("old000");
    panel.handleInput!("\x1b");
  } finally {
    widget.dispose();
  }
});
it("uses the same single-row layout for short and long trees", async () => {
  for (const history of [false, true]) {
    const { toggle, render, input, widget, full, screen } =
      previewDock(history);
    screen.terminal.columns = 80;
    try {
      toggle();
      render(80);
      input("\r");
      const panel = full();
      panel.render(80);
      panel.handleInput!("\x1b");
      const rows = (width: number) =>
        stripTerminalSequences(panel.render(width).join("\n"))
          .split("\n")
          .slice(2);
      expect(rows(80)[0]).toMatch(
        /^› ● Fix duplicate cache writes +general +a7xm2q +1m \d+s $/,
      );
      expect(rows(80)[1]).toMatch(
        /^ {2}├─ ✓ Trace concurrent cache misses +explorer +b3k9vd +12s $/,
      );
      expect(rows(80)[2]).toMatch(/^ {2}└─ ● Check cancellation/);
      expect(rows(80)[3]).toMatch(/^ {2}● Reproduce the race/);
      // Narrow panes drop the time first, then the type. The ID stays.
      expect(rows(104)[0]).toMatch(/^› ● Fix.* general +a7xm2q +│/);
      expect(rows(44)[0]).toMatch(/^› ● Fix duplicate cache writes +a7xm2q $/);
      panel.render(80);
      panel.handleMouse!({
        type: "click",
        button: "left",
        x: 5,
        y: 5,
      } as Parameters<NonNullable<Component["handleMouse"]>>[0]);
      expect(panel.render(80)[0]).toContain("Conversation 4/");
      panel.handleInput!("\x1b");
      panel.handleInput!("\x1b");
    } finally {
      widget.dispose();
    }
  }
});

it("names every counted state when they all fit and none otherwise", async () => {
  const { panel, view } = await open();
  try {
    const title = (width: number) => view(width).split("\n")[0]!;
    for (const width of [80, 103, 180, 263])
      expect(title(width)).toMatch(
        /^ Subagents 1\/8  ● 3 running  × 1 failed  ! 1 interrupted  ✓ 2 idle  ■ 1 stopped +(│|$)/,
      );
    for (const width of [42, 78, 104, 140])
      expect(title(width)).toMatch(
        /^ Subagents 1\/8  ● 3  × 1  ! 1  ✓ 2  ■ 1 +(│|$)/,
      );
    expect(title(32)).toMatch(/^ Subagents 1\/8  ● 3  × 1  ! 1 … +$/);
  } finally {
    panel.dispose();
  }
});

it("jumps to either end of the conversation while the task tree has focus", async () => {
  const { panel, view, key } = await open();
  try {
    view(132);
    panel.handleMouse!({
      type: "wheel",
      wheelDelta: -3,
      x: 100,
      y: 10,
    } as Parameters<NonNullable<Component["handleMouse"]>>[0]);
    expect(view(132)).toContain("Jump to latest message · ctrl+end");
    key("\x1b[1;5F");
    expect(view(132)).not.toContain("Jump to latest");
    key("\x1b[1;5H");
    expect(view(132)).toContain("Jump to latest message · ctrl+end");
    expect(view(132)).toContain("Subagents 1/8");
    expect(view(132)).toContain("[Esc] Back");
  } finally {
    panel.dispose();
  }
});

it("gives the task tree and conversation the same width", async () => {
  const { panel, view } = await open();
  try {
    for (const width of [104, 105, 160, 263]) {
      const [left, right] = view(width).split("\n")[1]!.split("┼");
      expect(Math.abs(left!.length - right!.length)).toBeLessThanOrEqual(1);
    }
  } finally {
    panel.dispose();
  }
});

it("adapts the dock header and columns without shortening titles", () => {
  const { toggle, render, widget } = previewDock();
  try {
    toggle();
    const header = (width: number) => render(width).split("\n")[0]!;
    expect(header(30)).toBe(" ▾ Subagents  3 running");
    expect(header(52)).toContain("[Esc] Collapse");
    expect(header(52)).not.toContain("Select");
    expect(header(90)).toMatch(/Select.*View.*Collapse/);
    for (let width = 54; width <= 160; width++) {
      const output = render(width);
      expect(output).toContain("Check cancellation and retry behavior");
      for (const line of output.split("\n"))
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
    }
    expect(render(54)).not.toContain("explorer");
    expect(render(72)).toContain("explorer");
    expect(render(120)).toContain("gpt-6.2-sol");
  } finally {
    widget.dispose();
  }
});

it("keeps the conversation readable in small terminals", async () => {
  const { panel, view, key, terminal } = await open();
  try {
    key("\r");
    expect(view(24)).toMatch(/● Running {2}a7xm2q/);
    expect(view(32)).toMatch(/general {2}a7xm2q +\n/);
    view(32);
    key("\x1b[5~");
    expect(view(24)).toContain("↓ Latest · ctrl+end");
    expect(view(24)).toContain("[Esc] Tasks");
    view(80);
    key("\x1b[5~");
    expect(view(80)).toContain("↓ Jump to latest message · ctrl+end");
    terminal.rows = 5;
    expect(view(60)).not.toContain("Fix duplicate");
    key("\x1b");
    key("s");
    terminal.rows = 24;
    expect(view(24)).toContain("Stop 4 tasks");
  } finally {
    panel.dispose();
  }
});

it("keeps Esc in the key hints on narrow terminals", async () => {
  const { panel, key, view } = await open();
  try {
    for (const width of [20, 32, 48, 64])
      expect(view(width)).toContain("[Esc] Back");
    key("\r");
    for (const width of [20, 32, 48, 64])
      expect(view(width)).toContain("[Esc] Tasks");
    expect(view(80)).toContain("[ctrl+o] Expand");
    key("\x0f");
    expect(view(80)).toContain("[ctrl+o] Collapse");
    key("\x1b");
    key("s");
    for (const width of [20, 32, 48])
      expect(view(width)).toContain("[Esc] Cancel");
  } finally {
    panel.dispose();
  }
});

it("highlights the whole selected row when its title is shortened", () => {
  const background = "\x1b[48;5;24m";
  const theme = {
    ...plain,
    bg: (_: string, s: string) => background + s + "\x1b[49m",
    getBgAnsi: () => background,
  } as unknown as Theme;
  const line = highlight(theme, fit("Reproduce the race", 10) + "  1m 2s");
  expect(stripTerminalSequences(line)).toBe("Reproduce…  1m 2s");
  expect(line).toContain("\x1b[0m");
  expect(line.replaceAll("\x1b[0m" + background, "")).not.toContain("\x1b[0m");
});

it("gives dock titles the space that short metadata leaves", () => {
  const { toggle, render, widget, manager } = previewDock();
  try {
    toggle();
    expect(render(120)).toContain("Inspect historical latency traces");
    expect(render(120)).not.toContain("…");
    const status = () =>
      stripTerminalSequences(render(120))
        .split("\n")
        .slice(1)
        .map((line) => line.search(/Running|Idle|Failed|Interrupted|Stopped/));
    expect(new Set(status()).size).toBe(1);
    manager.all()[0]!.model = "provider/" + "long-model-name".repeat(6);
    expect(new Set(status()).size).toBe(1);
    expect(render(120)).toContain("Fix duplicate");
  } finally {
    widget.dispose();
  }
});

it("pages the conversation on narrow screens until Tab opens the task tree", async () => {
  const { toggle, render, input, widget, full } = previewDock(true);
  try {
    toggle();
    render(80);
    input("\r");
    const panel = full();
    const view = () => panel.render(80).join("\n");
    expect(view()).toContain("Fix duplicate cache writes");
    expect(view()).toContain("All 64 readers");
    for (let i = 0; i < 4; i++) {
      const previous = view();
      panel.handleInput!("\x1b[5~");
      expect(view()).not.toEqual(previous);
    }
    expect(view()).toContain("Jump to latest message · ctrl+end");
    for (let i = 0; i < 4; i++) panel.handleInput!("\x1b[6~");
    expect(view()).not.toContain("Jump to latest");
    panel.handleInput!("\x1b[5~");
    view();
    panel.handleMouse!({
      type: "click",
      button: "left",
      x: 40,
      y: 34,
    } as Parameters<NonNullable<Component["handleMouse"]>>[0]);
    expect(view()).toContain("All 64 readers");
    panel.handleInput!("\t");
    view();
    panel.handleInput!("\x1b[6~");
    expect(view()).toContain("33/72");
    panel.handleInput!("\x1b");
  } finally {
    widget.dispose();
  }
});

it("shows Pi's scrollbar while scrolling and emits no message markers", async () => {
  vi.useFakeTimers();
  const { toggle, render, input, widget, full } = previewDock(true);
  try {
    toggle();
    render(140);
    input("\r");
    const panel = full();
    const lines = () => panel.render(140).map(stripTerminalSequences);
    const bar = () =>
      lines()
        .map((line) => line[139])
        .join("");
    const mouse = (type: string, x: number, y: number) =>
      panel.handleMouse!({ type, button: "left", x, y } as Parameters<
        NonNullable<Component["handleMouse"]>
      >[0]);
    const rule = lines().at(-2);
    expect(rule).toMatch(/^─+┴─+$/);
    expect(bar()).not.toContain("┃");

    panel.handleInput!("\x1b[5~");
    const scrolled = lines();
    expect(bar()).toMatch(/│┃+/);
    expect(scrolled.at(-2)).toMatch(
      /^─+┴─+ ↓ Jump to latest message · ctrl\+end ─+$/,
    );
    // Terminals may move to the next row when a marker is not at its start.
    panel.handleInput!("\x1b[1;5H");
    expect(panel.render(140).join("")).not.toContain("\x1b]133;");
    vi.advanceTimersByTime(1000);
    expect(bar()).not.toContain("┃");

    // Dragging continues outside the column and stops on release.
    const bottom = lines().length - 3;
    panel.handleInput!("\x1b[1;5F");
    lines();
    expect(mouse("press", 139, bottom)).toMatchObject({ capture: true });
    mouse("drag", 90, 0);
    expect(bar()).toContain("█");
    const top = lines();
    expect(top.at(-2)).toContain("Jump to latest message");
    mouse("drag", 90, bottom);
    expect(lines().at(-2)).toBe(rule);
    mouse("release", 90, bottom);
    expect(bar()).not.toContain("█");
    mouse("drag", 90, 0);
    expect(lines().at(-2)).toBe(rule);

    // Opening the stop menu during a drag must not leave the drag active.
    panel.handleInput!("\x1b");
    lines();
    mouse("press", 139, bottom);
    panel.handleInput!("s");
    lines();
    mouse("release", 139, bottom);
    panel.handleInput!("\x1b");
    lines();
    mouse("press", 90, 10);
    mouse("drag", 90, 0);
    expect(lines().at(-2)).toBe(rule);
  } finally {
    widget.dispose();
    vi.useRealTimers();
  }
});

it("keeps the selected model and thinking level visible across full-screen resizes", async () => {
  const { panel, manager, terminal, view, key } = await open();
  try {
    manager.all()[0]!.model = "long-provider-name/long-model-name";
    key("\r");
    for (const [width, height] of [
      [145, 40],
      [104, 12],
      [45, 10],
      [24, 16],
      [110, 32],
    ] as const) {
      terminal.rows = height;
      const output = view(width);
      expect(output).toContain("medium");
      expect(output).not.toContain("effort");
      expect(output).not.toContain("long-provider-name");
      if (width >= 45) expect(output).toContain("long-model-name");
      expect(output.split("\n")).toHaveLength(height);
    }
  } finally {
    panel.dispose();
  }
});

it("re-enters the visible dock window after editing a draft", async () => {
  const { toggle, input, render, widget } = previewDock(true);
  try {
    toggle();
    render();
    for (let i = 0; i < 18; i++) input("\x1b[B");
    expect(render()).toContain("11–19/72");
    expect(input("a")).toBeUndefined();
    render();
    input("\x1b[B");
    const lines = render().split("\n");
    expect(lines[0]).toContain("11–19/72");
    expect(lines[1]).toMatch(/^› /);
  } finally {
    widget.dispose();
  }
});

it("shares the tree between dock and panel and refreshes after a task update", async () => {
  const { input, render, widget, manager, refresh, toggle, full } =
    previewDock();
  const all = vi.spyOn(manager, "all");
  try {
    toggle();
    render();
    input("\r");
    const panel = full();
    panel.render(125);
    panel.render(105);
    expect(all).toHaveBeenCalledTimes(1);
    manager.all()[0]!.status = "idle";
    all.mockClear();
    refresh();
    refresh();
    render();
    expect(stripTerminalSequences(panel.render(125).join("\n"))).toContain(
      "● 2  ",
    );
    expect(all).toHaveBeenCalledTimes(1);
    panel.handleInput!("\x1b");
  } finally {
    widget.dispose();
  }
});

it.each([
  ["finished", "Completed"],
  ["failed", "Failed"],
  ["stopped", "Stopped"],
])(
  "shows %s with a readable Markdown body on narrow terminals",
  (status, title) => {
    const log = SessionManager.inMemory();
    log.appendCustomMessageEntry(
      "subagent.completion",
      `Subagent abc123 ${status}.\nVerify cache misses\n**Check** two concurrent requests and confirm only one write.`,
      true,
    );
    const transcript = new Transcript(tui, process.cwd());
    transcript.append(log.getBranch()[0]!);
    const lines = transcript.render(32);
    expect(lines.every((line) => visibleWidth(line) <= 32)).toBe(true);
    const text = stripTerminalSequences(lines.join("\n"));
    expect(text).toContain(title);
    expect(text).toMatch(/│ +Check/);
    expect(text).not.toContain("**");
  },
);

it("renders a launch once with the actual model and level in nested conversations", () => {
  const log = SessionManager.inMemory();
  const call = fauxToolCall("subagent_spawn", { description: "Review tests" });
  log.appendMessage(fauxAssistantMessage(call, { stopReason: "toolUse" }));
  log.appendMessage({
    role: "toolResult",
    toolName: call.name,
    toolCallId: call.id,
    isError: false,
    timestamp: 1,
    content: [
      { type: "text", text: "abc123 · reviewer · running · Review tests" },
    ],
    details: {
      id: "abc123",
      agent_type: "reviewer",
      model: "provider/my-model",
      effort: "high",
    },
  });
  const transcript = new Transcript(tui, process.cwd());
  for (const entry of log.getBranch()) transcript.append(entry);
  const text = stripTerminalSequences(transcript.render(95).join("\n"));
  expect(text.match(/Review tests/g)).toHaveLength(1);
  expect(text).toMatch(/reviewer +abc123 +my-model +high/);
});

it("stops refreshing when the last live task settles", async () => {
  vi.useFakeTimers();
  const { toggle, render, input, widget, full, screen, manager, refresh } =
    previewDock();
  try {
    toggle();
    render();
    input("\r");
    const panel = full();
    panel.render(120);
    screen.requestRender.mockClear();
    vi.advanceTimersByTime(1000);
    expect(screen.requestRender).toHaveBeenCalled();
    for (const agent of manager.all()) agent.status = "idle";
    refresh();
    render();
    panel.render(120);
    screen.requestRender.mockClear();
    vi.advanceTimersByTime(2000);
    expect(screen.requestRender).not.toHaveBeenCalled();
    panel.handleInput!("\x1b");
  } finally {
    widget.dispose();
    vi.useRealTimers();
  }
});

it.each(["completion", "message"])(
  "folds long %s by wrapped lines and preserves the full text",
  (kind) => {
    const previous = getKeybindings();
    onTestFinished(() => setKeybindings(previous));
    setKeybindings(
      new KeybindingsManager({
        ...TUI_KEYBINDINGS,
        "app.tools.expand": { defaultKeys: ["ctrl+o"] },
      }),
    );
    const log = SessionManager.inMemory();
    const header =
      kind === "completion"
        ? "Subagent abc123 finished.\nInspect cache"
        : "Message from abc123:";
    const body =
      "The same key was requested twice. ".repeat(12) + "Retry verified.";
    log.appendCustomMessageEntry(
      "subagent." + kind,
      header + "\n" + body,
      true,
    );
    const transcript = new Transcript(tui, process.cwd());
    transcript.append(log.getBranch()[0]!);
    const render = (width: number) =>
      stripTerminalSequences(transcript.render(width).join("\n"));
    expect(render(38)).toContain("more lines");
    expect(render(38)).not.toContain("Retry verified.");
    expect(render(145)).toContain("Retry verified.");
    transcript.setExpanded(true);
    expect(render(38)).not.toContain("more lines");
    expect(render(38).replaceAll("│", "").replace(/\s+/g, " ")).toContain(
      "Retry verified.",
    );
    transcript.setExpanded(false);
    expect(render(38)).toContain("more lines");
  },
);

it("counts a single task to stop in the singular", async () => {
  const { panel, manager, key, view } = await open();
  try {
    // Leave one running task without subtasks and select a different one.
    const [first, ...others] = manager.all();
    for (const agent of others)
      if (agent.status === "running") agent.status = "idle";
    first!.status = "idle";
    const alone = others.find((a) => a.description.startsWith("Reproduce"))!;
    alone.status = "running";
    key("s");
    expect(view(105)).toContain("Stop 1 task (all running");
  } finally {
    panel.dispose();
  }
});
