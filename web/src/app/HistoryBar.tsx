import clsx from "clsx";
import { Gauge, Pause, Play, RotateCw, Undo2 } from "lucide-react";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { IconButton } from "@/components/ui";
import "./history-bar.css";
import { useHistoryPlayback } from "./useHistoryPlayback";

const replayNote =
  "Recorded history: saved database states and recorded evidence. Live request occupancy, evaluation queues and in-flight output are not replayed.";

/** Global scrubber over saved database states; it drives every page. */
export function HistoryBar({
  shownSeq,
  cursor,
  latest,
  loading,
  historyError,
  retryable,
  onSeek,
  onRetry,
  onLive,
  onNavigationChange,
}: {
  shownSeq: number;
  cursor: number | null;
  latest: number;
  loading: boolean;
  historyError: Error | null;
  retryable: boolean;
  onSeek: (seq: number) => void;
  onRetry: () => void;
  onLive: () => void;
  onNavigationChange: (moving: boolean) => void;
}) {
  const playback = useHistoryPlayback({
    cursor,
    shownSeq,
    latest,
    loading,
    historyError,
    onSeek,
  });
  const { speed, setSpeed, playing } = playback;
  const [scrubbing, setScrubbing] = useState(false);
  const moving = scrubbing || playing;
  useLayoutEffect(
    () => onNavigationChange(moving),
    [moving, onNavigationChange],
  );
  const [speedOpen, setSpeedOpen] = useState(false);
  const speedControl = useRef<HTMLDivElement>(null);
  const speedId = useId();
  useEffect(() => {
    if (!speedOpen) return;
    const outside = (event: PointerEvent) => {
      if (!speedControl.current?.contains(event.target as Node))
        setSpeedOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setSpeedOpen(false);
        speedControl.current?.querySelector("button")?.focus();
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape, true);
    };
  }, [speedOpen]);

  const seek = (seq: number) => {
    playback.stop();
    onSeek(seq);
  };
  const historical = cursor !== null;
  const position = cursor ?? latest;
  const progress = latest > 1 ? ((position - 1) / (latest - 1)) * 100 : 100;
  const digits = String(latest).length;
  return (
    <footer className={clsx("history-bar", historical && "historical")}>
      <div
        className="history-bar-inner"
        role="group"
        aria-label="Recorded history"
        title={replayNote}
      >
        <div className="history-bar-mode">
          {historical ? (
            <button
              type="button"
              className="history-bar-back"
              aria-label="Return to current state"
              onClick={() => {
                playback.stop();
                setSpeedOpen(false);
                onLive();
              }}
            >
              <Undo2 aria-hidden />
              <span>
                <span className="history-bar-wide">Back to </span>live
              </span>
            </button>
          ) : (
            <span className="history-bar-live">
              <i aria-hidden />
              Live
            </span>
          )}
        </div>
        <div
          className="history-bar-playback"
          role="group"
          aria-label="Replay controls"
        >
          <IconButton
            variant="ghost"
            icon={retryable ? RotateCw : playing ? Pause : Play}
            size="sm"
            label={
              retryable
                ? "Retry loading this event"
                : playing
                  ? "Pause replay"
                  : "Play recorded history"
            }
            disabled={
              !historical ||
              (retryable ? loading : !playing && position >= latest)
            }
            onClick={
              retryable
                ? () => {
                    playback.stop();
                    onRetry();
                  }
                : playing
                  ? playback.stop
                  : playback.start
            }
          />
          <div className="history-bar-speed" ref={speedControl}>
            <IconButton
              icon={Gauge}
              size="sm"
              label="Playback speed"
              title={`Playback speed: ${speed} events/s`}
              disabled={!historical}
              aria-expanded={speedOpen}
              aria-controls={speedId}
              onClick={() => setSpeedOpen(!speedOpen)}
            />
            {speedOpen && (
              <div id={speedId} className="history-bar-speed-panel">
                <label htmlFor={`${speedId}-range`}>
                  Playback speed <strong>{speed} events/s</strong>
                </label>
                <input
                  id={`${speedId}-range`}
                  aria-label="Events per second"
                  type="range"
                  min={1}
                  max={100}
                  step={1}
                  value={speed}
                  onChange={(event) => setSpeed(Number(event.target.value))}
                />
                <div className="history-bar-speed-limits">
                  <span>1/s</span>
                  <span>100/s</span>
                </div>
              </div>
            )}
          </div>
        </div>
        <input
          className="history-bar-track"
          aria-label="History event sequence"
          type="range"
          min={1}
          max={Math.max(1, latest)}
          value={position}
          disabled={latest < 1}
          style={{ "--progress": progress + "%" } as CSSProperties}
          onPointerDown={(event) => {
            event.currentTarget.setPointerCapture(event.pointerId);
            playback.stop();
            setScrubbing(true);
          }}
          onLostPointerCapture={() => setScrubbing(false)}
          onBlur={() => setScrubbing(false)}
          onChange={(e) => seek(Number(e.target.value))}
        />

        <div
          className="history-bar-readout"
          style={{ width: `max(68px, ${digits * 2 + 2}ch)` }}
        >
          <span className="history-bar-caption">
            <i data-active={loading || undefined} aria-hidden />
            Event
          </span>
          <span className="history-bar-seq">
            {position}
            <span>/{latest}</span>
          </span>
        </div>
        <span className="visually-hidden" aria-live="polite">
          {historical
            ? `Historical state · sequence ${shownSeq} · controls disabled`
            : ""}
        </span>
      </div>
    </footer>
  );
}
