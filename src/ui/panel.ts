import type { SessionDisplay } from "../protocol/index.js";
import {
  type SessionEntry,
  CustomEditor,
  copyToClipboard,
  getMarkdownTheme,
  getSelectListTheme,
  type Theme,
  type ExtensionUIContext,
  type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  Markdown,
  Text,
  matchesKey,
  truncateToWidth,
  getKeybindings,
  type Component,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { isResearchStopped } from "../domain/research.js";
import { populationView, type PopulationPane } from "./population.js";
import { activeAgents, type AgentNode } from "./agents.js";
import { statusLabel, statusText, surface } from "./style.js";
import { PanelViewport, panelStack, panelRegions } from "./viewport.js";
import { sessionStatusLines } from "./session-status.js";
import { PanelMouse } from "./mouse.js";
import { PaneTextSelection } from "./text-selection.js";
import { modelContextEntries } from "../pi/context-entries.js";
import type { Snapshot, Worker } from "../protocol/index.js";
import {
  snapshot,
  sessionLog,
  command,
  statePath,
  type Connection,
} from "../client.js";
import { getOwnedSession } from "../supervisor/embedded.js";
import type { ResearchSession } from "../pi/session.js";
import { attachResearchUI, submitResearchInput } from "../pi/ui.js";
import {
  ConversationView,
  liveConversationSources,
  type NativeEntry,
} from "./conversation.js";

const TABS = ["Agents", "Population", "Settings"] as const;
export class ResearchPanel implements Component {
  private data: Snapshot | null = null;
  private tab = 0;
  private opened: "researcher" | "worker" | "reviewer" | null = null;
  private agentTarget = "researcher";
  private agentRegions: { y: number; node: AgentNode }[] = [];
  private selected: string | null = null;
  private index = -1;
  private browsing = true;
  private tabRegions: { x: number; y: number; width: number; tab: number }[] =
    [];
  private editorRegion = { y: 0, height: 0, start: 0 };
  private researcherDraft = "";
  private hideThinking = false;
  private scroll = 0;
  private populationListScroll: number | undefined;
  private populationFocus: PopulationPane = "list";
  private populationLayout: ReturnType<typeof populationView> | undefined;
  private populationTop = 0;
  private populationSelection:
    | { pane: PopulationPane; text: PaneTextSelection }
    | undefined;
  private readonly transcript: PanelViewport;
  private expanded = false;
  private filtering = false;
  private filter = "";
  private logs: Component[] = [];
  private logKey = "";
  private contextView = false;
  private reviewIndex = 0;
  private nextBefore: number | null = null;
  private logSequence = 0;
  private sessionPath = "";
  private systemPrompt: string | null = null;
  private recordedEntries: NativeEntry[] = [];
  private recordedDisplay: SessionDisplay | null = null;
  private recordedModel: string | null = null;
  private conversationTarget: string | null = null;
  private error = "";
  private inputNotice = "";
  private loadError = "";
  private stopped = false;
  private loading = false;
  private sending = false;
  private submission = 0;
  private live: ResearchSession | undefined;
  private unbindUI: (() => void) | undefined;
  private unsubscribe: (() => void) | undefined;
  private conversation: ConversationView | undefined;
  private widgets = new Map<string, Component & { dispose?(): void }>();
  private statuses = new Map<string, string>();
  private timer: ReturnType<typeof setInterval>;
  readonly editor: CustomEditor;
  private hasFocus = false;
  private mouse: PanelMouse;
  get focused() {
    return this.hasFocus;
  }
  set focused(value: boolean) {
    this.hasFocus = value;
    if (!value) this.populationSelection = undefined;
    this.mouse?.setActive(value && !this.stopped);
  }
  constructor(
    private tui: TUI,
    private theme: Theme,
    private connection: Connection,
    private done: () => void,
    private hostUI?: ExtensionUIContext,
    private keybindings: KeybindingsManager = getKeybindings() as KeybindingsManager,
  ) {
    this.transcript = new PanelViewport(
      {
        render: (width) => this.content(width),
        invalidate: () => this.invalidate(),
      },
      () => this.repaint(),
    );
    this.mouse = new PanelMouse(tui, (event) => this.handleMouse(event));
    this.editor = new CustomEditor(
      tui,
      {
        borderColor: (text) => theme.fg("border", text),
        selectList: getSelectListTheme(),
      },
      keybindings,
    );
    this.editor.focused = false;
    this.editor.onEscape = () => this.closeOrClearFilter();
    this.editor.onCtrlD = () => this.closeOrClearFilter();
    this.editor.onSubmit = (text) => {
      if (this.researcherOpen()) void this.submit(text, "steer");
      else if (this.filtering) {
        this.filter = text;
        this.filtering = false;
        this.editor.focused = false;
        this.editor.setText("");
        this.index = 0;
        this.selected = this.rows()[0]?.worker_id ?? null;
        this.populationListScroll = undefined;
        this.scroll = 0;
        this.repaint();
      }
    };
    this.editor.onAction("app.message.followUp", () => {
      if (!this.researcherOpen() || this.browsing || this.sending) return;
      const text = this.editor.getExpandedText();
      if (!text.trim()) return;
      this.editor.setText("");
      void this.submit(text, "queue");
    });
    this.editor.onAction("app.tools.expand", () => this.toggleTools());
    this.editor.onAction("app.thinking.toggle", () => this.toggleThinking());
    this.editor.onChange = (text) => {
      if (this.filtering) {
        this.filter = text;
        this.index = 0;
        this.selected = this.rows()[0]?.worker_id ?? null;
        this.populationListScroll = undefined;
        this.scroll = 0;
        this.repaint();
      }
    };
    this.timer = setInterval(() => void this.refresh(), 1000);
    this.timer.unref();
    void this.refresh();
  }
  private reviewChoices() {
    if (!this.data) return [];
    const workerId = this.selected;
    return [
      ...(workerId
        ? [
            {
              target: "reviewer:" + workerId,
              label: "Latest Reviewer session · " + workerId,
            },
          ]
        : []),
      ...this.data.reviews
        .filter((r) => r.worker_id === workerId)
        .slice()
        .reverse()
        .map((r) => ({
          target: "review:" + r.review_id,
          label:
            "Reviewer · " +
            r.worker_id +
            " · " +
            "Review" +
            " · " +
            r.review_id,
        })),
    ];
  }
  private target() {
    if (this.opened === "researcher") return "researcher";
    if (this.opened === "worker") return this.selected;
    if (this.opened === "reviewer")
      return this.reviewChoices()[this.reviewIndex]?.target ?? null;
    return null;
  }
  private get readOnly(): boolean {
    return (
      !!this.connection.readOnly ||
      !!(this.data && isResearchStopped(this.data.research))
    );
  }
  private researcherOpen() {
    return this.opened === "researcher";
  }
  private openConversation(
    role: "researcher" | "worker" | "reviewer",
    workerId?: string,
  ) {
    if (this.researcherOpen()) this.researcherDraft = this.editor.getText();
    if (workerId) {
      this.selected = workerId;
      this.index = this.rows().findIndex(
        (worker) => worker.worker_id === workerId,
      );
    }
    this.opened = role;
    this.reviewIndex = 0;
    this.browsing = true;
    this.filtering = false;
    this.editor.focused = false;
    this.editor.setText(role === "researcher" ? this.researcherDraft : "");
    this.scroll = 0;
    this.transcript.scroll.scrollToEnd();
    this.connectLive(this.target());
    void this.refresh();
    this.repaint();
  }
  private closeConversation() {
    if (this.researcherOpen()) this.researcherDraft = this.editor.getText();
    this.opened = null;
    this.browsing = true;
    this.editor.focused = false;
    this.editor.setText("");
    this.inputNotice = "";
    this.scroll = 0;
    this.transcript.scroll.scrollTo(0, { disableFollow: true });
    this.connectLive(null);
  }
  private resetLiveConversation() {
    if (!this.live || !this.conversation) return;
    const branch = this.live.manager.getBranch();
    this.conversation.reset(
      (this.contextView
        ? modelContextEntries(branch)
        : branch) as unknown as NativeEntry[],
    );
    this.sessionPath = this.live.sessionRef().file_path;
    this.systemPrompt = this.live.session.systemPrompt;
  }
  private connectLive(target: string | null) {
    const live =
      target && !this.readOnly
        ? getOwnedSession(
            statePath(),
            this.connection.research.research_id,
            target,
          )
        : undefined;
    if (target === this.conversationTarget && live === this.live) {
      if (this.conversation) this.logs = this.conversation.components;
      return;
    }
    // Closing an Agent switches the same view from live components to JSONL.
    // Keep the visible transcript until that async read completes: an empty
    // intermediate frame would clamp a manually scrolled viewport to zero.
    const retainHistory =
      target !== null &&
      target === this.conversationTarget &&
      !!this.live &&
      !live;
    this.conversationTarget = target;
    this.logKey = "";
    if (!retainHistory) {
      this.logs = [];
      this.recordedEntries = [];
      this.recordedModel = null;
      this.recordedDisplay = null;
      this.nextBefore = null;
      this.sessionPath = "";
      this.systemPrompt = null;
    }
    this.unbindUI?.();
    for (const widget of this.widgets.values()) widget.dispose?.();
    this.widgets.clear();
    this.statuses.clear();
    this.unsubscribe?.();
    this.unbindUI = undefined;
    this.unsubscribe = undefined;
    if (!retainHistory) {
      this.conversation?.dispose();
      this.conversation = undefined;
    }
    this.live = live;
    if (!live) return;
    if (this.hostUI)
      this.unbindUI = attachResearchUI(
        live,
        this.hostUI,
        this.editor,
        (message) => {
          this.error = message;
          this.repaint();
        },
        {
          setWidget: (key, content) => {
            this.widgets.get(key)?.dispose?.();
            if (content === undefined) this.widgets.delete(key);
            else
              this.widgets.set(
                key,
                typeof content === "function"
                  ? content(this.tui, this.theme)
                  : new Text(content.join("\n"), 0, 0),
              );
            this.repaint();
          },
          setStatus: (key, text) => {
            if (text === undefined) this.statuses.delete(key);
            else this.statuses.set(key, text);
            this.repaint();
          },
        },
        this.keybindings,
      );
    this.conversation = new ConversationView(
      this.tui,
      live.manager.getCwd(),
      liveConversationSources(live.session),
      this.contextView,
    );
    this.resetLiveConversation();
    const streaming = live.session.agent.state.streamingMessage;
    this.conversation.restoreStreaming(
      streaming?.role === "assistant" ? streaming : undefined,
      live.session.agent.state.pendingToolCalls,
    );
    this.conversation.setExpanded(this.expanded);
    this.conversation.setHideThinking(this.hideThinking);
    this.logs = this.conversation.components;
    this.unsubscribe = live.session.subscribe((event) => {
      if (!this.conversation) return;
      if (
        (event.type === "compaction_end" && event.result) ||
        (this.contextView &&
          (event.type === "turn_end" || event.type === "agent_settled"))
      )
        this.resetLiveConversation();
      else this.conversation.event(event);
      this.repaint();
    });
  }
  private closeOrClearFilter() {
    if (this.filtering) {
      this.filtering = false;
      this.editor.focused = false;
      this.filter = "";
      this.editor.setText("");
      this.repaint();
    } else if (this.researcherOpen() && !this.browsing) {
      this.browsing = true;
      this.editor.focused = false;
      this.repaint();
    } else if (this.opened) {
      this.closeConversation();
      this.repaint();
    } else {
      this.dispose();
      this.done();
    }
  }
  private repaint() {
    this.tui.requestRender();
  }
  async refresh() {
    if (this.loading || this.stopped) return;
    this.loading = true;
    try {
      const data = await snapshot(this.connection);
      if (this.stopped) return;
      const previousReview = this.opened === "reviewer" ? this.target() : null;
      this.data = data;
      this.loadError = "";
      if (this.readOnly) {
        this.browsing = true;
        this.editor.focused = false;
      }
      // Inserts into an earlier branch must not move the selected Worker.
      if (this.index >= 0 && this.selected) {
        const rows = this.rows();
        const selectedIndex = rows.findIndex(
          (row) => row.worker_id === this.selected,
        );
        this.index =
          selectedIndex >= 0
            ? selectedIndex
            : Math.min(this.index, rows.length - 1);
        if (!this.opened) this.selected = rows[this.index]?.worker_id ?? null;
      }
      if (previousReview) {
        const reviewIndex = this.reviewChoices().findIndex(
          (choice) => choice.target === previousReview,
        );
        if (reviewIndex >= 0) this.reviewIndex = reviewIndex;
      }
      const target = this.target();
      this.connectLive(target);
      if (target && !this.live) {
        const view = this.contextView;
        const key = target + ":" + data.as_of_seq + ":" + view;
        if (
          this.logKey !== key &&
          (this.transcript.scroll.isFollowingEnd || !this.logKey)
        ) {
          const response = await sessionLog(
            this.connection,
            target,
            data.as_of_seq,
            this.contextView ? "context" : "history",
          );
          if (this.stopped) return;
          const current = this.target();
          if (current === target && this.contextView === view) {
            this.conversation?.dispose();
            this.conversation = new ConversationView(
              this.tui,
              data.workers.find(
                (w) =>
                  w.worker_id ===
                  (this.opened === "researcher" ? null : this.selected),
              )?.worktree_path ?? data.research.directory,
              {},
              this.contextView,
            );
            this.recordedEntries = response.entries as NativeEntry[];
            this.recordedModel = response.model;
            this.recordedDisplay = response.display;
            this.nextBefore = response.next_before;
            this.logSequence = data.as_of_seq;
            this.sessionPath = response.path ?? "";
            this.systemPrompt = response.system_prompt;
            this.conversation.reset(this.recordedEntries);
            this.conversation.setExpanded(this.expanded);
            this.conversation.setHideThinking(this.hideThinking);
            this.logs = this.conversation.components;
            this.logKey = key;
          }
        }
      }
    } catch (error) {
      if (!this.stopped)
        this.loadError = error instanceof Error ? error.message : String(error);
    } finally {
      this.loading = false;
      if (!this.stopped) this.repaint();
    }
  }
  private async loadEarlier() {
    const target = this.target();
    if (!target || this.live || this.nextBefore == null || this.loading) return;
    this.loading = true;
    this.transcript.scroll.scrollTo(this.transcript.scroll.scrollTop, {
      disableFollow: true,
    });
    const mode = this.contextView;
    try {
      const page = await sessionLog(
        this.connection,
        target,
        this.logSequence,
        mode ? "context" : "history",
        this.nextBefore,
      );
      if (this.stopped || this.target() !== target || this.contextView !== mode)
        return;
      this.recordedEntries = [
        ...(page.entries as NativeEntry[]),
        ...this.recordedEntries,
      ];
      this.nextBefore = page.next_before;
      this.conversation?.reset(this.recordedEntries);
      this.transcript.scroll.scrollTo(0, { disableFollow: true });
    } catch (error) {
      this.loadError = String(error);
    } finally {
      this.loading = false;
      this.repaint();
    }
  }
  private async submit(text: string, mode: "queue" | "steer") {
    if (!text.trim() || this.sending || this.readOnly) return;
    // A new message returns to the live conversation. Do this before awaiting
    // delivery, so a later manual scroll is not undone by an async callback.
    if (this.researcherOpen()) this.transcript.scroll.scrollToEnd();
    this.error = "";
    this.sending = true;
    const submission = ++this.submission;
    const accepted = () => {
      if (submission === this.submission) {
        this.sending = false;
        this.editor.disableSubmit = false;
        this.repaint();
      }
    };
    this.editor.disableSubmit = true;
    // Pi clears the editor before onSubmit; retain history even if delivery fails.
    this.editor.addToHistory(text);
    try {
      const live = getOwnedSession(
        statePath(),
        this.connection.research.research_id,
        "researcher",
      );
      if (live) await submitResearchInput(live, text, mode, accepted);
      else if (text.trim() === "/compact")
        await command(this.connection, "compact", { target: "researcher" });
      else {
        if (text.trimStart().startsWith("/"))
          throw new Error(
            "Slash commands require a locally owned Researcher. Use its owning Pi session.",
          );
        await command(this.connection, "message", { text, mode });
      }
      await this.refresh();
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      if (!this.stopped) {
        if (this.researcherOpen()) {
          if (!this.editor.getText()) this.editor.setText(text);
        } else if (!this.researcherDraft) this.researcherDraft = text;
      }
    } finally {
      accepted();
      this.repaint();
    }
  }
  private rows(): Worker[] {
    const query = this.filter.toLowerCase();
    return (this.data?.workers ?? [])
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
  private toggleTools() {
    if (!this.target() || this.filtering) return;
    this.expanded = !this.expanded;
    this.conversation?.setExpanded(this.expanded);
    this.repaint();
  }
  private toggleThinking() {
    if (!this.target() || this.filtering) return;
    this.hideThinking = !this.hideThinking;
    this.conversation?.setHideThinking(this.hideThinking);
    this.repaint();
  }
  private editing() {
    return (
      this.filtering ||
      (this.researcherOpen() && !this.browsing && !this.readOnly)
    );
  }
  private inputToggleAvailable() {
    // Pi's named-session filter only exists in its session picker, not here.
    // Any other Pi binding (including user remaps) keeps ownership of Ctrl+N.
    return !Object.entries(this.keybindings.getResolvedBindings()).some(
      ([action, keys]) =>
        action !== "app.session.toggleNamedFilter" &&
        (Array.isArray(keys) ? keys : keys ? [keys] : []).some((key) =>
          matchesKey("\x0e", key),
        ),
    );
  }
  private toggleResearcherInput() {
    if (!this.researcherOpen()) return;
    if (this.readOnly)
      this.inputNotice =
        "This research is stopped; message input is unavailable.";
    else {
      this.inputNotice = "";
      this.browsing = !this.browsing;
      this.editor.focused = !this.browsing;
    }
    this.repaint();
  }
  private inactiveInput(width: number): string[] {
    const message = this.readOnly
      ? "Research stopped · message input unavailable"
      : this.inputToggleAvailable()
        ? "Enter / Ctrl+N or click here to write to Researcher"
        : "Enter / click here to write to Researcher (Ctrl+N assigned in Pi)";
    const border = "─".repeat(Math.max(0, width - 2));
    return [
      this.theme.fg("muted", "┌" + border + "┐"),
      this.theme.fg("muted", "│ " + message),
      this.theme.fg("muted", "└" + border + "┘"),
    ];
  }
  handleInput(input: string) {
    if (this.mouse.handleInput(input)) return;
    this.populationSelection = undefined;
    if (matchesKey(input, "escape")) {
      if (this.editing() && this.editor.isShowingAutocomplete())
        this.editor.handleInput(input);
      else this.closeOrClearFilter();
      this.repaint();
      return;
    }
    const editing = this.editing();
    if (this.researcherOpen() && matchesKey(input, "ctrl+n")) {
      if (this.readOnly) this.toggleResearcherInput();
      else if (this.inputToggleAvailable()) {
        // A Researcher extension may also bind this key. Do not override it.
        if (this.editor.onExtensionShortcut?.(input)) {
          this.inputNotice =
            "Ctrl+N is assigned by a plugin; click the input border to switch between writing and browsing.";
          this.repaint();
        } else this.toggleResearcherInput();
      } else if (editing) {
        this.editor.handleInput(input);
        this.repaint();
      } else {
        this.inputNotice =
          "Ctrl+N is assigned in Pi; click the input box to write.";
        this.repaint();
      }
      return;
    }
    if (
      editing &&
      Object.values(this.keybindings.getResolvedBindings()).some((keys) =>
        (Array.isArray(keys) ? keys : keys ? [keys] : []).some((key) =>
          matchesKey(input, key),
        ),
      )
    ) {
      this.editor.handleInput(input);
      this.repaint();
      return;
    }
    if (
      editing &&
      this.researcherOpen() &&
      this.editor.onExtensionShortcut?.(input)
    )
      return;
    if (!editing && this.target()) {
      if (this.keybindings.matches(input, "app.tools.expand")) {
        this.toggleTools();
        return;
      }
      if (this.keybindings.matches(input, "app.thinking.toggle")) {
        this.toggleThinking();
        return;
      }
    }
    if (editing) {
      this.editor.handleInput(input);
      this.repaint();
      return;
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
    if (matchesKey(input, "enter") && this.researcherOpen()) {
      this.toggleResearcherInput();
      return;
    }
    if (!this.opened && this.tab === 1) {
      if (matchesKey(input, "tab")) {
        this.populationFocus =
          this.populationFocus === "list" ? "details" : "list";
        this.repaint();
        return;
      }
      const pane = this.populationFocus;
      if (matchesKey(input, "pageUp") || matchesKey(input, "pageDown")) {
        const height = this.populationLayout?.contentRegions[pane].height ?? 10;
        this.scrollPopulation(
          pane,
          (matchesKey(input, "pageDown") ? 1 : -1) * Math.max(1, height),
        );
        return;
      }
      if (matchesKey(input, "ctrl+home") || matchesKey(input, "ctrl+end")) {
        const offset = matchesKey(input, "ctrl+end")
          ? Number.MAX_SAFE_INTEGER
          : 0;
        if (pane === "list") this.populationListScroll = offset;
        else this.scroll = offset;
        this.repaint();
        return;
      }
      if (
        pane === "details" &&
        (matchesKey(input, "up") || matchesKey(input, "down"))
      ) {
        this.scrollPopulation(pane, matchesKey(input, "down") ? 1 : -1);
        return;
      }
    }
    if (input === "p" && this.target()) {
      void this.loadEarlier();
      return;
    }
    if (input === "c" && this.target()) {
      this.contextView = !this.contextView;
      this.conversationTarget = null;
      this.scroll = 0;
      this.transcript.scroll.scrollToEnd();
      this.connectLive(this.target());
      void this.refresh();
      this.repaint();
      return;
    }
    if (
      this.opened === "reviewer" &&
      (matchesKey(input, "up") || matchesKey(input, "down"))
    ) {
      this.reviewIndex = Math.max(
        0,
        Math.min(
          this.reviewChoices().length - 1,
          this.reviewIndex + (matchesKey(input, "down") ? 1 : -1),
        ),
      );
      this.scroll = 0;
      this.transcript.scroll.scrollToEnd();
      this.connectLive(this.target());
      void this.refresh();
      this.repaint();
      return;
    }
    if (matchesKey(input, "pageUp") || matchesKey(input, "pageDown")) {
      if (this.opened) {
        this.scrollConversation(
          (matchesKey(input, "pageDown") ? 1 : -1) *
            Math.max(1, this.transcript.scroll.viewportHeight - 1),
        );
        return;
      }
      this.transcript.scroll.scrollTo(0, { disableFollow: true });
      this.scroll = Math.max(
        0,
        this.scroll + (matchesKey(input, "pageDown") ? 10 : -10),
      );
      this.repaint();
      return;
    }
    if (matchesKey(input, "ctrl+home")) {
      this.transcript.scroll.scrollTo(0, { disableFollow: true });
      this.scroll = 0;
      this.repaint();
      return;
    }
    if (matchesKey(input, "ctrl+end")) {
      if (this.opened) this.transcript.scroll.scrollToEnd();
      else this.scroll = Number.MAX_SAFE_INTEGER;
      this.repaint();
      return;
    }
    if (this.opened) {
      if (matchesKey(input, "up") || matchesKey(input, "down")) {
        this.scrollConversation(matchesKey(input, "down") ? 1 : -1);
      }
      return;
    }
    if (this.tab === 0 && !this.data && matchesKey(input, "enter")) {
      this.openConversation("researcher");
      return;
    }
    if (this.tab === 0 && this.data) {
      const nodes = activeAgents(this.data, this.readOnly);
      const index = Math.max(
        0,
        nodes.findIndex((node) => node.target === this.agentTarget),
      );
      if (matchesKey(input, "up") || matchesKey(input, "down")) {
        this.agentTarget =
          nodes[
            Math.max(
              0,
              Math.min(
                nodes.length - 1,
                index + (matchesKey(input, "down") ? 1 : -1),
              ),
            )
          ]!.target;
        this.repaint();
      } else if (matchesKey(input, "enter")) {
        const node = nodes[index]!;
        this.openConversation(node.role, node.workerId);
      }
      return;
    }
    if (this.tab === 1) {
      const rows = this.rows();
      if (matchesKey(input, "ctrl+f")) {
        this.filtering = true;
        this.editor.focused = true;
        this.editor.setText(this.filter);
        this.repaint();
        return;
      }
      if (matchesKey(input, "up") || matchesKey(input, "down")) {
        this.index = Math.max(
          -1,
          Math.min(
            rows.length - 1,
            this.index + (matchesKey(input, "down") ? 1 : -1),
          ),
        );
        this.selected = rows[this.index]?.worker_id ?? null;
        this.populationListScroll = undefined;
        this.scroll = 0;
        this.repaint();
        return;
      }
      if (matchesKey(input, "enter") && this.index >= 0) {
        this.openConversation("worker", rows[this.index]!.worker_id);
        return;
      }
      if (input === "r" && this.index >= 0) {
        this.openConversation("reviewer", rows[this.index]!.worker_id);
        return;
      }
    }
  }
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (!this.opened && this.tab === 1 && this.populationLayout) {
      const y = event.y - this.populationTop;
      if (
        this.populationSelection &&
        event.button === "left" &&
        (event.type === "drag" || event.type === "release")
      ) {
        if (event.type === "drag")
          this.populationSelection.text.move(event.x, y);
        else {
          const text = this.populationSelection.text.finish(event.x, y);
          if (text)
            void copyToClipboard(text).catch((error) => {
              this.error = "Could not copy selection: " + String(error);
              this.repaint();
            });
        }
        this.repaint();
        return { handled: true };
      }
      const pane = (
        Object.keys(this.populationLayout.regions) as PopulationPane[]
      ).find((name) => {
        const region = this.populationLayout!.regions[name];
        return (
          event.x >= region.x &&
          event.x < region.x + region.width &&
          y >= region.y &&
          y < region.y + region.height
        );
      });
      if (event.type === "press" && event.button === "left") {
        this.populationSelection = undefined;
        if (pane) {
          const region = this.populationSelectionRegion(pane);
          if (
            region.height > 0 &&
            y >= region.y &&
            y < region.y + region.height
          ) {
            this.populationSelection = {
              pane,
              text: new PaneTextSelection(
                region,
                this.populationLayout.lines,
                event.x,
                y,
              ),
            };
            this.repaint();
            return { capture: true };
          }
        }
      }
      if (pane && event.type === "wheel") {
        this.populationFocus = pane;
        this.scrollPopulation(pane, event.wheelDelta ?? 0);
        return { handled: true };
      }
      if (pane && event.type === "click" && event.button === "left") {
        this.populationSelection = undefined;
        this.populationFocus = pane;
        const row =
          pane === "list"
            ? this.populationLayout.listItems.find((item) => item.y === y)
            : undefined;
        if (row) {
          this.index = row.index;
          this.selected = this.rows()[row.index]?.worker_id ?? null;
          this.scroll = 0;
        }
        this.repaint();
        return { handled: true };
      }
    }
    if (event.type === "click" && event.button === "left") {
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
      const agent =
        !this.opened && this.tab === 0
          ? this.agentRegions.find((region) => region.y === event.y)
          : undefined;
      if (agent) {
        this.agentTarget = agent.node.target;
        this.openConversation(agent.node.role, agent.node.workerId);
        return { handled: true };
      }
      if (
        this.researcherOpen() &&
        event.y >= this.editorRegion.y &&
        event.y < this.editorRegion.y + this.editorRegion.height
      ) {
        if (
          !this.editing() ||
          (this.editorRegion.start === 0 && event.y === this.editorRegion.y)
        ) {
          this.toggleResearcherInput();
          return { handled: true };
        }
        this.editor.handleMouse({
          ...event,
          y: event.y - this.editorRegion.y + this.editorRegion.start,
          height: this.editorRegion.height + this.editorRegion.start,
        });
        this.repaint();
        return { handled: true };
      }
    }
    if (event.type === "wheel") {
      if (this.opened) {
        this.scrollConversation(event.wheelDelta ?? 0);
        return { handled: true };
      }
      if (!this.opened && this.tab === 1) return { handled: true };
      if (!this.opened && this.tab === 0 && this.data) {
        const nodes = activeAgents(this.data, this.readOnly);
        const index = Math.max(
          0,
          nodes.findIndex((node) => node.target === this.agentTarget),
        );
        this.agentTarget =
          nodes[
            Math.max(
              0,
              Math.min(nodes.length - 1, index + (event.wheelDelta ?? 0)),
            )
          ]!.target;
        this.repaint();
        return { handled: true };
      }
      this.transcript.scroll.scrollTo(0, { disableFollow: true });
      this.scroll = Math.max(0, this.scroll + (event.wheelDelta ?? 0));
      this.repaint();
      return { handled: true };
    }
    return undefined;
  }
  private populationSelectionRegion(pane: PopulationPane) {
    return this.populationLayout!.contentRegions[pane];
  }
  private scrollPopulation(pane: PopulationPane, delta: number) {
    this.populationSelection = undefined;
    if (pane === "list")
      this.populationListScroll = Math.max(
        0,
        (this.populationListScroll ?? this.populationLayout?.listScroll ?? 0) +
          delta,
      );
    else this.scroll = Math.max(0, this.scroll + delta);
    this.repaint();
  }
  private scrollConversation(delta: number) {
    if (!delta) return;
    this.transcript.scroll.scrollBy(delta);
    this.repaint();
  }
  private changeTab(tab: number) {
    this.populationSelection = undefined;
    this.closeConversation();
    this.tab = tab;
    this.filtering = false;
    this.editor.focused = false;
    this.repaint();
  }
  private agentsView(
    width: number,
    height: number,
    headerHeight: number,
  ): string[] {
    if (!this.data || height < 1) return [];
    const nodes = activeAgents(this.data, this.readOnly);
    let index = nodes.findIndex((node) => node.target === this.agentTarget);
    if (index < 0) {
      index = 0;
      this.agentTarget = "researcher";
    }
    const selected = nodes[index]!;
    const description = new Text(
      selected.role === "worker"
        ? "Enter to read this Worker’s conversation · read only"
        : selected.description,
      0,
      0,
    ).render(width);
    const treeHeight = Math.max(
      1,
      height - Math.min(description.length, 3) - 4,
    );
    const rows = nodes.flatMap((node) => {
      const chosen = node.target === this.agentTarget;
      const title =
        (chosen ? this.theme.fg("accent", "› ") : "  ") +
        this.theme.fg("border", node.prefix) +
        this.theme.fg(chosen ? "accent" : "text", node.label) +
        "  " +
        statusLabel(this.theme, node.status);
      const lines = new Text(title, 0, 0).render(width);
      if (node.role === "worker") {
        const indent = " ".repeat(2 + node.prefix.length);
        lines.push(
          ...new Text(node.description, 0, 0)
            .render(Math.max(1, width - indent.length))
            .map((line) => indent + this.theme.fg("muted", line)),
        );
      }
      return lines.map((line) => ({ node, line }));
    });
    const selectedRow = Math.max(
      0,
      rows.findIndex((row) => row.node.target === this.agentTarget),
    );
    const start = Math.max(
      0,
      Math.min(
        rows.length - treeHeight,
        selectedRow - Math.floor(treeHeight / 2),
      ),
    );
    const visible = rows.slice(start, start + treeHeight);
    const heading =
      this.theme.fg(
        "accent",
        this.readOnly ? "Saved research" : "Current agents",
      ) +
      this.theme.fg(
        "muted",
        " · " +
          nodes.filter((n) => n.role === "worker").length +
          " active Workers",
      );
    this.agentRegions = visible.map(({ node }, offset) => ({
      node,
      y: headerHeight + 2 + offset,
    }));
    return [
      heading,
      "",
      ...visible.map(({ line }) => line),
      "",
      this.theme.fg("border", "─".repeat(width)),
      ...description.slice(0, 3),
      ...(nodes.length === 1
        ? [
            this.theme.fg(
              "muted",
              "Completed Workers and their reviews are available in Population.",
            ),
          ]
        : []),
    ];
  }
  private content(width: number): string[] {
    if (!this.data) return ["Loading the persisted research state…"];
    if (this.opened)
      return [
        ...(this.sessionPath
          ? new Text("Session: " + this.sessionPath, 0, 0).render(width)
          : []),
        ...(this.contextView
          ? new Text(
              "Base system prompt:\n" +
                (this.systemPrompt ?? "Not recorded in this session.") +
                "\n\nRetained messages (before per-request plugin transformations):",
              0,
              0,
            ).render(width)
          : []),
        ...(this.nextBefore
          ? [String(this.nextBefore) + " earlier entries · p load earlier"]
          : []),
        ...(this.logs.length
          ? this.logs.flatMap((component) => component.render(width))
          : ["No conversation recorded at this point."]),
        ...[...this.widgets.values()].flatMap((component) =>
          component.render(width),
        ),
      ];
    const { research } = this.data;
    const sections: [string, unknown][] = [
      ["Task limits · current", research.limits],
      [
        "Pi model defaults · captured at start",
        research.config.pi_model_defaults,
      ],
      ["Role overrides", research.config.effective.roles],
      ["Model request concurrency", research.config.effective.llm],
      [
        "Dashboard",
        {
          dashboard_ip: research.config.effective.dashboard_ip,
          dashboard_port: research.config.effective.dashboard_port,
        },
      ],
      ["Configuration sources", research.config.sources],
    ];
    return [
      this.theme.fg(
        "muted",
        "Read only · framework settings are fixed when the research starts.",
      ),
      "",
      ...sections.flatMap(([title, value]) => [
        surface(this.theme, this.theme.fg("accent", "◇ " + title), width),
        ...new Markdown(
          "```json\n" + JSON.stringify(value, null, 2) + "\n```",
          0,
          0,
          getMarkdownTheme(),
        ).render(width),
        "",
      ]),
    ];
  }
  private conversationStatus(width: number): string[] {
    if (!this.opened) return [];
    const role =
      this.opened === "researcher"
        ? "Researcher"
        : this.opened === "worker"
          ? "Worker " + this.selected
          : "Reviewer · " + this.selected;
    const status =
      this.opened === "researcher"
        ? this.readOnly
          ? "stopped"
          : (this.data?.research.researcher_status ?? "starting")
        : this.opened === "worker"
          ? (this.data?.workers.find((w) => w.worker_id === this.selected)
              ?.status ?? "unknown")
          : this.live
            ? "reviewing"
            : "saved";
    return [
      ...sessionStatusLines({
        theme: this.theme,
        width,
        role,
        status,
        mode: this.editing()
          ? "input"
          : this.researcherOpen() && !this.readOnly
            ? "browse"
            : "read only",
        following: this.transcript.scroll.isFollowingEnd,
        session: this.live?.session,
        recordedModel: this.recordedModel,
        recordedDisplay: this.recordedDisplay,
      }),
      ...(this.statuses.size
        ? [truncateToWidth([...this.statuses.values()].join(" · "), width)]
        : []),
    ];
  }
  render(width: number): string[] {
    const heading =
      this.theme.fg("accent", "◆ evoresearch") +
      " · " +
      (this.data?.task.title ?? this.connection.research.research_id);
    this.tabRegions = [];
    this.agentRegions = [];
    const tabs = [""];
    let column = 0;
    for (const [index, tab] of TABS.entries()) {
      const label =
        index === this.tab ? `[${index + 1} ${tab}]` : `${index + 1} ${tab}`;
      if (column && column + 2 + label.length > width) {
        tabs.push("");
        column = 0;
      }
      if (column) {
        tabs[tabs.length - 1] += "  ";
        column += 2;
      }
      this.tabRegions.push({
        x: column,
        y: tabs.length,
        width: Math.min(label.length, width - column),
        tab: index,
      });
      const tabText = this.theme.fg(
        index === this.tab ? "accent" : "muted",
        label,
      );
      tabs[tabs.length - 1] += tabText;
      column += label.length;
    }
    const label = this.researcherOpen()
      ? "Researcher · " +
        (this.readOnly
          ? "read only · saved session"
          : this.browsing
            ? "browse history"
            : "input")
      : this.opened === "worker"
        ? "Worker " + this.selected + " · read only"
        : this.opened === "reviewer"
          ? (this.reviewChoices()[this.reviewIndex]?.label ?? "Reviewer") +
            " · read only"
          : this.filtering
            ? "Filter: " + this.filter
            : "";
    const editor = this.researcherOpen()
      ? this.editing()
        ? this.editor.render(width)
        : this.inactiveInput(width)
      : this.filtering
        ? this.editor.render(width)
        : [];
    const header = [
      heading,
      ...tabs,
      ...(this.data
        ? new Text(
            statusText(
              this.theme,
              this.readOnly ? "stopped" : this.data.research.status,
            ) +
              this.theme.fg("muted", " · LLM ") +
              this.data.llm.active +
              "/" +
              this.data.llm.limit +
              this.theme.fg(
                "muted",
                " · " + this.data.llm.queued + " waiting · Researcher ",
              ) +
              statusText(this.theme, this.data.research.researcher_status),
            0,
            0,
          ).render(width)
        : []),
      ...(label
        ? new Text(
            this.theme.fg("accent", TABS[this.tab] + " › ") + label,
            0,
            0,
          ).render(width)
        : []),
      ...(this.data?.research.last_error &&
      (this.tab === 0 || this.researcherOpen())
        ? new Text(
            this.theme.fg(
              "error",
              this.data.research.last_error.message +
                (this.data.research.researcher_status === "failed"
                  ? " · Return to Pi and run /evoresearch resume after fixing the cause."
                  : ""),
            ),
            0,
            0,
          ).render(width)
        : []),
      ...(this.error || this.loadError || this.inputNotice
        ? new Text(
            this.theme.fg(
              this.error || this.loadError ? "error" : "warning",
              this.error || this.loadError || this.inputNotice,
            ),
            0,
            0,
          ).render(width)
        : []),
      ...(this.researcherOpen()
        ? new Text(
            this.theme.fg(
              "muted",
              this.readOnly
                ? "Stopped research · read only"
                : this.browsing
                  ? (this.inputToggleAvailable()
                      ? "Enter / Ctrl+N / click input: write"
                      : "Enter / click input: write") +
                    " · Esc: back to " +
                    TABS[this.tab]
                  : this.keybindings.getKeys("tui.input.submit").join("/") +
                    ": send (steer when busy) · " +
                    this.keybindings.getKeys("app.message.followUp").join("/") +
                    ": queue · " +
                    (this.inputToggleAvailable() ? "Ctrl+N / " : "") +
                    "Esc: browse · click input border: browse",
            ),
            0,
            0,
          ).render(width)
        : []),
      this.theme.fg("border", "─".repeat(width)),
    ];
    const footer = this.editing()
      ? "Esc browse · Pi editor keys"
      : "←→ / 1–3 pages · " +
        (this.opened ? "Esc back" : "Esc return") +
        (this.opened
          ? " · PgUp/PgDn scroll · Ctrl+End latest" +
            (this.opened === "reviewer" ? " · ↑↓ review" : "")
          : this.tab === 0
            ? " · ↑↓ select · Enter open"
            : this.tab === 1
              ? " · Tab switch pane · ↑↓ select/scroll · Enter conversation · r reviews · Ctrl+F search · PgUp/PgDn scroll pane · Drag to copy"
              : " · PgUp/PgDn scroll") +
        (this.target()
          ? " · c " +
            (this.contextView ? "history" : "context") +
            (this.live ? "" : " · p older") +
            " · " +
            this.keybindings.getKeys("app.tools.expand").join("/") +
            " tools · " +
            this.keybindings.getKeys("app.thinking.toggle").join("/") +
            " thinking"
          : "");
    const help = new Text(this.theme.fg("muted", footer), 0, 0).render(width);
    const hints = [
      ...this.conversationStatus(width),
      ...(this.opened ? help.slice(0, 2) : help),
    ];
    const regions = panelRegions(this.tui.terminal.rows, header, editor, hints);
    this.tabRegions = this.tabRegions.filter(
      (region) => region.y < regions.header.length,
    );
    const available = regions.bodyHeight;
    this.editorRegion = {
      y: regions.editorY,
      height: regions.editor.length,
      start: regions.editorStart,
    };
    const finish = (body: string[]) => {
      const visible = body.slice(0, available);
      return panelStack(width, [
        { lines: regions.header, height: regions.header.length },
        { lines: visible, height: available },
        { lines: regions.editor, height: regions.editor.length },
        { lines: regions.footer, height: regions.footer.length },
      ])
        .slice(0, this.tui.terminal.rows)
        .map((line) => truncateToWidth(line, width));
    };
    if (!this.opened && this.tab === 0 && this.data)
      return finish(this.agentsView(width, available, regions.header.length));
    if (!this.opened && this.tab === 1 && this.data) {
      const rows = this.rows();
      this.index = Math.max(-1, Math.min(this.index, rows.length - 1));
      const view = populationView({
        snapshot: this.data,
        rows,
        index: this.index,
        width,
        height: available,
        scroll: this.scroll,
        listScroll: this.populationListScroll,
        focus: this.populationFocus,
        theme: this.theme,
      });
      this.scroll = view.scroll;
      this.populationListScroll = view.listScroll;
      this.populationLayout = view;
      this.populationTop = regions.header.length;
      if (this.populationSelection) {
        const { pane, text } = this.populationSelection;
        if (text.matches(view.lines, this.populationSelectionRegion(pane)))
          return finish(text.render(view.lines));
        this.populationSelection = undefined;
      }
      return finish(view.lines);
    }
    if (this.opened) return finish(this.transcript.render(width, available));
    const lines = this.content(width);
    this.scroll = Math.min(this.scroll, Math.max(0, lines.length - available));
    return finish(lines.slice(this.scroll, this.scroll + available));
  }
  invalidate() {
    for (const component of this.logs) component.invalidate();
    this.editor.invalidate();
  }
  dispose() {
    if (this.stopped) return;
    this.stopped = true;
    this.mouse.setActive(false);
    clearInterval(this.timer);
    for (const widget of this.widgets.values()) widget.dispose?.();
    this.widgets.clear();
    this.statuses.clear();
    this.unbindUI?.();
    this.unsubscribe?.();
    this.conversation?.dispose();
    this.live = undefined;
  }
}
