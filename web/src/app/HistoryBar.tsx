import clsx from "clsx";
import { ChevronLeft, ChevronRight, Undo2 } from "lucide-react";
import type { CSSProperties } from "react";
import { IconButton } from "@/components/ui";
import "./history-bar.css";

const replayNote =
  "Recorded history: saved database states and recorded evidence. Live request occupancy, evaluation queues and in-flight output are not replayed.";

/** Global scrubber over saved database states; it drives every page. */
export function HistoryBar({
  shownSeq,
  cursor,
  latest,
  loading,
  onSeek,
  onLive,
}: {
  shownSeq: number;
  cursor: number | null;
  latest: number;
  loading: boolean;
  onSeek: (seq: number) => void;
  onLive: () => void;
}) {
  const historical = cursor !== null;
  const position = cursor ?? latest;
  const progress = latest > 1 ? ((position - 1) / (latest - 1)) * 100 : 100;
  const digits = String(latest).length;
  return (
    <div className="history-dock-wrap">
      <div
        className={clsx("history-dock", historical && "historical")}
        role="group"
        aria-label="Recorded history"
        title={replayNote}
      >
        <div className="history-dock-mode">
          {historical ? (
            <button
              type="button"
              className="history-dock-back"
              aria-label="Return to current state"
              onClick={onLive}
            >
              <Undo2 aria-hidden />
              <span>
                <span className="history-dock-wide">Back to </span>live
              </span>
            </button>
          ) : (
            <span className="history-dock-live">
              <i aria-hidden />
              Live
            </span>
          )}
        </div>
        <IconButton
          icon={ChevronLeft}
          size="sm"
          label="Previous event"
          disabled={position <= 1}
          onClick={() => onSeek(position - 1)}
        />
        <input
          className="history-dock-track"
          aria-label="History event sequence"
          type="range"
          min={1}
          max={Math.max(1, latest)}
          value={position}
          disabled={latest < 1}
          style={{ "--progress": progress + "%" } as CSSProperties}
          onChange={(e) => onSeek(Number(e.target.value))}
        />
        <IconButton
          icon={ChevronRight}
          size="sm"
          label="Next event"
          disabled={position >= latest}
          onClick={() => onSeek(Math.min(latest, position + 1))}
        />
        <div
          className="history-dock-readout"
          style={{ width: `max(68px, ${digits * 2 + 2}ch)` }}
        >
          <span className="history-dock-caption">
            <i data-active={loading || undefined} aria-hidden />
            {historical ? "History" : "Event"}
          </span>
          <span className="history-dock-seq">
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
    </div>
  );
}
