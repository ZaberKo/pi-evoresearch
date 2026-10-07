import { useMemo, useState } from "react";
import type { Edge } from "@xyflow/react";
import { ChevronRight, Search } from "lucide-react";
import type { Snapshot } from "@evo/protocol";
import { workerDescription } from "@evo/domain/worker";
import {
  FlowCanvas,
  activateFocusedNode,
  useMeasuredNodes,
} from "@/components/FlowCanvas";
import { Badge, StatusBadge } from "@/components/ui";
import { frontier, resultPoints, terminal } from "@/lib/model";
import { workerState } from "@/lib/status";
import { candidateNodeTypes, type CandidateGraphNode } from "./CandidateNode";
import { PopulationGraph } from "./population-graph";

type Filter = "all" | "active" | "frontier";

export function Population({
  snapshot,
  selected,
  onSelect,
}: {
  snapshot: Snapshot;
  selected: string | null;
  onSelect: (id: string) => void;
}) {
  const [search, setSearch] = useState(""),
    [filter, setFilter] = useState<Filter>("all"),
    [collapsed, setCollapsed] = useState(new Set<string>());
  const workers = snapshot.workers;
  const graph = useMemo(() => new PopulationGraph(workers), [workers]);
  const pf = new Set(
    frontier(resultPoints(snapshot), snapshot.task.primary).map(
      (point) => point.id,
    ),
  );
  const highlighted = selected ? graph.ancestors(selected) : new Set<string>();
  const visible = useMemo(() => {
    const matched = workers.filter(
      (w) =>
        (!search ||
          [w.worker_id, workerDescription(w), w.assignment.content].some((v) =>
            v.toLowerCase().includes(search.toLowerCase()),
          )) &&
        (filter === "all" ||
          (filter === "active" && !terminal.has(w.status)) ||
          (filter === "frontier" && pf.has(w.worker_id))),
    );
    const ids = new Set<string>(["baseline"]);
    for (const w of matched)
      for (const id of graph.ancestors(w.worker_id)) ids.add(id);
    if (!search && filter === "all")
      for (const w of workers) {
        const parents = graph.ancestors(w.worker_id);
        parents.delete(w.worker_id);
        if ([...parents].some((parent) => collapsed.has(parent))) {
          ids.delete(w.worker_id);
        }
      }
    return ids;
  }, [workers, graph, search, filter, collapsed]);
  const toggle = (id: string) => () =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const collapseEnabled = !search && filter === "all";
  const positions = graph.positions();
  const shown = workers.filter((w) => visible.has(w.worker_id));
  const nodes: CandidateGraphNode[] = [
    {
      id: "baseline",
      type: "candidate",
      position: positions.get("baseline")!,
      selected: selected === "baseline",
      data: {
        baseline: snapshot.research.baseline,
        selected: selected === "baseline",
        pf: pf.has("baseline"),
        collapsed: collapsed.has("baseline"),
        descendantCount: graph.descendantCount("baseline"),
        collapseEnabled,
        toggle: toggle("baseline"),
      },
    },
    ...shown.map((w) => ({
      id: w.worker_id,
      type: "candidate" as const,
      position: positions.get(w.worker_id) ?? { x: 300, y: 0 },
      selected: selected === w.worker_id,
      data: {
        worker: w,
        waitingForEvaluation: snapshot.evaluation_queue?.includes(w.worker_id),
        selected: selected === w.worker_id,
        pf: pf.has(w.worker_id),
        collapsed: collapsed.has(w.worker_id),
        descendantCount: graph.descendantCount(w.worker_id),
        collapseEnabled,
        toggle: toggle(w.worker_id),
      },
    })),
  ];
  const flow = useMeasuredNodes(nodes);
  const measuredPositions = graph.positions(flow.measurements);
  const measuredNodes = flow.nodes.map((node) => ({
    ...node,
    position: measuredPositions.get(node.id)!,
  }));
  const edges: Edge[] = shown.map((w) => ({
    id: "edge-" + w.worker_id,
    source: w.parent_worker_id ?? "baseline",
    target: w.worker_id,
    className: highlighted.has(w.worker_id) ? "edge-highlighted" : undefined,
  }));
  return (
    <section className="population-panel card">
      <div className="population-toolbar">
        <label className="search">
          <Search aria-hidden />
          <input
            type="search"
            aria-label="Search workers"
            placeholder="Search proposals or worker IDs…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        <select
          aria-label="Filter population"
          value={filter}
          onChange={(e) => setFilter(e.target.value as Filter)}
        >
          <option value="all">All workers</option>
          <option value="active">Active branches</option>
          <option value="frontier">Frontier branches</option>
        </select>
        <div className="population-count" aria-label="Population summary">
          <Badge tone="neutral">
            <b>{workers.length}</b> workers
          </Badge>
          <Badge tone="accent">
            <b>{pf.size}</b> on frontier
          </Badge>
        </div>
      </div>
      <FlowCanvas
        className="population-canvas"
        label="Population inheritance canvas"
        nodes={measuredNodes}
        onNodesChange={flow.onNodesChange}
        edges={edges}
        nodeTypes={candidateNodeTypes}
        onNodeClick={(_, node) => onSelect(node.id)}
        onKeyDown={(event) => activateFocusedNode(event, onSelect)}
      />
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
      </div>
    </section>
  );
}
