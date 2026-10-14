import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  Input,
  matchesKey,
  truncateToWidth,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  type Focusable,
} from "@earendil-works/pi-tui";
import type { Snapshot, Worker } from "../protocol/index.js";
import type { Hint } from "./chrome.js";
import { populationView, type PopulationPage as Page } from "./population.js";

/** Population list, one candidate's details, and the Worker filter. */
export class PopulationPage implements Focusable {
  page: Page = "list";
  filtering = false;
  private filter = "";
  private readonly filterInput = new Input({ prompt: "Filter › " });
  private selected: string | null = null;
  private index = -1;
  private scroll = 0;
  private listScroll: number | undefined;
  private layout: ReturnType<typeof populationView> | undefined;
  private hasFocus = false;

  get focused(): boolean {
    return this.hasFocus;
  }

  set focused(value: boolean) {
    this.hasFocus = value;
    this.filterInput.focused = value && this.filtering;
  }

  constructor(
    private readonly deps: {
      theme: Theme;
      data: () => Snapshot | null;
      open: (role: "worker" | "reviewer", workerId: string) => void;
      repaint: () => void;
    },
  ) {
    this.filterInput.onSubmit = (text) => {
      this.setFilter(text);
      this.filtering = false;
      this.focused = this.hasFocus;
      this.deps.repaint();
    };
  }

  rows(): Worker[] {
    const query = this.filter.toLowerCase();
    return (this.deps.data()?.workers ?? [])
      .filter((worker) =>
        `${worker.worker_id} ${worker.description} ${worker.assignment.content}`
          .toLowerCase()
          .includes(query),
      )
      .sort(
        (a, b) =>
          a.created_at - b.created_at || a.worker_id.localeCompare(b.worker_id),
      );
  }

  private setFilter(text: string) {
    this.filter = text;
    this.index = 0;
    this.selected = this.rows()[0]?.worker_id ?? null;
    this.listScroll = undefined;
    this.scroll = 0;
  }

  /** Inserts into an earlier branch must not move the selected Worker. */
  sync() {
    if (this.index < 0 || !this.selected) return;
    const rows = this.rows();
    const selectedIndex = rows.findIndex(
      (row) => row.worker_id === this.selected,
    );
    this.index =
      selectedIndex >= 0
        ? selectedIndex
        : Math.min(this.index, rows.length - 1);
    this.selected = rows[this.index]?.worker_id ?? null;
  }

  select(workerId: string) {
    this.selected = workerId;
    this.index = this.rows().findIndex(
      (worker) => worker.worker_id === workerId,
    );
  }

  reset() {
    this.page = "list";
    this.cancelFilter(false);
  }

  /** Escape while typing a filter discards it. */
  cancelFilter(clear = true) {
    if (!this.filtering) return;
    this.filtering = false;
    this.focused = this.hasFocus;
    if (clear) {
      this.filter = "";
      this.filterInput.setValue("");
      // Keep the same candidate in the unfiltered list before Enter or a repaint.
      if (!this.selected) this.index = -1;
      this.sync();
      this.listScroll = undefined;
      this.scroll = 0;
    }
  }

  closeDetails(): boolean {
    if (this.page !== "details") return false;
    this.page = "list";
    this.scroll = 0;
    return true;
  }

  handleFilterInput(input: string) {
    this.filterInput.handleInput(input);
    if (!this.filtering) return;
    const text = this.filterInput.getValue();
    if (text !== this.filter) this.setFilter(text);
    this.deps.repaint();
  }

  private scrollBy(delta: number) {
    if (this.page === "list")
      this.listScroll = Math.max(
        0,
        (this.listScroll ?? this.layout?.listScroll ?? 0) + delta,
      );
    else this.scroll = Math.max(0, this.scroll + delta);
    this.deps.repaint();
  }

  private move(delta: number) {
    const rows = this.rows();
    this.index = Math.max(-1, Math.min(rows.length - 1, this.index + delta));
    this.selected = rows[this.index]?.worker_id ?? null;
    this.listScroll = undefined;
    this.scroll = 0;
    this.deps.repaint();
  }

  handleKey(input: string): boolean {
    const rows = this.rows();
    if (matchesKey(input, "pageUp") || matchesKey(input, "pageDown")) {
      const height = this.layout?.contentHeight ?? 10;
      this.scrollBy(
        (matchesKey(input, "pageDown") ? 1 : -1) * Math.max(1, height),
      );
    } else if (
      matchesKey(input, "ctrl+home") ||
      matchesKey(input, "ctrl+end")
    ) {
      const offset = matchesKey(input, "ctrl+end")
        ? Number.MAX_SAFE_INTEGER
        : 0;
      if (this.page === "list") this.listScroll = offset;
      else this.scroll = offset;
      this.deps.repaint();
    } else if (this.page === "details") {
      if (matchesKey(input, "up") || matchesKey(input, "down"))
        this.scrollBy(matchesKey(input, "down") ? 1 : -1);
      else if ((input === "c" || input === "r") && this.index >= 0)
        this.deps.open(
          input === "c" ? "worker" : "reviewer",
          rows[this.index]!.worker_id,
        );
      else return false;
    } else if (matchesKey(input, "ctrl+f")) {
      this.filtering = true;
      this.focused = this.hasFocus;
      this.filterInput.setValue(this.filter);
      this.deps.repaint();
    } else if (matchesKey(input, "up") || matchesKey(input, "down"))
      this.move(matchesKey(input, "down") ? 1 : -1);
    else if (matchesKey(input, "enter")) {
      this.page = "details";
      this.scroll = 0;
      this.deps.repaint();
    } else return false;
    return true;
  }

  /** `y` is relative to the page body. */
  handleMouse(
    event: TuiMouseEvent,
    y: number,
  ): TuiMouseEventResult | undefined {
    const layout = this.layout;
    if (!layout || y < 2 || y >= 2 + layout.contentHeight) return undefined;
    if (event.type === "wheel") {
      this.scrollBy(event.wheelDelta ?? 0);
      return { handled: true };
    }
    if (
      this.page !== "list" ||
      event.type !== "click" ||
      event.button !== "left"
    )
      return undefined;
    const row = layout.listItems.find((item) => item.y === y);
    if (row) {
      this.index = row.index;
      this.selected = this.rows()[row.index]?.worker_id ?? null;
      this.scroll = 0;
      this.deps.repaint();
    }
    return { handled: true };
  }

  hints(): Hint[] {
    if (this.filtering)
      return [
        ["Enter", "apply"],
        ["Esc", "clear"],
      ];
    if (this.page === "details")
      return [
        ["↑↓/PgUp/PgDn", "scroll"],
        ...(this.index >= 0
          ? ([
              ["c", "conversation"],
              ["r", "reviews"],
            ] as const)
          : []),
      ];
    return [
      ["↑↓", "select"],
      ["Enter", "details"],
      ["Ctrl+F", "filter"],
      ["PgUp/PgDn", "scroll"],
    ];
  }

  /** The filter replaces the input dock while it is being typed. */
  dock(width: number): string[] {
    if (!this.filtering) return [];
    const { theme } = this.deps;
    return [
      theme.fg("borderMuted", "─".repeat(Math.max(0, width))),
      ...this.filterInput.render(width),
    ];
  }

  render(width: number, height: number): string[] {
    const data = this.deps.data();
    if (!data) return [];
    const rows = this.rows();
    this.index = Math.max(-1, Math.min(this.index, rows.length - 1));
    const view = populationView({
      snapshot: data,
      rows,
      index: this.index,
      width,
      height,
      scroll: this.scroll,
      listScroll: this.listScroll,
      page: this.page,
      theme: this.deps.theme,
      filter: this.filter,
    });
    this.scroll = view.scroll;
    this.listScroll = view.listScroll;
    this.layout = view;
    return view.lines.map((line) => truncateToWidth(line, width));
  }

  invalidate() {
    this.filterInput.invalidate();
  }
}
