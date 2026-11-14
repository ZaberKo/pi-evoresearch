import {
  ArrowDown,
  ArrowUp,
  Clock3,
  FileCode2,
  Info,
  ScrollText,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type {
  InboxMessage,
  SessionLogPage,
  SessionDisplay,
} from "@evo/protocol";
import { api } from "@/lib/api";
import { useFrameResource } from "@/lib/useFrameResource";
import { MarkdownDocument } from "@/components/MarkdownDocument";
import { Button, EmptyState, SegmentedControl } from "@/components/ui";
import { Conversation } from "./Conversation";
import { SessionStatus } from "./SessionStatus";
import "./session.css";

export function SessionLog({
  target,
  seq,
  live = false,
  historical = false,
  initialView = "history",
  pendingMessages = [],
  promptHost,
}: {
  target: string;
  seq: number;
  live?: boolean;
  historical?: boolean;
  initialView?: "history" | "context";
  pendingMessages?: InboxMessage[];
  promptHost?: HTMLElement | null;
}) {
  const [view, setView] = useState<"history" | "context">(initialView);
  const [page, setPage] = useState<
    (SessionLogPage & { frame: number; view: string; target: string }) | null
  >(null);
  const [pagination, setPagination] = useState<{
    frame: number;
    cursor: number;
    historical: boolean;
  } | null>(null);
  // Older pages stay pinned during live updates. Moving the global history
  // cursor or changing mode releases pagination without changing the view.
  const movedFromPage =
    pagination !== null &&
    (historical !== pagination.historical ||
      seq < pagination.frame ||
      (historical && seq !== pagination.frame));
  const browsing = pagination !== null && !movedFromPage;
  const frame = browsing ? pagination.frame : seq;
  const cursor = browsing ? pagination.cursor : undefined;
  const [liveStatus, setLiveStatus] = useState<{
    target: string;
    display: SessionDisplay;
    compacting: boolean;
  } | null>(null);
  useEffect(() => {
    setLiveStatus(null);
    if (!live || browsing) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const value = await api<{
          display: SessionDisplay;
          compacting: boolean;
        } | null>("/api/session-status?target=" + encodeURIComponent(target), {
          signal: controller.signal,
        });
        if (!controller.signal.aborted)
          setLiveStatus(value ? { ...value, target } : null);
      } catch {
        if (!controller.signal.aborted) setLiveStatus(null);
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(poll, 1000);
      }
    };
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [target, live, browsing]);
  const current =
    live && !browsing && liveStatus?.target === target ? liveStatus : null;

  const identity = JSON.stringify([target, view, cursor]);
  const resource = useFrameResource({
    identity,
    frame,
    read: (requestedFrame, signal) =>
      api<SessionLogPage>(
        "/api/session-log?target=" +
          encodeURIComponent(target) +
          "&as_of=" +
          requestedFrame +
          "&view=" +
          view +
          (cursor === undefined ? "" : "&before=" + cursor),
        { signal },
      ),
  });
  const { loading } = resource;
  const loadingEarlier = loading && (browsing || historical);
  const error =
    resource.failure?.identity === identity &&
    resource.failure.frame !== undefined &&
    resource.failure.frame <= frame
      ? resource.failure.message
      : "";
  // Keep an earlier verified page while loading forward. A rewind must hide
  // the newer page immediately, including its saved prompt and session details.
  const visiblePage =
    page && page.frame <= frame && page.view === view && page.target === target
      ? page
      : null;
  useEffect(() => {
    if (movedFromPage) setPagination(null);
  }, [movedFromPage]);
  useEffect(() => {
    const loaded = resource.loaded;
    if (
      !loaded ||
      loaded.identity !== identity ||
      loaded.frame === undefined ||
      loaded.frame > frame
    )
      return;
    const loadedFrame = loaded.frame;
    setPage((old) => ({
      ...loaded.value,
      frame: loadedFrame,
      view,
      target,
      entries:
        cursor === undefined
          ? loaded.value.entries
          : [
              ...loaded.value.entries,
              ...(old?.frame === loadedFrame &&
              old.view === view &&
              old.target === target
                ? old.entries
                : []),
            ],
    }));
  }, [resource.loaded, identity]);
  const logRef = useRef<HTMLDivElement>(null);
  // Distance from the bottom of the log; 0 means the view follows new entries.
  const fromBottom = useRef(0);
  const [showJump, setShowJump] = useState(false);
  const measure = () => {
    const el = logRef.current;
    if (!el) return;
    fromBottom.current = Math.max(
      0,
      el.scrollHeight - el.scrollTop - el.clientHeight,
    );
    setShowJump(fromBottom.current > 240);
  };
  const scrollToBottom = () => {
    const el = logRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    measure();
  };
  const pendingCount = pendingMessages.length;
  useLayoutEffect(() => {
    const el = logRef.current;
    if (!el) return;
    if (fromBottom.current < 32 && !browsing) el.scrollTop = el.scrollHeight;
    // Earlier pages are prepended, so keep the reader's position relative to the end.
    else if (browsing)
      el.scrollTop = el.scrollHeight - el.clientHeight - fromBottom.current;
    measure();
  }, [visiblePage?.entries, pendingCount, browsing, loading]);
  useEffect(() => {
    const el = logRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      if (fromBottom.current < 32) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const reset = (next: "history" | "context") => {
    fromBottom.current = 0;
    setView(next);
    setPagination(null);
    setPage(null);
    resource.reload();
  };
  const delivered = new Set(
    (visiblePage?.entries ?? []).flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const data = entry as {
        details?: { message_ids?: unknown };
        message?: { details?: { message_ids?: unknown } };
      };
      const ids = (data.message ?? data).details?.message_ids;
      return Array.isArray(ids)
        ? ids.filter((id): id is string => typeof id === "string")
        : [];
    }),
  );
  const systemPrompt = visiblePage?.path ? (
    <details className="session-info disclosure">
      <summary>
        <ScrollText aria-hidden />
        System prompt
      </summary>
      <p className="muted">
        Base instructions saved for this Agent. Per-request plugin changes are
        not included.
      </p>
      <pre>{visiblePage.system_prompt ?? "No system prompt recorded."}</pre>
    </details>
  ) : null;
  return (
    <div className="session-view" aria-busy={loading}>
      {(visiblePage || current) && (
        <div className="session-metadata" aria-label="Session information">
          {visiblePage?.path && (
            <details className="session-file-path disclosure">
              <summary>
                <FileCode2 aria-hidden />
                <span>Session file</span>
                <code title={visiblePage.path}>
                  {visiblePage.path.split(/[\\/]/).at(-1)}
                </code>
              </summary>
              <code className="session-file-full-path">{visiblePage.path}</code>
            </details>
          )}
          <SessionStatus
            display={current?.display ?? visiblePage?.display ?? null}
            model={visiblePage?.model ?? null}
            compacting={current?.compacting}
            responseSpeed={current?.display.response_speed}
          />
        </div>
      )}
      <div className="session-navigation">
        <SegmentedControl
          label="Conversation view"
          value={view}
          onChange={reset}
          options={[
            { value: "history", label: "Full History" },
            { value: "context", label: "Context" },
          ]}
        />
        <p className="muted session-view-description">
          {view === "history"
            ? "This Agent's full conversation, including earlier compactions."
            : "Latest compaction summary and retained conversation."}
          {view === "context" && (
            <span
              className="session-context-note"
              title="Pi and plugins may transform these messages before sending them. This view is not an exact API request."
              aria-label="Pi and plugins may transform these messages before sending them; this is not an exact API request."
            >
              <Info aria-hidden />
            </span>
          )}
        </p>
      </div>
      {browsing && (
        <div className="session-history-notice">
          <Clock3 aria-hidden />
          <span>
            {live
              ? "Browsing earlier history · live updates paused"
              : "Browsing earlier history"}
          </span>
          <Button
            variant="link"
            size="sm"
            trailingIcon={ArrowDown}
            onClick={() => reset(view)}
          >
            {live ? "Resume live updates" : "Back to latest"}
          </Button>
        </div>
      )}
      {promptHost ? createPortal(systemPrompt, promptHost) : systemPrompt}
      <div className="session-log-frame">
        <div className="session-log" ref={logRef} onScroll={measure}>
          {visiblePage?.next_before != null && (
            <div className="session-earlier">
              <Button
                size="sm"
                variant="ghost"
                icon={ArrowUp}
                disabled={loadingEarlier}
                onClick={() => {
                  if (browsing && cursor === visiblePage.next_before) {
                    resource.reload();
                    return;
                  }
                  setPagination({
                    frame: visiblePage.frame,
                    cursor: visiblePage.next_before!,
                    historical,
                  });
                }}
              >
                {loadingEarlier ? "Loading…" : "Show earlier"}
                <span className="session-earlier-count">
                  {visiblePage.next_before} more records
                </span>
              </Button>
            </div>
          )}
          {error && <p className="muted">{error}</p>}
          {loading && <p className="muted session-loading">Loading session…</p>}
          {visiblePage && <Conversation entries={visiblePage.entries} />}
          {pendingMessages
            .filter((message) => !delivered.has(message.message_id))
            .map((message) => (
              <article
                className="session-entry pending-message"
                key={message.message_id}
              >
                <p className="eyebrow">
                  <Clock3 aria-hidden />
                  Pending delivery · {message.kind.replaceAll("_", " ")}
                </p>
                <p className="muted">Not yet part of the Researcher context.</p>
                {message.kind === "user" ? (
                  <div className="session-user-text">{message.text}</div>
                ) : (
                  <MarkdownDocument content={message.text} />
                )}
              </article>
            ))}
          {!loading &&
            !error &&
            !visiblePage?.entries.length &&
            !pendingMessages.length && (
              <EmptyState
                compact
                icon={ScrollText}
                title="No conversation recorded at this point."
              />
            )}
        </div>
        {showJump && !browsing && (
          <Button
            size="sm"
            className="session-jump"
            icon={ArrowDown}
            onClick={scrollToBottom}
          >
            Jump to latest
          </Button>
        )}
      </div>
    </div>
  );
}
