import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ResearchTimelineSegment,
  Snapshot,
  SnapshotResponse,
} from "@evo/protocol";
import {
  timelinePosition,
  type PopulationSnapshots,
} from "@evo/domain/population";
import { api } from "@/lib/api";

/** Load one history request at a time, coalescing scrubs to the newest cursor.
 * The connection owns the displayed snapshot; this hook only returns verified
 * historical frames and never reads or updates its live counterpart.
 */
export function useHistorySnapshot(
  researchId: string | null,
  snapshots: PopulationSnapshots,
  timeline?: ResearchTimelineSegment[],
) {
  const [cursor, setCursor] = useState<number | null>(null);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [attempt, setAttempt] = useState(0);
  const state = useRef<{
    wanted: number | null;
    loaded: number | null;
    request: AbortController | null;
  }>({ wanted: null, loaded: null, request: null });

  useEffect(() => {
    const current = state.current;
    if (researchId === null || cursor === null || current.request) return;
    const controller = new AbortController();
    current.request = controller;
    void (async () => {
      try {
        while (current.wanted !== null && current.wanted !== current.loaded) {
          const target = current.wanted;
          let next: Snapshot;
          try {
            next = await snapshots.read(
              researchId,
              (path) =>
                api<SnapshotResponse>(path, { signal: controller.signal }),
              { asOf: target, timeline },
            );
          } catch (failure) {
            if (controller.signal.aborted) return;
            // A failed, superseded frame must not strand the newer cursor.
            if (current.wanted !== target) continue;
            throw failure;
          }
          if (controller.signal.aborted) return;
          // Forward playback may display an intermediate verified frame while
          // coalescing to a newer cursor. A backward seek must never publish
          // the superseded request's later state under that earlier cursor.
          if (current.wanted !== null && target > current.wanted) continue;
          current.loaded = target;
          setSnapshot(next);
        }
        setError(null);
        setLoading(false);
      } catch (failure) {
        if (!controller.signal.aborted) {
          setError(
            failure instanceof Error ? failure : new Error(String(failure)),
          );
          setLoading(false);
        }
      } finally {
        if (current.request === controller) current.request = null;
      }
    })();
  }, [cursor, researchId, snapshots, timeline, attempt]);

  useEffect(() => {
    const current = state.current;
    return () => current.request?.abort();
  }, []);

  const seek = useCallback((target: number) => {
    const current = state.current;
    if (current.wanted === target) return;
    current.wanted = target;
    setLoading(true);
    setCursor(target);
  }, []);

  const reset = useCallback(() => {
    const current = state.current;
    current.wanted = null;
    current.loaded = null;
    current.request?.abort();
    current.request = null;
    setCursor(null);
    setSnapshot(null);
    setError(null);
    setLoading(false);
  }, []);

  const retry = useCallback(() => {
    const current = state.current;
    if (current.wanted === null || current.request) return;
    setError(null);
    setLoading(true);
    setAttempt((value) => value + 1);
  }, []);

  const refresh = useCallback(async () => {
    const current = state.current;
    const target = current.wanted;
    if (researchId === null || target === null || current.loaded !== target)
      return false;
    const next = await snapshots.read(
      researchId,
      (path) => api<SnapshotResponse>(path),
      { asOf: target, timeline },
    );
    if (current.wanted !== target || current.loaded !== target) return false;
    setSnapshot(next);
    return true;
  }, [researchId, snapshots, timeline]);

  return {
    cursor,
    snapshot,
    loading,
    error,
    // Dismissing the error message does not resolve the failed read.
    retryable:
      cursor !== null &&
      !loading &&
      (!snapshot || timelinePosition(snapshot) !== cursor),
    seek,
    retry,
    refresh,
    reset,
    clearError: () => setError(null),
  };
}
