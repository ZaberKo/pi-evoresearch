import { useCallback, useEffect, useRef, useState } from "react";
import type { Snapshot } from "@evo/protocol";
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
  read_only?: boolean;
  research_id: string;
  instance_id: string;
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
  const [historyKey, setHistoryKey] = useState(0);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<Error | null>(null);
  const [pendingCount, setPendingCount] = useState(0);
  const [meta, setMeta] = useState<Meta | null>(null);
  const liveRef = useRef(true),
    metaRef = useRef<Meta | null>(null),
    seqRef = useRef(0),
    mounted = useRef(false),
    knownWorkers = useRef(0),
    reloadRef = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    mounted.current = true;
    let stream: AbortController | undefined;
    let reconnect: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false,
      refreshing = false,
      dirty = false;
    const report = (e: unknown) => {
      if (!cancelled) {
        setError(e instanceof Error ? e.message : String(e));
        setConnected(false);
      }
    };
    const retry = () => {
      stream?.abort();
      clearTimeout(reconnect);
      if (!cancelled) reconnect = setTimeout(() => void connect(), 2000);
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
    const fetchLatest = async () => {
      if (refreshing) {
        dirty = true;
        return;
      }
      refreshing = true;
      try {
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
          seqRef.current = next.as_of_seq;
          setLatest(next.as_of_seq);
          if (liveRef.current) {
            setSnapshot(next);
            if (
              knownWorkers.current > 0 &&
              next.workers.length > knownWorkers.current
            )
              setPendingCount(
                (n) => n + next.workers.length - knownWorkers.current,
              );
            knownWorkers.current = next.workers.length;
          }
        } while (dirty && !cancelled);
      } finally {
        refreshing = false;
      }
    };
    reloadRef.current = fetchLatest;
    const connect = async () => {
      try {
        await authenticate();
        if (cancelled) return;
        const meta = await api<Meta>("/api/meta");
        if (meta.protocol_version !== 1)
          throw new Error("Dashboard and Supervisor protocol versions differ.");
        const expected = new URLSearchParams(location.search).get("research");
        if (expected && expected !== meta.research_id)
          throw new Error("This address belongs to a different research.");
        if (
          metaRef.current &&
          (metaRef.current.research_id !== meta.research_id ||
            metaRef.current.instance_id !== meta.instance_id)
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
            void fetchLatest().catch(recover);
          } catch (e) {
            report(e);
            controller.abort();
          }
        };
        const receiveRuntime = (data: string) => {
          try {
            const value = JSON.parse(data) as {
              research_id: string;
              llm: Snapshot["llm"];
              evaluation_queue: string[];
              usage: Snapshot["usage"];
            };
            if (value.research_id !== meta.research_id)
              throw new Error("Unexpected runtime research");
            if (!cancelled && liveRef.current)
              setSnapshot((current) =>
                current
                  ? {
                      ...current,
                      llm: value.llm,
                      usage: value.usage,
                      evaluation_queue: value.evaluation_queue,
                    }
                  : current,
              );
          } catch (e) {
            report(e);
          }
        };
        void streamEvents(
          "/api/events?after=" + seqRef.current,
          controller.signal,
          () => {
            if (!cancelled) {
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
    liveRef.current = cursor === null;
    state.wanted = cursor;
    if (cursor === null) {
      state.request?.abort();
      state.request = null;
      state.loaded = null;
      setHistoryError(null);
      setHistoryLoading(false);
      if (metaRef.current)
        void reloadRef.current().catch((e) => setError(String(e)));
      return;
    }
    if (state.request) return;
    const controller = new AbortController();
    state.request = controller;
    void (async () => {
      try {
        while (state.wanted !== null && state.wanted !== state.loaded) {
          const target = state.wanted;
          const next = await api<Snapshot>("/api/snapshot?as_of=" + target, {
            signal: controller.signal,
          });
          if (!hasSnapshot(next)) throw new Error("Invalid history snapshot");
          if (controller.signal.aborted) return;
          state.loaded = target;
          setSnapshot(next);
        }
        setHistoryLoading(false);
      } catch (e) {
        if (!controller.signal.aborted) {
          const failure = e instanceof Error ? e : new Error(String(e));
          setHistoryError(failure);
          setError(failure.message);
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
        busy ||
        metaRef.current?.read_only ||
        (snapshot && isResearchStopped(snapshot.research))
      )
        return false;
      setBusy(true);
      try {
        await command(name, fields);
        await reloadRef.current();
        setError("");
        return true;
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return false;
      } finally {
        if (mounted.current) setBusy(false);
      }
    },
    [connected, busy, snapshot],
  );

  const seek = useCallback(
    (value: number) => {
      const target = Math.max(1, value);
      if (target === cursor) return;
      liveRef.current = false;
      if (cursor === null) setHistoryKey((k) => k + 1);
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
    historyKey,
    historyLoading,
    historyError,
    connected,
    readonly,
    error,
    setError,
    pendingCount,
    clearPending: () => setPendingCount(0),
    send,
    seek,
    returnToLive: () => setCursor(null),
  };
}

export type ResearchConnection = ReturnType<typeof useResearchConnection>;
