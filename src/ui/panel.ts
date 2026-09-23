import {
  type SessionEntry,
  CustomEditor,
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
import { populationView } from "./population.js";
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

const TABS = [
  "Population",
  "Researcher",
  "Worker",
  "Activity",
  "Inbox",
  "Settings",
  "Reviewer",
] as const;
export class ResearchPanel implements Component {
  private data: Snapshot | null = null;
  private tab = 0;
  private selected: string | null = null;
  private index = -1;
  private browsing = true;
  private tabRegions: { x: number; y: number; width: number; tab: number }[] =
    [];
  private editorRegion = { y: 0, height: 0 };
  private researcherDraft = "";
  private hideThinking = false;
  private scroll = 0;
  private follow = true;
  private expanded = false;
  private filtering = false;
  private filter = "";
  private collapsed = new Set<string>();
  private logs: Component[] = [];
  private logKey = "";
  private contextView = false;
  private reviewIndex = 0;
  private nextBefore: number | null = null;
  private logSequence = 0;
  private sessionPath = "";
  private systemPrompt: string | null = null;
  private recordedEntries: NativeEntry[] = [];
  private conversationTarget: string | null = null;
  private error = "";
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
  focused = true;
  constructor(
    private tui: TUI,
    private theme: Theme,
    private connection: Connection,
    private done: () => void,
    private hostUI?: ExtensionUIContext,
    private keybindings: KeybindingsManager = getKeybindings() as KeybindingsManager,
  ) {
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
      if (this.tab === 1) void this.submit(text, "steer");
      else if (this.filtering) {
        this.filter = text;
        this.filtering = false;
        this.editor.focused = false;
        this.editor.setText("");
        this.index = 0;
        this.scroll = 0;
        this.repaint();
      }
    };
    this.editor.onAction("app.message.followUp", () => {
      if (this.tab !== 1 || this.browsing || this.sending) return;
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
    if (this.tab === 1) return "researcher";
    if (this.tab === 2) return this.selected;
    if (this.tab === 6)
      return this.reviewChoices()[this.reviewIndex]?.target ?? null;
    return null;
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
      target && !this.connection.readOnly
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
    this.conversationTarget = target;
    this.logs = [];
    this.logKey = "";
    this.recordedEntries = [];
    this.nextBefore = null;
    this.sessionPath = "";
    this.systemPrompt = null;
    this.unbindUI?.();
    for (const widget of this.widgets.values()) widget.dispose?.();
    this.widgets.clear();
    this.statuses.clear();
    this.unsubscribe?.();
    this.unbindUI = undefined;
    this.unsubscribe = undefined;
    this.conversation?.dispose();
    this.conversation = undefined;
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
    } else if (this.tab === 1 && !this.browsing) {
      this.browsing = true;
      this.editor.focused = false;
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
      this.data = data;
      this.loadError = "";
      if (!this.selected)
        this.selected = this.rows()[0]?.worker.worker_id ?? null;
      const target = this.target();
      this.connectLive(target);
      if (target && !this.live) {
        const view = this.contextView;
        const key = target + ":" + data.as_of_seq + ":" + view;
        if (this.logKey !== key && (this.follow || !this.logKey)) {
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
              data.workers.find((w) => w.worker_id === target)?.worktree_path ??
                data.research.directory,
              {},
              this.contextView,
            );
            this.recordedEntries = response.entries as NativeEntry[];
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
    this.follow = false;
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
      this.scroll = 0;
    } catch (error) {
      this.loadError = String(error);
    } finally {
      this.loading = false;
      this.repaint();
    }
  }
  private async submit(text: string, mode: "queue" | "steer") {
    if (!text.trim() || this.sending || this.connection.readOnly) return;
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
        if (this.tab === 1) {
          if (!this.editor.getText()) this.editor.setText(text);
        } else if (!this.researcherDraft) this.researcherDraft = text;
      }
    } finally {
      accepted();
      this.repaint();
    }
  }
  private rows(): { worker: Worker; depth: number }[] {
    if (!this.data) return [];
    const all = this.data.workers;
    const byParent = new Map<string | null, Worker[]>();
    for (const worker of all) {
      const list = byParent.get(worker.parent_worker_id) ?? [];
      list.push(worker);
      byParent.set(worker.parent_worker_id, list);
    }
    for (const list of byParent.values())
      list.sort(
        (a, b) =>
          a.created_at - b.created_at || a.worker_id.localeCompare(b.worker_id),
      );
    const matched = new Set<string>();
    if (this.filter) {
      for (const worker of all)
        if (
          (worker.worker_id + " " + worker.assignment.content)
            .toLowerCase()
            .includes(this.filter.toLowerCase())
        ) {
          let current: Worker | undefined = worker;
          const seen = new Set<string>();
          while (current && !seen.has(current.worker_id)) {
            seen.add(current.worker_id);
            matched.add(current.worker_id);
            current = all.find(
              (w) => w.worker_id === current!.parent_worker_id,
            );
          }
        }
    }
    const rows: { worker: Worker; depth: number }[] = [],
      seen = new Set<string>(),
      walk = (parent: string | null, depth: number) => {
        for (const worker of byParent.get(parent) ?? []) {
          if (seen.has(worker.worker_id)) continue;
          seen.add(worker.worker_id);
          if (this.filter && !matched.has(worker.worker_id)) continue;
          rows.push({ worker, depth });
          if (this.filter || !this.collapsed.has(worker.worker_id))
            walk(worker.worker_id, depth + 1);
        }
      };
    walk(null, 0);
    return rows;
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
      (this.tab === 1 && !this.browsing && !this.connection.readOnly)
    );
  }
  handleInput(input: string) {
    if (matchesKey(input, "escape")) {
      if (this.editing() && this.editor.isShowingAutocomplete())
        this.editor.handleInput(input);
      else this.closeOrClearFilter();
      this.repaint();
      return;
    }
    // Let the native editor arbitrate configured keys and plugin shortcuts before
    // panel navigation. In particular, user bindings on F-keys keep working.
    const editing = this.editing();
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
    if (editing && this.tab === 1 && this.editor.onExtensionShortcut?.(input))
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
    if (
      matchesKey(input, "enter") &&
      this.tab === 1 &&
      !this.connection.readOnly
    ) {
      this.browsing = false;
      this.editor.focused = true;
      this.repaint();
      return;
    }
    if (input === "p" && this.target()) {
      void this.loadEarlier();
      return;
    }
    if (input === "c" && this.target()) {
      this.contextView = !this.contextView;
      this.conversationTarget = null;
      this.changeTab(this.tab);
      return;
    }
    if (
      this.tab === 6 &&
      (matchesKey(input, "up") || matchesKey(input, "down"))
    ) {
      this.reviewIndex = Math.max(
        0,
        Math.min(
          this.reviewChoices().length - 1,
          this.reviewIndex + (matchesKey(input, "down") ? 1 : -1),
        ),
      );
      this.changeTab(6);
      return;
    }
    if (matchesKey(input, "pageUp")) {
      this.follow = false;
      this.scroll = Math.max(0, this.scroll - 10);
      this.repaint();
      return;
    }
    if (matchesKey(input, "pageDown")) {
      this.follow = false;
      this.scroll += 10;
      this.repaint();
      return;
    }
    if (this.tab === 0 && matchesKey(input, "ctrl+home")) {
      this.scroll = 0;
      this.repaint();
      return;
    }
    if (matchesKey(input, "ctrl+end")) {
      this.follow = true;
      if (this.tab === 0) this.scroll = Number.MAX_SAFE_INTEGER;
      this.repaint();
      return;
    }
    if (this.tab === 0 || this.tab === 2) {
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
          this.tab === 0 ? -1 : 0,
          Math.min(
            rows.length - 1,
            this.index + (matchesKey(input, "down") ? 1 : -1),
          ),
        );
        this.selected = rows[this.index]?.worker.worker_id ?? null;
        this.reviewIndex = 0;
        this.connectLive(this.tab === 2 ? this.selected : null);
        this.scroll = 0;
        void this.refresh();
        this.repaint();
        return;
      }
      if (matchesKey(input, "enter") && this.tab === 0) {
        if (this.index < 0) return;
        this.selected = rows[this.index]?.worker.worker_id ?? null;
        this.changeTab(2);
        return;
      }
      if (input === " ") {
        const id = rows[this.index]?.worker.worker_id;
        if (id) {
          if (this.collapsed.has(id)) this.collapsed.delete(id);
          else this.collapsed.add(id);
          this.repaint();
        }
        return;
      }
    }
  }
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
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
      if (
        this.tab === 1 &&
        !this.connection.readOnly &&
        event.y >= this.editorRegion.y &&
        event.y < this.editorRegion.y + this.editorRegion.height
      ) {
        this.browsing = false;
        this.editor.focused = true;
        this.editor.handleMouse({
          ...event,
          y: event.y - this.editorRegion.y,
          height: this.editorRegion.height,
        });
        this.repaint();
        return { handled: true };
      }
    }
    if (event.type === "wheel") {
      this.follow = false;
      this.scroll = Math.max(0, this.scroll + (event.wheelDelta ?? 0));
      this.repaint();
      return { handled: true };
    }
    return undefined;
  }
  private changeTab(tab: number) {
    if (tab !== this.tab) {
      if (this.tab === 1) this.researcherDraft = this.editor.getText();
      if (tab === 1) this.editor.setText(this.researcherDraft);
      this.browsing = tab !== 1 || !!this.connection.readOnly;
    }
    if (this.tab === 0 && (tab === 2 || tab === 6)) {
      this.index = Math.max(0, this.index);
      this.selected = this.rows()[this.index]?.worker.worker_id ?? null;
      this.reviewIndex = 0;
    }
    this.tab = tab;
    this.scroll = 0;
    this.follow = true;
    this.connectLive(this.target());
    this.filtering = false;
    this.editor.focused = tab === 1 && !this.browsing;
    void this.refresh();
    this.repaint();
  }
  private content(width: number): string[] {
    if (!this.data) return ["Loading the persisted research state…"];
    const { research, workers } = this.data;
    if (this.tab === 1 || this.tab === 2 || this.tab === 6)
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
        ...this.statuses.values(),
      ];
    if (this.tab === 3)
      return [
        ...workers.map(
          (w) =>
            w.worker_id +
            " · " +
            w.status +
            (w.last_error?.message ? " · " + w.last_error?.message : ""),
        ),
        "",
        ...this.data.evaluations.map(
          (e) =>
            e.worker_id +
            " · run-" +
            String(e.run_number) +
            " · " +
            e.status +
            "\n" +
            e.command,
        ),
      ].flatMap((line) => new Text(line, 0, 0).render(width));
    if (this.tab === 4)
      return this.data.messages.flatMap((message) =>
        new Markdown(
          "### " +
            message.kind +
            " · " +
            (message.acknowledged_at ? "handled" : "pending") +
            "\n" +
            message.text,
          0,
          0,
          getMarkdownTheme(),
        ).render(width),
      );
    return new Markdown(
      "## Pi defaults for unconfigured fields\n\n" +
        JSON.stringify(research.config.pi_model_defaults, null, 2) +
        "\n\n## Task limits\n\n" +
        JSON.stringify(research.limits, null, 2) +
        "\n\n## Framework configuration\n\n" +
        JSON.stringify(research.config, null, 2),
      0,
      0,
      getMarkdownTheme(),
    ).render(width);
  }
  render(width: number): string[] {
    const heading =
      this.theme.fg("accent", "evoresearch") +
      " · " +
      (this.data?.task.title ?? this.connection.research.research_id);
    // Wrap whole tab labels ourselves so mouse hit regions match rendered cells.
    this.tabRegions = [];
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
      tabs[tabs.length - 1] +=
        index === this.tab ? this.theme.fg("accent", label) : label;
      column += label.length;
    }
    const target =
      this.tab === 1
        ? "Researcher · " +
          (this.connection.readOnly
            ? "read only · saved session"
            : (this.browsing ? "browse history" : "input") +
              " · background session") +
          (this.live?.session.isCompacting ? " · compacting" : "") +
          (this.live
            ? " · queued " +
              this.live.session.getFollowUpMessages().length +
              " · steering " +
              this.live.session.getSteeringMessages().length
            : "") +
          (this.sending ? " · sending…" : "")
        : this.tab === 2
          ? "Worker " + (this.selected ?? "not selected") + " · read only"
          : this.tab === 6
            ? (this.reviewChoices()[this.reviewIndex]?.label ??
                "No Reviewer session for selected Worker") + " · read only"
            : this.filtering
              ? "Filter: " + this.filter
              : "Population navigation";
    const editor =
      (this.tab === 1 && !this.connection.readOnly) || this.filtering
        ? this.editor.render(width)
        : [];
    const header = [
      heading,
      ...tabs,
      ...(this.data
        ? new Text(
            "LLM " +
              this.data.llm.active +
              "/" +
              this.data.llm.limit +
              " · " +
              this.data.llm.queued +
              " waiting · " +
              this.data.research.status +
              " · Researcher " +
              this.data.research.researcher_status,
            0,
            0,
          ).render(width)
        : []),
      ...(this.data?.research.last_error
        ? new Text(
            this.theme.fg(
              "error",
              this.data.research.last_error.source +
                ": " +
                this.data.research.last_error.message +
                (this.data.research.researcher_status === "failed"
                  ? " · After fixing the cause, return to Pi and run /evoresearch resume to retry."
                  : ""),
            ),
            0,
            0,
          ).render(width)
        : []),
      ...new Text(
        this.error || this.loadError
          ? this.theme.fg("error", this.error || this.loadError)
          : target,
        0,
        0,
      ).render(width),
      ...(this.tab === 1
        ? new Text(
            this.connection.readOnly
              ? "Stopped research · read only. Use /evoresearch start to load saved progress."
              : this.browsing
                ? "Enter: write a message. PgUp/PgDn: scroll history. Ctrl+End: follow latest."
                : this.keybindings.getKeys("tui.input.submit").join("/") +
                  ": send (steer when busy) · " +
                  this.keybindings.getKeys("app.message.followUp").join("/") +
                  ": queue follow-up · Esc: browse history",
            0,
            0,
          ).render(width)
        : []),
    ];
    const footer =
      (this.editing() ? "Esc browse · " : "←→ / 1–7 tabs · Esc return · ") +
      (this.editing()
        ? "Pi editor keys"
        : this.tab === 0
          ? "PgUp/PgDn details · Ctrl+Home/End top/bottom"
          : "PgUp/PgDn scroll · Ctrl+End follow") +
      (this.tab === 1
        ? " · /compact Researcher"
        : this.tab === 0
          ? " · ↑↓ select · Enter view · Space fold · Ctrl+F search"
          : this.tab === 6
            ? " · ↑↓ review"
            : "");
    const hints = new Text(
      footer +
        (this.target() && !this.editing()
          ? (this.live ? " · c " : " · p older · c ") +
            (this.contextView ? "history" : "retained context") +
            " · " +
            this.keybindings.getKeys("app.tools.expand").join("/") +
            " tools · " +
            this.keybindings.getKeys("app.thinking.toggle").join("/") +
            " thinking"
          : ""),
      0,
      0,
    ).render(width);
    const available = Math.max(
      4,
      this.tui.terminal.rows - header.length - editor.length - hints.length - 1,
    );
    if (this.tab === 0 && this.data) {
      const rows = this.rows();
      this.index = Math.max(-1, Math.min(this.index, rows.length - 1));
      const view = populationView({
        snapshot: this.data,
        rows,
        index: this.index,
        collapsed: this.collapsed,
        width,
        height: available,
        scroll: this.scroll,
      });
      this.scroll = view.scroll;
      this.editorRegion = {
        y: header.length + view.lines.length,
        height: editor.length,
      };
      return [...header, ...view.lines, ...editor, ...hints].map((line) =>
        truncateToWidth(line, width),
      );
    }
    const lines = this.content(width);
    const maximum = Math.max(0, lines.length - available);
    if (this.follow) this.scroll = maximum;
    else this.scroll = Math.min(this.scroll, maximum);
    const visible = lines.slice(this.scroll, this.scroll + available);
    this.editorRegion = {
      y: header.length + visible.length,
      height: editor.length,
    };
    return [...header, ...visible, ...editor, ...hints].map((line) =>
      truncateToWidth(line, width),
    );
  }
  invalidate() {
    for (const component of this.logs) component.invalidate();
    this.editor.invalidate();
  }
  dispose() {
    if (this.stopped) return;
    this.stopped = true;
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
