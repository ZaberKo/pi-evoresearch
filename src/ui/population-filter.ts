import {
  getSelectListTheme,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  CURSOR_MARKER,
  Editor,
  Input,
  getKeybindings,
  matchesKey,
  renderFakeCursor,
  replaceControlCharacters,
  truncateToWidth,
  visibleWidth,
  type TUI,
} from "@earendil-works/pi-tui";
import {
  compileMetricFilter,
  insertMetricCompletion,
  metricCompletions,
  metricFilterExample,
  populationFilterMetrics,
  type MetricFilter,
} from "../domain/population-filter.js";
import type { Snapshot } from "../protocol/index.js";
import type { Hint } from "./chrome.js";

export class PopulationFilterDock {
  mode: "text" | "metrics" = "text";
  editing = false;
  text = "";
  metrics: MetricFilter | null = null;
  private hasFocus = false;
  private error = "";
  private pending?: Promise<boolean>;
  private readonly textInput = new Input({ prompt: "Filter › " });
  private readonly metricEditor: Editor;

  constructor(
    private readonly deps: {
      tui: TUI;
      theme: Theme;
      data: () => Snapshot | null;
      onChange: () => void;
      repaint: () => void;
      refresh: () => Promise<boolean>;
    },
  ) {
    this.textInput.onSubmit = (text) => {
      void this.apply(() => {
        this.text = text;
      });
    };
    this.metricEditor = new Editor(
      deps.tui,
      {
        borderColor: (line) => deps.theme.fg("borderMuted", line),
        selectList: getSelectListTheme(),
      },
      { autocompleteMaxVisible: 4 },
    );
    // Applying an invalid expression must leave the draft and caret in place.
    this.metricEditor.disableSubmit = true;
    this.metricEditor.setAutocompleteProvider({
      getSuggestions: async (lines, row, col, { force }) => {
        const completion = force && this.completions(lines, row, col);
        if (!completion) return null;
        const { choices, from } = completion;
        return {
          prefix: lines[row]!.slice(from, col),
          items: choices.map(({ value, source }) => ({
            value,
            label: replaceControlCharacters(value),
            description: source === "primary" ? "Primary" : "Auxiliary",
          })),
        };
      },
      applyCompletion: (lines, row, col, item) => {
        const completion = this.completions(lines, row, col);
        if (!completion) return { lines, cursorLine: row, cursorCol: col };
        const { value, cursor } = insertMetricCompletion(
          lines[row]!,
          completion,
          item.value,
        );
        this.error = "";
        return {
          lines: lines.with(row, value),
          cursorLine: row,
          cursorCol: cursor,
        };
      },
    });
  }

  private available() {
    const task = this.deps.data()?.task;
    return task ? populationFilterMetrics(task) : [];
  }

  private completions(lines: string[], row: number, col: number) {
    // The candidate can only replace the token on the caret's logical line.
    const offset = lines
      .slice(0, row)
      .reduce((n, line) => n + line.length + 1, 0);
    const completion = metricCompletions(
      this.available(),
      lines.join("\n"),
      offset + col,
    );
    return (
      completion && {
        choices: completion.choices,
        from: completion.from - offset,
        to: completion.to - offset,
      }
    );
  }

  get hasMenu() {
    return this.mode === "metrics" && this.metricEditor.isShowingAutocomplete();
  }

  get focused() {
    return this.hasFocus;
  }

  set focused(value: boolean) {
    this.hasFocus = value;
    this.textInput.focused = value && this.editing && this.mode === "text";
    this.metricEditor.focused =
      value && this.editing && this.mode === "metrics";
  }

  open() {
    this.editing = true;
    this.textInput.setValue(this.text);
    this.focused = this.hasFocus;
  }

  close() {
    this.editing = false;
    this.pending = undefined;
    this.error = "";
    this.metricEditor.setText(this.metrics?.expression ?? "");
    this.focused = this.hasFocus;
  }

  private async apply(commit: () => void) {
    const request = this.deps.refresh();
    this.pending = request;
    this.deps.repaint();
    const refreshed = await request;
    if (this.pending !== request) return;
    this.pending = undefined;
    if (refreshed) {
      commit();
      this.close();
      this.deps.onChange();
    } else this.deps.repaint();
  }

  handleInput(input: string) {
    if (this.pending) return;
    const keys = getKeybindings();
    if (matchesKey(input, "shift+tab")) {
      this.mode = this.mode === "text" ? "metrics" : "text";
      this.error = "";
      this.metricEditor.setText(this.metrics?.expression ?? "");
      this.focused = this.hasFocus;
      this.deps.onChange();
      return;
    }
    if (this.mode === "text") {
      this.textInput.handleInput(input);
      this.deps.repaint();
      return;
    }
    if (
      !this.hasMenu &&
      (keys.matches(input, "tui.input.submit") || input === "\n")
    ) {
      try {
        const filter = compileMetricFilter(
          this.metricEditor.getExpandedText(),
          this.available(),
        );
        void this.apply(() => {
          this.metrics = filter;
        });
      } catch (error) {
        this.error = (error as Error).message;
        this.deps.repaint();
      }
      return;
    }
    const before = this.metricEditor.getText();
    this.metricEditor.handleInput(
      input === "\n" && this.hasMenu ? "\r" : input,
    );
    if (before !== this.metricEditor.getText()) this.error = "";
    this.deps.repaint();
  }

  hints(): Hint[] {
    const mode: Hint = ["Shift+Tab", "switch mode"];
    if (this.mode === "text")
      return [mode, ["Enter", "apply"], ["Esc", "clear"]];
    if (this.hasMenu)
      return [
        ["↑↓", "choose"],
        ["Tab / Enter", "complete"],
        ["Esc", "close suggestions"],
        mode,
      ];
    return [mode, ["Tab", "complete"], ["Enter", "apply"], ["Esc", "close"]];
  }

  render(width: number): string[] {
    if (!this.editing) return [];
    const { theme } = this.deps;
    const text = this.mode === "text";
    const mode = text
      ? theme.fg("accent", "[Text]") + theme.fg("muted", "  Metrics")
      : theme.fg("muted", "Text  ") + theme.fg("accent", "[Metrics]");
    if (this.pending) return [mode, theme.fg("muted", "Refreshing Workers…")];
    if (text) return [mode, ...this.textInput.render(width)];

    const lines = this.metricEditor.render(width);
    const marker = CURSOR_MARKER + renderFakeCursor(" ");
    const { line, col } = this.metricEditor.getCursor();
    const draft = this.metricEditor.getLines();
    const completion = this.completions(draft, line, col);
    if (
      !this.hasMenu &&
      completion?.choices.length === 1 &&
      col === draft[line]!.length
    ) {
      const prefix = draft[line]!.slice(completion.from, col);
      const value = completion.choices[0]!.value;
      const index = lines.findIndex((line) => line.includes(marker));
      if (index >= 0 && prefix && value.startsWith(prefix)) {
        const start = lines[index]!.split(marker, 1)[0]!;
        const suffix = truncateToWidth(
          value.slice(prefix.length),
          Math.max(0, width - visibleWidth(start)),
          "",
        );
        if (suffix) {
          const first = [...suffix][0]!;
          const ghost = theme.fg("dim", first);
          lines[index] =
            start +
            CURSOR_MARKER +
            renderFakeCursor(ghost) +
            theme.fg("dim", suffix.slice(first.length));
        }
      }
    }

    const example = metricFilterExample(
      this.available()[0],
      this.deps.data()?.research.baseline.result,
    );
    const operators = "&& both   || either   ! not";
    const expression = this.metricEditor.getText().trim();
    const hint =
      !expression && example
        ? "e.g. " + example + "   ·   " + operators
        : expression === this.metrics?.expression
          ? "Clear the line and press Enter to remove the filter."
          : operators;
    return [
      mode,
      ...lines,
      theme.fg(
        this.error ? "error" : "dim",
        replaceControlCharacters(this.error || hint),
      ),
    ];
  }

  invalidate() {
    this.textInput.invalidate();
    this.metricEditor.invalidate();
  }
}
