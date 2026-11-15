import { isReviewActive } from "../domain/review.js";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  CombinedAutocompleteProvider,
  Text,
  matchesKey,
  type Component,
  type TUI,
} from "@earendil-works/pi-tui";
import { sessionLog, type Connection } from "../client.js";
import { isResearchStopped } from "../domain/research.js";
import { modelContextEntries } from "../pi/context-entries.js";
import type {
  SessionContext,
  SessionDisplay,
  Snapshot,
} from "../protocol/index.js";
import { TERMINAL_WORKERS } from "../protocol/index.js";
import type { Hint } from "./chrome.js";
import {
  ConversationView,
  recentConversationEntries,
  type NativeEntry,
} from "./conversation.js";
import {
  RemoteConversationFeed,
  type LiveConversationPage,
} from "./remote-session.js";
import { sessionStatusLines } from "./session-status.js";
import { PanelViewport } from "./viewport.js";
import type { PanelPreferences } from "./preferences.js";

export type AgentRole = "researcher" | "worker" | "reviewer";
type Commands = ConstructorParameters<typeof CombinedAutocompleteProvider>[0];

/**
 * One opened Agent session: a live feed while its owner runs, otherwise the
 * persisted log. Rendering uses Pi's native message components throughout.
 */
export class ConversationPane {
  role: AgentRole | null = null;
  workerId: string | null = null;
  readonly transcript: PanelViewport;
  liveError = "";
  private data: Snapshot | null = null;
  private reviewTarget: string | null = null;
  private contextView = true;
  private expanded = false;
  private hideThinking = false;
  private logs: Component[] = [];
  private logKey = "";
  private nextBefore: number | null = null;
  private logSequence = 0;
  private sessionPath = "";
  private systemPrompt: string | null = null;
  private recordedEntries: NativeEntry[] = [];
  private recordedDisplay:
    (SessionContext & Partial<Pick<SessionDisplay, "response_speed">>) | null =
    null;
  private recordedModel: string | null = null;
  private conversationKey: string | null = null;
  private live = false;
  private remote: RemoteConversationFeed | undefined;
  private liveEntryLimit = 100;
  private liveCompacting = false;
  private conversation: ConversationView | undefined;
  private loadingEarlier = false;
  private viewGeneration = 0;
  private disposed = false;

  constructor(
    private readonly deps: {
      tui: TUI;
      theme: Theme;
      connection: Connection;
      preferences?: PanelPreferences;
      readOnly: () => boolean;
      refresh: () => void;
      refreshing: () => boolean;
      repaint: () => void;
      onError: (message: string) => void;
      /** Researcher slash commands for the native editor's autocomplete. */
      onCommands: (commands: Commands, cwd: string) => void;
    },
  ) {
    this.hideThinking = deps.preferences?.hideThinking ?? false;
    this.transcript = new PanelViewport(
      {
        render: (width) => this.content(width),
        invalidate: () => this.invalidate(),
      },
      deps.repaint,
    );
  }

  get busy(): boolean {
    return this.loadingEarlier;
  }

  get viewLabel(): string {
    return this.contextView ? "Context" : "Full History";
  }

  /** A replacement owns its requests, even when it returns to the same target. */
  private invalidateLoads(): number {
    this.loadingEarlier = false;
    return ++this.viewGeneration;
  }

  private ownsView(generation: number): boolean {
    return !this.disposed && this.viewGeneration === generation;
  }

  get target(): string | null {
    if (this.role === "researcher") return "researcher";
    if (this.role === "worker") return this.workerId;
    if (this.role === "reviewer")
      return (
        this.reviewTarget ??
        (this.workerId ? "reviewer:" + this.workerId : null)
      );
    return null;
  }

  private reviewChoices() {
    if (!this.data) return [];
    const workerId = this.workerId;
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
        .map((r, index) => ({
          target: "review:" + r.review_id,
          label:
            "Review " +
            (index + 1) +
            " · Reviewer " +
            r.reviewer_id +
            " · " +
            r.status +
            " · " +
            (r.decision ?? "pending"),
        }))
        .reverse(),
    ];
  }

  open(role: AgentRole, workerId?: string) {
    if (workerId) this.workerId = workerId;
    this.role = role;
    this.reviewTarget = null;
    this.transcript.scroll.scrollToEnd();
    this.connect(this.target);
  }

  close() {
    this.role = null;
    this.transcript.scroll.scrollTo(0, { disableFollow: true });
    this.connect(null);
  }

  /** Stop transient updates without discarding the visible session. */
  disconnect() {
    this.invalidateLoads();
    this.remote?.dispose();
    this.remote = undefined;
    if (this.live) this.logKey = "";
    this.live = false;
    this.liveCompacting = false;
  }

  private connect(target: string | null) {
    if (this.disposed) return;
    const review =
      this.role === "reviewer"
        ? target?.startsWith("review:")
          ? this.data?.reviews.find((r) => "review:" + r.review_id === target)
          : this.data?.reviews.findLast((r) => r.worker_id === this.workerId)
        : undefined;
    // The Latest alias changes conversations when a new review starts, even
    // before that review has a live or persisted session to display.
    const key = target?.startsWith("reviewer:")
      ? target + ":" + (review?.review_id ?? "pending")
      : target;
    if (key !== this.conversationKey) {
      this.invalidateLoads();
      this.remote?.dispose();
      this.remote = undefined;
      this.live = false;
      this.liveCompacting = false;
      this.liveError = "";
      this.conversationKey = key;
      this.logKey = "";
      this.logs = [];
      this.recordedEntries = [];
      this.recordedModel = null;
      this.recordedDisplay = null;
      this.nextBefore = null;
      this.liveEntryLimit = 100;
      this.sessionPath = "";
      this.systemPrompt = null;
      this.conversation?.dispose();
      this.conversation = undefined;
      if (target === "researcher")
        this.deps.onCommands(
          [],
          this.data?.research.directory ?? process.cwd(),
        );
    }
    const worker = this.data?.workers.find((w) => w.worker_id === target);
    if (
      !target ||
      this.deps.readOnly() ||
      (worker && TERMINAL_WORKERS.has(worker.status)) ||
      (this.role === "reviewer" && (!review || !isReviewActive(review)))
    ) {
      // Preserve the visible conversation until its persisted page arrives.
      if (this.remote || this.live) this.disconnect();
      return;
    }
    if (this.remote) return;
    this.remote = new RemoteConversationFeed(
      this.deps.connection,
      target,
      (page) => this.receiveLive(page),
      (error) => {
        this.liveError = error instanceof Error ? error.message : String(error);
        this.disconnect();
        this.deps.repaint();
      },
    );
  }

  private receiveLive(page: LiveConversationPage) {
    if (this.disposed) return;
    this.liveError = "";
    if (!page.live) {
      this.liveCompacting = false;
      if (this.live) {
        this.invalidateLoads();
        this.logKey = "";
        this.live = false;
        this.deps.refresh();
      }
      return;
    }
    if (!this.live || page.reset) this.invalidateLoads();
    this.live = true;
    if (page.display !== undefined) this.recordedDisplay = page.display;
    this.liveCompacting = page.compacting ?? false;
    if (page.reset) {
      const current = page.reset;
      const entries = this.contextView
        ? modelContextEntries(current.entries)
        : current.entries;
      const anchor = this.recordedEntries[0]?.id;
      const anchorIndex =
        !this.transcript.scroll.isFollowingEnd && anchor
          ? entries.findIndex((entry) => entry.id === anchor)
          : -1;
      const pageEntries = recentConversationEntries(
        entries as unknown as NativeEntry[],
        Math.max(
          this.liveEntryLimit,
          anchorIndex < 0 ? 0 : entries.length - anchorIndex,
        ),
      );
      this.nextBefore = pageEntries.earlier || null;
      this.recordedEntries = pageEntries.entries;
      this.sessionPath = current.path ?? "";
      this.systemPrompt = current.system_prompt;
      this.recordedDisplay = current.display;
      this.recordedModel = current.display?.model ?? null;
      this.liveCompacting = current.compacting ?? this.liveCompacting;
      this.replaceConversation(current.cwd, (view) =>
        view.restoreStreaming(
          current.streaming_message ?? undefined,
          new Set(current.pending_tool_calls),
        ),
      );
      if (this.target === "researcher")
        this.deps.onCommands(current.commands, current.cwd);
    }
    for (const { event } of page.events) {
      if (
        (event.type === "compaction_end" && event.result) ||
        (this.contextView && event.type === "agent_settled")
      )
        this.remote?.resync();
      else this.conversation?.event(event);
    }
    this.deps.repaint();
  }

  private replaceConversation(
    cwd: string,
    restore?: (view: ConversationView) => void,
  ) {
    this.conversation?.dispose();
    this.conversation = new ConversationView(
      this.deps.tui,
      cwd,
      {},
      this.contextView,
      this.deps.preferences,
    );
    this.conversation.reset(this.recordedEntries);
    restore?.(this.conversation);
    this.conversation.setExpanded(this.expanded);
    this.conversation.setHideThinking(this.hideThinking);
    this.logs = this.conversation.components;
  }

  /** Apply a new snapshot; loads the persisted log unless the live feed owns the view. */
  async sync(data: Snapshot) {
    if (this.disposed) return;
    this.data = data;
    const target = this.target;
    this.connect(target);
    if (!target || this.live) return;
    const view = this.contextView;
    const key = target + ":" + data.as_of_seq + ":" + view;
    if (
      this.logKey === key ||
      (!this.transcript.scroll.isFollowingEnd && this.logKey)
    )
      return;
    const generation = this.invalidateLoads();
    try {
      const response = await sessionLog(
        this.deps.connection,
        target,
        data.as_of_seq,
        view ? "context" : "history",
      );
      if (!this.ownsView(generation)) return;
      this.recordedEntries = response.entries as NativeEntry[];
      this.recordedModel = response.model;
      this.recordedDisplay = response.display;
      this.nextBefore = response.next_before;
      this.logSequence = data.as_of_seq;
      this.sessionPath = response.path ?? "";
      this.systemPrompt = response.system_prompt;
      this.replaceConversation(
        data.workers.find(
          (w) =>
            w.worker_id === (this.role === "researcher" ? null : this.workerId),
        )?.worktree_path ?? data.research.directory,
      );
      this.logKey = key;
    } catch (error) {
      if (this.ownsView(generation)) throw error;
    }
  }

  private async loadEarlier() {
    const target = this.target;
    if (
      !target ||
      this.nextBefore == null ||
      this.loadingEarlier ||
      this.deps.refreshing()
    )
      return;
    if (this.live) {
      this.liveEntryLimit += 100;
      this.remote?.resync();
      this.transcript.scroll.scrollTo(0, { disableFollow: true });
      return;
    }
    this.loadingEarlier = true;
    this.transcript.scroll.scrollTo(this.transcript.scroll.scrollTop, {
      disableFollow: true,
    });
    const mode = this.contextView;
    const generation = this.viewGeneration;
    try {
      const page = await sessionLog(
        this.deps.connection,
        target,
        this.logSequence,
        mode ? "context" : "history",
        this.nextBefore,
      );
      if (!this.ownsView(generation)) return;
      this.recordedEntries = [
        ...(page.entries as NativeEntry[]),
        ...this.recordedEntries,
      ];
      this.nextBefore = page.next_before;
      this.conversation?.reset(this.recordedEntries);
      this.transcript.scroll.scrollTo(0, { disableFollow: true });
    } catch (error) {
      if (this.ownsView(generation)) this.deps.onError(String(error));
    } finally {
      if (this.ownsView(generation)) {
        this.loadingEarlier = false;
        this.deps.repaint();
      }
    }
  }

  private reconnect() {
    this.transcript.scroll.scrollToEnd();
    this.connect(this.target);
    this.deps.refresh();
    this.deps.repaint();
  }

  toggleTools() {
    this.expanded = !this.expanded;
    this.conversation?.setExpanded(this.expanded);
    this.deps.repaint();
  }

  toggleThinking() {
    this.hideThinking = !this.hideThinking;
    this.conversation?.setHideThinking(this.hideThinking);
    this.deps.repaint();
  }

  scrollBy(delta: number) {
    if (!delta) return;
    this.transcript.scroll.scrollBy(delta);
    this.deps.repaint();
  }

  /** Browsing keys for an opened session; returns false for keys it does not own. */
  handleKey(input: string): boolean {
    const scroll = this.transcript.scroll;
    if (input === "p") void this.loadEarlier();
    else if (input === "c") {
      this.contextView = !this.contextView;
      this.conversationKey = null;
      this.reconnect();
    } else if (
      this.role === "reviewer" &&
      (matchesKey(input, "up") || matchesKey(input, "down"))
    ) {
      const choices = this.reviewChoices();
      const index = choices.findIndex(
        (choice) => choice.target === this.target,
      );
      const next = Math.max(
        0,
        Math.min(
          choices.length - 1,
          index + (matchesKey(input, "down") ? 1 : -1),
        ),
      );
      this.reviewTarget = choices[next]?.target ?? null;
      this.reconnect();
    } else if (matchesKey(input, "pageUp") || matchesKey(input, "pageDown"))
      this.scrollBy(
        (matchesKey(input, "pageDown") ? 1 : -1) *
          Math.max(1, scroll.viewportHeight - 1),
      );
    else if (matchesKey(input, "ctrl+home")) {
      scroll.scrollTo(0, { disableFollow: true });
      this.deps.repaint();
    } else if (matchesKey(input, "ctrl+end")) {
      scroll.scrollToEnd();
      this.deps.repaint();
    } else if (matchesKey(input, "up") || matchesKey(input, "down"))
      this.scrollBy(matchesKey(input, "down") ? 1 : -1);
    else return false;
    return true;
  }

  /** The breadcrumb for Worker and Reviewer sessions; the Researcher's comes from its input. */
  label(): string {
    if (this.role === "worker")
      return "Worker " + this.workerId + " · read only";
    if (this.role === "reviewer")
      return (
        (this.reviewChoices().find((choice) => choice.target === this.target)
          ?.label ?? "Reviewer") + " · read only"
      );
    return "";
  }

  hints(keys: { tools: string; thinking: string }): Hint[] {
    return [
      ...(this.role === "reviewer" ? [["↑↓", "review"] as const] : []),
      ["c", "toggle full history"],
      ["PgUp/PgDn", "scroll"],
      ["Ctrl+End", "latest"],
      ...(this.nextBefore ? [["p", "older"] as const] : []),
      [keys.tools, this.expanded ? "collapse" : "expand"],
      [keys.thinking, "thinking"],
    ];
  }

  statusLines(width: number, mode: "input" | "browse" | "read only") {
    const data = this.data;
    const stopped = !!(data && isResearchStopped(data.research));
    const role =
      this.role === "researcher"
        ? "Researcher"
        : this.role === "worker"
          ? "Worker " + this.workerId
          : "Reviewer · " + this.workerId;
    const status =
      this.role === "researcher"
        ? stopped
          ? "stopped"
          : (data?.research.researcher_status ?? "starting")
        : this.role === "worker"
          ? (data?.workers.find((w) => w.worker_id === this.workerId)?.status ??
            "unknown")
          : ((
              data?.reviews.find(
                (r) => "review:" + r.review_id === this.target,
              ) ??
              data?.reviews.filter((r) => r.worker_id === this.workerId).at(-1)
            )?.status ?? "unknown");
    return sessionStatusLines({
      theme: this.deps.theme,
      width,
      role,
      status,
      mode,
      following: this.transcript.scroll.isFollowingEnd,
      live: this.live && !this.deps.readOnly(),
      isCompacting: this.liveCompacting,
      recordedModel: this.recordedModel,
      recordedDisplay: this.recordedDisplay,
      responseSpeed: this.recordedDisplay?.response_speed,
    });
  }

  private content(width: number): string[] {
    const { theme } = this.deps;
    return [
      ...(this.sessionPath
        ? new Text(
            theme.fg("dim", "Session: " + this.sessionPath),
            0,
            0,
          ).render(width)
        : []),
      ...(this.contextView
        ? new Text(
            theme.fg("accent", "Base system prompt:") +
              "\n" +
              (this.systemPrompt ?? "Not recorded in this session.") +
              "\n\n" +
              theme.fg(
                "accent",
                "Latest summary and retained conversation (before per-request plugin transformations):",
              ),
            0,
            0,
          ).render(width)
        : []),
      ...(this.nextBefore
        ? [
            theme.fg(
              "muted",
              String(this.nextBefore) + " earlier entries · p load earlier",
            ),
          ]
        : []),
      ...(this.logs.length
        ? this.logs.flatMap((component) => component.render(width))
        : [theme.fg("muted", "No conversation recorded at this point.")]),
    ];
  }

  render(width: number, height: number): string[] {
    return this.transcript.render(width, height);
  }

  invalidate() {
    for (const component of this.logs) component.invalidate();
  }

  dispose() {
    this.invalidateLoads();
    this.disposed = true;
    this.remote?.dispose();
    this.conversation?.dispose();
    this.live = false;
  }
}
