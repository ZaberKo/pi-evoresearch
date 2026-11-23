import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  Input,
  matchesKey,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  type Focusable,
} from "@earendil-works/pi-tui";
import type { Snapshot, Worker } from "../protocol/index.js";
import type { Hint } from "./chrome.js";
import {
  populationListBoundary,
  populationListRange,
  populationFrontier,
  populationView,
  type PopulationListLayout,
  type PopulationPage as Page,
} from "./population.js";

/** Population list, one candidate's details, and the Worker filter. */
export class PopulationPage implements Focusable {
  page: Page = "list";
  filtering = false;
  private filter = "";
  private readonly filterInput = new Input({ prompt: "Filter › " });
  private selected: string | null = null;
  private index = -1;
  private scroll = 0;
  private listStart: number | undefined;
  private listLayout:
    | (PopulationListLayout & { contentHeight: number; rows: Worker[] })
    | undefined;
  private detailsHeight?: number;
  private filtered?: {
    source: Worker[];
    count: number;
    query: string;
    rows: Worker[];
  };
  private frontier?: {
    workers: Snapshot["workers"];
    baseline: Snapshot["research"]["baseline"];
    primary: Snapshot["task"]["primary"];
    ids: ReadonlySet<string>;
  };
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
      this.filtering = false;
      this.focused = this.hasFocus;
      this.setFilter(text);
    };
  }

  private rows(): Worker[] {
    const query = this.filter.toLowerCase();
    const source = this.deps.data()?.workers;
    if (!source) return [];
    if (
      this.filtered?.source === source &&
      this.filtered.count === source.length &&
      this.filtered.query === query
    )
      return this.filtered.rows;
    const rows = source
      .filter(
        (worker) =>
          !query ||
          `${worker.worker_id} ${worker.description} ${worker.assignment.content}`
            .toLowerCase()
            .includes(query),
      )
      .sort(
        (a, b) =>
          a.created_at - b.created_at || a.worker_id.localeCompare(b.worker_id),
      );
    this.filtered = { source, count: source.length, query, rows };
    return rows;
  }

  private frontierIds(data: Snapshot) {
    const {
      workers,
      research: { baseline },
      task: { primary },
    } = data;
    if (
      this.frontier?.workers !== workers ||
      this.frontier.baseline !== baseline ||
      this.frontier.primary !== primary
    )
      this.frontier = {
        workers,
        baseline,
        primary,
        ids: populationFrontier(data),
      };
    return this.frontier.ids;
  }

  private setFilter(text: string) {
    if (this.filter !== text) this.listLayout = undefined;
    this.filter = text;
    this.selectIndex(this.rows(), 0);
  }

  /** Inserts into an earlier branch must not move the selected Worker. */
  sync() {
    if (this.index < 0 || !this.selected) return;
    const rows = this.rows();
    if (rows[this.index]?.worker_id === this.selected) return;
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
      if (this.filter) this.listLayout = undefined;
      this.filter = "";
      this.filterInput.setValue("");
      // Keep the same candidate in the unfiltered list before Enter or a repaint.
      if (!this.selected) this.index = -1;
      this.sync();
      this.listStart = undefined;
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
    else this.deps.repaint();
  }

  private scrollDetails(delta: number) {
    this.scroll = Math.max(0, this.scroll + delta);
    this.deps.repaint();
  }

  private selectIndex(rows: Worker[], index: number, listStart?: number) {
    this.index = Math.max(-1, Math.min(rows.length - 1, index));
    this.selected = rows[this.index]?.worker_id ?? null;
    this.listStart = listStart;
    this.scroll = 0;
    this.deps.repaint();
  }

  private selectRenderedItem(
    rows: Worker[],
    index: number,
    position: "page" | "visible",
  ) {
    const rendered = this.listLayout?.rows;
    if (index >= 0 && rendered !== rows) {
      // The Worker order can change between paint and input.
      const workerId = rendered?.[index]?.worker_id;
      index = rows.findIndex((row) => row.worker_id === workerId);
      if (index < 0) return;
    }
    this.selectIndex(
      rows,
      index,
      position === "page" ? index + 1 : this.listStart,
    );
  }

  private pageList(rows: Worker[], direction: -1 | 1) {
    const layout = this.listLayout;
    if (!layout?.contentHeight) return;
    const height = layout.contentHeight;
    const selected =
      (layout.rows === rows
        ? this.index
        : layout.rows.findIndex((row) => row.worker_id === this.selected)) + 1;
    const { start, end } = populationListRange(
      layout,
      height,
      selected,
      this.listStart,
    );
    const target =
      direction === 1 ? end : populationListBoundary(layout, start, height, -1);
    if (target !== start && target < layout.count)
      this.selectRenderedItem(rows, target - 1, "page");
  }

  handleKey(input: string): boolean {
    if (matchesKey(input, "pageUp") || matchesKey(input, "pageDown")) {
      const direction = matchesKey(input, "pageDown") ? 1 : -1;
      if (this.page === "list") this.pageList(this.rows(), direction);
      else if (this.detailsHeight)
        this.scrollDetails(direction * this.detailsHeight);
    } else if (
      matchesKey(input, "ctrl+home") ||
      matchesKey(input, "ctrl+end")
    ) {
      const end = matchesKey(input, "ctrl+end");
      if (this.page === "list") {
        const rows = this.rows();
        this.selectIndex(rows, end ? rows.length - 1 : -1);
      } else {
        this.scroll = end ? Number.MAX_SAFE_INTEGER : 0;
        this.deps.repaint();
      }
    } else if (this.page === "details") {
      if (matchesKey(input, "up") || matchesKey(input, "down"))
        this.scrollDetails(matchesKey(input, "down") ? 1 : -1);
      else if (
        (input === "c" || input === "r") &&
        this.index >= 0 &&
        this.selected
      )
        this.deps.open(input === "c" ? "worker" : "reviewer", this.selected);
      else return false;
    } else if (matchesKey(input, "ctrl+f")) {
      this.filtering = true;
      this.focused = this.hasFocus;
      this.filterInput.setValue(this.filter);
      this.deps.repaint();
    } else if (matchesKey(input, "up") || matchesKey(input, "down")) {
      const direction = matchesKey(input, "down") ? 1 : -1;
      this.selectIndex(this.rows(), this.index + direction, this.listStart);
    } else if (matchesKey(input, "enter")) {
      this.page = "details";
      this.scroll = 0;
      this.detailsHeight = undefined;
      this.deps.repaint();
    } else return false;
    return true;
  }

  /** `y` is relative to the page body. */
  handleMouse(
    event: TuiMouseEvent,
    y: number,
  ): TuiMouseEventResult | undefined {
    const height =
      this.page === "details"
        ? this.detailsHeight
        : this.listLayout?.contentHeight;
    if (!height || y < 2 || y >= 2 + height) return undefined;
    if (event.type === "wheel") {
      const delta = event.wheelDelta ?? 0;
      if (this.page === "details") this.scrollDetails(delta);
      else if (delta)
        this.selectIndex(
          this.rows(),
          this.index + Math.sign(delta),
          this.listStart,
        );
      return { handled: true };
    }
    if (
      this.page !== "list" ||
      event.type !== "click" ||
      event.button !== "left"
    )
      return undefined;
    const row = this.listLayout?.items.find(
      (item) => y >= item.y && y < item.y + item.height,
    );
    if (row) this.selectRenderedItem(this.rows(), row.index, "visible");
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
      ["PgUp/PgDn", "page"],
      ["Ctrl+Home/End", "first/last"],
      ["Enter", "details"],
      ["Ctrl+F", "filter"],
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
      listStart: this.listStart,
      page: this.page,
      theme: this.deps.theme,
      filter: this.filter,
      frontierIds: this.frontierIds(data),
    });
    if ("list" in view) {
      if (view.contentHeight) this.listStart = view.listStart;
      this.listLayout = {
        ...view.list,
        contentHeight: view.contentHeight,
        rows,
      };
    } else {
      this.scroll = view.scroll;
      this.detailsHeight = view.contentHeight;
    }
    return view.lines;
  }

  invalidate() {
    this.filterInput.invalidate();
  }
}
