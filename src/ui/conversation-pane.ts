import type { Theme } from "@earendil-works/pi-coding-agent";
import { isReviewActive } from "../domain/review.js";
import { isDeepStrictEqual } from "node:util";
import {
  CombinedAutocompleteProvider,
  Text,
  matchesKey,
  type TUI,
} from "@earendil-works/pi-tui";
import { sessionLog, type Connection } from "../client.js";
import { isResearchStopped } from "../domain/research.js";
import { modelContextEntries } from "../pi/context-entries.js";
import { recentSessionPage } from "../pi/session-pages.js";
import type {
  SessionContext,
  SessionDisplay,
  Snapshot,
} from "../protocol/index.js";
import { sessionRevision, TERMINAL_WORKERS } from "../protocol/index.js";
import { workerLabel, workerStatus } from "./agents.js";
import type { Hint } from "./chrome.js";
import { ConversationView, type NativeEntry } from "./conversation.js";
import {
  RemoteConversationFeed,
  type LiveConversationPage,
} from "./remote-session.js";
import { sessionStatusLines } from "./session-status.js";
import { PanelViewport } from "./viewport.js";
import type { PanelPreferences } from "./preferences.js";

export type AgentRole = "researcher" | "worker" | "reviewer";
type Commands = ConstructorParameters<typeof CombinedAutocompleteProvider>[0];
const historyPageSize = 100;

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
  private reviewId: string | null = null;
  private contextView = true;
  private expanded = false;
  private hideThinking = false;
  private logKey = "";
  private nextBefore: number | null = null;
  private logSequence = 0;
  private filePath: string | null = null;
  private systemPrompt: string | null = null;
  private recordedEntries: NativeEntry[] = [];
  private recordedDisplay:
    (SessionContext & Partial<Pick<SessionDisplay, "response_speed">>) | null =
    null;
  private recordedModel: string | null = null;
  private conversationKey: string | null = null;
  private live = false;
  private remote: RemoteConversationFeed | undefined;
  private liveHistory: NativeEntry[] | undefined;
  private contextCheckpoint: NativeEntry[] | undefined;
  private liveEntryLimit = historyPageSize;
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

  get sessionPath(): string | null {
    return this.filePath;
  }

  get reviewWorkerId(): string | null {
    return this.role === "worker" && this.workerReviews.length
      ? this.workerId
      : null;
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
    if (this.role === "reviewer" && this.reviewId)
      return "review:" + this.reviewId;
    return null;
  }

  private get workerReviews() {
    return (
      this.data?.reviews.filter((r) => r.worker_id === this.workerId) ?? []
    );
  }

  private get selectedReview() {
    if (this.role !== "reviewer" || !this.reviewId) return undefined;
    return this.data?.reviews.find((r) => r.review_id === this.reviewId);
  }

  open(role: AgentRole, workerId?: string) {
    this.workerId = workerId ?? null;
    this.role = role;
    this.reviewId =
      role === "reviewer"
        ? (this.workerReviews.at(-1)?.review_id ?? null)
        : null;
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
    this.liveHistory = undefined;
    this.liveCompacting = false;
  }

  private connect(target: string | null, resetView = false) {
    if (this.disposed) return;
    const review = this.selectedReview;
    const sessionChanged = target !== this.conversationKey;
    if (sessionChanged || resetView) {
      this.invalidateLoads();
      this.remote?.dispose();
      this.remote = undefined;
      this.live = false;
      this.liveHistory = undefined;
      this.liveCompacting = false;
      this.liveError = "";
      this.conversationKey = target;
      this.contextCheckpoint = undefined;
      this.logKey = "";
      this.recordedEntries = [];
      this.recordedModel = null;
      this.recordedDisplay = null;
      this.nextBefore = null;
      this.liveEntryLimit = historyPageSize;
      this.transcript.clearPrepend();
      if (sessionChanged) this.filePath = null;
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
      !this.contextView,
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
        this.liveHistory = undefined;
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
      const path = current.path ?? null;
      if (this.contextView) {
        this.recordedEntries = modelContextEntries(
          current.entries,
          current.leaf_id,
        ) as unknown as NativeEntry[];
        this.nextBefore = null;
      } else {
        const entries = current.entries as unknown as NativeEntry[];
        this.liveHistory = entries;
        const anchor = this.recordedEntries[0]?.id;
        const anchorIndex =
          !this.transcript.scroll.isFollowingEnd && anchor
            ? entries.findIndex((entry) => entry.id === anchor)
            : -1;
        const page = recentSessionPage(
          entries,
          Math.max(
            this.liveEntryLimit,
            entries.length - (anchorIndex < 0 ? entries.length : anchorIndex),
          ),
        );
        if (
          this.transcript.prependPending &&
          (anchor !== page.entries[0]?.id || this.filePath !== path)
        )
          this.transcript.clearPrepend();
        this.nextBefore = page.earlier || null;
        this.recordedEntries = page.entries;
      }
      const checkpoint = this.contextCheckpoint;
      let conversation = this.conversation;
      if (
        this.contextView &&
        conversation &&
        this.filePath === path &&
        checkpoint &&
        checkpoint.length <= this.recordedEntries.length &&
        checkpoint.every((entry, index) =>
          isDeepStrictEqual(entry, this.recordedEntries[index]),
        )
      ) {
        conversation.replaceAfterCheckpoint(
          this.recordedEntries.slice(checkpoint.length),
        );
      } else {
        conversation = this.replaceConversation(current.cwd);
      }
      this.filePath = path;
      this.systemPrompt = current.system_prompt;
      this.recordedDisplay = current.display;
      this.recordedModel = current.display?.model ?? null;
      this.liveCompacting = current.compacting ?? this.liveCompacting;
      conversation.restoreStreaming(
        current.streaming_message,
        new Set(current.pending_tool_calls),
      );
      if (
        this.contextView &&
        !current.streaming_message &&
        !current.pending_tool_calls.length &&
        conversation.markCheckpoint()
      )
        this.contextCheckpoint = this.recordedEntries;
      if (this.target === "researcher")
        this.deps.onCommands(current.commands, current.cwd);
    }
    for (const { event } of page.events) {
      if (
        (event.type === "compaction_end" && event.result) ||
        (this.contextView && event.type === "agent_settled")
      ) {
        // Fetch the updated session before displaying any later messages.
        this.remote?.resync();
        break;
      }
      this.conversation?.event(event);
    }
    this.deps.repaint();
  }

  private replaceConversation(cwd: string) {
    this.contextCheckpoint = undefined;
    this.conversation?.dispose();
    this.conversation = new ConversationView(
      this.deps.tui,
      cwd,
      {},
      this.contextView,
      this.deps.preferences,
    );
    this.conversation.reset(this.recordedEntries);
    this.conversation.setExpanded(this.expanded);
    this.conversation.setHideThinking(this.hideThinking);
    return this.conversation;
  }

  /** Apply a new snapshot; loads the persisted log unless the live feed owns the view. */
  async sync(data: Snapshot) {
    if (this.disposed) return;
    this.data = data;
    if (this.role === "reviewer" && !this.reviewId)
      this.reviewId = this.workerReviews.at(-1)?.review_id ?? null;
    const target = this.target;
    this.connect(target);
    if (!target || this.live) return;
    const view = this.contextView;
    const ref =
      this.role === "researcher"
        ? data.research.researcher_session
        : this.role === "worker"
          ? data.workers.find((worker) => worker.worker_id === target)?.session
          : this.selectedReview?.session;
    const key = JSON.stringify([target, sessionRevision(ref), view]);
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
        undefined,
        { terminal: true },
      );
      if (!this.ownsView(generation)) return;
      this.recordedEntries = response.entries as NativeEntry[];
      this.recordedModel = response.model;
      this.recordedDisplay = response.display;
      this.nextBefore = view ? null : response.next_before;
      this.logSequence = data.as_of_seq;
      this.filePath = response.path ?? null;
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
    const before = this.nextBefore;
    if (
      !target ||
      before == null ||
      this.loadingEarlier ||
      this.transcript.prependPending
    )
      return;
    const scroll = this.transcript.scroll;
    if (this.live) {
      if (!this.liveHistory || !this.conversation) return;
      const page = recentSessionPage(this.liveHistory, historyPageSize, before);
      this.liveEntryLimit += page.entries.length;
      this.recordedEntries = [...page.entries, ...this.recordedEntries];
      this.nextBefore = page.earlier || null;
      scroll.scrollTo(scroll.scrollTop, { disableFollow: true });
      this.transcript.preserveAfterPrepend(
        this.conversation.prependCompleted(page.entries),
      );
      return;
    }
    if (!this.logKey || this.deps.refreshing()) return;
    this.loadingEarlier = true;
    scroll.scrollTo(scroll.scrollTop, { disableFollow: true });
    const generation = this.viewGeneration;
    try {
      const page = await sessionLog(
        this.deps.connection,
        target,
        this.logSequence,
        "history",
        before,
      );
      if (!this.ownsView(generation)) return;
      this.recordedEntries = [
        ...(page.entries as NativeEntry[]),
        ...this.recordedEntries,
      ];
      this.nextBefore = page.next_before;
      const added = this.conversation?.prependCompleted(
        page.entries as NativeEntry[],
      );
      if (added) this.transcript.preserveAfterPrepend(added);
    } catch (error) {
      if (this.ownsView(generation)) this.deps.onError(String(error));
    } finally {
      if (this.ownsView(generation)) {
        this.loadingEarlier = false;
        this.deps.repaint();
      }
    }
  }

  private reconnect(resetView = false) {
    this.transcript.scroll.scrollToEnd();
    this.connect(this.target, resetView);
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
    const remaining = this.transcript.scroll.scrollBy(delta);
    if (remaining < 0) void this.loadEarlier();
    this.deps.repaint();
  }

  /** Browsing keys for an opened session; returns false for keys it does not own. */
  handleKey(input: string): boolean {
    const scroll = this.transcript.scroll;
    if (input === "c") {
      this.contextView = !this.contextView;
      this.reconnect(true);
    } else if (
      this.role === "reviewer" &&
      (matchesKey(input, "[") || matchesKey(input, "]"))
    ) {
      const reviews = this.workerReviews;
      const index = reviews.findIndex(
        (review) => review.review_id === this.reviewId,
      );
      const next = reviews[index + (matchesKey(input, "[") ? -1 : 1)];
      if (index >= 0 && next) {
        this.reviewId = next.review_id;
        this.reconnect();
      }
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

  /** Identifies the session in the header. Input mode belongs in the footer. */
  label(): string {
    if (this.role === "researcher") return "Researcher";
    if (this.role === "worker" && this.workerId)
      return workerLabel(this.workerId);
    if (this.role === "reviewer" && this.workerId) {
      const worker = `${workerLabel(this.workerId)} › `;
      const index = this.workerReviews.findIndex(
        (review) => review.review_id === this.reviewId,
      );
      return worker + (index >= 0 ? `Review ${index + 1}` : "Reviews");
    }
    return "";
  }

  hints(keys: { tools: string; thinking: string }): Hint[] {
    const hasReviewNavigation =
      this.role === "reviewer" && this.workerReviews.length > 1;
    return [
      [hasReviewNavigation ? "↑↓" : "↑↓/PgUp/PgDn", "scroll"],
      ["c", this.contextView ? "full history" : "context"],
      ...(this.reviewWorkerId ? ([["r", "reviews"]] as const) : []),
      ...(hasReviewNavigation
        ? ([
            ["[", "earlier review"],
            ["]", "later review"],
          ] as const)
        : []),
      ["Ctrl+End", "latest"],
      [keys.tools, this.expanded ? "collapse" : "expand"],
      [keys.thinking, "thinking"],
    ];
  }

  statusLines(width: number, mode: "input" | "browse" | "read only") {
    const data = this.data;
    const review = this.selectedReview;
    let role: string;
    let status: string;
    if (this.role === "researcher") {
      role = "Researcher";
      status =
        data && isResearchStopped(data.research)
          ? "stopped"
          : (data?.research.researcher_status ?? "starting");
    } else if (this.role === "worker") {
      role = "Worker " + this.workerId;
      const worker = data?.workers.find((w) => w.worker_id === this.workerId);
      status = data && worker ? workerStatus(data, worker) : "unknown";
    } else {
      role = review ? "Reviewer " + review.reviewer_id : "Reviewer";
      status = review?.status ?? "unknown";
    }
    return sessionStatusLines({
      theme: this.deps.theme,
      width,
      role,
      status,
      reviewDecision: review?.decision,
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
    if (this.role === "reviewer" && !this.reviewId)
      return [theme.fg("muted", "No reviews recorded yet.")];
    const logs = this.conversation?.components;
    return [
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
      ...(logs?.length
        ? logs.flatMap((component) => component.render(width))
        : [theme.fg("muted", "No conversation recorded at this point.")]),
    ];
  }

  render(width: number, height: number): string[] {
    return this.transcript.render(width, height);
  }

  invalidate() {
    this.conversation?.invalidate();
  }

  dispose() {
    this.invalidateLoads();
    this.disposed = true;
    this.remote?.dispose();
    this.remote = undefined;
    this.conversation?.dispose();
    this.conversation = undefined;
    this.transcript.clearPrepend();
    this.contextCheckpoint = undefined;
    this.recordedEntries = [];
    this.liveHistory = undefined;
    this.live = false;
  }
}
