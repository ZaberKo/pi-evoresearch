import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ReplayClock } from "./history-playback";

type PlaybackInput = {
  cursor: number | null;
  shownSeq: number;
  latest: number;
  loading: boolean;
  historyError: Error | null;
  onSeek: (seq: number) => void;
};

/** Advance the desired cursor by elapsed time; the loader coalesces requests. */
export function useHistoryPlayback(input: PlaybackInput) {
  const [speed, setSpeed] = useState(50);
  const [run, setRun] = useState<{
    clock: ReplayClock;
    initialError: Error | null;
  } | null>(null);
  const current = useRef(input);
  useLayoutEffect(() => {
    current.current = input;
  });

  useEffect(() => {
    if (!run) return;
    let requested = current.current.cursor;
    let frame: number;
    const tick = () => {
      const state = current.current;
      if (
        state.cursor === null ||
        (state.historyError !== null &&
          state.historyError !== run.initialError) ||
        (!state.loading && state.shownSeq === run.clock.end)
      ) {
        setRun(null);
        return;
      }
      const target = run.clock.target(performance.now());
      if (target !== requested) {
        requested = target;
        state.onSeek(target);
      }
      // Continue through loading, including the final request. A delayed frame
      // jumps to the wall-clock target rather than queuing intermediate events.
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [run]);

  return {
    speed,
    playing: run !== null,
    setSpeed(value: number) {
      run?.clock.setSpeed(value, performance.now());
      setSpeed(value);
    },
    start() {
      const { cursor, latest, historyError } = current.current;
      if (cursor === null || cursor >= latest) return;
      setRun({
        clock: new ReplayClock(cursor, latest, speed, performance.now()),
        initialError: historyError,
      });
    },
    stop() {
      setRun(null);
    },
  };
}
