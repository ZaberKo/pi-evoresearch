import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Panel } from "@xyflow/react";
import { ChevronRight, Layers3 } from "lucide-react";
import type { Snapshot } from "@evo/protocol";
import {
  FlowCanvas,
  activateFocusedNode,
  useNodeMeasurements,
} from "@/components/FlowCanvas";
import { SectionHeading, StatusBadge, Switch } from "@/components/ui";
import { AgentConversation } from "./AgentConversation";
import { AgentIdentity, agentNodeTypes } from "./AgentCard";
import {
  delegationGraph,
  fitRecentAgents,
  savedWorkerLimit,
  type AgentGraphNode,
} from "./delegation";
import "./agents.css";

export function Agents({
  snapshot,
  selected,
  onSelect,
  readonly,
  historical,
  navigating,
  children,
}: {
  snapshot: Snapshot;
  selected: string | null;
  onSelect: (target: string | null) => void;
  readonly: boolean;
  historical: boolean;
  navigating: boolean;
  children: ReactNode;
}) {
  const [includeSaved, setIncludeSaved] = useState(false);
  useEffect(() => {
    if (!selected) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") onSelect(null);
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [selected, onSelect]);
  const graph = useMemo(
    () => delegationGraph(snapshot, selected, includeSaved),
    [snapshot, selected, includeSaved],
  );
  const { measurements, onNodesChange } = useNodeMeasurements<AgentGraphNode>();
  const nodes = useMemo(
    () =>
      graph.nodes.map((node) => ({ ...node, measured: measurements[node.id] })),
    [graph.nodes, measurements],
  );
  const cutoff =
    graph.hidden > 0
      ? `${graph.hidden} older ${graph.hidden === 1 ? "Worker" : "Workers"} hidden`
      : null;
  return (
    <section className="agents-page">
      <SectionHeading
        eyebrow="Delegation"
        title="Agents"
        description={
          <>
            Researcher → Worker → Reviewer. Select an Agent to open its
            conversation; code ancestry lives in Population.
            {!includeSaved &&
              " Saved Agents include completed, abandoned, cancelled, failed and interrupted Workers and their reviews."}
            {graph.openedOlder &&
              " The opened historical branch is also included."}
            {graph.hidden > 0 &&
              ` Showing the latest ${savedWorkerLimit} saved Workers. Older Workers are available in Population.`}
          </>
        }
        actions={
          <Switch checked={includeSaved} onChange={setIncludeSaved}>
            Show saved Agents
          </Switch>
        }
      />
      <FlowCanvas
        className="agents-canvas"
        label="Agent delegation canvas"
        nodes={nodes}
        onNodesChange={onNodesChange}
        edges={graph.edges}
        minZoom={includeSaved ? 0.02 : 0.2}
        fitNodes={graph.focusRecent ? fitRecentAgents : undefined}
        nodeTypes={agentNodeTypes}
        onNodeClick={(_, node) => onSelect(node.id)}
        onKeyDown={(event) => activateFocusedNode(event, onSelect)}
      >
        {cutoff && (
          <Panel position="top-right" className="agents-cutoff">
            <Layers3 aria-hidden /> {cutoff}
          </Panel>
        )}
      </FlowCanvas>
      {cutoff && <p className="agents-cutoff-mobile muted">{cutoff}</p>}
      <ul className="mobile-agent-list" aria-label="Agents">
        {graph.roster.map((agent) => (
          <li key={agent.target}>
            <button
              type="button"
              className={agent.target === selected ? "active" : undefined}
              aria-current={agent.target === selected || undefined}
              onClick={() => onSelect(agent.target)}
            >
              <span className="mobile-agent-heading">
                <AgentIdentity agent={agent} />
                <StatusBadge status={agent.status} />
              </span>
              <span className="mobile-agent-description">
                {agent.description}
              </span>
              <ChevronRight aria-hidden className="mobile-agent-chevron" />
            </button>
          </li>
        ))}
      </ul>
      {selected && (
        <AgentConversation
          key={selected}
          snapshot={snapshot}
          selected={selected}
          roster={graph.roster}
          active={graph.active}
          readonly={readonly}
          historical={historical}
          navigating={navigating}
          onSelect={onSelect}
        >
          {children}
        </AgentConversation>
      )}
    </section>
  );
}
