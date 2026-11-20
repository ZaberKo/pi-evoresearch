import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { SessionLogPage, SessionRef } from "@evo/protocol";
import { sessionRevision } from "@evo/protocol";
import { api } from "@/lib/api";
import { recordedParams, type RecordedFrame } from "@/lib/recorded-frame";
import { useFrameResource } from "@/lib/useFrameResource";

export type SessionView = "history" | "context";

interface EarlierPages {
  identity: string;
  frame: number;
  historical: boolean;
  first: SessionLogPage;
  entries: unknown[];
  before: number | null;
  loading: boolean;
  error: string;
}

function readPage(
  target: string,
  view: SessionView,
  frame: RecordedFrame,
  signal: AbortSignal,
  before?: number,
) {
  const query = new URLSearchParams({ target, view, ...recordedParams(frame) });
  if (before !== undefined) query.set("before", String(before));
  return api<SessionLogPage>("/api/session-log?" + query, { signal });
}

export function useSessionPages({
  target,
  session,
  frame: { seq, timeline },
  view,
  historical,
  navigating,
  onPrepend,
}: {
  target: string;
  session: SessionRef | null | undefined;
  frame: RecordedFrame;
  view: SessionView;
  historical: boolean;
  navigating: boolean;
  onPrepend: () => void;
}) {
  const identity = JSON.stringify([target, view, timeline]);
  const revision = sessionRevision(session);
  const [observed, setObserved] = useState({ revision, seq, timeline });
  // Several events can refer to the same saved conversation.
  const selected =
    observed.revision === revision && observed.timeline === timeline
      ? observed
      : { revision, seq, timeline };
  if (selected !== observed) setObserved(selected);

  const [older, setOlder] = useState<EarlierPages | null>(null);
  const invalid =
    older &&
    (older.identity !== identity ||
      older.historical !== historical ||
      (historical && older.frame !== selected.seq));
  if (invalid) setOlder(null);
  const earlier = invalid ? null : older;
  const frame = earlier?.frame ?? selected.seq;
  const resource = useFrameResource({
    identity,
    frame,
    enabled: !earlier,
    read: (requested, signal) =>
      readPage(target, view, { seq: requested!, timeline }, signal),
  });
  const loaded = resource.loaded;
  // While moving forward, the latest confirmed page can stay visible.
  const first =
    loaded?.identity === identity &&
    loaded.frame !== undefined &&
    loaded.frame <= frame
      ? loaded
      : null;
  const firstPage = earlier?.first ?? first?.value;
  const olderEntries = earlier?.entries;
  const entries = useMemo(
    () =>
      olderEntries?.length
        ? [...olderEntries, ...(firstPage?.entries ?? [])]
        : firstPage?.entries,
    [olderEntries, firstPage?.entries],
  );
  const before = earlier ? earlier.before : firstPage?.next_before;
  const failure = resource.failure;
  const error =
    !earlier &&
    failure?.identity === identity &&
    failure.frame !== undefined &&
    failure.frame <= frame
      ? failure.message
      : "";
  const request = useRef<AbortController | null>(null);

  function cancelEarlier() {
    request.current?.abort();
    request.current = null;
  }

  const historyFrame = historical ? selected.seq : null;
  useLayoutEffect(() => {
    setOlder((current) =>
      current?.loading && !request.current
        ? { ...current, loading: false }
        : current,
    );
    return cancelEarlier;
  }, [identity, historyFrame, navigating]);

  useLayoutEffect(() => {
    if (!earlier?.loading) request.current = null;
  }, [earlier]);

  async function loadEarlier() {
    const pageFrame = earlier?.frame ?? first?.frame;
    if (
      navigating ||
      pageFrame === undefined ||
      !firstPage ||
      (historical && pageFrame !== frame) ||
      before == null ||
      request.current
    )
      return;
    const current = earlier ?? {
      identity,
      frame: pageFrame,
      historical,
      first: firstPage,
      entries: [],
      before,
      loading: false,
      error: "",
    };
    const controller = new AbortController();
    request.current = controller;
    setOlder({ ...current, loading: true, error: "" });
    try {
      const page = await readPage(
        target,
        view,
        { seq: pageFrame, timeline },
        controller.signal,
        before,
      );
      if (controller.signal.aborted) return;
      onPrepend();
      setOlder({
        ...current,
        entries: [...page.entries, ...current.entries],
        before: page.next_before,
        loading: false,
        error: "",
      });
    } catch (failure) {
      if (!controller.signal.aborted)
        setOlder({
          ...current,
          loading: false,
          error: String(failure instanceof Error ? failure.message : failure),
        });
    }
  }

  return {
    frame,
    entries,
    firstPage,
    loading: resource.loading,
    error,
    before,
    browsing: earlier !== null,
    loadingEarlier: earlier?.loading ?? false,
    earlierError: earlier?.error ?? "",
    loadEarlier,
    retry: resource.reload,
    resetEarlier() {
      cancelEarlier();
      setOlder(null);
    },
  };
}
