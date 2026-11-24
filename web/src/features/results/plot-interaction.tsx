import {
  Download,
  Keyboard,
  Move,
  Scan,
  SquareDashedMousePointer,
  SquareDashedXCorner,
} from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useId,
  useMemo,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { Button, IconButton, SegmentedControl } from "@/components/ui";
import {
  usePlotViewport,
  type PlotBounds,
  type PlotMode,
  type PlotViewport,
} from "./plot-viewport";

const emptySelection: ReadonlySet<string> = new Set();
const chartSelector = "[data-result-plot]";

export function usePlotInteraction(
  element: HTMLDivElement | null,
  bounds: PlotBounds,
  fit: PlotViewport,
  points: ReadonlyArray<{ id: string }>,
  idsInBox: (box: PlotViewport) => Iterable<string>,
  onInteract: () => void,
) {
  const [selection, setSelection] = useState(emptySelection);
  const selected = useMemo(
    () =>
      selection.size
        ? new Set(
            points
              .filter((point) => selection.has(point.id))
              .map((point) => point.id),
          )
        : emptySelection,
    [points, selection],
  );
  function selectPoint(target: EventTarget, toggle: boolean) {
    const id =
      target instanceof Element
        ? target
            .closest("[data-candidate-id]")
            ?.getAttribute("data-candidate-id")
        : null;
    if (!id) return false;
    if (toggle) {
      setSelection((current) => {
        const next = new Set(current);
        if (!next.delete(id)) next.add(id);
        return next;
      });
    } else {
      setSelection(new Set([id]));
    }
    onInteract();
    return true;
  }

  const { surfaceRef, boxHandlers, cancelBox, ...viewport } = usePlotViewport(
    bounds,
    fit,
    points.length > 0,
    (box, append) => {
      const ids = [...idsInBox(box)];
      if (append && !ids.length) return;
      setSelection((current) => {
        const next = new Set(append ? current : null);
        for (const id of ids) next.add(id);
        return next;
      });
    },
    selectPoint,
    onInteract,
  );
  const clear = () => setSelection(emptySelection);
  const onEscape = useEffectEvent(() => {
    if (!cancelBox()) clear();
  });

  useEffect(() => {
    if (!element) return;
    const document = element.ownerDocument;
    const escape = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.repeat ||
        event.defaultPrevented ||
        document.querySelector(".results-shortcuts:popover-open")
      )
        return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest(".candidate-preview")) return;
      const chart =
        document
          .querySelector("[data-plot-box-active]")
          ?.closest(chartSelector) ??
        document.querySelector(`${chartSelector}:hover`) ??
        target?.closest(chartSelector);
      if (chart !== element) return;
      event.preventDefault();
      onEscape();
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [element]);

  return {
    ...viewport,
    hasSelection: selection.size > 0,
    selected,
    clear,
    surface: {
      ref: surfaceRef,
      "data-plot-mode": viewport.mode,
      ...boxHandlers,
      onClick(event: MouseEvent<SVGGElement>) {
        // The captured mouse and pen gestures already handle hit-testing.
        const source = event.nativeEvent;
        if (
          viewport.mode === "select" &&
          (event.detail === 0 ||
            ("pointerType" in source && source.pointerType === "touch"))
        )
          selectPoint(event.target, event.shiftKey);
      },
      onKeyDown(event: ReactKeyboardEvent<SVGGElement>) {
        if (
          viewport.mode === "select" &&
          event.key === "Enter" &&
          selectPoint(event.target, event.shiftKey)
        ) {
          event.preventDefault();
          event.stopPropagation();
        }
      },
    },
  };
}

export function PlotShortcuts() {
  const id = useId();
  return (
    <>
      <Button size="sm" icon={Keyboard} popoverTarget={id}>
        Shortcuts
      </Button>
      <div
        id={id}
        className="results-shortcuts"
        popover="auto"
        role="region"
        aria-label="Chart shortcuts"
      >
        <strong className="results-shortcuts-title">Chart shortcuts</strong>
        <dl>
          <dt>
            <kbd>Scroll</kbd>
          </dt>
          <dd>Zoom in or out</dd>
          <dt>
            <kbd>Esc</kbd>
          </dt>
          <dd>Cancel the box you’re drawing or clear this chart’s selection</dd>
        </dl>
        <strong>Navigate</strong>
        <dl>
          <dt>
            <kbd>Drag</kbd>
          </dt>
          <dd>Move around the chart</dd>
          <dt>
            <kbd>Shift + Drag</kbd>
          </dt>
          <dd>Draw a box to zoom in</dd>
        </dl>
        <strong>Select points</strong>
        <dl>
          <dt>
            <kbd>Click</kbd>
          </dt>
          <dd>Select one point or line</dd>
          <dt>
            <kbd>Shift + Click</kbd>
          </dt>
          <dd>Select or deselect a point or line</dd>
          <dt>
            <kbd>Drag</kbd>
          </dt>
          <dd>Select only what’s in the box</dd>
          <dt>
            <kbd>Shift + Drag</kbd>
          </dt>
          <dd>Add what’s in the box</dd>
          <dt>
            <kbd>Space + Drag</kbd>
          </dt>
          <dd>Move around the chart</dd>
        </dl>
      </div>
    </>
  );
}

export function PlotToolbar({
  label,
  hasControls,
  mode,
  setMode,
  canReset,
  reset,
  hasSelection,
  selected,
  onExport,
  clear,
  children,
}: {
  children?: ReactNode;
  label: string;
  hasControls: boolean;
  mode: PlotMode;
  setMode: (mode: PlotMode) => void;
  canReset: boolean;
  reset: () => void;
  hasSelection: boolean;
  selected: ReadonlySet<string>;
  onExport: (ids: ReadonlySet<string>) => void;
  clear: () => void;
}) {
  if (!hasControls && !hasSelection) return null;
  return (
    <div className="result-plot-toolbar">
      {hasControls && (
        <div
          className="result-plot-tools"
          role="group"
          aria-label={`${label} controls`}
        >
          <SegmentedControl
            label="Plot tool"
            value={mode}
            onChange={setMode}
            options={[
              { value: "navigate", label: "Navigate", icon: Move },
              {
                value: "select",
                label: "Select points",
                icon: SquareDashedMousePointer,
              },
            ]}
          />
          <div className="result-plot-fit">
            <IconButton
              size="sm"
              icon={Scan}
              label="Reset zoom"
              onClick={reset}
              disabled={!canReset}
            />
          </div>
        </div>
      )}
      {children}
      <div
        className="result-plot-selection-actions"
        role="group"
        aria-label="Selection actions"
      >
        <span className="result-plot-selection-count" role="status">
          {selected.size.toLocaleString()} selected
        </span>
        <IconButton
          size="sm"
          variant="default"
          icon={SquareDashedXCorner}
          label="Clear selection"
          disabled={!hasSelection}
          onClick={clear}
        />
        <Button
          variant={selected.size ? "primary" : "default"}
          size="sm"
          icon={Download}
          aria-label="Export selected CSV"
          title="Export selected CSV"
          disabled={!selected.size}
          onClick={() => onExport(selected)}
        >
          CSV
        </Button>
      </div>
    </div>
  );
}
