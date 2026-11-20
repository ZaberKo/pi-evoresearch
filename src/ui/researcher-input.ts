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
import type { PanelPreferences } from "./preferences.js";
import { id } from "../util.js";

type Commands = ConstructorParameters<typeof CombinedAutocompleteProvider>[0];

/**
 * The Researcher's message dock uses Pi's native editor and keybindings.
 */
export class ResearcherInput implements Focusable {
  readonly editor: CustomEditor;
  browsing = true;
  notice = "";
  error = "";
  private sending = false;
  private disposed = false;
  private hasFocus = false;
  private unconfirmed?: {
    text: string;
    mode: "queue" | "steer";
    requestId: string;
  };

  constructor(
    private readonly deps: {
      tui: TUI;
      theme: Theme;
      keybindings: KeybindingsManager;
      preferences?: PanelPreferences;
      connection: Connection;
      isOpen: () => boolean;
      readOnly: () => boolean;
      stopped: () => boolean;
      unavailableReason: () => string | null;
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
      deps.preferences?.editor,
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
    this.editor.onAction("app.clear", () => this.editor.setText(""));
  }

  get editing(): boolean {
    return this.deps.isOpen() && !this.browsing && !this.unavailable;
  }

  private get unavailable(): boolean {
    return this.deps.readOnly() || this.deps.unavailableReason() !== null;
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
    if (!this.deps.isOpen() || this.unavailable) return;
    this.notice = "";
    this.browsing = !this.browsing;
    this.focused = this.hasFocus;
    this.deps.repaint();
  }

  private unavailableMessage(): string {
    if (this.deps.disconnected())
      return "Disconnected. Message input unavailable. Run /evoresearch attach to reconnect.";
    if (this.deps.stopped())
      return "Stopped research. Message input unavailable.";
    return (
      this.deps.unavailableReason() ??
      "Attach to the running research to send messages"
    );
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
      if (this.unavailable) return true;
      if (this.toggleKeyAvailable()) {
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

  editingHints(): Hint[] {
    const keys = this.deps.keybindings;
    return [
      [keys.getKeys("tui.input.submit").join("/"), "send (steer when busy)"],
      [keys.getKeys("app.message.followUp").join("/"), "queue"],
      [keys.getKeys("app.clear").join("/"), "clear draft"],
      [["Esc", this.toggleKey()].filter(Boolean).join("/"), "browse"],
    ];
  }

  /** The native editor while writing; otherwise a quiet dock in the editor's shape. */
  render(width: number): string[] {
    if (this.editing) return this.editor.render(width);
    const { theme } = this.deps;
    const pointer = this.deps.tui.mode === "fullscreen";
    const key = this.toggleKeyAvailable() ? "Enter or Ctrl+N" : "Enter";
    const message = this.unavailable
      ? this.unavailableMessage()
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
    this.editor.disableSubmit = true;
    // Pi clears the editor before onSubmit; retain history even if delivery fails.
    this.editor.addToHistory(text);
    if (this.unconfirmed?.text !== text || this.unconfirmed.mode !== mode)
      this.unconfirmed = { text, mode, requestId: id() };
    try {
      await command(this.deps.connection, "message", {
        text,
        mode,
        request_id: this.unconfirmed.requestId,
      });
      this.unconfirmed = undefined;
      await this.deps.afterSend();
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      if (
        this.unconfirmed &&
        !this.disposed &&
        !this.unavailable &&
        !this.editor.getText()
      )
        this.editor.setText(text);
    } finally {
      this.sending = false;
      this.editor.disableSubmit = false;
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
