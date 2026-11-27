import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  matchesKey,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  type Focusable,
} from "@earendil-works/pi-tui";
import {
  matchesWorkerText,
  type MetricFilter,
} from "../domain/population-filter.js";
import type { Snapshot, Worker } from "../protocol/index.js";
import type { Hint } from "./chrome.js";
import { PopulationFilterDock } from "./population-filter.js";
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
  private readonly filter: PopulationFilterDock;
  private selected: string | null = null;
  private index = -1;
  private scroll = 0;
  private listStart: number | undefined;
  private listLayout:
    | (PopulationListLayout & { contentHeight: number; rows: Worker[] })
    | undefined;
  private detailsHeight?: number;
  private population?: {
    source: Worker[];
    ordered: Worker[];
    filtered?: { query: string | MetricFilter; rows: Worker[] };
  };
  private frontier?: {
    workers: Snapshot["workers"];
    baseline: Snapshot["research"]["baseline"];
    primary: Snapshot["task"]["primary"];
    ids: ReadonlySet<string>;
  };
  get focused(): boolean {
    return this.filter.focused;
  }

  set focused(value: boolean) {
    this.filter.focused = value;
  }

  get filtering(): boolean {
    return this.filter.editing;
  }

  constructor(
    private readonly deps: {
      tui: TUI;
      theme: Theme;
      data: () => Snapshot | null;
      open: (role: "worker" | "reviewer", workerId: string) => void;
      repaint: () => void;
      refresh: () => Promise<boolean>;
    },
  ) {
    this.filter = new PopulationFilterDock({
      tui: deps.tui,
      theme: deps.theme,
      data: deps.data,
      repaint: deps.repaint,
      refresh: deps.refresh,
      onChange: () => {
        this.listLayout = undefined;
        this.selectIndex(this.rows(), 0);
      },
    });
  }

  private rows(): Worker[] {
    const source = this.deps.data()?.workers;
    if (!source) return [];
    if (
      this.population?.source !== source ||
      this.population.ordered.length !== source.length
    ) {
      this.population = {
        source,
        ordered: source.toSorted(
          (a, b) =>
            a.created_at - b.created_at ||
            a.worker_id.localeCompare(b.worker_id),
        ),
      };
    }
    const population = this.population;
    const query =
      this.filter.mode === "text"
        ? this.filter.text.toLowerCase()
        : this.filter.metrics;
    if (!query) return population.ordered;
    if (population.filtered?.query !== query)
      population.filtered = {
        query,
        rows: population.ordered.filter(
          typeof query === "string"
            ? (worker) => matchesWorkerText(worker, query)
            : query.matches,
        ),
      };
    return population.filtered.rows;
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

  cancelFilter(clearText = true) {
    if (!this.filtering) return;
    this.filter.close();
    if (clearText && this.filter.mode === "text") {
      if (this.filter.text) this.listLayout = undefined;
      this.filter.text = "";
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
    if (matchesKey(input, "escape") && !this.filter.hasMenu) {
      this.cancelFilter();
      this.deps.repaint();
    } else this.filter.handleInput(input);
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
      this.filter.open();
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
    if (this.filtering) return this.filter.hints();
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
    return this.filter.render(width);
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
      filter: this.filter.mode === "text" ? this.filter.text : undefined,
      metricFilter:
        this.filter.mode === "metrics"
          ? this.filter.metrics?.expression
          : undefined,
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
    this.filter.invalidate();
  }
}
