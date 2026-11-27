import { useCallback, useEffect, useRef, useState } from "react";
import type {
  PriorResearchTotals,
  ResearchTimelineSegment,
  Snapshot,
  SnapshotReadResponse,
} from "@evo/protocol";
import { PROTOCOL_VERSION } from "@evo/protocol";
import { isResearchStopped } from "@evo/domain/research";
import { PopulationSnapshots, timelinePosition } from "@evo/domain/population";
import {
  api,
  authenticate,
  command,
  newRequestId,
  ApiFailure,
  streamEvents,
} from "@/lib/api";
import { useHistorySnapshot } from "./useHistorySnapshot";

export type Meta = {
  read_only: boolean;
  research_id: string;
  supervisor_instance_id: string | null;
  protocol_version: number;
  timeline?: ResearchTimelineSegment[];
  prior?: PriorResearchTotals;
  dashboard: {
    bind_host: string;
    basic_auth: boolean;
    configured_port: number;
    address: string;
    tls: "configured" | "self-signed" | null;
  };
};

/**
 * Owns the Supervisor connection: authentication, snapshot refresh on SSE
 * change notifications, live runtime updates, and the recorded-history cursor.
 */
export function useResearchConnection() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [latest, setLatest] = useState(0);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [returningToLive, setReturningToLive] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  const [meta, setMeta] = useState<Meta | null>(null);
  const [snapshots] = useState(() => new PopulationSnapshots());
  const history = useHistorySnapshot(
    meta?.research_id ?? null,
    snapshots,
    meta?.timeline,
  );
  const cursor = history.cursor;
  const historyLoading = history.loading || returningToLive;
  const [liveStopped, setLiveStopped] = useState(true);
  const liveRef = useRef(true),
    liveSnapshot = useRef<Snapshot | null>(null),
    sending = useRef(false),
    metaRef = useRef<Meta | null>(null),
    seqRef = useRef(0),
    notifiedSeq = useRef(0),
    mounted = useRef(false),
    knownWorkers = useRef<number | null>(null),
    reloadRef = useRef<(fresh?: boolean) => Promise<void>>(async () => {});

  useEffect(() => {
    mounted.current = true;
    let stream: AbortController | undefined;
    let reconnect: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false,
      dirty = false;
    let refreshing: Promise<void> | undefined;
    const report = (e: unknown) => {
      if (!cancelled) {
        setError(e instanceof Error ? e.message : String(e));
        setConnected(false);
      }
    };
    const retry = () => {
      stream?.abort();
      clearTimeout(reconnect);
      if (!cancelled) {
        setConnected(false);
        reconnect = setTimeout(() => void connect(), 2000);
      }
    };
    const recover = (error: unknown) => {
      report(error);
      stream?.abort();
      // Retry transport and temporary server failures. Identity/protocol/authentication
      // errors require a fresh connection from Pi rather than an endless retry loop.
      if (
        error instanceof TypeError ||
        (error instanceof ApiFailure &&
          (error.status >= 500 || error.status === 408 || error.status === 429))
      )
        retry();
    };
    const readLatest = async (fresh: boolean): Promise<void> => {
      const before = liveSnapshot.current;
      const next = await snapshots.read(
        metaRef.current!.research_id,
        (path) => api<SnapshotReadResponse>(path),
        {
          timeline: metaRef.current!.timeline,
          previous: fresh ? undefined : (before ?? undefined),
        },
      );
      if (cancelled) return;
      next.prior ??= metaRef.current?.prior;
      const current = liveSnapshot.current;
      // Runtime samples can arrive while an HTTP snapshot of the same event
      // is in flight. Keep the telemetry already received for that event.
      if (
        current &&
        current !== before &&
        current.as_of_seq === next.as_of_seq
      ) {
        next.llm = current.llm;
        next.usage = current.usage;
        next.evaluation_queue = current.evaluation_queue;
      }
      // Notifications describe a moving target. Publish verified progress
      // without waiting for event production to stop, and never move backward.
      if (next.as_of_seq >= seqRef.current) {
        seqRef.current = next.as_of_seq;
        setLatest(timelinePosition(next));
        liveSnapshot.current = next;
        setLiveStopped(isResearchStopped(next.research));
        if (liveRef.current) setSnapshot(next);
        const added =
          knownWorkers.current === null
            ? 0
            : Math.max(0, next.workers.length - knownWorkers.current);
        if (added) setPendingCount((n) => n + added);
        knownWorkers.current = next.workers.length;
      }
    };
    const fetchLatest = (): Promise<void> => {
      dirty = true;
      if (refreshing) return refreshing;
      dirty = false;
      let succeeded = false;
      refreshing = readLatest(false)
        .then(() => {
          dirty ||= seqRef.current < notifiedSeq.current;
          succeeded = true;
        })
        .finally(() => {
          refreshing = undefined;
          // Each caller awaits one read. Further changes trigger a separate,
          // coalesced read rather than keeping commands or Return to live pending.
          if (succeeded && dirty && !cancelled)
            void fetchLatest().catch(recover);
        });
      return refreshing;
    };
    reloadRef.current = (fresh = false) =>
      fresh
        ? readLatest(true)
        : fetchLatest().catch((error) => {
            recover(error);
            throw error;
          });
    const connect = async () => {
      try {
        await authenticate();
        if (cancelled) return;
        const meta = await api<Meta>("/api/meta");
        if (cancelled) return;
        if (meta.protocol_version !== PROTOCOL_VERSION)
          throw new Error("Dashboard and Supervisor protocol versions differ.");
        const expected = new URLSearchParams(location.search).get("research");
        if (expected && expected !== meta.research_id)
          throw new Error("This address belongs to a different research.");
        if (
          metaRef.current &&
          (metaRef.current.research_id !== meta.research_id ||
            metaRef.current.supervisor_instance_id !==
              meta.supervisor_instance_id)
        )
          throw new Error(
            "Supervisor instance changed. Reopen the dashboard from Pi.",
          );
        metaRef.current = meta;
        setMeta(meta);
        await fetchLatest();
        if (cancelled) return;
        const controller = new AbortController();
        stream = controller;
        const receive = (data: string) => {
          if (cancelled || controller.signal.aborted) return;
          try {
            const value = JSON.parse(data) as {
              research_id: string;
              seq: number;
            };
            if (value.research_id !== meta.research_id)
              throw new Error("Unexpected research change");
            if (!Number.isSafeInteger(value.seq) || value.seq < 1)
              throw new Error("Invalid research change sequence");
            if (value.seq <= seqRef.current) return;
            notifiedSeq.current = Math.max(notifiedSeq.current, value.seq);
            void fetchLatest().catch(recover);
          } catch (e) {
            report(e);
            controller.abort();
          }
        };
        const receiveRuntime = (data: string) => {
          if (cancelled || controller.signal.aborted) return;
          try {
            const value = JSON.parse(data) as {
              research_id: string;
              seq: number;
              llm: Snapshot["llm"];
              evaluation_queue: string[];
              usage: Snapshot["usage"];
            };
            if (value.research_id !== meta.research_id)
              throw new Error("Unexpected runtime research");
            if (!Number.isSafeInteger(value.seq) || value.seq < 1)
              throw new Error("Invalid runtime sequence");
            const current = liveSnapshot.current;
            if (value.seq > seqRef.current) {
              notifiedSeq.current = Math.max(notifiedSeq.current, value.seq);
              void fetchLatest().catch(recover);
            } else if (current && value.seq === seqRef.current) {
              const next = {
                ...current,
                llm: isResearchStopped(current.research)
                  ? { ...value.llm, active: null, queued: null }
                  : value.llm,
                usage: value.usage,
                evaluation_queue: isResearchStopped(current.research)
                  ? []
                  : value.evaluation_queue,
              };
              liveSnapshot.current = next;
              if (liveRef.current) setSnapshot(next);
            }
          } catch (e) {
            report(e);
          }
        };
        void streamEvents(
          "/api/events?after=" + seqRef.current,
          controller.signal,
          () => {
            if (!cancelled && !controller.signal.aborted) {
              setConnected(true);
              setError("");
            }
          },
          (type, data) => {
            if (type === "change") receive(data);
            else if (type === "runtime") receiveRuntime(data);
          },
        ).then(
          () => {
            if (!cancelled && !controller.signal.aborted) retry();
          },
          (error) => {
            if (!cancelled && !controller.signal.aborted) recover(error);
          },
        );
      } catch (e) {
        recover(e);
      }
    };
    void connect();
    return () => {
      cancelled = true;
      mounted.current = false;
      stream?.abort();
      clearTimeout(reconnect);
    };
  }, [snapshots]);

  useEffect(() => {
    if (history.snapshot && !liveRef.current) setSnapshot(history.snapshot);
  }, [history.snapshot]);

  const unconfirmed = useRef<{ key: string; id: string } | undefined>(
    undefined,
  );
  const send = useCallback(
    async (name: string, fields: Record<string, unknown> = {}) => {
      if (
        !connected ||
        !liveRef.current ||
        sending.current ||
        historyLoading ||
        metaRef.current?.read_only ||
        (liveSnapshot.current &&
          isResearchStopped(liveSnapshot.current.research))
      )
        return false;
      sending.current = true;
      setBusy(true);
      if (name === "message" || name === "compact") {
        const key = JSON.stringify([
          metaRef.current?.research_id,
          name,
          fields,
        ]);
        if (unconfirmed.current?.key !== key)
          unconfirmed.current = { key, id: newRequestId() };
        fields = { ...fields, request_id: unconfirmed.current.id };
      }
      try {
        await command(name, fields);
        if (fields.request_id === unconfirmed.current?.id)
          unconfirmed.current = undefined;
        setError("");
        // Acceptance is durable. A failed refresh must not invite the user to
        // resend an already accepted command with a different request ID.
        try {
          await reloadRef.current();
        } catch (e) {
          setError(
            "Command accepted, but refreshing the view failed: " +
              (e instanceof Error ? e.message : String(e)),
          );
        }
        return true;
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return false;
      } finally {
        sending.current = false;
        if (mounted.current) setBusy(false);
      }
    },
    [connected, historyLoading],
  );

  const seek = useCallback(
    (value: number) => {
      const target = Math.max(1, value);
      if (target === cursor) return;
      liveRef.current = false;
      setReturningToLive(false);
      history.seek(target);
    },
    [cursor, history.seek],
  );

  const refreshPopulation = useCallback(async () => {
    if (!liveRef.current) return history.refresh();
    await reloadRef.current(true);
    return mounted.current && liveRef.current;
  }, [history.refresh]);

  const historical = cursor !== null;
  const controlsUnavailable =
    historical ||
    historyLoading ||
    !connected ||
    !!meta?.read_only ||
    (snapshot ? isResearchStopped(snapshot.research) : true);

  return {
    snapshot,
    meta,
    latest,
    cursor,
    historical,
    historyLoading,
    historyError: history.error,
    historyRetryable: history.retryable,
    connected,
    liveStopped,
    controlsUnavailable,
    readonly: busy || controlsUnavailable,
    error: history.error?.message ?? error,
    setError(message: string) {
      history.clearError();
      setError(message);
    },
    pendingCount,
    clearPending: () => setPendingCount(0),
    refreshPopulation,
    send,
    seek,
    retryHistory: history.retry,
    returnToLive: () => {
      liveRef.current = true;
      history.reset();
      setReturningToLive(true);
      // Never re-enable controls over a historical picture while reloading.
      setSnapshot(liveSnapshot.current);
      void reloadRef
        .current()
        .catch((failure) => {
          if (mounted.current) setError(String(failure));
        })
        .finally(() => {
          if (mounted.current && liveRef.current) setReturningToLive(false);
        });
    },
  };
}

export type ResearchConnection = ReturnType<typeof useResearchConnection>;
