import {
  CustomEditor,
  getSelectListTheme,
  type KeybindingsManager,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  CombinedAutocompleteProvider,
  matchesKey,
  truncateToWidth,
  type TUI,
  type Focusable,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { command, type Connection } from "../client.js";
import type { Hint } from "./chrome.js";

type Commands = ConstructorParameters<typeof CombinedAutocompleteProvider>[0];

/**
 * The Researcher's message dock. Pi's native editor owns all editing keys;
 * this class only decides when it is focused and where its text is sent.
 */
export class ResearcherInput implements Focusable {
  readonly editor: CustomEditor;
  browsing = true;
  notice = "";
  error = "";
  private sending = false;
  private submission = 0;
  private disposed = false;
  private hasFocus = false;

  constructor(
    private readonly deps: {
      tui: TUI;
      theme: Theme;
      keybindings: KeybindingsManager;
      connection: Connection;
      isOpen: () => boolean;
      readOnly: () => boolean;
      stopped: () => boolean;
      failed: () => boolean;
      disconnected: () => boolean;
      escape: () => void;
      /** Return to the latest output before a message is delivered. */
      beforeSend: () => void;
      afterSend: () => Promise<void>;
      toggleTools: () => void;
      toggleThinking: () => void;
      repaint: () => void;
    },
  ) {
    const { theme } = deps;
    this.editor = new CustomEditor(
      deps.tui,
      {
        borderColor: (text) => theme.fg("border", text),
        selectList: getSelectListTheme(),
      },
      deps.keybindings,
    );
    this.editor.focused = false;
    this.editor.onEscape = deps.escape;
    this.editor.onCtrlD = deps.escape;
    this.editor.onSubmit = (text) => {
      if (deps.isOpen()) void this.submit(text, "steer");
    };
    this.editor.onAction("app.message.followUp", () => {
      if (!deps.isOpen() || this.browsing || this.sending || this.unavailable)
        return;
      const text = this.editor.getExpandedText();
      if (!text.trim()) return;
      this.editor.setText("");
      void this.submit(text, "queue");
    });
    this.editor.onAction("app.tools.expand", deps.toggleTools);
    this.editor.onAction("app.thinking.toggle", deps.toggleThinking);
  }

  get editing(): boolean {
    return this.deps.isOpen() && !this.browsing && !this.unavailable;
  }

  private get unavailable(): boolean {
    return this.deps.readOnly() || this.deps.failed();
  }

  get focused(): boolean {
    return this.hasFocus;
  }

  set focused(value: boolean) {
    this.hasFocus = value;
    this.editor.focused = value && this.editing;
  }

  setCommands(commands: Commands, cwd: string) {
    this.editor.setAutocompleteProvider(
      new CombinedAutocompleteProvider(commands, cwd),
    );
  }

  browse() {
    this.browsing = true;
    this.focused = this.hasFocus;
  }

  disable() {
    this.editor.setText("");
    this.browse();
  }

  /** Leaving the conversation keeps the draft for the next visit. */
  close() {
    this.browse();
    this.notice = "";
  }

  toggle() {
    if (!this.deps.isOpen()) return;
    if (this.unavailable)
      this.notice = this.deps.disconnected()
        ? "Connection unavailable; if the research has stopped or restarted, return to Pi and run /evoresearch attach again."
        : this.deps.stopped()
          ? "This research is stopped; message input is unavailable."
          : this.deps.failed()
            ? "Researcher failed; fix the reported cause and run /evoresearch resume."
            : "This is a saved research viewer; attach to a running research to send messages.";
    else {
      this.notice = "";
      this.browsing = !this.browsing;
      this.focused = this.hasFocus;
    }
    this.deps.repaint();
  }

  /** Pi's named-session filter only exists in its session picker, not here. */
  private toggleKeyAvailable(): boolean {
    // Any other Pi binding (including user remaps) keeps ownership of Ctrl+N.
    return !Object.entries(this.deps.keybindings.getResolvedBindings()).some(
      ([action, keys]) =>
        action !== "app.session.toggleNamedFilter" &&
        (Array.isArray(keys) ? keys : keys ? [keys] : []).some((key) =>
          matchesKey("\x0e", key),
        ),
    );
  }

  /** Keys owned by the input while the Researcher is open; false lets the panel browse. */
  handleKey(input: string): boolean {
    if (!this.deps.isOpen()) return false;
    const editing = this.editing;
    if (matchesKey(input, "ctrl+n")) {
      if (this.unavailable) this.toggle();
      else if (this.toggleKeyAvailable()) {
        // A Researcher extension may also bind this key. Do not override it.
        if (this.editor.onExtensionShortcut?.(input)) {
          this.notice =
            "Ctrl+N is assigned by a plugin; use Enter to write and Esc to browse.";
          this.deps.repaint();
        } else this.toggle();
      } else if (editing) {
        this.editor.handleInput(input);
        this.deps.repaint();
      } else {
        this.notice = "Ctrl+N is assigned in Pi; press Enter to write.";
        this.deps.repaint();
      }
      return true;
    }
    if (!editing) {
      if (!matchesKey(input, "enter")) return false;
      this.toggle();
      return true;
    }
    // CustomEditor dispatches plugin shortcuts before its own bindings.
    this.editor.handleInput(input);
    this.deps.repaint();
    return true;
  }

  /** Dock clicks (fullscreen only): write, place the cursor, or return to browsing via the top border. */
  handleClick(event: TuiMouseEvent, row: number, rows: number) {
    if (!this.editing || row === 0) {
      this.toggle();
      return;
    }
    this.editor.handleMouse({ ...event, y: row, height: rows });
    this.deps.repaint();
  }

  private toggleKey(): string {
    return this.toggleKeyAvailable() ? "Ctrl+N" : "";
  }

  hints(): Hint[] {
    const keys = this.deps.keybindings;
    if (this.editing)
      return [
        [keys.getKeys("tui.input.submit").join("/"), "send (steer when busy)"],
        [keys.getKeys("app.message.followUp").join("/"), "queue"],
        [["Esc", this.toggleKey()].filter(Boolean).join("/"), "browse"],
      ];
    if (this.unavailable) return [];
    return [[["Enter", this.toggleKey()].filter(Boolean).join("/"), "write"]];
  }

  /** The native editor while writing; otherwise a quiet dock in the editor's shape. */
  render(width: number): string[] {
    if (this.editing) return this.editor.render(width);
    const { theme } = this.deps;
    const pointer = this.deps.tui.mode === "fullscreen";
    const key = this.toggleKeyAvailable() ? "Enter or Ctrl+N" : "Enter";
    const message = this.unavailable
      ? this.deps.disconnected()
        ? "Disconnected · message input unavailable · /evoresearch attach to reconnect"
        : this.deps.stopped()
          ? "Stopped research · read only · message input unavailable"
          : this.deps.failed()
            ? "Researcher failed · message input unavailable · /evoresearch resume after fixing the cause"
            : "Read-only viewer · attach to a running research to send messages"
      : (pointer ? key.replace(" or ", ", ") + " or click here" : key) +
        " to write to Researcher" +
        (this.toggleKeyAvailable() ? "" : " (Ctrl+N is assigned in Pi)");
    const border = theme.fg("borderMuted", "─".repeat(Math.max(0, width)));
    return [
      border,
      truncateToWidth(
        theme.fg("dim", "› ") + theme.fg("muted", message),
        width,
      ),
      border,
    ];
  }

  private async submit(text: string, mode: "queue" | "steer") {
    if (!text.trim() || this.sending || this.unavailable) return;
    // A new message returns to the live conversation. Do this before awaiting
    // delivery, so a later manual scroll is not undone by an async callback.
    this.deps.beforeSend();
    this.error = "";
    this.sending = true;
    const submission = ++this.submission;
    this.editor.disableSubmit = true;
    // Pi clears the editor before onSubmit; retain history even if delivery fails.
    this.editor.addToHistory(text);
    try {
      await command(this.deps.connection, "message", { text, mode });
      await this.deps.afterSend();
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      if (!this.disposed && !this.unavailable && !this.editor.getText())
        this.editor.setText(text);
    } finally {
      if (submission === this.submission) {
        this.sending = false;
        this.editor.disableSubmit = false;
      }
      this.deps.repaint();
    }
  }

  invalidate() {
    this.editor.invalidate();
  }

  dispose() {
    this.disposed = true;
  }
}
