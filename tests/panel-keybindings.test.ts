import { mergeConfig } from "../src/config/index.js";
import * as pi from "@earendil-works/pi-coding-agent";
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
  Text,
  CURSOR_MARKER,
  visibleWidth,
  stripTerminalSequences,
} from "@earendil-works/pi-tui";
// Inspect the installed Pi defaults in tests; runtime receives this manager from Pi.
import { KeybindingsManager } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { ResearchPanel } from "../src/ui/panel.js";
import { ConversationView } from "../src/ui/conversation.js";
import * as client from "../src/client.js";
import type { Snapshot } from "../src/protocol/index.js";

vi.mock("@earendil-works/pi-coding-agent", async (original) => ({
  ...(await original<typeof pi>()),
  copyToClipboard: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../src/client.js", async (original) => ({
  ...(await original<typeof client>()),
  snapshot: vi.fn(),
  sessionLog: vi.fn(),
  command: vi.fn(),
  get: vi.fn(),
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
  activateInput = true,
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
      researcher_status: "running",
      config: mergeConfig(),
    },
    workers: [],
    reviews: [],
    evaluations: [],
    messages: [],
    as_of_seq: 1,
    llm: { active: 0, queued: 0, limit: 4 },
  } as unknown as Snapshot;
  vi.mocked(client.snapshot).mockResolvedValue(data);
  vi.mocked(client.get).mockResolvedValue({
    live: false,
    epoch: "",
    sequence: 0,
    events: [],
  });
  vi.mocked(client.sessionLog).mockResolvedValue({
    model: null,
    display: null,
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
  const theme = { fg: (_: string, text: string) => text } as Theme;
  const panel = new ResearchPanel(
    tui,
    theme,
    {
      research: data.research,
      address: "http://127.0.0.1",
      token: "test",
      readOnly,
    } as client.Connection,
    vi.fn(),
    keys,
  );
  panels.push(panel);
  panel.handleInput("\r"); // Open Researcher from the Agents tree.
  if (activateInput && !readOnly) panel.handleInput("\x0e");
  return {
    panel,
    keys,
    tui,
    data,
    theme,
    terminalInput: (input: string) => terminalInput?.(input),
  };
}
describe("research panel keyboard routing", () => {
  it("shows total recorded tokens and input-weighted cache hit rate only on the Agents overview", async () => {
    const { panel, data } = setup({}, false, false, false);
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
    panel.handleInput("2");
    expect(panel.render(120).join("\n")).not.toContain("cache hit");
  });

  it("shows captured thinkingLevel and per-role compaction in Settings", async () => {
    const { panel, data } = setup({}, false, false, false);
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
    expect(rendered).toContain('"inheritance_summary_tokens": 12000');
    expect(rendered).not.toContain('"thinking":');
    expect(rendered).not.toContain("Context settings");
  });
  it("uses foreground selection for headers and Agents while preserving Population and Settings surfaces", async () => {
    const { panel, theme } = setup({}, false, false, false);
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
    "leaves Population text selection to the terminal (fullscreen=%s)",
    async (fullscreen) => {
      const copy = vi.mocked(pi.copyToClipboard);
      const { panel } = setup({}, fullscreen, false, false);
      await panel.refresh();
      panel.handleInput("\x1b");
      panel.handleInput("2");
      const y = panel
        .render(120)
        .findIndex((line) => line.includes("Baseline · commit"));
      for (const type of ["press", "drag", "release"] as const) {
        expect(
          panel.handleMouse({
            type,
            button: "left",
            x: 20,
            y,
          } as TuiMouseEvent),
        ).not.toEqual({ capture: true });
      }
      expect(copy).not.toHaveBeenCalled();
      expect(panel.render(120).join("\n")).not.toContain("\x1b[7m");
    },
  );
  it("lists Workers by creation time regardless of ancestry and filters without adding ancestors", async () => {
    const { panel, data } = setup({}, false, false, false);
    data.workers = [
      { worker_id: "first", parent_worker_id: null, created_at: 1 },
      { worker_id: "child", parent_worker_id: "first", created_at: 3 },
      { worker_id: "second", parent_worker_id: null, created_at: 2 },
    ].map((worker) => ({
      ...worker,
      status: "running",
      description: worker.worker_id,
      assignment: { content: worker.worker_id },
    })) as Snapshot["workers"];
    await panel.refresh();
    panel.handleInput("\x1b");
    panel.handleInput("2");
    const output = panel.render(120).join("\n");
    expect(output.indexOf("Worker · second")).toBeLessThan(
      output.indexOf("Worker · child"),
    );
    panel.handleInput("\x06");
    panel.editor.setText("child");
    panel.editor.onSubmit?.("child");
    const filtered = panel.render(120).join("\n");
    expect(filtered).toContain("Worker · child");
    expect(filtered).not.toContain("Worker · first");
    expect(filtered).not.toContain("Worker · second");
  });
  it.each([false, true])(
    "keeps output following across resize and input toggles (fullscreen=%s)",
    async (fullscreen) => {
      const { panel, tui } = setup({}, fullscreen, false, false);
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
      panel.handleMouse({ type: "wheel", wheelDelta: -20 } as TuiMouseEvent);
      expect(panel.render(64).join("\n")).not.toContain("History 99");
      panel.handleInput("\x1b");
      Object.assign(tui.terminal, { rows: 24, columns: 80 });
      lines = panel.render(80);
      expect(lines).toHaveLength(24);
      expect(lines.join("\n")).not.toContain("History 99");
      expect(lines.join("\n")).toContain("history · Ctrl+End latest");
      panel.handleInput("\x1b[1;5F");
      expect(panel.render(80).join("\n")).toContain("History 99");
      expect(client.command).not.toHaveBeenCalled();
    },
  );
  it("keeps an editable cursor and status dock in a very short terminal", async () => {
    const { panel, tui } = setup();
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
  it("resumes following on submission, but does not undo a later manual scroll when delivery finishes", async () => {
    const { panel } = setup();
    await vi.waitFor(() =>
      expect(panel.render(120).join("\n")).toContain("History 99"),
    );
    panel.handleMouse({ type: "wheel", wheelDelta: -15 } as TuiMouseEvent);
    expect(panel.render(120).join("\n")).not.toContain("History 99");
    let delivered!: () => void;
    vi.mocked(client.command).mockReturnValue(
      new Promise((resolve) => {
        delivered = () => resolve({ commit_seq: 2 });
      }),
    );
    panel.editor.setText("Continue research");
    panel.handleInput("\r");
    expect(panel.render(120).join("\n")).toContain("History 99");
    panel.handleMouse({ type: "wheel", wheelDelta: -15 } as TuiMouseEvent);
    const history = () =>
      panel.render(120).flatMap((line) => line.match(/History \d+/g) ?? []);
    const before = history();
    delivered();
    await vi.waitFor(() => expect(panel.editor.disableSubmit).toBe(false));
    expect(history()).toEqual(before);
  });
  it("follows later output after scrolling down to the end, including an extra wheel tick at the end", async () => {
    const { panel, data } = setup({}, false, false, false);
    await vi.waitFor(() =>
      expect(panel.render(120).join("\n")).toContain("History 99"),
    );
    panel.handleMouse({ type: "wheel", wheelDelta: -12 } as TuiMouseEvent);
    expect(panel.render(120).join("\n")).not.toContain("History 99");
    panel.handleMouse({ type: "wheel", wheelDelta: 1000 } as TuiMouseEvent);
    expect(panel.render(120).join("\n")).toContain("History 99");
    panel.handleMouse({ type: "wheel", wheelDelta: 3 } as TuiMouseEvent);
    vi.mocked(client.sessionLog).mockResolvedValue({
      model: null,
      display: null,
      entries: [
        {
          message: fauxAssistantMessage([
            {
              type: "text",
              text: Array.from({ length: 120 }, (_, i) => `History ${i}`).join(
                "\n\n",
              ),
            },
          ]),
        },
      ],
      total: 1,
      next_before: null,
      path: "/tmp/session.jsonl",
      system_prompt: "System",
    });
    data.as_of_seq++;
    await panel.refresh();
    expect(panel.render(120).join("\n")).toContain("History 119");
  });
  it("enables input with Enter without submitting the draft, and leaves with Escape", () => {
    const { panel } = setup({}, false, false, false);
    panel.editor.setText("Existing draft");
    panel.handleInput("\r");
    expect(panel.editor.focused).toBe(true);
    expect(client.command).not.toHaveBeenCalled();
    panel.handleInput("\x1b");
    expect(panel.editor.focused).toBe(false);
    expect(panel.editor.getText()).toBe("Existing draft");
    panel.handleInput("\r");
    expect(panel.editor.focused).toBe(true);
    expect(client.command).not.toHaveBeenCalled();
  });
  it.each([60, 120])(
    "opens full-width Population details and returns to the list at width %i",
    async (width) => {
      const { panel, data } = setup({}, false, false, false);
      data.task.auxiliary = [
        { key: "notes", description: "Recorded evidence" },
      ];
      data.research.baseline.result.auxiliary.notes = Array.from(
        { length: 80 },
        (_, i) => `Evidence ${i}`,
      );
      data.workers = Array.from(
        { length: 40 },
        (_, i) =>
          ({
            worker_id: `worker-${i}`,
            parent_worker_id: null,
            status: "completed",
            description: `Proposal ${i}`,
            assignment: { content: `Assignment ${i}` },
            result: null,
          }) as Snapshot["workers"][number],
      );
      await panel.refresh();
      panel.handleInput("2");
      const output = () => panel.render(width).join("\n");
      const range = (name: string) =>
        output().match(new RegExp(`${name} \\d+–\\d+/\\d+`))?.[0];
      const initialList = range("List");
      expect(output()).not.toContain("Primary objectives");
      panel.handleInput("\r");
      expect(output()).toContain("Baseline · Details");
      const initialDetails = range("Details");
      const detailHeader = panel
        .render(width)
        .findIndex((line) => line.includes("Details ·"));
      panel.handleMouse({
        type: "wheel",
        x: 5,
        y: detailHeader + 2,
        wheelDelta: 8,
      } as TuiMouseEvent);
      expect(range("Details")).not.toBe(initialDetails);
      panel.handleInput("\x1b[1;5F");
      expect(output()).toContain("Evidence 79");
      panel.handleInput("\x1b");
      expect(range("List")).toBe(initialList);
      panel.handleInput("\x1b[B");
      panel.handleInput("\r");
      expect(output()).toContain("Worker · worker-0 · Details");
      expect(output()).toContain("Assignment 0");
      panel.handleInput("\x1b");
      expect(output()).toContain("› Worker · worker-0");
      expect(client.command).not.toHaveBeenCalled();
    },
  );
  it.each(["\x0e", "\x1b[110;5u", "\x1b[27;5;110~"])(
    "toggles input with Ctrl+N (%j), without sending or discarding the draft",
    (input) => {
      const { panel } = setup({}, false, false, false);
      panel.editor.setText("Keep this draft");
      expect(panel.editor.focused).toBe(false);
      panel.handleInput(input);
      expect(panel.editor.focused).toBe(true);
      panel.handleInput(input);
      expect(panel.editor.focused).toBe(false);
      expect(panel.editor.getText()).toBe("Keep this draft");
      expect(client.command).not.toHaveBeenCalled();
      panel.handleInput("3");
      panel.handleInput(input);
      expect(panel.render(120).join("\n")).toContain("[3 Settings]");
      expect(panel.editor.focused).toBe(false);
    },
  );
  it("preserves a Pi Ctrl+N override and allows mouse activation instead", () => {
    const { panel } = setup(
      { "tui.editor.cursorLeft": "ctrl+n" },
      false,
      false,
      false,
    );
    panel.editor.setText("draft");
    panel.handleInput("\x0e");
    expect(panel.editor.focused).toBe(false);
    const lines = panel.render(120);
    const y = lines.findIndex((line) => line.includes("click here to write"));
    expect(y).toBeGreaterThan(0);
    panel.handleMouse({
      type: "click",
      button: "left",
      x: 4,
      y,
    } as TuiMouseEvent);
    expect(panel.editor.focused).toBe(true);
    panel.handleInput("\x0e");
    expect(panel.editor.getCursor().col).toBe(4);
    expect(panel.editor.focused).toBe(true);
    const draftRow = panel
      .render(120)
      .findIndex((line) => line.includes("draf")); // Cursor styling splits the final character.
    expect(draftRow).toBeGreaterThan(0);
    panel.handleMouse({
      type: "click",
      button: "left",
      x: 4,
      y: draftRow - 1,
    } as TuiMouseEvent);
    expect(panel.editor.focused).toBe(false);
    expect(panel.editor.getText()).toBe("draft");
    expect(client.command).not.toHaveBeenCalled();
  });
  it("preserves a Researcher plugin's Ctrl+N shortcut in both input modes", () => {
    const { panel } = setup({}, false, false, false);
    const shortcut = vi.fn((input: string) => input === "\x0e");
    panel.editor.onExtensionShortcut = shortcut;
    panel.handleInput("\x0e");
    expect(shortcut).toHaveBeenCalledOnce();
    expect(panel.editor.focused).toBe(false);
    const y = panel
      .render(120)
      .findIndex((line) => line.includes("click here to write"));
    panel.handleMouse({
      type: "click",
      button: "left",
      x: 4,
      y,
    } as TuiMouseEvent);
    expect(panel.editor.focused).toBe(true);
    panel.handleInput("\x0e");
    expect(shortcut).toHaveBeenCalledTimes(2);
    expect(panel.editor.focused).toBe(true);
    panel.handleInput("\x1b");
    expect(panel.editor.focused).toBe(false);
    expect(client.command).not.toHaveBeenCalled();
  });
  it("keeps the scrolled conversation visible while a closing live session switches to saved history", async () => {
    const entries = [
      {
        message: fauxAssistantMessage([
          {
            type: "text",
            text: Array.from({ length: 100 }, (_, i) => `History ${i}`).join(
              "\n\n",
            ),
          },
        ]),
      },
    ];
    const { panel } = setup({}, false, false, false);
    vi.mocked(client.get).mockResolvedValue({
      live: true,
      epoch: "role-one",
      sequence: 0,
      events: [],
      reset: {
        entries,
        cwd: "/tmp",
        path: "/tmp/session.jsonl",
        system_prompt: "System",
        display: null,
        commands: [],
        pending_tool_calls: [],
      },
    });
    await vi.waitFor(() =>
      expect(panel.render(120).join("\n")).toContain("History 99"),
    );
    await vi.waitFor(() =>
      expect(client.get).toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining("epoch=role-one"),
      ),
    );
    panel.handleInput("\x1b[5~"); // Scroll above the latest messages.
    const before = panel
      .render(120)
      .flatMap((line) => line.match(/History \d+/g) ?? []);
    expect(before.length).toBeGreaterThan(0);
    let resolveLog!: (
      value: Awaited<ReturnType<typeof client.sessionLog>>,
    ) => void;
    vi.mocked(client.sessionLog).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveLog = resolve;
        }),
    );
    vi.mocked(client.sessionLog).mockClear();
    vi.mocked(client.get).mockResolvedValue({
      live: false,
      epoch: "role-one",
      sequence: 0,
      events: [],
    });
    await vi.waitFor(() => expect(client.sessionLog).toHaveBeenCalled());
    expect(
      panel.render(120).flatMap((line) => line.match(/History \d+/g) ?? []),
    ).toEqual(before);
    resolveLog({
      entries,
      total: 1,
      next_before: null,
      path: "/tmp/session.jsonl",
      system_prompt: "System",
    } as Awaited<ReturnType<typeof client.sessionLog>>);
    await vi.waitFor(() =>
      expect(
        panel.render(120).flatMap((line) => line.match(/History \d+/g) ?? []),
      ).toEqual(before),
    );
    await panel.refresh();
    expect(
      panel.render(120).flatMap((line) => line.match(/History \d+/g) ?? []),
    ).toEqual(before);
  });

  it("turns an already open Researcher read-only when the research stops", async () => {
    const { panel, data } = setup();
    await vi.waitFor(() =>
      expect(panel.render(120).join("\n")).toContain("History 99"),
    );
    panel.editor.setText("Keep this draft");
    data.research.researcher_status = "stopped";
    await panel.refresh();
    expect(panel.editor.focused).toBe(false);
    expect(panel.render(120).join("\n")).toContain(
      "Research stopped · message input unavailable",
    );
    panel.handleInput("\x0e");
    expect(panel.editor.focused).toBe(false);
    panel.editor.onSubmit?.("Do not send this");
    expect(client.command).not.toHaveBeenCalled();
    expect(panel.editor.getText()).toBe("Keep this draft");
  });
  it("keeps Population selection stable when a new child is inserted in an earlier branch", async () => {
    const { panel, data } = setup({}, false, false, false);
    await vi.waitFor(() =>
      expect(panel.render(120).join("\n")).toContain("History 99"),
    );
    const add = (id: string, parent: string | null, created: number) =>
      data.workers.push({
        worker_id: id,
        parent_worker_id: parent,
        status: "running",
        created_at: created,
        description: "Description " + id,
        assignment: { content: "Assignment" },
        worktree_path: "/tmp/" + id,
      } as Snapshot["workers"][number]);
    add("first", null, 1);
    add("selected", null, 2);
    await panel.refresh();
    panel.handleInput("\x1b");
    panel.handleInput("2");
    panel.handleInput("\x1b[B");
    panel.handleInput("\x1b[B");
    add("new-child", "first", 3);
    await panel.refresh();
    panel.render(120);
    panel.handleInput("\r");
    expect(panel.render(120).join("\n")).toContain(
      "Worker · selected · Details",
    );
    panel.handleInput("c");
    await vi.waitFor(() =>
      expect(client.sessionLog).toHaveBeenLastCalledWith(
        expect.anything(),
        "selected",
        1,
        "history",
      ),
    );
  });
  it("opens Worker and nested Reviewer sessions read-only and preserves an opened session after completion", async () => {
    const { panel, data } = setup({}, false, false, false);
    data.workers.push({
      worker_id: "worker-a",
      parent_worker_id: null,
      status: "reviewing",
      created_at: 1,
      description: "Investigate caching",
      assignment: { content: "Investigate caching" },
      worktree_path: "/tmp/worker-a",
    } as Snapshot["workers"][number]);
    await vi.waitFor(() =>
      expect(panel.render(120).join("\n")).toContain("History 99"),
    );
    panel.handleInput("\x1b");
    expect(panel.render(120).join("\n")).toContain("└─ Reviewer");
    const agentLines = panel.render(120);
    const workerRow = agentLines.findIndex((line) =>
      line.includes("Worker · worker-a"),
    );
    expect(workerRow).toBeGreaterThan(0);
    expect(agentLines[workerRow]).not.toContain("Investigate caching");
    const descriptionRow = agentLines.findIndex((line) =>
      line.includes("Investigate caching"),
    );
    expect(descriptionRow).toBeGreaterThan(workerRow);
    panel.handleMouse({
      type: "click",
      button: "left",
      x: 8,
      y: descriptionRow,
      screenX: 8,
      screenY: descriptionRow,
      width: 120,
      height: 45,
      shift: false,
      alt: false,
      ctrl: false,
    });
    await vi.waitFor(() =>
      expect(client.sessionLog).toHaveBeenLastCalledWith(
        expect.anything(),
        "worker-a",
        1,
        "history",
      ),
    );
    expect(panel.render(120).join("\n")).toContain(
      "Worker worker-a · read only",
    );
    panel.handleInput("\r");
    expect(panel.editor.focused).toBe(false);
    panel.handleInput("\x1b");
    panel.handleInput("\x1b[B");
    panel.handleInput("\r");
    await vi.waitFor(() =>
      expect(client.sessionLog).toHaveBeenLastCalledWith(
        expect.anything(),
        "reviewer:worker-a",
        1,
        "history",
      ),
    );
    data.workers[0]!.status = "completed";
    await panel.refresh();
    expect(panel.render(120).join("\n")).toContain(
      "Latest Reviewer session · worker-a · read only",
    );
    expect(panel.editor.focused).toBe(false);
    panel.handleInput("\x1b");
    const tree = panel.render(120).join("\n");
    expect(tree).not.toContain("Worker · worker-a");
    expect(tree).toContain("0 active Workers");
    expect(client.command).not.toHaveBeenCalled();
  });
  it("keeps page navigation separate from conversation input and preserves drafts", () => {
    const { panel } = setup();
    panel.handleInput("1234567");
    panel.handleInput("\x1b[D");
    expect(panel.editor.getText()).toBe("1234567");
    expect(panel.editor.getCursor().col).toBe(6);
    panel.handleInput("\x1b");
    panel.handleInput("\x1b[D");
    expect(panel.render(120).join("\n")).toContain("[3 Settings]");
    panel.handleInput("\x1b[C");
    expect(panel.render(120).join("\n")).toContain("[1 Agents]");
    panel.handleInput("\r");
    expect(panel.editor.focused).toBe(false);
    expect(panel.editor.getText()).toBe("1234567");
    panel.handleInput("\x0e");
    expect(panel.editor.focused).toBe(true);
    expect(client.command).not.toHaveBeenCalled();
  });
  it("clicks page tabs and agent rows without activating message input", async () => {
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
    const settingsRow = lines.findIndex((line) => line.includes("3 Settings"));
    click(lines[settingsRow]!.indexOf("3 Settings"), settingsRow);
    expect(panel.render(32).join("\n")).toContain("[3 Settings]");
    lines = panel.render(32);
    click(lines[1]!.indexOf("1 Agents"), 1);
    lines = panel.render(32);
    const researcher = lines.findIndex((line) => line.includes("› Researcher"));
    click(4, researcher);
    expect(panel.render(120).join("\n")).toContain(
      "Researcher · browse history",
    );
    expect(panel.editor.focused).toBe(false);
    panel.handleInput("\x0e");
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
  it("receives mouse clicks through Pi's fullscreen overlay dispatcher", async () => {
    const { panel, tui, terminalInput } = setup({}, true);
    panel.handleInput("1"); // Still input until Escape.
    panel.handleInput("\x1b");
    panel.handleInput("1");
    tui.showOverlay(panel, {
      width: "100%",
      maxHeight: "100%",
      anchor: "top-left",
    });
    tui.start();
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
      terminalInput("\x1b[<0;20;2M");
      terminalInput("\x1b[<0;20;2m");
      await vi.waitFor(() =>
        expect(panel.render(120).join("\n")).toContain("[2 Population]"),
      );
      expect(panel.editor.focused).toBe(false);
    } finally {
      tui.stop();
    }
  });
  it.each([false, true])(
    "routes wheel input into the Agent conversation instead of the host transcript (fullscreen=%s)",
    async (fullscreen) => {
      const { panel, tui, terminalInput } = setup({}, fullscreen, false, false);
      const screen = tui as TuiAltScreen;
      tui.addChild(
        new Text(
          Array.from({ length: 300 }, (_, i) => `Host ${i}`).join("\n"),
          0,
          0,
        ),
      );
      tui.showOverlay(panel, {
        width: "100%",
        maxHeight: "100%",
        anchor: "top-left",
      });
      tui.start();
      try {
        await vi.waitFor(() =>
          expect(panel.render(120).join("\n")).toContain("History 99"),
        );
        await new Promise((resolve) => setTimeout(resolve, 30));
        const hostTop = screen.viewportTop;
        for (let i = 0; i < 12; i++) terminalInput("\x1b[<64;20;15M");
        const history = () =>
          panel.render(120).flatMap((line) => line.match(/History \d+/g) ?? []);
        await vi.waitFor(() => expect(history()).not.toContain("History 99"));
        const scrolled = history();
        expect(scrolled.length).toBeGreaterThan(0);
        expect(panel.render(120).join("\n")).toContain("[1 Agents]");
        expect(screen.viewportTop).toBe(hostTop);
        await panel.refresh();
        expect(history()).toEqual(scrolled);
        for (let i = 0; i < 20; i++) terminalInput("\x1b[<65;20;15M");
        await vi.waitFor(() => expect(history()).toContain("History 99"));
        expect(screen.viewportTop).toBe(hostTop);
      } finally {
        tui.stop();
      }
    },
  );
  it("releases regular-mode mouse capture for nested dialogs and when the panel closes", () => {
    const { panel, tui } = setup({}, false, false, false);
    const write = vi.spyOn(tui.terminal, "write");
    const view = tui.showOverlay(panel, {
      width: "100%",
      maxHeight: "100%",
      anchor: "top-left",
    });
    expect(write).toHaveBeenLastCalledWith(
      expect.stringContaining("\x1b[?1006h"),
    );
    const dialog = tui.showOverlay(new Text("Dialog", 0, 0));
    expect(write).toHaveBeenLastCalledWith(
      expect.stringContaining("\x1b[?1006l"),
    );
    dialog.hide();
    expect(write).toHaveBeenLastCalledWith(
      expect.stringContaining("\x1b[?1006h"),
    );
    view.hide();
    expect(write).toHaveBeenLastCalledWith(
      expect.stringContaining("\x1b[?1006l"),
    );
    const calls = write.mock.calls.length;
    panel.dispose();
    expect(write).toHaveBeenCalledTimes(calls);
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
        panel.handleInput("2");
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
    panel.handleInput("\x0e");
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
    panel.handleInput("2");
    panel.handleInput("\x06");
    panel.editor.setText("worker filter");
    reject(new Error("Disconnected"));
    await vi.waitFor(() => expect(panel.editor.disableSubmit).toBe(false));
    expect(panel.editor.getText()).toBe("worker filter");
    panel.handleInput("\x1b");
    panel.handleInput("1");
    panel.handleInput("\r");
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
    panel.handleInput("2");
    panel.handleInput("\x06");
    panel.editor.setText("worker filter");
    panel.handleInput("\x1b");
    panel.handleInput("1");
    panel.handleInput("\r");
    expect(panel.editor.getText()).toBe("Researcher draft");
    panel.handleInput("\x1b[5~");
    panel.handleInput("\x1b[1;5F");
    expect(panel.editor.getText()).toBe("Researcher draft");
    panel.handleInput("\x0e");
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
    panel.handleInput("\x0e");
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

it("opens conversations from Agents in browse mode and enables only Researcher input", () => {
  const { panel } = setup({}, false, false, false);
  expect(panel.editor.focused).toBe(false);
  expect(panel.render(120).join("\n")).toContain(
    "Ctrl+N or click here to write to Researcher",
  );
  panel.handleInput("3");
  expect(panel.render(120).join("\n")).toContain("[3 Settings]");
  panel.handleInput("1");
  panel.handleInput("\r");
  expect(panel.editor.focused).toBe(false);
  panel.handleInput("\x0e");
  panel.handleInput("1234567");
  panel.handleInput("\x1b[D");
  panel.handleInput("x");
  expect(panel.editor.getText()).toBe("123456x7");
  panel.handleInput("\x1b"); // browse
  panel.handleInput("\x1b"); // tree
  expect(panel.render(120).join("\n")).not.toContain(
    "Researcher · browse history",
  );
  panel.handleInput("\r");
  expect(panel.editor.focused).toBe(false);
  expect(panel.editor.getText()).toBe("123456x7");
});

it("fills the terminal viewport on all three pages", async () => {
  const { panel } = setup({}, false, false, false);
  await vi.waitFor(() => expect(client.snapshot).toHaveBeenCalled());
  for (let page = 1; page <= 3; page++) {
    panel.handleInput(String(page));
    const lines = panel.render(120);
    expect(lines).toHaveLength(45);
    expect(lines.some((line) => line.includes("Esc return"))).toBe(true);
  }
});

it("shows stopped Researcher history with disabled input", async () => {
  const { panel, data } = setup({}, false, true);
  data.research.researcher_status = "stopped";
  await panel.refresh();
  expect(panel.render(120).join("\n")).toContain(
    "Stopped research · read only",
  );
  panel.handleInput("\x0e");
  expect(panel.render(120).join("\n")).toContain("This research is stopped");
  panel.handleInput("Cannot send this");
  expect(panel.editor.focused).toBe(false);
  expect(panel.editor.getText()).toBe("");
  panel.editor.onSubmit?.("Cannot bypass read-only mode");
  expect(client.command).not.toHaveBeenCalled();
  panel.handleInput("\x1b");
  expect(panel.render(120).join("\n")).toContain("[1 Agents]");
});

it("shows running Agents in a read-only viewer without granting input authority", async () => {
  const { panel, data } = setup({}, false, true);
  data.workers.push({
    worker_id: "worker-a",
    status: "reviewing",
    created_at: 1,
    description: "Inspect the current implementation",
    assignment: { content: "Inspect the current implementation" },
    worktree_path: "/tmp/worker-a",
  } as Snapshot["workers"][number]);
  await panel.refresh();
  await vi.waitFor(() =>
    expect(panel.render(120).join("\n")).toContain("History 99"),
  );
  let text = panel.render(120).join("\n");
  expect(text).toContain("Read-only viewer");
  expect(text).not.toContain("stopped");
  panel.handleInput("\x0e");
  panel.editor.onSubmit?.("Cannot control another Pi's research");
  expect(panel.editor.focused).toBe(false);
  expect(client.command).not.toHaveBeenCalled();

  panel.handleInput("\x1b");
  text = panel.render(120).join("\n");
  expect(text).toContain("Current agents");
  expect(text).toContain("1 active Workers");
  expect(text).toContain("Worker · worker-a");
  expect(text).toContain("Reviewer");
  panel.handleInput("\x1b[B");
  panel.handleInput("\r");
  await vi.waitFor(() =>
    expect(client.sessionLog).toHaveBeenLastCalledWith(
      expect.anything(),
      "worker-a",
      1,
      "history",
    ),
  );
  expect(panel.render(120).join("\n")).toContain("Worker worker-a · read only");
  expect(client.command).not.toHaveBeenCalled();
});
