import { useEffect, useLayoutEffect, useRef, useState } from "react";

type FrameValue<T> = { identity: string; frame: number | undefined; value: T };
type ReadState = {
  identity: string;
  wanted: number | undefined;
  revision: number;
  controller: AbortController;
  running: boolean;
  refreshMs: number;
  timer?: ReturnType<typeof setTimeout>;
};

/** Keep one read in flight. Forward updates coalesce; rewinds and identity
 * changes cancel the old read, so a later frame cannot appear under an earlier
 * cursor. Callers retain their own presentation and pagination policies.
 */
export function useFrameResource<T>({
  identity,
  frame,
  read,
  refreshMs = 0,
  enabled = true,
}: {
  identity: string;
  frame: number | undefined;
  read: (frame: number | undefined, signal: AbortSignal) => Promise<T>;
  refreshMs?: number;
  enabled?: boolean;
}) {
  const [loaded, setLoaded] = useState<FrameValue<T> | null>(null);
  const [failure, setFailure] = useState<
    (Omit<FrameValue<T>, "value"> & { message: string }) | null
  >(null);
  const [loading, setLoading] = useState(false);
  const [reload, setReload] = useState(0);
  const state = useRef<ReadState | null>(null);
  const reader = useRef(read);
  useLayoutEffect(() => {
    reader.current = read;
  });

  useEffect(() => {
    let current = state.current;
    if (!enabled) {
      current?.controller.abort();
      clearTimeout(current?.timer);
      state.current = null;
      setLoading(false);
      return;
    }
    if (
      !current ||
      current.controller.signal.aborted ||
      current.identity !== identity ||
      (frame !== current.wanted &&
        (frame === undefined ||
          current.wanted === undefined ||
          frame < current.wanted))
    ) {
      current?.controller.abort();
      clearTimeout(current?.timer);
      current = {
        identity,
        wanted: frame,
        revision: 0,
        controller: new AbortController(),
        running: false,
        refreshMs,
      };
      state.current = current;
      setFailure(null);
    }
    current.wanted = frame;
    current.refreshMs = refreshMs;
    clearTimeout(current.timer);
    const active = current;
    const readLatest = () => {
      active.revision += 1;
      setLoading(true);
      if (active.running) return;
      active.running = true;
      void (async () => {
        let revision: number;
        do {
          revision = active.revision;
          const target = active.wanted;
          try {
            const value = await reader.current(
              target,
              active.controller.signal,
            );
            if (active.controller.signal.aborted) return;
            setLoaded({ identity: active.identity, frame: target, value });
            setFailure(null);
          } catch (error) {
            if (active.controller.signal.aborted) return;
            // Forward updates still retry the newer frame, but do not hide
            // a real read failure indefinitely while events keep arriving.
            setFailure({
              identity: active.identity,
              frame: target,
              message: error instanceof Error ? error.message : String(error),
            });
          }
        } while (revision !== active.revision);
      })().finally(() => {
        active.running = false;
        if (active.controller.signal.aborted) return;
        setLoading(false);
        if (active.refreshMs > 0)
          active.timer = setTimeout(readLatest, active.refreshMs);
      });
    };
    readLatest();
    // Forward updates must not abort a read. Reset and unmount own cancellation.
  }, [identity, frame, reload, refreshMs, enabled]);

  useEffect(
    () => () => {
      state.current?.controller.abort();
      clearTimeout(state.current?.timer);
    },
    [],
  );
  return { loaded, failure, loading, reload: () => setReload((n) => n + 1) };
}
