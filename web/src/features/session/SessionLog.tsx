import {
  ArrowDown,
  ArrowUp,
  Clock3,
  FileCode2,
  Info,
  ScrollText,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { InboxMessage, SessionRef, SessionDisplay } from "@evo/protocol";
import { api } from "@/lib/api";
import type { RecordedFrame } from "@/lib/recorded-frame";
import { MarkdownDocument } from "@/components/MarkdownDocument";
import {
  Button,
  DisclosureSummary,
  EmptyState,
  SegmentedControl,
} from "@/components/ui";
import { Conversation } from "./Conversation";
import { SessionStatus } from "./SessionStatus";
import { type SessionView, useSessionPages } from "./useSessionPages";
import "./session.css";

export function SessionLog({
  target,
  session,
  frame,
  live = false,
  historical = false,
  navigating = false,
  view,
  onViewChange,
  pendingMessages = [],
  promptHost,
}: {
  target: string;
  session: SessionRef | null | undefined;
  frame: RecordedFrame;
  live?: boolean;
  historical?: boolean;
  navigating?: boolean;
  view: SessionView;
  onViewChange: (view: SessionView) => void;
  pendingMessages?: InboxMessage[];
  promptHost?: HTMLElement | null;
}) {
  const pages = useSessionPages({
    target,
    session,
    frame,
    view,
    historical,
    navigating,
    onPrepend: captureReaderPosition,
  });
  const {
    firstPage,
    entries,
    browsing,
    loading,
    error,
    before,
    loadingEarlier,
    earlierError,
  } = pages;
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

  const logRef = useRef<HTMLDivElement>(null);
  const fromBottom = useRef(0);
  const readerPosition = useRef<{ row: Element; offset: number } | null>(null);
  const touchY = useRef<number | null>(null);
  const [showJump, setShowJump] = useState(false);

  function measure() {
    const el = logRef.current;
    if (!el) return;
    fromBottom.current = Math.max(
      0,
      el.scrollHeight - el.scrollTop - el.clientHeight,
    );
    setShowJump(fromBottom.current > 240);
  }

  function scrollToBottom() {
    const el = logRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    measure();
  }

  function captureReaderPosition() {
    const el = logRef.current;
    if (!el) return;
    const top = el.getBoundingClientRect().top;
    for (const row of el.children) {
      if (!row.matches(".session-entry, .session-tool")) continue;
      const bounds = row.getBoundingClientRect();
      if (bounds.bottom > top) {
        readerPosition.current = { row, offset: bounds.top - top };
        return;
      }
    }
  }

  const historicalFrame = historical ? pages.frame : null;
  useLayoutEffect(() => {
    readerPosition.current = null;
    scrollToBottom();
  }, [historicalFrame, view]);
  useLayoutEffect(() => {
    const el = logRef.current;
    if (!el) return;
    const anchor = readerPosition.current;
    readerPosition.current = null;
    if (anchor && el.contains(anchor.row)) {
      const offset =
        anchor.row.getBoundingClientRect().top - el.getBoundingClientRect().top;
      el.scrollTop += offset - anchor.offset;
    } else if (fromBottom.current < 32 && !browsing)
      el.scrollTop = el.scrollHeight;
    measure();
  }, [entries, pendingMessages.length]);
  useEffect(() => {
    const el = logRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      if (fromBottom.current < 32) scrollToBottom();
      else measure();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  function reset(next: SessionView) {
    pages.resetEarlier();
    onViewChange(next);
    scrollToBottom();
  }
  const delivered = useMemo(
    () =>
      new Set(
        (entries ?? []).flatMap((entry) => {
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
      ),
    [entries],
  );
  const systemPrompt = firstPage?.path ? (
    <details className="session-info disclosure">
      <DisclosureSummary>
        <ScrollText aria-hidden />
        System prompt
      </DisclosureSummary>
      <p className="muted">
        Base instructions saved for this Agent. Per-request plugin changes are
        not included.
      </p>
      <pre>{firstPage.system_prompt ?? "No system prompt recorded."}</pre>
    </details>
  ) : null;
  return (
    <div className="session-view" aria-busy={loading || loadingEarlier}>
      {(firstPage || current) && (
        <div className="session-metadata" aria-label="Session information">
          {firstPage?.path && (
            <details className="session-file-path disclosure">
              <DisclosureSummary>
                <FileCode2 aria-hidden />
                <span>Session file</span>
                <code title={firstPage.path}>
                  {firstPage.path.split(/[\\/]/).at(-1)}
                </code>
              </DisclosureSummary>
              <code className="session-file-full-path">{firstPage.path}</code>
            </details>
          )}
          <SessionStatus
            display={current?.display ?? firstPage?.display ?? null}
            model={firstPage?.model ?? null}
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
        <div
          className="session-log"
          ref={logRef}
          role="region"
          aria-label="Conversation messages"
          tabIndex={0}
          onScroll={measure}
          onWheel={(event) => {
            if (
              !event.ctrlKey &&
              event.deltaY < 0 &&
              event.currentTarget.scrollTop <= 1
            )
              void pages.loadEarlier();
          }}
          onKeyDown={(event) => {
            if (
              event.target === event.currentTarget &&
              ["ArrowUp", "PageUp", "Home"].includes(event.key) &&
              event.currentTarget.scrollTop <= 1
            )
              void pages.loadEarlier();
          }}
          onTouchStart={(event) => {
            touchY.current = event.touches[0]?.clientY ?? null;
          }}
          onTouchMove={(event) => {
            const y = event.touches[0]?.clientY;
            if (
              y !== undefined &&
              touchY.current !== null &&
              y > touchY.current &&
              event.currentTarget.scrollTop <= 1
            )
              void pages.loadEarlier();
            touchY.current = y ?? null;
          }}
        >
          {before != null && (
            <div className="session-earlier">
              {earlierError ? (
                <Button
                  size="sm"
                  variant="ghost"
                  icon={ArrowUp}
                  onClick={() => void pages.loadEarlier()}
                >
                  Retry earlier messages
                </Button>
              ) : (
                <span role="status">
                  {loadingEarlier
                    ? "Loading earlier messages…"
                    : "Scroll up for earlier messages"}
                </span>
              )}
              {earlierError && <p className="muted">{earlierError}</p>}
            </div>
          )}
          {error && (
            <div className="session-earlier">
              <p className="muted">{error}</p>
              <Button size="sm" variant="ghost" onClick={pages.retry}>
                Retry loading session
              </Button>
            </div>
          )}
          {loading && !entries && (
            <p className="muted session-loading">Loading session…</p>
          )}
          {entries && <Conversation entries={entries} />}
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
            !entries?.length &&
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
