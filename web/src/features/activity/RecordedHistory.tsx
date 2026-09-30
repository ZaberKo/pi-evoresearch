import clsx from "clsx";
import { ChevronLeft, ChevronRight, History, Radio } from "lucide-react";
import type { Snapshot } from "@evo/protocol";
import { IconButton } from "@/components/ui";

/** Scrubber over saved database states; live occupancy is never replayed. */
export function RecordedHistory({
  snapshot,
  cursor,
  latest,
  historical,
  onSeek,
  onLive,
}: {
  snapshot: Snapshot;
  cursor: number | null;
  latest: number;
  historical: boolean;
  onSeek: (seq: number) => void;
  onLive: () => void;
}) {
  const position = cursor ?? latest;
  return (
    <details
      className="recorded-history card disclosure"
      open={historical || undefined}
    >
      <summary>
        <History aria-hidden />
        Recorded history
        <span className="recorded-history-position">
          {historical ? `Event ${snapshot.as_of_seq} of ${latest}` : "Live"}
        </span>
      </summary>
      <p className="muted">
        Browse saved database states and recorded evidence. Live request
        occupancy, evaluation queues and in-flight output are not replayed.
      </p>
      <div className="recorded-history-controls">
        <button
          type="button"
          className={clsx("btn btn-sm live", !historical && "active")}
          aria-pressed={!historical}
          onClick={onLive}
        >
          <Radio aria-hidden />
          Live
        </button>
        <IconButton
          icon={ChevronLeft}
          size="sm"
          variant="default"
          label="Previous event"
          disabled={position <= 1}
          onClick={() => onSeek(Math.max(1, position - 1))}
        />
        <input
          aria-label="History event sequence"
          type="range"
          min={1}
          max={latest}
          value={position}
          onChange={(e) => onSeek(Number(e.target.value))}
        />
        <IconButton
          icon={ChevronRight}
          size="sm"
          variant="default"
          label="Next event"
          disabled={position >= latest}
          onClick={() => onSeek(Math.min(latest, position + 1))}
        />
        <span className="timeline-label">
          Event {snapshot.as_of_seq} <span>/ {latest}</span>
        </span>
      </div>
    </details>
  );
}
