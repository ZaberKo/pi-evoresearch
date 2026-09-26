import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type {
  InboxMessage,
  SessionLogPage,
  SessionDisplay,
} from "../../src/protocol";
import { api } from "./api";
import { Conversation } from "./Conversation";
import { MarkdownDocument } from "./MarkdownDocument";
import { SessionStatus } from "./SessionStatus";

export function SessionLog({
  target,
  seq,
  status = "saved",
  live = false,
  initialView = "history",
  pendingMessages = [],
  promptHost,
}: {
  target: string;
  seq: number;
  status?: string;
  live?: boolean;
  initialView?: "history" | "context";
  pendingMessages?: InboxMessage[];
  promptHost?: HTMLElement | null;
}) {
  const [view, setView] = useState<"history" | "context">(initialView);
  const [page, setPage] = useState<
    (SessionLogPage & { frame: number; view: string; target: string }) | null
  >(null);
  const [before, setBefore] = useState<number | undefined>();
  const [pinned, setPinned] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [liveStatus, setLiveStatus] = useState<{
    target: string;
    display: SessionDisplay;
    compacting: boolean;
  } | null>(null);
  useEffect(() => {
    setLiveStatus(null);
    if (!live || pinned !== null) return;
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
  }, [target, live, pinned]);
  const current =
    live && pinned === null && liveStatus?.target === target
      ? liveStatus
      : null;

  const [loading, setLoading] = useState(false);
  const [reload, setReload] = useState(0);
  // Browsing older pages freezes the sequence; live refresh must not erase them.
  const frame = pinned === null ? seq : Math.min(pinned, seq);
  const cursor = pinned !== null && seq < pinned ? undefined : before;
  const visiblePage =
    page && page.frame <= frame && page.view === view && page.target === target
      ? page
      : null;
  useEffect(() => {
    if (pinned !== null && seq < pinned) {
      setPinned(null);
      setBefore(undefined);
    }
  }, [seq, pinned]);
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    setLoading(true);
    void api<SessionLogPage>(
      "/api/session-log?target=" +
        encodeURIComponent(target) +
        "&as_of=" +
        frame +
        "&view=" +
        view +
        (cursor === undefined ? "" : "&before=" + cursor),
      { signal: controller.signal },
    )
      .then((value) => {
        if (controller.signal.aborted) return;
        setPage((old) => ({
          ...value,
          frame,
          view,
          target,
          entries:
            cursor === undefined
              ? value.entries
              : [
                  ...value.entries,
                  ...(old?.frame === frame &&
                  old.view === view &&
                  old.target === target
                    ? old.entries
                    : []),
                ],
        }));
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [target, frame, view, cursor, reload]);
  const reset = (next: "history" | "context") => {
    setView(next);
    setBefore(undefined);
    setPinned(null);
    setPage(null);
    setReload((n) => n + 1);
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
    <details className="session-info">
      <summary>System prompt</summary>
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
            <details className="session-file-path">
              <summary>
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
            status={current?.compacting ? "compacting" : status}
          />
        </div>
      )}
      <div className="session-navigation">
        <div
          className="session-view-switch"
          role="group"
          aria-label="Conversation view"
        >
          <button
            aria-pressed={view === "history"}
            onClick={() => reset("history")}
          >
            Full History
          </button>
          <button
            aria-pressed={view === "context"}
            onClick={() => reset("context")}
          >
            Context
          </button>
        </div>
        <p className="muted session-view-description">
          {view === "history"
            ? "Saved history, including messages before compaction."
            : "Summaries and messages retained after compaction."}
          {view === "context" && (
            <span
              className="session-context-note"
              title="Pi and plugins may transform these messages before sending them. This view is not an exact API request."
              aria-label="Pi and plugins may transform these messages before sending them; this is not an exact API request."
            >
              ⓘ
            </span>
          )}
        </p>
      </div>
      {pinned !== null && (
        <div className="session-history-notice">
          <span>
            {live
              ? "Browsing earlier history · live updates paused"
              : "Browsing earlier history"}
          </span>
          <button onClick={() => reset(view)}>
            {live ? "Resume live updates ↓" : "Back to latest ↓"}
          </button>
        </div>
      )}
      {promptHost ? createPortal(systemPrompt, promptHost) : systemPrompt}
      <div className="session-log">
        {visiblePage?.next_before != null && (
          <div className="session-earlier">
            <button
              disabled={loading}
              onClick={() => {
                setPinned(frame);
                setBefore(visiblePage.next_before!);
              }}
            >
              {loading ? "Loading…" : "↑ Show earlier"}
              <span className="session-earlier-count">
                {visiblePage.next_before} more records
              </span>
            </button>
          </div>
        )}
        {error && <p className="muted">{error}</p>}
        {loading && <p className="muted">Loading session…</p>}
        {visiblePage && <Conversation entries={visiblePage.entries} />}
        {pendingMessages
          .filter((message) => !delivered.has(message.message_id))
          .map((message) => (
            <article
              className="session-entry pending-message"
              key={message.message_id}
            >
              <p className="eyebrow">
                Pending delivery · {message.kind.replaceAll("_", " ")}
              </p>
              <p className="muted">Not yet part of the Researcher context.</p>
              <MarkdownDocument content={message.text} />
            </article>
          ))}
        {!loading &&
          !error &&
          !visiblePage?.entries.length &&
          !pendingMessages.length && (
            <div className="empty compact">
              No conversation recorded at this point.
            </div>
          )}
      </div>
    </div>
  );
}
