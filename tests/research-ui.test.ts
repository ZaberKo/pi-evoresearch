import { describe, expect, it, vi } from "vitest";
import type {
  ExtensionUIContext,
  KeybindingsManager,
  CustomEditor,
} from "@earendil-works/pi-coding-agent";
import type { Editor } from "@earendil-works/pi-tui";
import type { ResearchSession } from "../src/pi/session.js";
import {
  attachResearchUI,
  researchCommands,
  submitResearchInput,
} from "../src/pi/ui.js";

function handleFixture() {
  const original = { theme: {} } as ExtensionUIContext;
  let ui = original;
  let mode = "print";
  const runner = {
    getRegisteredCommands: () => [
      {
        invocationName: "search",
        description: "Search",
        getArgumentCompletions: vi.fn(),
      },
    ],
    getUIContext: () => ui,
    setUIContext: vi.fn((value, selectedMode) => {
      ui = value;
      mode = selectedMode;
    }),
    createContext: () => ({ ui, mode }),
    getShortcuts: vi.fn(() => new Map()),
  };
  const handle = {
    session: {
      extensionRunner: runner,
      promptTemplates: [{ name: "plan", description: "Plan" }],
      prompt: vi.fn(async (_text, options) => options.preflightResult(true)),
      bindExtensions: vi.fn(),
      abort: vi.fn(),
    },
    loader: {
      getSkills: () => ({
        skills: [{ name: "papers", description: "Read papers" }],
      }),
    },
    manager: { getCwd: () => "/tmp" },
    syncModel: vi.fn(async () => {}),
    compactWhenIdle: vi.fn(async () => {}),
    dispose: vi.fn(),
    runInScope: vi.fn((callback: () => unknown) => callback()),
  };
  Object.assign(handle, {
    promptWhenReady: async (
      ...args: Parameters<ResearchSession["promptWhenReady"]>
    ) => {
      await handle.syncModel();
      return handle.session.prompt(args[0], args[1]);
    },
  });
  return {
    handle: handle as unknown as ResearchSession,
    actual: handle,
    runner,
    original,
  };
}

describe("live research session input", () => {
  it("uses native prompt with model synchronization and allows queued input before the model finishes", async () => {
    const { handle, actual } = handleFixture();
    let finish!: () => void;
    const accepted = vi.fn();
    actual.session.prompt.mockImplementation(async (_text, options) => {
      options.preflightResult(true);
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    const operation = submitResearchInput(
      handle,
      "@src/code.ts investigate",
      "steer",
      accepted,
    );
    await vi.waitFor(() => expect(accepted).toHaveBeenCalledOnce());
    expect(actual.syncModel).toHaveBeenCalledOnce();
    expect(actual.session.prompt).toHaveBeenCalledWith(
      "@src/code.ts investigate",
      expect.objectContaining({ streamingBehavior: "steer" }),
    );
    finish();
    await operation;
  });
  it("passes installed commands, skills and templates through the session", async () => {
    const { handle, actual } = handleFixture();
    for (const command of [
      "/search papers",
      "/skill:papers examples",
      "/plan improve",
    ]) {
      await submitResearchInput(handle, command, "queue");
    }
    expect(actual.session.prompt).toHaveBeenCalledTimes(3);
    expect(researchCommands(handle).map((command) => command.name)).toEqual([
      "compact",
      "search",
      "plan",
      "skill:papers",
    ]);
  });
  it.each([" ", "\t", "\n"])(
    "recognizes /compact separated by %j without sending it to the model",
    async (separator) => {
      const { handle, actual } = handleFixture();
      await submitResearchInput(
        handle,
        "/compact" + separator + "protect experiments",
        "queue",
      );
      expect(actual.compactWhenIdle).toHaveBeenCalledWith(
        "protect experiments",
      );
      expect(actual.session.prompt).not.toHaveBeenCalled();
    },
  );
  it("propagates model setup failures without claiming the input was accepted", async () => {
    const { handle, actual } = handleFixture();
    actual.syncModel.mockRejectedValue(new Error("Model missing"));
    const accepted = vi.fn();
    await expect(
      submitResearchInput(handle, "hello", "queue", accepted),
    ).rejects.toThrow("Model missing");
    expect(accepted).not.toHaveBeenCalled();
    expect(actual.session.prompt).not.toHaveBeenCalled();
  });
});

describe("selected session UI lifetime", () => {
  it("runs plugin shortcuts in the selected role scope and restores the editor callback", async () => {
    const { handle, actual, runner } = handleFixture();
    const previous = vi.fn(() => false);
    const editor = {
      setAutocompleteProvider: vi.fn(),
      onExtensionShortcut: previous,
    } as unknown as CustomEditor;
    const notify = vi.fn();
    const handler = vi.fn(() => {
      throw new Error("Shortcut failure");
    });
    runner.getShortcuts.mockReturnValue(new Map([["ctrl+y", { handler }]]));
    const keys = {
      getResolvedBindings: () => ({}),
    } as unknown as KeybindingsManager;
    const close = attachResearchUI(
      handle,
      { theme: {} } as ExtensionUIContext,
      editor,
      notify,
      undefined,
      keys,
    );
    expect(editor.onExtensionShortcut!("\x19")).toBe(true);
    await vi.waitFor(() =>
      expect(notify).toHaveBeenCalledWith(
        expect.stringContaining("Shortcut failure"),
      ),
    );
    expect(actual.runInScope).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "tui" }),
    );
    close();
    expect(editor.onExtensionShortcut).toBe(previous);
  });
  it("restores the prior UI without re-emitting session_start or stopping the role", () => {
    const { handle, actual, runner, original } = handleFixture();
    const editor = {
      setAutocompleteProvider: vi.fn(),
      setText: vi.fn(),
      getText: () => "draft",
    } as unknown as Editor;
    const host = {
      theme: {},
      getAllThemes: () => [],
      getTheme: () => undefined,
    } as unknown as ExtensionUIContext;
    const notify = vi.fn();
    const close = attachResearchUI(handle, host, editor, notify);
    const scoped = runner.getUIContext();
    scoped.notify("hello");
    scoped.setEditorText("new draft");
    expect(notify).toHaveBeenCalledWith("hello");
    expect(editor.setText).toHaveBeenCalledWith("new draft");
    expect(runner.createContext().mode).toBe("tui");
    expect(actual.session.bindExtensions).not.toHaveBeenCalled();
    close();
    close();
    expect(runner.getUIContext()).toBe(original);
    expect(runner.createContext().mode).toBe("print");
    expect(actual.session.abort).not.toHaveBeenCalled();
    expect(actual.dispose).not.toHaveBeenCalled();
    scoped.notify("stale");
    expect(notify).toHaveBeenCalledTimes(1);
  });
});
