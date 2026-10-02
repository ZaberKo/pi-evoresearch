import { Brain, Cpu, Gauge } from "lucide-react";
import type { SessionContext, SessionDisplay } from "@evo/protocol";
import { tokenCount } from "@evo/ui/session-format";

export function SessionStatus({
  display,
  model,
  compacting = false,
  responseSpeed,
}: {
  display: SessionContext | null;
  responseSpeed?: SessionDisplay["response_speed"];
  model: string | null;
  compacting?: boolean;
}) {
  const speed = responseSpeed;
  const usage = display?.context_usage;
  const percent = usage?.percent;
  const tone =
    (percent ?? 0) >= 90
      ? "critical"
      : (percent ?? 0) >= 70
        ? "warning"
        : "normal";
  return (
    <div className="session-statusline" aria-label="Agent session status">
      <span
        className="session-status-model"
        title={display?.model ?? model ?? undefined}
      >
        <Cpu aria-hidden />
        {display?.model_name ?? model ?? "Model unavailable"}
      </span>
      <span className="session-status-thinking">
        <Brain aria-hidden />
        think:{display?.thinking_level ?? "?"}
      </span>
      <span className={`session-status-context ${tone}`}>
        {usage?.tokens != null
          ? `Context ${tokenCount(usage.tokens)}/${tokenCount(usage.contextWindow)} (${Math.round(percent ?? 0)}%)`
          : usage
            ? `Context ?/${tokenCount(usage.contextWindow)}`
            : "Context unavailable"}
        {percent != null && (
          <span
            className="context-meter"
            role="progressbar"
            aria-label="Context usage"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(Math.min(100, Math.max(0, percent)))}
          >
            <span
              style={{ width: `${Math.min(100, Math.max(0, percent))}%` }}
            />
          </span>
        )}
      </span>
      <span
        className="session-status-speed"
        title="Output tokens per second for this response, including request wait time. Live values are estimated. When idle, shows the latest completed response."
      >
        <Gauge aria-hidden />
        {speed ? `TPS: ${speed.tokens_per_second.toFixed(1)} tok/s` : "TPS: —"}
      </span>
      {compacting && (
        <span className="session-status-compacting">Compacting…</span>
      )}
    </div>
  );
}
