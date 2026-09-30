import { Handle, Position, type NodeProps } from "@xyflow/react";
import { BrainCircuit, Code2, ShieldCheck, type LucideIcon } from "lucide-react";
import type { AgentNode } from "@evo/ui/agents";
import { StatusBadge } from "@/components/ui";
import type { AgentGraphNode } from "./delegation";

export const roleIcons: Record<AgentNode["role"], LucideIcon> = {
  researcher: BrainCircuit,
  worker: Code2,
  reviewer: ShieldCheck,
};

const roleNames: Record<AgentNode["role"], string> = {
  researcher: "Researcher",
  worker: "Worker",
  reviewer: "Reviewer",
};

export function AgentIdentity({ agent }: { agent: AgentNode }) {
  const Icon = roleIcons[agent.role];
  return (
    <span className="agent-identity">
      <span className={`agent-avatar role-${agent.role}`} aria-hidden>
        <Icon />
      </span>
      <span className="agent-name">
        <strong>{roleNames[agent.role]}</strong>
        {agent.workerId && (
          <code title={agent.workerId}>
            {agent.role === "reviewer" ? "for " : ""}
            {agent.workerId}
          </code>
        )}
      </span>
    </span>
  );
}

function AgentCard({ data }: NodeProps<AgentGraphNode>) {
  return (
    <article
      className={`agent-node agent-${data.role}`}
      aria-label={data.label}
    >
      {data.role !== "researcher" && (
        <Handle type="target" position={Position.Left} />
      )}
      <header>
        <AgentIdentity agent={data} />
      </header>
      <StatusBadge status={data.status} className="agent-node-status" />
      <p>{data.description}</p>
      {data.role !== "reviewer" && (
        <Handle type="source" position={Position.Right} />
      )}
    </article>
  );
}

export const agentNodeTypes = { agent: AgentCard };
