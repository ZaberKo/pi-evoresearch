import clsx from "clsx";
import {
  CheckCircle2,
  Clock,
  Coins,
  Cpu,
  FileText,
  FlaskConical,
  Users,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import type { Snapshot } from "@evo/protocol";
import { tokenCount } from "@evo/ui/session-format.js";
import { MarkdownDocument } from "@/components/MarkdownDocument";
import { duration, terminal, validWorkers } from "@/lib/model";
import "./overview.css";

export function ResearchInstructions({ snapshot }: { snapshot: Snapshot }) {
  return (
    <details className="research-instructions disclosure">
      <summary>
        <FileText aria-hidden className="summary-icon" />
        <span>Research instructions</span>
        <code className="id-chip" title={snapshot.task.path}>
          {snapshot.task.path}
        </code>
      </summary>
      <MarkdownDocument
        content={snapshot.research.research_instructions.content}
      />
    </details>
  );
}

function Stat({
  label,
  value,
  detail,
  icon: Icon,
  progress,
}: {
  label: string;
  value: string;
  detail: string;
  icon: LucideIcon;
  progress?: number;
}) {
  return (
    <div className="stat">
      <p>
        <Icon aria-hidden />
        {label}
      </p>
      <strong>{value}</strong>
      <span>{detail}</span>
      {progress !== undefined && (
        <i className="stat-meter" aria-hidden>
          <b style={{ width: `${Math.min(100, Math.max(0, progress))}%` }} />
        </i>
      )}
    </div>
  );
}

function useNow(enabled: boolean) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [enabled]);
  return now;
}

export function ResearchStats({
  snapshot,
  historical,
  loading,
}: {
  snapshot: Snapshot;
  historical: boolean;
  loading: boolean;
}) {
  const { research, workers } = snapshot;
  const now = useNow(!historical);
  const active = workers.filter((w) => !terminal.has(w.status)).length;
  const running = snapshot.evaluations.filter(
    (e) => e.status === "running" || e.status === "starting",
  ).length;
  const finished = validWorkers(workers, snapshot.task.primary).length;
  const failed = workers.filter((w) => w.status === "failed").length;
  const capacity = research.limits.max_concurrent_workers;
  const walltime = research.limits.max_walltime;
  const elapsed = now - research.created_at;
  const llm = snapshot.llm;
  return (
    <div
      className={clsx("stats", loading && "history-loading")}
      aria-busy={loading}
    >
      <Stat
        icon={Cpu}
        label="LLM REQUESTS"
        value={
          historical || llm.active === null ? "—" : llm.active + " / " + llm.limit
        }
        detail={
          historical
            ? "Historical occupancy unavailable"
            : llm.queued === null
              ? "Queue occupancy unknown"
              : llm.queued + " waiting"
        }
        progress={
          historical || llm.active === null || !llm.limit
            ? undefined
            : (llm.active / llm.limit) * 100
        }
      />
      <Stat
        icon={Users}
        label="ACTIVE WORKERS"
        value={String(active) + (capacity ? " / " + capacity : "")}
        detail={capacity ? "Concurrent capacity" : "No worker limit"}
        progress={capacity ? (active / capacity) * 100 : undefined}
      />
      <Stat
        icon={FlaskConical}
        label="EXPERIMENTS"
        value={String(running)}
        detail="Currently executing"
      />
      <Stat
        icon={CheckCircle2}
        label="COMPLETED WORKERS"
        value={String(finished)}
        detail={failed + " failed"}
      />
      <Stat
        icon={Coins}
        label="TOTAL TOKENS"
        value={snapshot.usage ? tokenCount(snapshot.usage.total_tokens) : "—"}
        detail={
          snapshot.usage
            ? `(cache hit ${snapshot.usage.cache_hit_rate === null ? "—" : (snapshot.usage.cache_hit_rate * 100).toFixed(1) + "%"})${snapshot.usage.incomplete ? " · partial records" : ""}`
            : "Usage unavailable at this historical position"
        }
      />
      <Stat
        icon={Clock}
        label="RESEARCH TIME"
        value={historical ? "—" : duration(elapsed)}
        detail={walltime ? duration(walltime * 1000) + " budget" : "No time limit"}
        progress={
          !historical && walltime ? (elapsed / (walltime * 1000)) * 100 : undefined
        }
      />
    </div>
  );
}
