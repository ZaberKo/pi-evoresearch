import { useEffect, useState } from "react";
import type { SessionLogPage } from "../../src/protocol";
import { api } from "./api";
import { sessionText } from "./model";

export function SessionLog({ target, seq }: { target: string; seq: number }) {
  const [view, setView] = useState<"history" | "context">("history");
  const [page, setPage] = useState<
    (SessionLogPage & { frame: number; view: string; target: string }) | null
  >(null);
  const [before, setBefore] = useState<number | undefined>();
  const [pinned, setPinned] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [reload, setReload] = useState(0);
  // Browsing older pages freezes the sequence; live refresh must not erase them.
  const frame = pinned === null ? seq : Math.min(pinned, seq);
  const cursor = pinned !== null && seq < pinned ? undefined : before;
  const visiblePage =
    page?.frame === frame && page.view === view && page.target === target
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
  return (
    <div className="session-log">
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
      {visiblePage &&
        sessionText(visiblePage.entries).map((entry) => (
          <article className={"session-entry " + entry.role} key={entry.id}>
            <p className="eyebrow">{entry.role}</p>
            {entry.role === "toolResult" ? (
              <details>
                <summary>Tool output</summary>
                <pre>{entry.text}</pre>
              </details>
            ) : (
              <pre>{entry.text}</pre>
            )}
          </article>
        ))}
      {!loading && !error && !visiblePage?.entries.length && (
        <div className="empty compact">
          No conversation recorded at this point.
        </div>
      )}
    </div>
  );
}

export function SessionDisclosure({
  target,
  seq,
  label,
  initiallyOpen = false,
}: {
  target: string;
  seq: number;
  label: string;
  initiallyOpen?: boolean;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <details
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>{label}</summary>
      {open && <SessionLog key={target} target={target} seq={seq} />}
    </details>
  );
}
