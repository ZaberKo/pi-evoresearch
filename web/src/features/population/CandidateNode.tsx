import clsx from "clsx";
import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import { ChevronDown, ChevronRight, Flag, Star } from "lucide-react";
import type { Baseline, Worker } from "@evo/protocol";
import { workerDescription } from "@evo/domain/worker";
import { Badge, StatusBadge } from "@/components/ui";
import { compactNumber } from "@/lib/model";

export type CandidateData = {
  worker?: Worker;
  waitingForEvaluation?: boolean;
  baseline?: Baseline;
  selected: boolean;
  pf: boolean;
  collapsed: boolean;
  descendantCount: number;
  collapseEnabled: boolean;
  toggle: () => void;
  compact?: boolean;
  fixedSize?: boolean;
};
export type CandidateGraphNode = Node<CandidateData, "candidate">;

function Candidate({ data }: NodeProps<CandidateGraphNode>) {
  const w = data.worker;
  const className = clsx(
    "candidate",
    data.fixedSize && "fixed-size",
    data.compact && "compact",
    data.selected && "selected",
    w?.status ?? "baseline",
    data.pf && "frontier",
  );
  if (data.compact)
    return (
      <div className={className}>
        <Handle type="target" position={Position.Left} />
        <Handle type="source" position={Position.Right} />
      </div>
    );

  const result = w?.result ?? data.baseline?.result;
  const branchAction = `${data.collapsed ? "Show" : "Hide"} ${data.descendantCount} descendant ${data.descendantCount === 1 ? "Worker" : "Workers"}`;
  const Chevron = data.collapsed ? ChevronRight : ChevronDown;
  return (
    <div className={className}>
      <Handle type="target" position={Position.Left} />
      <div className="candidate-top">
        {w ? (
          data.waitingForEvaluation ? (
            <StatusBadge status="waiting" label="Waiting for experiment" />
          ) : (
            <StatusBadge status={w.status} />
          )
        ) : (
          <Badge tone="accent">
            <Flag aria-hidden />
            Prepared baseline
          </Badge>
        )}
        {data.pf && (
          <span className="pf-tag" title="On the Pareto frontier">
            <Star aria-hidden />
            PF
          </span>
        )}
        {data.descendantCount > 0 && data.collapseEnabled && (
          <button
            type="button"
            className="branch-toggle nodrag nopan"
            aria-label={`${branchAction} of ${w?.worker_id ?? "baseline"}`}
            aria-expanded={!data.collapsed}
            title={branchAction}
            onClick={(e) => {
              e.stopPropagation();
              data.toggle();
            }}
          >
            <Chevron aria-hidden />
            <span>{data.descendantCount}</span>
          </button>
        )}
      </div>
      <strong>{workerDescription(w) ?? "Baseline"}</strong>
      <code title={w?.worker_id ?? data.baseline?.commit}>
        {w?.worker_id ?? data.baseline?.commit?.slice(0, 12) ?? "base commit"}
      </code>
      <div className="candidate-bottom">
        {result ? (
          Object.entries(result.primary)
            .slice(0, 5)
            .map(([key, value]) => (
              <span
                className="candidate-metric"
                key={key}
                title={String(value)}
              >
                <span>{key}</span>
                <b>{compactNumber(value)}</b>
              </span>
            ))
        ) : (
          <span className="muted">
            {w ? "Not measured" : "Starting point for independent branches"}
          </span>
        )}
      </div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}

export const candidateNodeTypes = { candidate: Candidate };
