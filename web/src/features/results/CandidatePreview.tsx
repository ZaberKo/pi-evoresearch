import { ArrowUpRight, ChevronLeft, ChevronRight, X } from "lucide-react";
import {
  useEffect,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type HTMLAttributes,
} from "react";
import type { Worker } from "@evo/protocol";
import { workerDescription } from "@evo/domain/worker";
import { Button, IconButton, StatusBadge } from "@/components/ui";
import { compactNumber, display, type ResultPoint } from "@/lib/model";
import { metricLabel, metricValue, type MetricAxis } from "./chart-metrics";

type Preview = {
  anchor: Element;
  group: string | null;
  resultIds: string[];
  index: number;
  focusAction: boolean;
  anchorOffset?: { x: number; y: number };
};
type Step = -1 | 1;

/**
 * Hover, focus and tap on any `[data-candidate-id]` element inside the returned
 * container props opens a floating summary for that candidate.
 */
export function useCandidatePreview() {
  const [preview, setPreview] = useState<Preview | null>(null);
  const touchTarget = useRef<Node | null>(null);
  const closing = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancelClose = () => clearTimeout(closing.current);
  const close = useCallback(() => {
    clearTimeout(closing.current);
    setPreview(null);
  }, []);
  const stepResult = useCallback((step: Step) => {
    clearTimeout(closing.current);
    setPreview((current) => {
      if (!current || current.resultIds.length < 2) return current;
      const size = current.resultIds.length;
      return { ...current, index: (current.index + step + size) % size };
    });
  }, []);
  const scheduleClose = () => {
    cancelClose();
    closing.current = setTimeout(() => {
      if (!document.activeElement?.closest(".candidate-preview"))
        setPreview(null);
    }, 220);
  };
  const show = (
    target: EventTarget | null,
    focusAction = false,
    pointer?: { clientX: number; clientY: number },
  ) => {
    const anchor =
      target instanceof Element
        ? target.closest<HTMLElement>("[data-candidate-id]")
        : null;
    if (!anchor) return false;
    cancelClose();
    const id = anchor.dataset.candidateId!;
    const group = anchor.getAttribute("data-candidate-group");
    setPreview((current) => {
      if (current?.anchor === anchor && current.group === group)
        return current.focusAction === focusAction
          ? current
          : { ...current, focusAction };
      const others: string[] = group ? JSON.parse(group) : [];
      // A zoomed line can extend beyond the visible plot on both sides.
      const rect =
        pointer && anchor.hasAttribute("data-preview-at-pointer")
          ? anchor.getBoundingClientRect()
          : undefined;
      return {
        anchor,
        anchorOffset:
          rect && pointer
            ? { x: pointer.clientX - rect.left, y: pointer.clientY - rect.top }
            : undefined,
        group,
        resultIds: [id, ...others.reverse().filter((other) => other !== id)],
        index: 0,
        focusAction,
      };
    });
    return true;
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
    onPointerOver: (event) => {
      if (event.pointerType !== "touch") show(event.target, false, event);
    },
    onPointerDown: (event) => {
      touchTarget.current =
        event.pointerType === "touch" && event.target instanceof Node
          ? event.target
          : null;
    },
    onPointerCancel: () => {
      touchTarget.current = null;
    },
    onPointerOut: (event) => {
      if (
        event.target instanceof Element &&
        event.target.closest("[data-candidate-id]")
      )
        scheduleClose();
    },
    onFocus: (event) => {
      if (!event.target.contains(touchTarget.current)) show(event.target);
    },
    onBlur: (event) => {
      if (!(
        event.relatedTarget instanceof Element &&
        event.relatedTarget.closest("[data-candidate-id], .candidate-preview")
      ))
        scheduleClose();
    },
    onClick: (event) => {
      const source = event.nativeEvent;
      // Let the chart handle the tap before positioning the preview over it.
      const tapped =
        event.target === touchTarget.current ||
        ("pointerType" in source && source.pointerType === "touch");
      touchTarget.current = null;
      if (tapped) show(event.target, false, event);
    },
    onKeyDown: (event) => {
      if (
        (event.key === "Enter" || event.key === " ") &&
        show(event.target, true)
      )
        event.preventDefault();
    },
  };
  return {
    preview,
    stepResult,
    containerProps,
    close,
    keepOpen: cancelClose,
    scheduleClose,
  };
}

export function CandidatePreview({
  point,
  worker,
  axes,
  onClose,
  onOpen,
  anchor,
  anchorOffset,
  focusAction,
  resultIndex,
  resultCount,
  onStepResult,
  onPointerEnter,
  onPointerLeave,
}: {
  point: ResultPoint;
  worker?: Worker;
  axes: MetricAxis[];
  onClose: () => void;
  onOpen: () => void;
  anchor: Element;
  anchorOffset: Preview["anchorOffset"];
  focusAction: boolean;
  resultIndex: number;
  resultCount: number;
  onStepResult: (step: Step) => void;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
}) {
  const card = useRef<HTMLElement>(null);
  const openButton = useRef<HTMLButtonElement>(null);
  const nextButton = useRef<HTMLButtonElement>(null);
  const grouped = resultCount > 1;
  useEffect(() => {
    if (focusAction)
      (grouped ? nextButton : openButton).current?.focus({
        preventScroll: true,
      });
  }, [focusAction, grouped]);
  const [position, setPosition] = useState({ left: 8, top: 8 });
  useLayoutEffect(() => {
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      const { width, height } = card.current!.getBoundingClientRect();
      const start = rect.left + (anchorOffset?.x ?? 0);
      const end = anchorOffset ? start : rect.right;
      const top = rect.top + (anchorOffset?.y ?? 0);
      const left =
        end + 12 + width <= window.innerWidth - 8
          ? end + 12
          : start - width - 12;
      setPosition({
        left: Math.max(8, Math.min(window.innerWidth - width - 8, left)),
        top: Math.max(8, Math.min(window.innerHeight - height - 8, top)),
      });
    };
    place();
    window.addEventListener("scroll", place, true);
    return () => window.removeEventListener("scroll", place, true);
  }, [anchor, anchorOffset, point, axes.length]);
  return (
    <aside
      ref={card}
      role="region"
      className="candidate-preview"
      aria-label="Result summary"
      style={position}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onFocus={onPointerEnter}
      onKeyDown={(event) => {
        if (
          !grouped ||
          (event.key !== "ArrowLeft" && event.key !== "ArrowRight")
        )
          return;
        event.preventDefault();
        onStepResult(event.key === "ArrowLeft" ? -1 : 1);
      }}
    >
      <header>
        <div>
          <p className="eyebrow">{worker ? "Worker" : "Baseline"}</p>
          <h3>{worker ? worker.worker_id : "Prepared baseline"}</h3>
        </div>
        <IconButton
          icon={X}
          size="sm"
          label="Close result summary"
          onClick={onClose}
        />
      </header>
      {grouped && (
        <div
          className="preview-results"
          role="group"
          aria-label="Results at this mark"
        >
          <span role="status">
            {(resultIndex + 1).toLocaleString()} of{" "}
            {resultCount.toLocaleString()} results
          </span>
          <div>
            <IconButton
              icon={ChevronLeft}
              size="sm"
              label="Previous result"
              onClick={() => onStepResult(-1)}
            />
            <IconButton
              ref={nextButton}
              icon={ChevronRight}
              size="sm"
              label="Next result"
              onClick={() => onStepResult(1)}
            />
          </div>
        </div>
      )}
      <p className="preview-description">
        {worker
          ? workerDescription(worker)
          : "The starting code, measured during preparation."}
      </p>
      <p className="preview-meta">
        {worker ? (
          <StatusBadge status={worker.status} />
        ) : (
          <StatusBadge status="idle" label="Prepared" />
        )}
        {worker && (
          <span className="muted">
            {new Date(point.accepted_at).toLocaleString()}
          </span>
        )}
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
