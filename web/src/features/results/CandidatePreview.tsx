import { ArrowUpRight, X } from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type HTMLAttributes,
} from "react";
import type { Snapshot } from "@evo/protocol";
import { workerDescription } from "@evo/domain/worker";
import { Button, IconButton, StatusBadge } from "@/components/ui";
import { compactNumber, display, type ResultPoint } from "@/lib/model";
import { workerStatusLabel } from "@/lib/status";
import { metricLabel, metricValue, type MetricAxis } from "./chart-metrics";

type Preview = { id: string; anchor: Element; focusAction: boolean };

/**
 * Hover, focus and tap on any `[data-candidate-id]` element inside the returned
 * container props opens a floating summary for that candidate.
 */
export function useCandidatePreview() {
  const [preview, setPreview] = useState<Preview | null>(null);
  const closing = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancelClose = () => clearTimeout(closing.current);
  const close = () => {
    cancelClose();
    setPreview(null);
  };
  const scheduleClose = () => {
    cancelClose();
    closing.current = setTimeout(() => {
      if (!document.activeElement?.closest(".candidate-preview"))
        setPreview(null);
    }, 220);
  };
  const show = (target: EventTarget | null, focusAction = false) => {
    const anchor =
      target instanceof Element
        ? target.closest<HTMLElement>("[data-candidate-id]")
        : null;
    if (anchor) {
      cancelClose();
      setPreview((current) =>
        current?.anchor === anchor && current.focusAction === focusAction
          ? current
          : { id: anchor.dataset.candidateId!, anchor, focusAction },
      );
    }
    return Boolean(anchor);
  };
  useEffect(() => {
    const dismiss = (event: Event) => {
      if (event.type === "keydown" && (event as KeyboardEvent).key !== "Escape")
        return;
      if (
        event.type === "pointerdown" &&
        event.target instanceof Element &&
        event.target.closest("[data-candidate-id], .candidate-preview")
      )
        return;
      clearTimeout(closing.current);
      setPreview(null);
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", dismiss);
    window.addEventListener("resize", dismiss);
    return () => {
      clearTimeout(closing.current);
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", dismiss);
      window.removeEventListener("resize", dismiss);
    };
  }, []);
  const containerProps: HTMLAttributes<HTMLElement> = {
    onPointerOver: (event) => show(event.target),
    onPointerOut: (event) => {
      if (
        event.target instanceof Element &&
        event.target.closest("[data-candidate-id]")
      )
        scheduleClose();
    },
    onFocus: (event) => show(event.target),
    onBlur: (event) => {
      if (
        !(
          event.relatedTarget instanceof Element &&
          event.relatedTarget.closest("[data-candidate-id], .candidate-preview")
        )
      )
        scheduleClose();
    },
    onPointerUp: (event) => {
      if (event.pointerType !== "mouse") show(event.target);
    },
    onKeyDown: (event) => {
      if ((event.key === "Enter" || event.key === " ") && show(event.target, true))
        event.preventDefault();
    },
  };
  return {
    preview,
    containerProps,
    close,
    keepOpen: cancelClose,
    scheduleClose,
  };
}

export function CandidatePreview({
  point,
  snapshot,
  axes,
  onClose,
  onOpen,
  anchor,
  focusAction,
  onPointerEnter,
  onPointerLeave,
}: {
  point: ResultPoint;
  snapshot: Snapshot;
  axes: MetricAxis[];
  onClose: () => void;
  onOpen: () => void;
  anchor: Element;
  focusAction: boolean;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
}) {
  const card = useRef<HTMLElement>(null);
  const openButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (focusAction) openButton.current?.focus({ preventScroll: true });
  }, [focusAction]);
  const [position, setPosition] = useState({ left: 8, top: 8 });
  const worker = snapshot.workers.find((w) => w.worker_id === point.id);
  useLayoutEffect(() => {
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      const { width, height } = card.current!.getBoundingClientRect();
      setPosition({
        left: Math.max(
          8,
          Math.min(window.innerWidth - width - 8, rect.right + 12),
        ),
        top: Math.max(8, Math.min(window.innerHeight - height - 8, rect.top)),
      });
    };
    place();
    window.addEventListener("scroll", place, true);
    return () => window.removeEventListener("scroll", place, true);
  }, [anchor, point, axes.length]);
  return (
    <aside
      ref={card}
      role="region"
      className="candidate-preview"
      aria-label="Candidate summary"
      style={position}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onFocus={onPointerEnter}
    >
      <header>
        <div>
          <p className="eyebrow">{worker ? "Worker" : "Baseline"}</p>
          <h3>{worker ? worker.worker_id : "Prepared baseline"}</h3>
        </div>
        <IconButton
          icon={X}
          size="sm"
          label="Close candidate summary"
          onClick={onClose}
        />
      </header>
      <p className="preview-description">
        {worker
          ? workerDescription(worker)
          : "Prepared baseline for this research."}
      </p>
      <p className="preview-meta">
        {worker ? (
          <StatusBadge
            status={worker.status}
            label={workerStatusLabel(worker.status)}
          />
        ) : (
          <StatusBadge status="idle" label="Prepared" />
        )}
        <span className="muted">
          {new Date(point.accepted_at).toLocaleString()}
        </span>
      </p>
      <dl>
        {axes.map((axis) => (
          <div className="preview-metric" key={axis.id}>
            <dt className={`metric-label metric-${axis.source}`}>
              <small className="metric-kind">
                {axis.source === "primary" ? "Primary" : "Aux"}
              </small>
              <span>{metricLabel(axis)}</span>
            </dt>
            <dd title={display(metricValue(point, axis))}>
              {metricValue(point, axis) === undefined
                ? "Not measured"
                : compactNumber(metricValue(point, axis)!)}
            </dd>
          </div>
        ))}
      </dl>
      {worker && (
        <p className="muted preview-parent">
          Parent: <code>{worker.parent_worker_id ?? "baseline"}</code>
        </p>
      )}
      <Button
        ref={openButton}
        size="sm"
        block
        className="preview-open"
        trailingIcon={ArrowUpRight}
        onClick={onOpen}
      >
        Open {worker ? "Worker" : "baseline"} details
      </Button>
    </aside>
  );
}
