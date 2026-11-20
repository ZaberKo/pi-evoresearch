import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as pi from "@earendil-works/pi-coding-agent";
import * as client from "../../src/client.js";
import { panelFixture } from "../support/panel.js";
import {
  CustomEditor,
  getSelectListTheme,
} from "@earendil-works/pi-coding-agent";
import {
  CURSOR_MARKER,
  Input,
  Text,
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

describe("Research panel input", () => {
  it.each([false, true])(
    "propagates native focus changes to the editor and filter (fullscreen=%s)",
    async (fullscreen) => {
      const { panel, tui } = panelFixture({ fullscreen });
      await panel.refresh();
      const hasCursor = () =>
        panel.render(120).join("\n").includes(CURSOR_MARKER);
      const other = new Text("Other dialog", 0, 0);
      expect(hasCursor()).toBe(true);
      tui.setFocus(other);
      expect(panel.focused).toBe(false);
      expect(panel.editor.focused).toBe(false);
      expect(hasCursor()).toBe(false);
      tui.setFocus(panel);
      expect(panel.editor.focused).toBe(true);
      expect(hasCursor()).toBe(true);

      panel.handleInput("\x1b"); // Browse, retaining the panel's focus.
      expect(panel.focused).toBe(true);
      expect(hasCursor()).toBe(false);
      panel.handleInput("2");
      panel.handleInput("\x06"); // Population filter.
      panel.handleInput("筛选");
      expect(hasCursor()).toBe(true);
      tui.setFocus(other);
      expect(hasCursor()).toBe(false);
      tui.setFocus(panel);
      expect(hasCursor()).toBe(true);
      expect(panel.render(120).join("\n")).toContain("筛选");
      panel.handleInput("\x1b");
      expect(hasCursor()).toBe(false);
      panel.handleInput("1");
      panel.handleInput("\r");
      panel.handleInput("\r"); // Write again.
      expect(hasCursor()).toBe(true);
      panel.dispose();
      expect(panel.editor.focused).toBe(false);
      expect(hasCursor()).toBe(false);
    },
  );

  it("enables input with Enter without submitting the draft, and leaves with Escape", () => {
    const { panel } = panelFixture({ activateInput: false });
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

  it.each(["\x03", "\x1b[99;5u"])(
    "clears a multiline draft with the native clear binding (%j) only while writing",
    (input) => {
      const { panel } = panelFixture({ activateInput: false });
      panel.editor.setText("First line\nSecond line");
      panel.handleInput(input);
      expect(panel.editor.getText()).toBe("First line\nSecond line");
      panel.handleInput("\r");
      expect(panel.render(120).join("\n")).toContain("clear draft");
      panel.handleInput(input);
      panel.handleInput(input);
      expect(panel.editor.getText()).toBe("");
      expect(panel.editor.focused).toBe(true);
      expect(client.command).not.toHaveBeenCalled();
    },
  );

  it("honors a remapped Pi clear binding", () => {
    const { panel } = panelFixture({ bindings: { "app.clear": "f4" } });
    panel.editor.setText("A draft");
    panel.handleInput("\x03");
    expect(panel.editor.getText()).toBe("A draft");
    panel.handleInput("\x1bOS");
    expect(panel.editor.getText()).toBe("");
  });

  it.each(["\x0e", "\x1b[110;5u", "\x1b[27;5;110~"])(
    "toggles input with Ctrl+N (%j), without sending or discarding the draft",
    (input) => {
      const { panel } = panelFixture({ activateInput: false });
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

  it("preserves a Pi Ctrl+N override and allows Enter or fullscreen clicks instead", () => {
    const { panel } = panelFixture({
      bindings: { "tui.editor.cursorLeft": "ctrl+n" },
      activateInput: false,
      fullscreen: true,
    });
    panel.editor.setText("draft");
    panel.handleInput("\x0e");
    expect(panel.editor.focused).toBe(false);
    expect(panel.render(120).join("\n")).toContain(
      "Ctrl+N is assigned in Pi; press Enter to write.",
    );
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
    const { panel } = panelFixture({ activateInput: false, fullscreen: true });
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

  it("preserves native cursor movement and paging in Researcher input", () => {
    const { panel, keys, tui } = panelFixture();
    const native = new CustomEditor(
      tui,
      { borderColor: (s) => s, selectList: getSelectListTheme() },
      keys,
    );
    const draft = Array.from(
      { length: 30 },
      (_, i) => `line ${i} two words`,
    ).join("\n");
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
  });

  it("gives every filter key to Pi's native single-line Input", () => {
    const { panel } = panelFixture({ activateInput: false });
    const native = new Input({ prompt: "Filter › " });
    native.focused = true;
    panel.handleInput("\x1b");
    panel.handleInput("2");
    panel.handleInput("\x06");
    const filterLine = () =>
      panel.render(100).find((line) => line.startsWith("Filter › "));
    for (const key of [
      "two words here",
      "\x1b[1;5D",
      "\x1b[1;5D",
      "\x17",
      "1",
      "\x1b[1;5C",
      "\x01",
      "x",
      "\x1b[5~",
      "\x06",
    ]) {
      panel.handleInput(key);
      native.handleInput(key);
      expect(filterLine()).toBe(native.render(100)[0]);
    }
  });

  it("uses Enter for steer and the configured follow-up binding for queue, never sending while browsing", async () => {
    const { panel } = panelFixture({
      bindings: { "app.message.followUp": "ctrl+q" },
    });
    panel.editor.setText("Steer request");
    panel.handleInput("\r");
    await vi.waitFor(() =>
      expect(client.command).toHaveBeenCalledWith(
        expect.anything(),
        "message",
        expect.objectContaining({ text: "Steer request", mode: "steer" }),
      ),
    );
    await vi.waitFor(() => expect(panel.editor.disableSubmit).toBe(false));
    panel.editor.setText("Queued request");
    panel.handleInput("\x11");
    await vi.waitFor(() =>
      expect(client.command).toHaveBeenCalledWith(
        expect.anything(),
        "message",
        expect.objectContaining({ text: "Queued request", mode: "queue" }),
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
      const { panel } = panelFixture({
        bindings: { "app.message.followUp": binding },
      });
      panel.editor.setText("Platform queue");
      panel.handleInput(input);
      await vi.waitFor(() =>
        expect(client.command).toHaveBeenCalledWith(
          expect.anything(),
          "message",
          expect.objectContaining({ text: "Platform queue", mode: "queue" }),
        ),
      );
      expect(panel.editor.getText()).toBe("");
    },
  );

  it("restores a failed submission to the Researcher draft without overwriting a Worker filter", async () => {
    const { panel } = panelFixture();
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
    panel.handleInput("worker filter");
    reject(new Error("Disconnected"));
    await vi.waitFor(() => expect(panel.editor.disableSubmit).toBe(false));
    expect(panel.render(120).join("\n")).toContain("Filter › worker filter");
    expect(panel.editor.getText()).toBe("Undelivered message");
    panel.handleInput("\x1b");
    panel.handleInput("1");
    panel.handleInput("\r");
    expect(panel.editor.getText()).toBe("Undelivered message");
  });

  it("reuses an unconfirmed request ID for a retry of the same message", async () => {
    const { panel } = panelFixture();
    const command = vi.mocked(client.command);
    command.mockRejectedValueOnce(new Error("Response lost"));
    panel.editor.setText("Send once");
    panel.handleInput("\r");
    await vi.waitFor(() => expect(panel.editor.getText()).toBe("Send once"));
    panel.handleInput("\r");
    await vi.waitFor(() => expect(panel.editor.disableSubmit).toBe(false));
    panel.editor.setText("Send once");
    panel.handleInput("\r");
    expect(command).toHaveBeenCalledTimes(3);
    const firstId = command.mock.calls[0]?.[2]?.request_id;
    expect(firstId).toEqual(expect.any(String));
    expect(command.mock.calls[1]?.[2]?.request_id).toBe(firstId);
    expect(command.mock.calls[2]?.[2]?.request_id).not.toBe(firstId);
  });

  it("shows the platform's configured follow-up key and honors a remapped submit key", async () => {
    const { panel, keys } = panelFixture({
      bindings: { "tui.input.submit": "f4" },
    });
    expect(panel.render(120).join("\n")).toContain(
      keys.getKeys("app.message.followUp").join("/"),
    );
    panel.editor.setText("Remapped submit");
    panel.handleInput("\x1bOS");
    await vi.waitFor(() =>
      expect(client.command).toHaveBeenCalledWith(
        expect.anything(),
        "message",
        expect.objectContaining({ text: "Remapped submit", mode: "steer" }),
      ),
    );
    expect(panel.editor.focused).toBe(true);
  });

  it("gives remapped editor keys and Researcher plugin shortcuts while editing", () => {
    const { panel } = panelFixture({
      bindings: { "tui.editor.cursorWordLeft": "f3" },
    });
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

  it("dispatches an unclaimed plugin shortcut only once before normal editing", () => {
    const { panel } = panelFixture();
    const shortcut = vi.fn(() => false);
    panel.editor.onExtensionShortcut = shortcut;
    panel.handleInput("字");
    expect(shortcut).toHaveBeenCalledExactlyOnceWith("字");
    expect(panel.editor.getText()).toBe("字");
  });

  it("keeps Researcher draft separate from a Worker filter and preserves it across history focus", () => {
    const { panel } = panelFixture();
    panel.editor.setText("Researcher draft");
    panel.handleInput("\x1b");
    panel.handleInput("2");
    panel.handleInput("\x06");
    panel.handleInput("worker filter");
    expect(panel.editor.getText()).toBe("Researcher draft");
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
});
