import { pointer, select } from "d3-selection";
import { zoom, zoomIdentity, type D3ZoomEvent } from "d3-zoom";
import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type PointerEvent,
} from "react";

export type Range = [number, number];
export type PlotViewport = { x: Range; y?: Range };
export type PlotMode = "zoom" | "select";
type PixelBox = { left: number; right: number; top: number; bottom: number };
type Transform = D3ZoomEvent<SVGGElement, unknown>["transform"];
const clickDistance = 4;

function movedPastClick(
  start: Pick<MouseEvent, "clientX" | "clientY">,
  end: Pick<MouseEvent, "clientX" | "clientY">,
) {
  return (
    Math.hypot(end.clientX - start.clientX, end.clientY - start.clientY) >=
    clickDistance
  );
}

function finite(value: number) {
  return Math.max(-Number.MAX_VALUE, Math.min(Number.MAX_VALUE, value));
}

/** Interpolate without subtracting endpoints that may be at opposite finite extremes. */
export function rangeValue([low, high]: Range, fraction: number) {
  const halfSpan = high / 2 - low / 2;
  return finite(
    fraction < 0
      ? low + halfSpan * fraction * 2
      : fraction > 1
        ? high + halfSpan * (fraction - 1) * 2
        : low * (1 - fraction) + high * fraction,
  );
}

function subrange(range: Range, start: number, end: number): Range {
  const next: Range = [rangeValue(range, start), rangeValue(range, end)];
  return next[0] < next[1] ? next : range;
}

export function paddedRange([low, high]: Range, padding: number): Range {
  if (low < high) return subrange([low, high], -padding, 1 + padding);
  const delta = Math.abs(low) * 0.1 || 1;
  return [finite(low - delta), finite(high + delta)];
}

export function usePlotViewport(
  { left, right, top, bottom }: PixelBox,
  fit: PlotViewport,
  hasPoints: boolean,
  onSelect: (box: PlotViewport) => void,
  onShiftClick: (target: EventTarget) => void,
  onInteract: () => void,
) {
  const surfaceRef = useRef<SVGGElement>(null);
  const boxRef = useRef<SVGRectElement>(null);
  const drag = useRef<{
    pointerId: number;
    start: [number, number];
    clientX: number;
    clientY: number;
    target: EventTarget;
    moved: boolean;
  } | null>(null);
  const [mode, setMode] = useState<PlotMode>("zoom");
  const [custom, setCustom] = useState<PlotViewport | null>(null);
  const view = custom ?? fit;
  const startView = useEffectEvent(() => view);
  const interact = useEffectEvent(onInteract);
  const hasSurface = hasPoints || custom !== null;

  useEffect(() => {
    if (!hasSurface || !surfaceRef.current) return;
    const layer = select<SVGGElement, unknown>(surfaceRef.current);
    let active = true;
    let frame = 0;
    let pending: PlotViewport | undefined;
    let origin: { view: PlotViewport; transform: Transform } | undefined;
    const behavior = zoom<SVGGElement, unknown>()
      .extent([
        [left, top],
        [right, bottom],
      ])
      .scaleExtent([1 / 16, 10_000])
      .clickDistance(clickDistance)
      .filter((event: MouseEvent | TouchEvent) => {
        if (event.type === "wheel") return !drag.current;
        if ("touches" in event) return event.touches.length > 1;
        return event.button === 0 && !event.ctrlKey && !event.shiftKey;
      })
      .wheelDelta(
        (event) =>
          -event.deltaY *
          (event.deltaMode === 1 ? 0.025 : event.deltaMode ? 0.5 : 0.002),
      )
      .on(
        "start",
        ({ sourceEvent, transform }: D3ZoomEvent<SVGGElement, unknown>) => {
          if (active && sourceEvent) origin = { view: startView(), transform };
        },
      )
      .on("zoom", ({ transform }: D3ZoomEvent<SVGGElement, unknown>) => {
        if (!active || !origin) return;
        const { view, transform: from } = origin;
        if (!pending) interact();
        pending = {
          x: subrange(
            view.x,
            (from.applyX(transform.invertX(left)) - left) / (right - left),
            (from.applyX(transform.invertX(right)) - left) / (right - left),
          ),
          y:
            view.y &&
            subrange(
              view.y,
              (bottom - from.applyY(transform.invertY(bottom))) /
                (bottom - top),
              (bottom - from.applyY(transform.invertY(top))) / (bottom - top),
            ),
        };
        if (!frame) {
          frame = requestAnimationFrame(() => {
            frame = 0;
            if (pending) setCustom(pending);
          });
        }
      })
      .on("end", ({ sourceEvent }: D3ZoomEvent<SVGGElement, unknown>) => {
        if (!active || !sourceEvent) return;
        origin = undefined;
        cancelAnimationFrame(frame);
        frame = 0;
        if (pending) setCustom(pending);
        pending = undefined;
        layer.call(behavior.transform, zoomIdentity);
      });
    layer.call(behavior).on("dblclick.zoom", null);
    layer.call(behavior.transform, zoomIdentity);
    return () => {
      active = false;
      cancelAnimationFrame(frame);
      layer.on(".zoom", null);
    };
  }, [hasSurface, left, right, top, bottom]);

  function position(event: PointerEvent<SVGGElement>): [number, number] {
    const [x, y] = pointer(event.nativeEvent, event.currentTarget);
    return [
      Math.max(left, Math.min(right, x)),
      Math.max(top, Math.min(bottom, y)),
    ];
  }

  function boxBounds(start: [number, number], end: [number, number]) {
    return {
      x1: Math.min(start[0], end[0]),
      x2: Math.max(start[0], end[0]),
      y1: view.y ? Math.min(start[1], end[1]) : top,
      y2: view.y ? Math.max(start[1], end[1]) : bottom,
    };
  }

  function cancelBox() {
    const active = drag.current;
    if (!active) return;
    drag.current = null;
    boxRef.current?.setAttribute("visibility", "hidden");
    const surface = surfaceRef.current;
    if (surface?.hasPointerCapture(active.pointerId))
      surface.releasePointerCapture(active.pointerId);
  }

  return {
    surfaceRef,
    boxRef,
    mode,
    view,
    zoomed: custom !== null,
    cancelBox,
    setMode(next: PlotMode) {
      cancelBox();
      onInteract();
      setMode(next);
    },
    boxHandlers: {
      onPointerDown(event: PointerEvent<SVGGElement>) {
        if (!hasPoints || !event.shiftKey || event.button !== 0 || drag.current)
          return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = {
          pointerId: event.pointerId,
          start: position(event),
          clientX: event.clientX,
          clientY: event.clientY,
          target: event.target,
          moved: false,
        };
        onInteract();
      },
      onPointerMove(event: PointerEvent<SVGGElement>) {
        const active = drag.current;
        if (active?.pointerId !== event.pointerId || !boxRef.current) return;
        if (!active.moved) {
          if (!movedPastClick(active, event)) return;
          active.moved = true;
        }
        const { x1, x2, y1, y2 } = boxBounds(active.start, position(event));
        select(boxRef.current)
          .attr("x", x1)
          .attr("y", y1)
          .attr("width", x2 - x1)
          .attr("height", y2 - y1)
          .attr("visibility", "visible");
      },
      onPointerUp(event: PointerEvent<SVGGElement>) {
        const active = drag.current;
        if (active?.pointerId !== event.pointerId) return;
        cancelBox();
        // Pointer capture sends the release to the plot, so use the pressed
        // element for a Shift-click. A narrow or long drag is still a drag.
        if (
          mode === "select" &&
          !active.moved &&
          !movedPastClick(active, event)
        ) {
          onShiftClick(active.target);
          return;
        }
        const { x1, x2, y1, y2 } = boxBounds(active.start, position(event));
        if (x2 - x1 < 4 || y2 - y1 < 4) return;
        const box: PlotViewport = {
          x: [
            rangeValue(view.x, (x1 - left) / (right - left)),
            rangeValue(view.x, (x2 - left) / (right - left)),
          ],
          y: view.y && [
            rangeValue(view.y, (bottom - y2) / (bottom - top)),
            rangeValue(view.y, (bottom - y1) / (bottom - top)),
          ],
        };
        if (mode === "select") onSelect(box);
        else if (box.x[0] < box.x[1] && (!box.y || box.y[0] < box.y[1]))
          setCustom(box);
      },
      onLostPointerCapture(event: PointerEvent<SVGGElement>) {
        if (drag.current?.pointerId === event.pointerId) cancelBox();
      },
    },
    reset() {
      cancelBox();
      onInteract();
      setCustom(null);
    },
  };
}
