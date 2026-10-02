import { useCallback, useEffect, useRef, useState } from "react";
import type { Snapshot } from "@evo/protocol";
import { PROTOCOL_VERSION } from "@evo/protocol";
import { isResearchStopped } from "@evo/domain/research";
import {
  api,
  authenticate,
  command,
  ApiFailure,
  streamEvents,
} from "@/lib/api";
import { hasSnapshot } from "@/lib/model";

export type Meta = {
  read_only: boolean;
  research_id: string;
  supervisor_instance_id: string | null;
  protocol_version: number;
  dashboard: { bind_ip: string; configured_port: number; address: string };
};

/**
 * Owns the Supervisor connection: authentication, snapshot refresh on SSE
 * change notifications, live runtime updates, and the recorded-history cursor.
 */
export function useResearchConnection() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [latest, setLatest] = useState(0);
  const [cursor, setCursor] = useState<number | null>(null);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<Error | null>(null);
  const [pendingCount, setPendingCount] = useState(0);
  const [meta, setMeta] = useState<Meta | null>(null);
  const [liveStopped, setLiveStopped] = useState(true);
  const liveRef = useRef(true),
    liveSnapshot = useRef<Snapshot | null>(null),
    sending = useRef(false),
    metaRef = useRef<Meta | null>(null),
    seqRef = useRef(0),
    notifiedSeq = useRef(0),
    mounted = useRef(false),
    knownWorkers = useRef<number | null>(null),
    reloadRef = useRef<() => Promise<void>>(async () => {});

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
    const fetchLatest = (): Promise<void> => {
      dirty = true;
      if (refreshing) return refreshing;
      refreshing = (async () => {
        do {
          dirty = false;
          const next = await api<Snapshot>("/api/snapshot");
          if (!hasSnapshot(next))
            throw new Error("Invalid snapshot from server");
          if (
            metaRef.current &&
            next.research.research_id !== metaRef.current.research_id
          )
            throw new Error("Research identity changed; reconnect from Pi.");
          if (cancelled) return;
          if (next.as_of_seq < notifiedSeq.current) {
            dirty = true;
            continue;
          }
          seqRef.current = next.as_of_seq;
          setLatest(next.as_of_seq);
          liveSnapshot.current = next;
          setLiveStopped(isResearchStopped(next.research));
          if (liveRef.current) setSnapshot(next);
          const added =
            knownWorkers.current === null
              ? 0
              : Math.max(0, next.workers.length - knownWorkers.current);
          if (added) setPendingCount((n) => n + added);
          knownWorkers.current = next.workers.length;
        } while (dirty && !cancelled);
      })().finally(() => {
        refreshing = undefined;
      });
      return refreshing;
    };
    reloadRef.current = () =>
      fetchLatest().catch((error) => {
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
  }, []);

  // One history request at a time, always for the newest cursor. Aborting on
  // every change would starve a continuous scrub until the pointer stops.
  const history = useRef<{
    wanted: number | null;
    loaded: number | null;
    request: AbortController | null;
  }>({ wanted: null, loaded: null, request: null });

  useEffect(() => {
    const state = history.current;
    if (cursor === null) {
      state.request?.abort();
      state.request = null;
      state.loaded = null;
      setHistoryError(null);
      if (metaRef.current)
        void reloadRef
          .current()
          .catch((e) => {
            if (mounted.current) setError(String(e));
          })
          .finally(() => {
            if (mounted.current && liveRef.current) setHistoryLoading(false);
          });
      else setHistoryLoading(false);
      return;
    }
    if (state.request) return;
    const controller = new AbortController();
    state.request = controller;
    void (async () => {
      try {
        while (state.wanted !== null && state.wanted !== state.loaded) {
          const target = state.wanted;
          let next: Snapshot;
          try {
            next = await api<Snapshot>("/api/snapshot?as_of=" + target, {
              signal: controller.signal,
            });
          } catch (e) {
            if (controller.signal.aborted) return;
            // A failed, superseded frame must not strand the newer cursor.
            if (state.wanted !== target) continue;
            throw e;
          }
          if (!hasSnapshot(next)) throw new Error("Invalid history snapshot");
          if (
            next.as_of_seq !== target ||
            next.research.research_id !== metaRef.current?.research_id
          )
            throw new Error(
              "History snapshot does not match the requested research and event.",
            );
          if (controller.signal.aborted) return;
          state.loaded = target;
          setSnapshot(next);
        }
        setHistoryError(null);
        setHistoryLoading(false);
      } catch (e) {
        if (!controller.signal.aborted) {
          const failure = e instanceof Error ? e : new Error(String(e));
          setHistoryError(failure);
          setHistoryLoading(false);
        }
      } finally {
        if (state.request === controller) state.request = null;
      }
    })();
  }, [cursor]);

  useEffect(() => {
    const state = history.current;
    return () => state.request?.abort();
  }, []);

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
      try {
        await command(name, fields);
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
      history.current.wanted = target;
      setHistoryLoading(true);
      setCursor(target);
    },
    [cursor],
  );

  const historical = cursor !== null;
  const readonly =
    historical ||
    historyLoading ||
    !connected ||
    busy ||
    !!meta?.read_only ||
    (snapshot ? isResearchStopped(snapshot.research) : true);

  return {
    snapshot,
    meta,
    latest,
    cursor,
    historical,
    historyLoading,
    historyError,
    connected,
    liveStopped,
    readonly,
    error: historyError?.message ?? error,
    setError(message: string) {
      setHistoryError(null);
      setError(message);
    },
    pendingCount,
    clearPending: () => setPendingCount(0),
    send,
    seek,
    returnToLive: () => {
      history.current.wanted = null;
      history.current.request?.abort();
      liveRef.current = true;
      setHistoryError(null);
      setHistoryLoading(true);
      // Never re-enable controls over a historical picture while reloading.
      setSnapshot(liveSnapshot.current);
      setCursor(null);
    },
  };
}

export type ResearchConnection = ReturnType<typeof useResearchConnection>;
