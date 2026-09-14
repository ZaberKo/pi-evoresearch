import {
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
  visibleWidth,
  getKeybindings,
  type Component,
  type TUI,
} from "@earendil-works/pi-tui";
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
] as const;
export class ResearchPanel implements Component {
  private data: Snapshot | null = null;
  private tab = 0;
  private selected: string | null = null;
  private index = 0;
  private mode: "queue" | "steer" = "queue";
  private scroll = 0;
  private follow = true;
  private expanded = false;
  private filtering = false;
  private filter = "";
  private collapsed = new Set<string>();
  private logs: Component[] = [];
  private logKey = "";
  private conversationTarget: string | null = null;
  private error = "";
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
    this.editor.focused = true;
    this.editor.onEscape = () => this.closeOrClearFilter();
    this.editor.onCtrlD = () => this.closeOrClearFilter();
    this.editor.onAction("app.tools.expand", () => {
      this.expanded = !this.expanded;
      this.conversation?.setExpanded(this.expanded);
      this.repaint();
    });
    this.editor.onSubmit = (text) => {
      if (this.tab === 1) void this.submit(text);
      else if (this.filtering) {
        this.filter = text;
        this.filtering = false;
        this.editor.setText("");
        this.index = 0;
        this.repaint();
      }
    };
    this.editor.onChange = (text) => {
      if (this.filtering) {
        this.filter = text;
        this.index = 0;
        this.repaint();
      }
    };
    this.timer = setInterval(() => void this.refresh(), 1000);
    this.timer.unref();
    void this.refresh();
  }
  private connectLive(target: string | null) {
    const live = target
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
    );
    this.conversation.reset(
      live.manager.getBranch() as unknown as NativeEntry[],
    );
    const streaming = live.session.agent.state.streamingMessage;
    this.conversation.restoreStreaming(
      streaming?.role === "assistant" ? streaming : undefined,
      live.session.agent.state.pendingToolCalls,
    );
    this.conversation.setExpanded(this.expanded);
    this.logs = this.conversation.components;
    this.unsubscribe = live.session.subscribe((event) => {
      if (!this.conversation) return;
      if (event.type === "compaction_end" && event.result)
        this.conversation.reset(
          live.manager.getBranch() as unknown as NativeEntry[],
        );
      else this.conversation.event(event);
      this.repaint();
    });
  }
  private closeOrClearFilter() {
    if (this.filtering) {
      this.filtering = false;
      this.filter = "";
      this.editor.setText("");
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
      this.error = "";
      const target =
        this.tab === 1 ? "researcher" : this.tab === 2 ? this.selected : null;
      this.connectLive(target);
      if (target && !this.live) {
        const key = target + ":" + data.as_of_seq;
        if (this.logKey !== key) {
          const response = await sessionLog(
            this.connection,
            target,
            data.as_of_seq,
          );
          if (this.stopped) return;
          const current =
            this.tab === 1
              ? "researcher"
              : this.tab === 2
                ? this.selected
                : null;
          if (current === target) {
            this.conversation?.dispose();
            this.conversation = new ConversationView(
              this.tui,
              data.workers.find((w) => w.worker_id === target)?.worktree ??
                data.research.directory,
            );
            this.conversation.reset(response.entries as NativeEntry[]);
            this.conversation.setExpanded(this.expanded);
            this.logs = this.conversation.components;
            this.logKey = key;
          }
        }
      }
    } catch (error) {
      if (!this.stopped)
        this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.loading = false;
      if (!this.stopped) this.repaint();
    }
  }
  private async submit(text: string) {
    if (!text.trim() || this.sending) return;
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
      if (live) await submitResearchInput(live, text, this.mode, accepted);
      else if (text.trim() === "/compact")
        await command(this.connection, "compact", { target: "researcher" });
      else {
        if (text.trimStart().startsWith("/"))
          throw new Error(
            "Slash commands require a locally owned Researcher. Use its owning Pi session.",
          );
        await command(this.connection, "message", { text, mode: this.mode });
      }
      await this.refresh();
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      if (!this.stopped && !this.editor.getText()) this.editor.setText(text);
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
          (worker.worker_id + " " + worker.assignment)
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
  handleInput(input: string) {
    if (matchesKey(input, "escape")) {
      if (
        (this.tab === 1 || this.filtering) &&
        this.editor.isShowingAutocomplete()
      ) {
        this.editor.handleInput(input);
        this.repaint();
      } else this.closeOrClearFilter();
      return;
    }
    for (let i = 0; i < 6; i++)
      if (
        matchesKey(input, ("f" + (i + 1)) as Parameters<typeof matchesKey>[1])
      ) {
        this.changeTab(i);
        return;
      }
    if (matchesKey(input, "ctrl+left")) {
      this.changeTab((this.tab + 5) % 6);
      return;
    }
    if (matchesKey(input, "ctrl+right")) {
      this.changeTab((this.tab + 1) % 6);
      return;
    }
    if (matchesKey(input, "ctrl+t") && this.tab === 1) {
      this.mode = this.mode === "queue" ? "steer" : "queue";
      this.repaint();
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
    if (matchesKey(input, "ctrl+end")) {
      this.follow = true;
      this.repaint();
      return;
    }
    if (this.tab === 1 || this.filtering) {
      this.editor.handleInput(input);
      this.repaint();
      return;
    }
    if (this.tab === 0 || this.tab === 2) {
      const rows = this.rows();
      if (matchesKey(input, "ctrl+f")) {
        this.filtering = true;
        this.editor.setText(this.filter);
        this.repaint();
        return;
      }
      if (matchesKey(input, "up") || matchesKey(input, "down")) {
        this.index = Math.max(
          0,
          Math.min(
            rows.length - 1,
            this.index + (matchesKey(input, "down") ? 1 : -1),
          ),
        );
        this.selected = rows[this.index]?.worker.worker_id ?? null;
        this.connectLive(this.tab === 2 ? this.selected : null);
        this.scroll = 0;
        void this.refresh();
        this.repaint();
        return;
      }
      if (matchesKey(input, "enter") && this.tab === 0) {
        this.selected = rows[this.index]?.worker.worker_id ?? null;
        this.changeTab(2);
        return;
      }
      if (matchesKey(input, "left") || matchesKey(input, "right")) {
        const id = rows[this.index]?.worker.worker_id;
        if (id) {
          if (matchesKey(input, "left")) this.collapsed.add(id);
          else this.collapsed.delete(id);
          this.repaint();
        }
        return;
      }
    }
  }
  private changeTab(tab: number) {
    this.tab = tab;
    this.scroll = 0;
    this.follow = true;
    this.connectLive(
      tab === 1 ? "researcher" : tab === 2 ? this.selected : null,
    );
    this.filtering = false;
    this.editor.focused = tab === 1;
    void this.refresh();
    this.repaint();
  }
  private content(width: number): string[] {
    if (!this.data) return ["Loading the persisted research state…"];
    const { research, workers } = this.data;
    if (this.tab === 1 || this.tab === 2)
      return [
        ...(this.logs.length
          ? this.logs.flatMap((component) => component.render(width))
          : ["No conversation recorded at this point."]),
        ...[...this.widgets.values()].flatMap((component) =>
          component.render(width),
        ),
        ...this.statuses.values(),
      ];
    if (this.tab === 0) {
      const rows = this.rows();
      this.index = Math.max(0, Math.min(this.index, rows.length - 1));
      const worker = rows[this.index]?.worker;
      const left = [
        "seed · " + research.task.base_commit.slice(0, 12),
        ...rows.map(
          ({ worker: w, depth }, index) =>
            (index === this.index ? "› " : "  ") +
            "  ".repeat(Math.min(depth, 8)) +
            (this.collapsed.has(w.worker_id) ? "⊞ " : "├ ") +
            w.worker_id +
            " · " +
            w.status +
            " · " +
            w.assignment_title,
        ),
      ];
      if (width < 110 || !worker) return left;
      const leftWidth = Math.floor(width * 0.55),
        rightWidth = width - leftWidth - 3;
      const right = new Markdown(
        "## " +
          worker.assignment_title +
          "\n\n" +
          worker.worker_id +
          " · " +
          worker.status +
          "\n\nParent: " +
          (worker.parent_worker_id ?? "seed") +
          "\n\n" +
          worker.assignment +
          "\n\n" +
          (worker.metrics
            ? "Primary objectives:\n" +
              JSON.stringify(worker.metrics.primary, null, 2)
            : "Not measured") +
          (worker.error ? "\n\n" + worker.error : ""),
        0,
        0,
        getMarkdownTheme(),
      ).render(rightWidth);
      return Array.from(
        { length: Math.max(left.length, right.length) },
        (_, i) => {
          const line = truncateToWidth(left[i] ?? "", leftWidth);
          return (
            line +
            " ".repeat(Math.max(0, leftWidth - visibleWidth(line))) +
            " │ " +
            (right[i] ?? "")
          );
        },
      );
    }
    if (this.tab === 3)
      return [
        ...workers.map(
          (w) =>
            w.worker_id + " · " + w.status + (w.error ? " · " + w.error : ""),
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
        JSON.stringify(research.launch_defaults ?? {}, null, 2) +
        "\n\n## Actual role models\n\n" +
        JSON.stringify(research.role_models ?? {}, null, 2) +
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
      (this.data?.research.task.title ?? this.connection.research.research_id);
    const tabs = TABS.map((tab, i) =>
      i === this.tab
        ? this.theme.fg("accent", "[" + (i + 1) + " " + tab + "]")
        : i + 1 + " " + tab,
    ).join("  ");
    const target =
      this.tab === 1
        ? "Researcher · " +
          this.mode +
          " · background session" +
          (this.sending ? " · sending…" : "")
        : this.tab === 2
          ? "Worker " + (this.selected ?? "not selected") + " · read only"
          : this.filtering
            ? "Filter: " + this.filter
            : "Population navigation";
    const editor =
      this.tab === 1 || this.filtering ? this.editor.render(width) : [];
    const header = [
      heading,
      tabs,
      this.error ? this.theme.fg("error", this.error) : target,
    ];
    const footer =
      "F1–F6 tabs · Esc return · PgUp/PgDn scroll · Ctrl+End follow" +
      (this.tab === 1
        ? " · Ctrl+T queue/steer"
        : this.tab === 0
          ? " · ↑↓ select · Enter view · ←→ fold · Ctrl+F search"
          : "");
    const available = Math.max(
      4,
      this.tui.terminal.rows - header.length - editor.length - 2,
    );
    const lines = this.content(width);
    const maximum = Math.max(0, lines.length - available);
    if (this.follow)
      this.scroll =
        this.tab === 0 ? Math.max(0, this.index - available + 3) : maximum;
    else this.scroll = Math.min(this.scroll, maximum);
    return [
      ...header,
      ...lines.slice(this.scroll, this.scroll + available),
      ...editor,
      footer,
    ].map((line) => truncateToWidth(line, width));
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
