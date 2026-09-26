import { useEffect, useState } from "react";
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
}: {
  target: string;
  seq: number;
  status?: string;
  live?: boolean;
  initialView?: "history" | "context";
  pendingMessages?: InboxMessage[];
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
  return (
    <div className="session-log" aria-busy={loading}>
      {(visiblePage || current) && (
        <SessionStatus
          display={current?.display ?? visiblePage?.display ?? null}
          model={visiblePage?.model ?? null}
          status={current?.compacting ? "compacting" : status}
        />
      )}
      <div className="chart-toolbar">
        <button
          aria-pressed={view === "history"}
          onClick={() => reset("history")}
        >
          Session history
        </button>
        <button
          aria-pressed={view === "context"}
          onClick={() => reset("context")}
        >
          Retained context
        </button>
        {pinned !== null && (
          <button onClick={() => reset(view)}>Latest session page</button>
        )}
      </div>
      <p className="muted">
        {view === "history"
          ? "Native session history, including messages before compaction."
          : "Messages retained by Pi after compaction. Per-request plugin transformations are not a recorded API request."}
      </p>
      {visiblePage?.path && (
        <details>
          <summary>Session file and base system prompt</summary>
          <pre>{visiblePage.path}</pre>
          <pre>
            {visiblePage.system_prompt ??
              "No base system prompt recorded in this session."}
          </pre>
        </details>
      )}
      {visiblePage?.next_before != null && (
        <button
          disabled={loading}
          onClick={() => {
            setPinned(frame);
            setBefore(visiblePage.next_before!);
          }}
        >
          Load earlier entries ({visiblePage.next_before} remaining)
        </button>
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
  );
}
