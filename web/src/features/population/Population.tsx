import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  getBezierPath,
  Position,
  ViewportPortal,
  type Edge,
  type Node,
  type Viewport,
} from "@xyflow/react";
import { ChevronRight, Search } from "lucide-react";
import type { Snapshot } from "@evo/protocol";
import {
  matchesWorkerText,
  metricFilterExample,
  populationFilterMetrics,
  type MetricFilter,
} from "@evo/domain/population-filter";
import { workerDescription } from "@evo/domain/worker";
import {
  FlowCanvas,
  activateFocusedNode,
  useNodeMeasurements,
} from "@/components/FlowCanvas";
import {
  Badge,
  Button,
  SegmentedControl,
  Select,
  StatusBadge,
} from "@/components/ui";
import { frontier, resultPoints, terminal } from "@/lib/model";
import { workerState } from "@/lib/status";
import { candidateNodeTypes, type CandidateGraphNode } from "./CandidateNode";
import { MetricFilterField } from "./MetricFilterField";
import { PopulationGraph } from "./population-graph";
import { PopulationOverview, type OverviewCard } from "./PopulationOverview";

type Filter = "all" | "active" | "frontier";
type FilterMode = "text" | "metrics";
type PopulationNode = CandidateGraphNode | Node<Record<string, never>, "group">;
const mobileCanvasQuery = "(max-width: 650px)";
const compactZoom = 0.12;
const fixedNodeWidth = 264;
const overviewBoundsId = "overview-bounds";
const noEdges: Edge[] = [];
const inheritanceEdgeOptions = {
  focusable: false,
  selectable: false,
  interactionWidth: 0,
};

export const Population = memo(function Population({
  snapshot,
  selected,
  onSelect,
  refreshForSearch,
}: {
  snapshot: Snapshot;
  selected: string | null;
  onSelect: (id: string) => void;
  refreshForSearch: () => Promise<boolean>;
}) {
  const [textDraft, setTextDraft] = useState("");
  const [search, setSearch] = useState(""),
    [filter, setFilter] = useState<Filter>("all"),
    [collapsed, setCollapsed] = useState(new Set<string>());
  const [filterMode, setFilterMode] = useState<FilterMode>("text");
  const [metricFilter, setMetricFilter] = useState<MetricFilter | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState("");
  const query = filterMode === "text" ? search.toLowerCase() : "";
  const branchFilter = filterMode === "text" ? filter : "all";
  const appliedMetrics = filterMode === "metrics" ? metricFilter : null;
  const [mobile, setMobile] = useState(
    () => window.matchMedia(mobileCanvasQuery).matches,
  );
  const canvas = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState<Viewport>();
  const [canvasSize, setCanvasSize] = useState<{
    width: number;
    height: number;
  }>();

  async function applySearch(apply: () => void) {
    if (searching) return;
    setSearching(true);
    setSearchError("");
    try {
      if (await refreshForSearch()) apply();
      else
        setSearchError(
          "The displayed research changed. Submit the filter again.",
        );
    } catch (error) {
      setSearchError(error instanceof Error ? error.message : String(error));
    } finally {
      setSearching(false);
    }
  }

  useEffect(() => {
    const media = window.matchMedia(mobileCanvasQuery);
    const update = () => setMobile(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  const { workers, research, task } = snapshot;
  const metrics = useMemo(
    () => populationFilterMetrics(task),
    [task.primary, task.auxiliary],
  );
  const graph = useMemo(() => new PopulationGraph(workers), [workers]);
  const pf = useMemo(
    () =>
      new Set(
        frontier(resultPoints({ research, workers, task }), task.primary).map(
          (point) => point.id,
        ),
      ),
    [research, workers, task],
  );
  const highlighted = useMemo(
    () => graph.ancestorIds(selected ? [selected] : []),
    [graph, selected],
  );
  const collapseEnabled = !appliedMetrics && !query && branchFilter === "all";
  const shown = useMemo(() => {
    if (appliedMetrics) return workers.filter(appliedMetrics.matches);
    if (collapseEnabled) {
      if (!collapsed.size) return workers;
      const hidden = graph.descendantIds(collapsed);
      return workers.filter((worker) => !hidden.has(worker.worker_id));
    }
    const matched = workers.filter(
      (w) =>
        (!query || matchesWorkerText(w, query)) &&
        (branchFilter === "all" ||
          (branchFilter === "active" && !terminal.has(w.status)) ||
          (branchFilter === "frontier" && pf.has(w.worker_id))),
    );
    if (matched.length === workers.length) return workers;
    const ids = graph.ancestorIds(matched.map((w) => w.worker_id));
    return workers.filter((worker) => ids.has(worker.worker_id));
  }, [
    workers,
    appliedMetrics,
    graph,
    query,
    branchFilter,
    collapseEnabled,
    collapsed,
    pf,
  ]);
  const toggle = useCallback(
    (id: string) =>
      setCollapsed((current) => {
        const next = new Set(current);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      }),
    [],
  );
  const large = shown.length >= 500;
  const compact =
    large && (!viewport || viewport.zoom < compactZoom || !canvasSize);
  useEffect(() => {
    if (!large || mobile || !canvas.current) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) {
        const { width, height } = entry.contentRect;
        setCanvasSize({ width, height });
      }
    });
    observer.observe(canvas.current);
    return () => observer.disconnect();
  }, [large, mobile]);
  const candidates = useMemo(() => [undefined, ...shown], [shown]);
  const visibleIds = useMemo(
    () =>
      collapseEnabled
        ? undefined
        : new Set(candidates.map((worker) => worker?.worker_id ?? "baseline")),
    [candidates, collapseEnabled],
  );
  const { measurements, onNodesChange } = useNodeMeasurements<PopulationNode>();
  const sizes = useMemo(() => {
    if (!large) return measurements;
    return Object.fromEntries(
      candidates.map((worker) => {
        const primary = (worker ? worker.result : research.baseline.result)
          ?.primary;
        return [
          worker?.worker_id ?? "baseline",
          {
            width: fixedNodeWidth,
            height: primary
              ? 125 + 26 * Math.min(Object.keys(primary).length, 5)
              : 150,
          },
        ];
      }),
    );
  }, [large, measurements, research.baseline, candidates]);
  const positions = useMemo(
    () => graph.positions(sizes, visibleIds),
    [graph, sizes, visibleIds],
  );
  const layoutKey = useMemo(() => {
    if (!large || mobile) return undefined;
    // Both render modes use the same geometry. Fit only when a card moves
    // or changes size, even when live events replace the record objects.
    return candidates
      .map((worker) => {
        const id = worker?.worker_id ?? "baseline";
        const { x, y } = positions.get(id)!;
        return `${id}:${x}:${y}:${sizes[id]!.height}`;
      })
      .join(",");
  }, [large, mobile, candidates, positions, sizes]);
  const evaluating = snapshot.evaluation_queue?.length
    ? snapshot.evaluation_queue
    : undefined;
  const overviewLayout = useMemo(() => {
    if (!large || mobile) return null;
    let width = 0;
    let height = 0;
    const outlines: string[] = [];
    const cards = candidates.map((worker): OverviewCard => {
      const id = worker?.worker_id ?? "baseline";
      const { x, y } = positions.get(id)!;
      const size = sizes[id]!;
      width = Math.max(width, x + size.width);
      height = Math.max(height, y + size.height);
      outlines.push(`M${x},${y}h${size.width}v${size.height}h${-size.width}Z`);
      return { id, label: workerDescription(worker), x, y, ...size };
    });
    return { cards, outline: outlines.join(" "), bounds: { width, height } };
  }, [large, mobile, candidates, positions, sizes]);
  const miniOutline = overviewLayout?.outline;
  const miniSelection =
    overviewLayout && selected ? positions.get(selected) : undefined;
  const miniSelectedSize =
    miniSelection && selected ? sizes[selected] : undefined;
  const renderMiniOverview = useCallback(
    ({ id }: { id: string }) =>
      id === overviewBoundsId && (
        <>
          <path d={miniOutline} className="react-flow__minimap-node" />
          {miniSelectedSize && (
            <rect
              {...miniSelection}
              {...miniSelectedSize}
              className="react-flow__minimap-node minimap-selected"
            />
          )}
        </>
      ),
    [miniOutline, miniSelection, miniSelectedSize],
  );
  const nodes = useMemo(() => {
    if (mobile) return [];
    const rendered: PopulationNode[] = [];
    let visible = candidates;
    if (overviewLayout) {
      // Fit and the minimap need the whole tree bounds at every zoom level.
      const { bounds } = overviewLayout;
      rendered.push({
        id: overviewBoundsId,
        type: "group",
        position: { x: 0, y: 0 },
        data: {},
        ...bounds,
        measured: bounds,
        style: { visibility: "hidden", pointerEvents: "none" },
        focusable: false,
        selectable: false,
      });
      if (compact || !viewport || !canvasSize) return rendered;
      // Keep a screen-space margin so a short pan can reveal already
      // mounted cards. React Flow only receives this part of the tree.
      const margin = 120;
      const { x, y, zoom } = viewport;
      const left = (-x - margin) / zoom;
      const top = (-y - margin) / zoom;
      const right = (canvasSize.width - x + margin) / zoom;
      const bottom = (canvasSize.height - y + margin) / zoom;
      visible = candidates.filter((worker) => {
        const id = worker?.worker_id ?? "baseline";
        const { x, y } = positions.get(id)!;
        const { width, height } = sizes[id]!;
        return (
          x <= right && x + width >= left && y <= bottom && y + height >= top
        );
      });
    }
    const waiting = new Set(evaluating);
    for (const worker of visible) {
      const id = worker?.worker_id ?? "baseline";
      rendered.push({
        id,
        type: "candidate",
        position: positions.get(id)!,
        selected: selected === id,
        measured: sizes[id],
        ...(large && { ...sizes[id], ariaLabel: workerDescription(worker) }),
        data: {
          worker,
          baseline: worker ? undefined : research.baseline,
          waitingForEvaluation: waiting.has(id),
          selected: selected === id,
          pf: pf.has(id),
          collapsed: collapsed.has(id),
          descendantCount: graph.descendantCount(id),
          collapseEnabled,
          toggle: () => toggle(id),
          fixedSize: large,
        },
      });
    }
    return rendered;
  }, [
    mobile,
    evaluating,
    candidates,
    positions,
    selected,
    sizes,
    large,
    research.baseline,
    pf,
    collapsed,
    graph,
    collapseEnabled,
    toggle,
    overviewLayout,
    compact,
    viewport,
    canvasSize,
  ]);
  const edges: Edge[] = useMemo(
    () =>
      large || mobile
        ? noEdges
        : shown.flatMap((worker) => {
            const parent = worker.parent_worker_id ?? "baseline";
            if (visibleIds && !visibleIds.has(parent)) return [];
            return [
              {
                id: "edge-" + worker.worker_id,
                source: parent,
                target: worker.worker_id,
                className: highlighted.has(worker.worker_id)
                  ? "edge-highlighted"
                  : undefined,
              },
            ];
          }),
    [large, mobile, shown, visibleIds, highlighted],
  );
  // These links have no hit targets. Draw the large forest in one SVG path
  // inside React Flow's viewport rather than mounting a component per edge.
  const paths = useMemo(() => {
    const result = new Map<string, string>();
    if (!large || mobile) return result;
    for (const worker of shown) {
      const id = worker.worker_id;
      const parent = worker.parent_worker_id ?? "baseline";
      const source = positions.get(parent);
      const sourceSize = sizes[parent];
      const target = positions.get(id);
      const targetSize = sizes[id];
      if (!source || !sourceSize || !target || !targetSize) continue;
      result.set(
        id,
        getBezierPath({
          sourceX: source.x + sourceSize.width,
          sourceY: source.y + sourceSize.height / 2,
          sourcePosition: Position.Right,
          targetX: target.x,
          targetY: target.y + targetSize.height / 2,
          targetPosition: Position.Left,
        })[0],
      );
    }
    return result;
  }, [large, mobile, shown, sizes, positions]);
  const allLinks = useMemo(() => [...paths.values()].join(" "), [paths]);
  const selectedLinks = useMemo(
    () => [...highlighted].map((id) => paths.get(id)).join(" "),
    [highlighted, paths],
  );
  return (
    <section className="population-panel card">
      <div className="population-toolbar">
        <div className="population-query">
          <SegmentedControl
            value={filterMode}
            label="Worker search mode"
            options={[
              { value: "text", label: "Text" },
              { value: "metrics", label: "Metrics" },
            ]}
            onChange={setFilterMode}
          />
          {filterMode === "text" ? (
            <form
              className="population-text-filter"
              onSubmit={(event) => {
                event.preventDefault();
                void applySearch(() => setSearch(textDraft));
              }}
            >
              <label className="search">
                <Search aria-hidden />
                <input
                  type="search"
                  aria-label="Search workers"
                  placeholder="Search proposal descriptions…"
                  value={textDraft}
                  onChange={(event) => setTextDraft(event.target.value)}
                />
              </label>
              <Button type="submit" disabled={searching}>
                {searching ? "Searching…" : "Search"}
              </Button>
            </form>
          ) : (
            <MetricFilterField
              metrics={metrics}
              example={metricFilterExample(
                metrics[0],
                research.baseline.result,
              )}
              applied={metricFilter}
              searching={searching}
              onApply={(filter) =>
                void applySearch(() => setMetricFilter(filter))
              }
            />
          )}
          {searchError && <div role="alert">{searchError}</div>}
        </div>
        {filterMode === "text" && (
          <Select
            aria-label="Filter population"
            value={filter}
            onChange={(e) => setFilter(e.target.value as Filter)}
          >
            <option value="all">All workers</option>
            <option value="active">Active branches</option>
            <option value="frontier">Frontier branches</option>
          </Select>
        )}
        {appliedMetrics ? (
          <div className="population-count" role="status">
            <Badge tone={shown.length ? "accent" : "neutral"}>
              <b>{shown.length}</b> {shown.length === 1 ? "match" : "matches"}
            </Badge>
          </div>
        ) : (
          <div className="population-count" aria-label="Population summary">
            <Badge tone="neutral">
              <b>{workers.length}</b> workers
            </Badge>
            <Badge tone="accent">
              <b>{pf.size}</b> on frontier
            </Badge>
          </div>
        )}
      </div>
      {!mobile && (
        <FlowCanvas
          className="population-canvas"
          label="Population inheritance canvas"
          canvasRef={canvas}
          minZoom={0.003}
          staticGrid
          layoutKey={layoutKey}
          minimapNode={overviewLayout ? renderMiniOverview : undefined}
          defaultEdgeOptions={inheritanceEdgeOptions}
          nodes={nodes}
          onNodesChange={large ? undefined : onNodesChange}
          onlyRenderVisibleElements={large}
          onMove={large ? (_, view) => setViewport(view) : undefined}
          edges={edges}
          nodeTypes={candidateNodeTypes}
          onNodeClick={(_, node) => {
            if (node.type === "candidate") onSelect(node.id);
          }}
          onKeyDown={(event) => activateFocusedNode(event, onSelect)}
        >
          {large && (
            <ViewportPortal>
              <svg
                className="population-links"
                width="1"
                height="1"
                aria-hidden
              >
                <path className="react-flow__edge-path" d={allLinks} />
                <path className="population-selected-links" d={selectedLinks} />
              </svg>
            </ViewportPortal>
          )}
          {compact && overviewLayout && (
            <PopulationOverview
              cards={overviewLayout.cards}
              frontier={pf}
              selected={selected}
              onSelect={onSelect}
            />
          )}
        </FlowCanvas>
      )}
      {mobile && (
        <ul className="mobile-worker-list" aria-label="Workers and baseline">
          <li>
            <button type="button" onClick={() => onSelect("baseline")}>
              <strong>Baseline</strong>
              <code>{snapshot.task.base_branch}</code>
              <ChevronRight aria-hidden />
            </button>
          </li>
          {shown.map((w) => {
            const state = workerState(snapshot, w);
            return (
              <li key={w.worker_id}>
                <button type="button" onClick={() => onSelect(w.worker_id)}>
                  <strong>{workerDescription(w)}</strong>
                  <code>{w.worker_id}</code>
                  <StatusBadge status={state.status} label={state.label} />
                  <ChevronRight aria-hidden />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <div className="tree-legend">
        <span>
          <i className="legend-edge" aria-hidden /> Code inheritance
        </span>
        <span>
          <i className="legend-edge highlighted" aria-hidden /> Selected lineage
        </span>
        <span>
          <i className="legend-frontier" aria-hidden /> Pareto frontier
        </span>
        {!mobile && <span>One generation per column</span>}
      </div>
    </section>
  );
});
