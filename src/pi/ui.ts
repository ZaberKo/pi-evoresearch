import { AsyncLocalStorage } from "node:async_hooks";
import {
  ExtensionInputComponent,
  ExtensionSelectorComponent,
  ExtensionEditorComponent,
  type ExtensionAPI,
  type CustomEditor,
  type KeybindingsManager,
  type ExtensionUIContext,
  type ExtensionUIDialogOptions,
} from "@earendil-works/pi-coding-agent";
import {
  CombinedAutocompleteProvider,
  type Editor,
  type SlashCommand,
  matchesKey,
} from "@earendil-works/pi-tui";
import type { ResearchSession } from "./session.js";

export function researchCommands(handle: ResearchSession): SlashCommand[] {
  return [
    { name: "compact", description: "Compact this research session when idle" },
    ...handle.session.extensionRunner
      .getRegisteredCommands()
      .map((command) => ({
        name: command.invocationName,
        description: command.description,
        getArgumentCompletions: command.getArgumentCompletions,
      })),
    ...handle.session.promptTemplates.map(({ name, description }) => ({
      name,
      description,
    })),
    ...handle.loader.getSkills().skills.map(({ name, description }) => ({
      name: "skill:" + name,
      description,
    })),
  ];
}

interface PanelInput {
  handle: ResearchSession;
  error?: Error;
}
const inputKey = Symbol.for("pi-evoresearch:panel-input");
const inputGlobal = globalThis as typeof globalThis & {
  [inputKey]?: AsyncLocalStorage<PanelInput>;
};
const inputs = (inputGlobal[inputKey] ??= new AsyncLocalStorage<PanelInput>());

/** Last native input hook: earlier plugins may handle or transform slash input. */
export function researchInputGuard(pi: ExtensionAPI): void {
  pi.on("input", (event) => {
    const input = inputs.getStore();
    if (!input) return;
    const command = event.text.trimStart().match(/^\/([^\s]+)/)?.[1];
    if (
      command &&
      !researchCommands(input.handle).some((item) => item.name === command)
    ) {
      input.error = new Error(
        "Unsupported command in the research panel: /" +
          command +
          ". Use the ordinary Pi editor for built-in commands such as /model, /reload, and /quit.",
      );
      // Throwing here is insufficient: Pi reports hook errors and continues.
      return { action: "handled" };
    }
  });
}

/** Native dispatch runs registered commands and each input hook exactly once. */
export async function submitResearchInput(
  handle: ResearchSession,
  text: string,
  mode: "queue" | "steer",
  accepted?: () => void,
): Promise<void> {
  const input = text.trimStart();
  if (input === "/compact" || input.startsWith("/compact ")) {
    accepted?.();
    await handle.compactWhenIdle(
      input.slice("/compact".length).trim() || undefined,
    );
    return;
  }
  await handle.syncModel();
  const state: PanelInput = { handle };
  await inputs.run(state, () =>
    handle.session.prompt(input, {
      streamingBehavior: mode === "steer" ? "steer" : "followUp",
      preflightResult: (success) => {
        if (success && !state.error) accepted?.();
      },
    }),
  );
  if (state.error) throw state.error;
}

/**
 * Temporarily expose the selected session to the host UI without re-emitting
 * session_start. Disposing the view restores its previous UI; it never aborts
 * the session. Dialogs are overlays, so they cannot replace the research panel.
 */
export function attachResearchUI(
  handle: ResearchSession,
  host: ExtensionUIContext,
  editor: Editor,
  notify: (message: string) => void,
  view?: Pick<ExtensionUIContext, "setWidget" | "setStatus">,
  keybindings?: KeybindingsManager,
): () => void {
  const runner = handle.session.extensionRunner;
  const previous = runner.getUIContext();
  const previousMode = runner.createContext().mode;
  const lifetime = new AbortController();
  const cancels = new Set<() => void>();
  let active = true;
  const signalFor = (opts?: ExtensionUIDialogOptions) =>
    opts?.signal
      ? AbortSignal.any([lifetime.signal, opts.signal])
      : lifetime.signal;

  const select = (
    title: string,
    options: string[],
    opts?: ExtensionUIDialogOptions,
  ) => {
    const signal = signalFor(opts);
    if (signal.aborted) return Promise.resolve(undefined);
    return host.custom<string | undefined>(
      (tui, _theme, _keys, done) => {
        const cancel = () => done(undefined);
        cancels.add(cancel);
        signal.addEventListener("abort", cancel, { once: true });
        const component = new ExtensionSelectorComponent(
          title,
          options,
          done,
          cancel,
          { tui, timeout: opts?.timeout },
        );
        const dispose = component.dispose.bind(component);
        component.dispose = () => {
          cancels.delete(cancel);
          signal.removeEventListener("abort", cancel);
          dispose();
        };
        if (signal.aborted) queueMicrotask(cancel);
        return component;
      },
      { overlay: true },
    );
  };
  const input = (
    title: string,
    placeholder?: string,
    opts?: ExtensionUIDialogOptions,
  ) => {
    const signal = signalFor(opts);
    if (signal.aborted) return Promise.resolve(undefined);
    return host.custom<string | undefined>(
      (tui, _theme, _keys, done) => {
        const cancel = () => done(undefined);
        cancels.add(cancel);
        signal.addEventListener("abort", cancel, { once: true });
        const component = new ExtensionInputComponent(
          title,
          placeholder,
          done,
          cancel,
          { tui, timeout: opts?.timeout },
        );
        const dispose = component.dispose.bind(component);
        component.dispose = () => {
          cancels.delete(cancel);
          signal.removeEventListener("abort", cancel);
          dispose();
        };
        if (signal.aborted) queueMicrotask(cancel);
        return component;
      },
      { overlay: true },
    );
  };
  const ui: ExtensionUIContext = {
    ...previous,
    theme: host.theme,
    select,
    confirm: async (title, message, opts) =>
      (await select(title + "\n" + message, ["Yes", "No"], opts)) === "Yes",
    input,
    notify: (message) => {
      if (active) notify(message);
    },
    setWidget: (key, content, options) => {
      if (!active || !view) return;
      if (typeof content === "function") view.setWidget(key, content, options);
      else view.setWidget(key, content, options);
    },
    setStatus: (key, text) => {
      if (active) view?.setStatus(key, text);
    },
    setWorkingMessage: (message) => {
      if (active) view?.setStatus("working", message);
    },
    setEditorText: (text) => {
      if (active) editor.setText(text);
    },
    getEditorText: () => (active ? editor.getText() : ""),
    pasteToEditor: (text) => {
      if (active) editor.handleInput("\x1b[200~" + text + "\x1b[201~");
    },
    custom: async (factory, options) => {
      if (!active)
        throw new Error("This research session is no longer being viewed.");
      return host.custom(
        (tui, theme, keys, done) => {
          const cancel = () => done(undefined as never);
          cancels.add(cancel);
          return Promise.resolve(
            factory(tui, theme, keys, (value) => {
              cancels.delete(cancel);
              done(value);
            }),
          );
        },
        { ...options, overlay: true },
      );
    },
    editor: (title, prefill) => {
      if (!active) return Promise.resolve(undefined);
      return host.custom<string | undefined>(
        (tui, _theme, keys, done) => {
          const cancel = () => done(undefined);
          cancels.add(cancel);
          return new ExtensionEditorComponent(
            tui,
            keys,
            title,
            prefill,
            (value) => {
              cancels.delete(cancel);
              done(value);
            },
            () => {
              cancels.delete(cancel);
              done(undefined);
            },
          );
        },
        { overlay: true },
      );
    },
    getAllThemes: () => host.getAllThemes(),
    getTheme: (name) => host.getTheme(name),
    // Global terminal/footer/editor replacement stays with the host.
  };
  editor.setAutocompleteProvider(
    new CombinedAutocompleteProvider(
      researchCommands(handle),
      handle.manager.getCwd(),
    ),
  );
  const customEditor = editor as Partial<CustomEditor>;
  const previousShortcut = customEditor.onExtensionShortcut;
  if (keybindings)
    customEditor.onExtensionShortcut = (data) => {
      if (!active) return false;
      for (const [key, shortcut] of runner.getShortcuts(
        keybindings.getResolvedBindings(),
      )) {
        if (!matchesKey(data, key)) continue;
        void Promise.resolve()
          .then(() =>
            handle.runInScope(() => shortcut.handler(runner.createContext())),
          )
          .catch((error) => {
            if (active) notify("Shortcut failed: " + String(error));
          });
        return true;
      }
      return false;
    };
  runner.setUIContext(ui, "tui");
  return () => {
    if (!active) return;
    active = false;
    customEditor.onExtensionShortcut = previousShortcut;
    lifetime.abort();
    for (const cancel of cancels) cancel();
    cancels.clear();
    if (runner.getUIContext() === ui)
      runner.setUIContext(previous, previousMode);
  };
}
