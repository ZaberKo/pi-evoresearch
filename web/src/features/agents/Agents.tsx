import { useEffect, useState, type ReactNode } from "react";
import { useNodesInitialized, useReactFlow } from "@xyflow/react";
import { ChevronRight } from "lucide-react";
import type { Snapshot } from "@evo/protocol";
import {
  FlowCanvas,
  activateFocusedNode,
  useMeasuredNodes,
} from "@/components/FlowCanvas";
import { SectionHeading, StatusBadge, Switch } from "@/components/ui";
import { AgentConversation } from "./AgentConversation";
import { AgentIdentity, agentNodeTypes } from "./AgentCard";
import { delegationGraph } from "./delegation";
import "./agents.css";

function FitDelegation({ topology }: { topology: string }) {
  const initialized = useNodesInitialized();
  const { fitView } = useReactFlow();
  useEffect(() => {
    if (!initialized) return;
    const frame = requestAnimationFrame(() => {
      void fitView({ padding: 0.16, maxZoom: 1 });
    });
    return () => cancelAnimationFrame(frame);
  }, [initialized, topology, fitView]);
  return null;
}

export function Agents({
  snapshot,
  selected,
  onSelect,
  readonly,
  children,
}: {
  snapshot: Snapshot;
  selected: string | null;
  onSelect: (target: string | null) => void;
  readonly: boolean;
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
  const graph = delegationGraph(snapshot, selected, includeSaved);
  const flow = useMeasuredNodes(graph.nodes);
  const historicalBranch =
    graph.savedWorker &&
    !graph.active.some((node) => node.workerId === graph.savedWorker!.worker_id);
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
            {historicalBranch && " The opened historical branch is also included."}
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
        nodes={flow.nodes}
        onNodesChange={flow.onNodesChange}
        edges={graph.edges}
        nodeTypes={agentNodeTypes}
        onNodeClick={(_, node) => onSelect(node.id)}
        onKeyDown={(event) => activateFocusedNode(event, onSelect)}
      >
        <FitDelegation topology={graph.nodes.map((node) => node.id).join(",")} />
      </FlowCanvas>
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
          snapshot={snapshot}
          selected={selected}
          roster={graph.roster}
          active={graph.active}
          readonly={readonly}
          onSelect={onSelect}
        >
          {children}
        </AgentConversation>
      )}
    </section>
  );
}
