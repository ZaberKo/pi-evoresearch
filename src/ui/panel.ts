import type {
  CustomEditor,
  KeybindingsManager,
  Theme,
} from "@earendil-works/pi-coding-agent";
import {
  Text,
  getKeybindings,
  setKeybindings,
  matchesKey,
  replaceControlCharacters,
  sliceByColumn,
  truncateToWidth,
  visibleWidth,
  type Component,
  type Focusable,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { snapshot, type Connection } from "../client.js";
import { PopulationSnapshots } from "../domain/population.js";
import {
  canAcceptResearcherInput,
  isResearchStopped,
} from "../domain/research.js";
import type { DashboardConfig, Snapshot } from "../protocol/index.js";
import {
  bold,
  hintLines,
  rule,
  spread,
  tabBar,
  type Hint,
  type TabRegion,
} from "./chrome.js";
import { ConversationPane, type AgentRole } from "./conversation-pane.js";
import { AgentsPage, SettingsPage } from "./pages.js";
import { PopulationPage } from "./population-page.js";
import { ResearcherInput } from "./researcher-input.js";
import { panelPreferences, type PanelPreferences } from "./preferences.js";
import { statusLabel } from "./style.js";
import { panelRegions, panelStack } from "./viewport.js";

const TABS = ["Agents", "Population", "Settings"] as const;

/**
 * The full-terminal research view. Pages, the opened conversation and the
 * Researcher input are separate components; this class routes input and
 * lays them out between a fixed header and footer.
 */
export class ResearchPanel implements Component, Focusable {
  private hasFocus = false;
  private data: Snapshot | null = null;
  private readonly snapshots = new PopulationSnapshots();
  private tab = 0;
  private loadError = "";
  private stopped = false;
  private refreshing?: Promise<boolean>;
  private connected = true;
  private reviewFromWorker: string | null = null;
  private tabRegions: TabRegion[] = [];
  private bodyTop = 0;
  private dockRegion = { y: 0, height: 0, start: 0 };
  private readonly pane: ConversationPane;
  private readonly input: ResearcherInput;
  private readonly agents: AgentsPage;
  private readonly population: PopulationPage;
  private readonly settings: SettingsPage;
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly previousKeybindings = getKeybindings();

  constructor(
    private readonly tui: TUI,
    private readonly theme: Theme,
    private readonly connection: Connection,
    private readonly done: () => void,
    private readonly keybindings: KeybindingsManager = getKeybindings() as KeybindingsManager,
    dashboardConfig?: DashboardConfig,
    preferences: PanelPreferences = panelPreferences(),
  ) {
    // Native message components read this public global for their key hints.
    // Use the same manager that handles input in this panel.
    setKeybindings(keybindings);
    const repaint = () => this.repaint();
    const data = () => this.data;
    const open = (role: AgentRole, workerId?: string) =>
      this.openConversation(role, workerId);
    this.pane = new ConversationPane({
      tui,
      theme,
      connection,
      preferences,
      readOnly: () => this.readOnly,
      refresh: () => void this.refresh(),
      refreshing: () => !!this.refreshing,
      repaint,
      onError: (message) => {
        this.loadError = message;
      },
      onCommands: (commands, cwd) => this.input.setCommands(commands, cwd),
    });
    this.input = new ResearcherInput({
      tui,
      theme,
      keybindings,
      preferences,
      connection,
      isOpen: () => this.pane.role === "researcher",
      readOnly: () => this.readOnly,
      stopped: () => this.researchStopped,
      unavailableReason: () => this.researcherInputNotice,
      disconnected: () => !this.connected,
      escape: () => this.back(),
      beforeSend: () => this.pane.transcript.scroll.scrollToEnd(),
      afterSend: () => this.refresh(),
      toggleTools: () => this.toggleTools(),
      toggleThinking: () => this.toggleThinking(),
      repaint,
    });
    this.agents = new AgentsPage({
      theme,
      data,
      saved: () => this.researchStopped,
      open,
      repaint,
    });
    this.population = new PopulationPage({
      tui,
      theme,
      data,
      open,
      repaint,
      refresh: () => this.refreshSnapshot(true),
    });
    this.settings = new SettingsPage({
      theme,
      data,
      repaint,
      dashboard: dashboardConfig
        ? {
            host: dashboardConfig.host,
            port: dashboardConfig.port,
            tls: dashboardConfig.tls,
            basic_auth: Boolean(dashboardConfig.basic_auth),
          }
        : undefined,
    });
    this.timer = setInterval(() => void this.refresh(), 1000);
    this.timer.unref();
    void this.refresh();
  }

  /** Pi's native editor used for Researcher messages. */
  get editor(): CustomEditor {
    return this.input.editor;
  }

  get focused(): boolean {
    return this.hasFocus;
  }

  set focused(value: boolean) {
    this.hasFocus = value;
    this.input.focused = value;
    this.population.focused = value;
  }

  private get researchStopped(): boolean {
    return !!(this.data && isResearchStopped(this.data.research));
  }

  private get readOnly(): boolean {
    return (
      !this.connected || !!this.connection.readOnly || this.researchStopped
    );
  }

  private repaint() {
    this.tui.requestRender();
  }

  private openConversation(role: AgentRole, workerId?: string) {
    this.reviewFromWorker = null;
    if (workerId) this.population.select(workerId);
    this.population.cancelFilter(false);
    this.input.close();
    this.pane.open(role, workerId);
    void this.refresh();
    this.repaint();
  }

  private closeConversation() {
    this.reviewFromWorker = null;
    this.input.close();
    this.pane.close();
  }

  /** Escape unwinds one level: input, conversation, details, then the panel. */
  private back() {
    if (this.pane.role === "researcher" && !this.input.browsing)
      this.input.browse();
    else if (this.reviewFromWorker)
      this.openConversation("worker", this.reviewFromWorker);
    else if (this.pane.role) this.closeConversation();
    else if (this.tab !== 1 || !this.population.closeDetails()) {
      this.dispose();
      this.done();
      return;
    }
    this.repaint();
  }

  private changeTab(tab: number) {
    this.closeConversation();
    this.tab = tab;
    this.population.reset();
    this.repaint();
  }

  private toggleTools() {
    if (this.pane.target) this.pane.toggleTools();
  }

  private toggleThinking() {
    if (this.pane.target) this.pane.toggleThinking();
  }

  async refresh() {
    await this.refreshSnapshot(false);
  }

  private async refreshSnapshot(fresh: boolean): Promise<boolean> {
    if (fresh) {
      while (this.refreshing) await this.refreshing;
    }
    if (this.refreshing) return this.refreshing;
    if ((!fresh && this.pane.busy) || this.stopped) return false;
    this.refreshing = this.loadSnapshot(fresh);
    try {
      return await this.refreshing;
    } finally {
      this.refreshing = undefined;
      if (!this.stopped) this.repaint();
    }
  }

  private async loadSnapshot(fresh: boolean): Promise<boolean> {
    try {
      let data: Snapshot;
      try {
        data = await snapshot(
          this.connection,
          this.snapshots,
          fresh ? undefined : (this.data ?? undefined),
        );
      } catch (error) {
        this.connected = false;
        this.pane.disconnect();
        this.input.disable();
        throw error;
      }
      if (this.stopped) return false;
      this.connected = true;
      this.data = data;
      this.loadError = "";
      if (this.readOnly || !canAcceptResearcherInput(data.research))
        this.input.disable();
      this.population.sync();
      await this.pane.sync(data);
      return true;
    } catch (error) {
      if (!this.stopped)
        this.loadError = error instanceof Error ? error.message : String(error);
      return false;
    }
  }

  handleInput(input: string) {
    if (this.population.filtering) {
      this.population.handleFilterInput(input);
      return;
    }
    if (matchesKey(input, "escape")) {
      if (this.input.editing && this.editor.isShowingAutocomplete())
        this.editor.handleInput(input);
      else this.back();
      this.repaint();
      return;
    }
    if (this.input.handleKey(input)) return;
    if (this.pane.target) {
      if (this.keybindings.matches(input, "app.tools.expand")) {
        this.toggleTools();
        return;
      }
      if (this.keybindings.matches(input, "app.thinking.toggle")) {
        this.toggleThinking();
        return;
      }
    }
    const numberedTab = TABS.findIndex(
      (_, index) => input === String(index + 1),
    );
    if (numberedTab >= 0) {
      this.changeTab(numberedTab);
      return;
    }
    if (matchesKey(input, "left") || matchesKey(input, "right")) {
      this.changeTab(
        (this.tab + (matchesKey(input, "right") ? 1 : TABS.length - 1)) %
          TABS.length,
      );
      return;
    }
    const reviewWorkerId = input === "r" ? this.pane.reviewWorkerId : null;
    if (reviewWorkerId) {
      this.openConversation("reviewer", reviewWorkerId);
      this.reviewFromWorker = reviewWorkerId;
    } else if (this.pane.role) this.pane.handleKey(input);
    else this.page().handleKey(input);
  }

  /** Fullscreen only: Pi routes mouse events to overlays; regular mode leaves the mouse to the terminal. */
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const click = event.type === "click" && event.button === "left";
    if (click) {
      const tab = this.tabRegions.find(
        (region) =>
          event.y === region.y &&
          event.x >= region.x &&
          event.x < region.x + region.width,
      );
      if (tab) {
        this.changeTab(tab.tab);
        return { handled: true };
      }
    }
    if (!this.pane.role) {
      const y = event.y - this.bodyTop;
      const result =
        this.tab === 0
          ? this.agents.handleMouse(event, y)
          : this.tab === 1
            ? this.population.handleMouse(event, y)
            : this.settings.handleMouse(event);
      if (result) return result;
    }
    const dock = this.dockRegion;
    if (
      click &&
      this.pane.role === "researcher" &&
      event.y >= dock.y &&
      event.y < dock.y + dock.height
    ) {
      this.input.handleClick(
        event,
        event.y - dock.y + dock.start,
        dock.height + dock.start,
      );
      return { handled: true };
    }
    // Wheel input never falls through to the host transcript behind the panel.
    if (event.type === "wheel") {
      if (this.pane.role) this.pane.scrollBy(event.wheelDelta ?? 0);
      return { handled: true };
    }
    return undefined;
  }

  private page(): AgentsPage | PopulationPage | SettingsPage {
    return this.tab === 0
      ? this.agents
      : this.tab === 1
        ? this.population
        : this.settings;
  }

  private get researcherInputNotice(): string | null {
    const research = this.data?.research ?? this.connection.research;
    if (research.researcher_status === "api_error")
      return "Researcher API error. Message input unavailable. Fix the cause, then run /evoresearch resume.";
    if (research.researcher_status === "failed")
      return "Researcher failed. Message input unavailable. Fix the cause, then run /evoresearch resume.";
    if (research.status === "paused")
      return "Research paused. Message input unavailable. Run /evoresearch resume to continue.";
    return canAcceptResearcherInput(research)
      ? null
      : "Researcher starting. Message input unavailable.";
  }

  private sessionPathLine(width: number): string {
    const prefix = "Session: ";
    const path = replaceControlCharacters(this.pane.sessionPath ?? "—");
    const pathWidth = visibleWidth(path);
    const room = width - prefix.length;
    const label =
      pathWidth > room && room > 1
        ? "…" + sliceByColumn(path, pathWidth - room + 1, room - 1)
        : path;
    return this.theme.fg("dim", truncateToWidth(prefix + label, width, "…"));
  }

  private header(width: number): string[] {
    const { theme, data } = this;
    const title =
      theme.fg("accent", "◆ evoresearch") +
      "  " +
      bold(theme, data?.task.title ?? this.connection.research.research_id);
    const state = !this.connected
      ? theme.fg("warning", "disconnected")
      : data
        ? statusLabel(theme, data.research.status) +
          (!this.researchStopped && data.research.status === "paused"
            ? theme.fg("muted", "  New LLM requests paused")
            : "")
        : "";
    const stats =
      data && this.connected
        ? theme.fg("muted", "Researcher ") +
          statusLabel(theme, data.research.researcher_status) +
          (data.llm.active === null
            ? ""
            : "  " +
              theme.fg("muted", "LLM ") +
              data.llm.active +
              "/" +
              (data.llm.limit ?? "∞") +
              theme.fg("muted", " (" + data.llm.queued + " waiting)"))
        : "";
    const tabs = tabBar(theme, TABS, this.tab, width, stats);
    this.tabRegions = tabs.regions.map((region) => ({
      ...region,
      y: region.y + 1,
    }));
    const label = this.pane.label();
    const pagePrefix = theme.fg("accent", TABS[this.tab] + " › ");
    const viewBadge = theme.fg("accent", "[" + this.pane.viewLabel + "]");
    const showPagePrefix =
      visibleWidth(pagePrefix + label + viewBadge) + 2 <= width;
    const lastError = data?.research.last_error;
    const problem = this.input.error || this.loadError || this.pane.liveError;
    const text = (line: string) => new Text(line, 0, 0).render(width);
    return [
      spread(title, state, width, 16),
      ...tabs.lines,
      ...(label
        ? [
            spread(
              (showPagePrefix ? pagePrefix : "") + label,
              viewBadge,
              width,
              16,
            ),
            this.sessionPathLine(width),
          ]
        : []),
      ...(lastError && (this.tab === 0 || this.pane.role === "researcher")
        ? text(
            theme.fg(
              "error",
              lastError.message +
                (["failed", "api_error"].includes(
                  data?.research.researcher_status ?? "",
                )
                  ? "\nReturn to Pi and run /evoresearch resume after fixing the cause."
                  : ""),
            ),
          )
        : []),
      ...(problem || this.input.notice
        ? text(
            theme.fg(
              problem ? "error" : "warning",
              problem || this.input.notice,
            ),
          )
        : []),
      rule(theme, width),
    ];
  }

  private hints(): Hint[] {
    if (this.population.filtering) return this.population.hints();
    if (this.input.editing) return this.input.editingHints();
    const pages: Hint = ["←→/1–3", "pages"];
    if (this.pane.role)
      return [
        ["Esc", "back"],
        ...this.pane.hints({
          tools: this.keybindings.getKeys("app.tools.expand").join("/"),
          thinking: this.keybindings.getKeys("app.thinking.toggle").join("/"),
        }),
        pages,
      ];
    const details = this.tab === 1 && this.population.page === "details";
    return [
      ...this.page().hints(),
      pages,
      ["Esc", details ? "back" : "return"],
    ];
  }

  render(width: number): string[] {
    const rows = this.tui.terminal.rows;
    const header = this.header(width);
    const dock =
      this.pane.role === "researcher"
        ? this.input.render(width)
        : this.population.dock(width);
    const hints = hintLines(this.theme, this.hints(), width);
    const footer = this.pane.role
      ? [
          ...this.pane.statusLines(
            width,
            this.input.editing
              ? "input"
              : this.pane.role === "researcher" &&
                  !this.readOnly &&
                  this.data &&
                  canAcceptResearcherInput(this.data.research)
                ? "browse"
                : "read only",
          ),
          ...hints.slice(0, 2),
        ]
      : hints;
    const regions = panelRegions(rows, header, dock, footer);
    this.tabRegions = this.tabRegions.filter(
      (region) => region.y < regions.header.length,
    );
    this.bodyTop = regions.header.length;
    this.dockRegion = {
      y: regions.editorY,
      height: regions.editor.length,
      start: regions.editorStart,
    };
    const height = regions.bodyHeight;
    const body = !this.data
      ? [this.theme.fg("muted", "Loading the persisted research state…")]
      : this.pane.role
        ? this.pane.render(width, height)
        : this.page().render(width, height);
    return panelStack(width, [
      { lines: regions.header, height: regions.header.length },
      { lines: body.slice(0, height), height },
      { lines: regions.editor, height: regions.editor.length },
      { lines: regions.footer, height: regions.footer.length },
    ])
      .slice(0, rows)
      .map((line) => truncateToWidth(line, width));
  }

  invalidate() {
    this.pane.invalidate();
    this.input.invalidate();
    this.population.invalidate();
  }

  dispose() {
    if (this.stopped) return;
    this.stopped = true;
    this.focused = false;
    clearInterval(this.timer);
    try {
      this.pane.dispose();
      this.input.dispose();
    } finally {
      setKeybindings(this.previousKeybindings);
    }
  }
}
