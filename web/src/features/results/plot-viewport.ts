import { pointer, select } from "d3-selection";
import { zoom, zoomIdentity, type D3ZoomEvent } from "d3-zoom";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type PointerEvent,
} from "react";

export type Range = [number, number];
export type PlotViewport = { x: Range; y?: Range };
export type PlotMode = "navigate" | "select";
export type PlotBounds = {
  left: number;
  right: number;
  top: number;
  bottom: number;
};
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
  { left, right, top, bottom }: PlotBounds,
  fit: PlotViewport,
  hasPoints: boolean,
  onSelect: (box: PlotViewport, append: boolean) => void,
  onPointClick: (target: EventTarget, toggle: boolean) => void,
  onInteract: () => void,
) {
  const surfaceRef = useRef<SVGGElement>(null);
  const boxRef = useRef<SVGRectElement>(null);
  const resetGesture = useRef<((fit: PlotViewport) => void) | undefined>(
    undefined,
  );
  const drag = useRef<{
    pointerId: number;
    start: [number, number];
    clientX: number;
    clientY: number;
    target: EventTarget;
    append: boolean;
    moved: boolean;
  } | null>(null);
  const space = useRef<{
    target: Element | null;
    toggle: boolean;
    used: boolean;
    activatesButton: boolean;
  } | null>(null);
  const [mode, setMode] = useState<PlotMode>("navigate");
  const [custom, setCustom] = useState<PlotViewport | null>(null);
  const view = custom ?? fit;
  const startView = useEffectEvent(() => view);
  const interact = useEffectEvent(onInteract);
  const activatePoint = useEffectEvent(onPointClick);
  const hasSurface = hasPoints || custom !== null;

  const cancelBox = useCallback(() => {
    const active = drag.current;
    if (!active) return false;
    drag.current = null;
    boxRef.current?.setAttribute("visibility", "hidden");
    const surface = surfaceRef.current;
    surface?.removeAttribute("data-plot-box-active");
    if (surface?.hasPointerCapture(active.pointerId))
      surface.releasePointerCapture(active.pointerId);
    return true;
  }, []);

  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface || mode !== "select" || !hasSurface) return;
    const release = () => {
      space.current = null;
      surface.removeAttribute("data-space-pan");
    };
    const keyDown = (event: KeyboardEvent) => {
      if (
        event.key !== " " ||
        event.defaultPrevented ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        !(event.target instanceof Element)
      )
        return;
      const focused = surface.contains(event.target);
      if (
        !focused &&
        (!surface.matches(":hover") ||
          event.target.closest(
            "[data-plot-mode], input, textarea, select, [contenteditable]",
          ))
      )
        return;
      // A toolbar button may still have focus after choosing Select points.
      // Let Space activate it normally unless the key is used for a drag.
      const activatesButton =
        !focused && event.target.closest("button") !== null;
      if (!activatesButton) event.preventDefault();
      if (focused) event.stopPropagation();
      if (event.repeat) return;
      space.current = {
        target: focused ? event.target : null,
        toggle: event.shiftKey,
        used: false,
        activatesButton,
      };
      surface.setAttribute("data-space-pan", "");
    };
    const keyUp = (event: KeyboardEvent) => {
      const pressed = space.current;
      if (event.key !== " " || !pressed) return;
      if (pressed.used || !pressed.activatesButton) event.preventDefault();
      release();
      // Space alone still activates the focused point. A mouse gesture
      // consumes the press even if the pointer did not move.
      if (
        !pressed.used &&
        pressed.target &&
        pressed.target === document.activeElement
      )
        activatePoint(pressed.target, pressed.toggle);
    };
    document.addEventListener("keydown", keyDown, true);
    document.addEventListener("keyup", keyUp, true);
    window.addEventListener("blur", release);
    return () => {
      release();
      document.removeEventListener("keydown", keyDown, true);
      document.removeEventListener("keyup", keyUp, true);
      window.removeEventListener("blur", release);
    };
  }, [hasSurface, mode]);

  useEffect(() => {
    if (!hasSurface || !surfaceRef.current) return;
    const layer = select<SVGGElement, unknown>(surfaceRef.current);
    let active = true;
    let frame = 0;
    let pending: PlotViewport | undefined;
    let origin: { view: PlotViewport; transform: Transform } | undefined;
    const cancelFrame = () => {
      cancelAnimationFrame(frame);
      frame = 0;
    };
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
        return (
          event.button === 0 &&
          !event.ctrlKey &&
          (mode === "select" ? space.current !== null : !event.shiftKey)
        );
      })
      .wheelDelta(
        (event) =>
          -event.deltaY *
          (event.deltaMode === 1 ? 0.025 : event.deltaMode ? 0.5 : 0.002),
      )
      .on(
        "start",
        ({ sourceEvent, transform }: D3ZoomEvent<SVGGElement, unknown>) => {
          if (!active || !sourceEvent) return;
          if (sourceEvent.type === "mousedown" && space.current)
            space.current.used = true;
          origin = { view: startView(), transform };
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
        cancelFrame();
        if (pending) setCustom(pending);
        pending = undefined;
        layer.call(behavior.transform, zoomIdentity);
      });
    layer.call(behavior).on("dblclick.zoom", null);
    layer.call(behavior.transform, zoomIdentity);
    resetGesture.current = (fit) => {
      // A wheel gesture can still be open after the Reset button is pressed.
      // Discard its queued view and rebase any further input on the fitted view.
      const continuing = origin !== undefined;
      origin = undefined;
      pending = undefined;
      cancelFrame();
      layer.call(behavior.transform, zoomIdentity);
      if (continuing) origin = { view: fit, transform: zoomIdentity };
    };
    return () => {
      active = false;
      cancelBox();
      cancelFrame();
      resetGesture.current = undefined;
      layer.on(".zoom", null);
    };
  }, [hasSurface, left, right, top, bottom, mode, cancelBox]);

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

  function cancelPointer(event: PointerEvent<SVGGElement>) {
    if (drag.current?.pointerId === event.pointerId) cancelBox();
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
        if (
          !hasPoints ||
          event.button !== 0 ||
          event.ctrlKey ||
          event.pointerType === "touch" ||
          space.current ||
          drag.current ||
          (mode === "navigate" && !event.shiftKey)
        )
          return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = {
          pointerId: event.pointerId,
          start: position(event),
          clientX: event.clientX,
          clientY: event.clientY,
          target: event.target,
          append: event.shiftKey,
          moved: false,
        };
        event.currentTarget.setAttribute("data-plot-box-active", "");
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
        // Captured releases target the plot. A click uses the element under
        // the original press, and a narrow drag stays a drag.
        if (
          mode === "select" &&
          !active.moved &&
          !movedPastClick(active, event)
        ) {
          onPointClick(active.target, active.append);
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
        if (mode === "select") onSelect(box, active.append);
        else if (box.x[0] < box.x[1] && (!box.y || box.y[0] < box.y[1]))
          setCustom(box);
      },
      onPointerCancel: cancelPointer,
      onLostPointerCapture: cancelPointer,
    },
    reset() {
      cancelBox();
      resetGesture.current?.(fit);
      onInteract();
      setCustom(null);
    },
  };
}
