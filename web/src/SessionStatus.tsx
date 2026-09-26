import type { SessionDisplay } from "../../src/protocol";
import { tokenCount } from "../../src/ui/session-format";

export function SessionStatus({
  display,
  model,
  status,
}: {
  display: SessionDisplay | null;
  model: string | null;
  status: string;
}) {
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
        {display?.model_name ?? model ?? "Model unavailable"}
      </span>
      <span className="session-status-thinking">
        think:{display?.thinking_level ?? "?"}
      </span>
      <span className={`session-status-context ${tone}`}>
        {usage?.tokens != null
          ? `Context ${tokenCount(usage.tokens)}/${tokenCount(usage.contextWindow)} (${Math.round(percent ?? 0)}%)`
          : usage
            ? `Context ?/${tokenCount(usage.contextWindow)}`
            : "Context unavailable"}
        {percent != null && (
          <progress
            aria-label="Context usage"
            value={Math.min(100, Math.max(0, percent))}
            max={100}
          />
        )}
      </span>
      <span
        className="session-status-speed"
        title="Output tokens per second for this response, including request wait time. Live values are estimated. When idle, shows the latest completed response."
      >
        {display?.response_speed
          ? `TPS: ${display.response_speed.tokens_per_second.toFixed(1)} tok/s`
          : "TPS: —"}
      </span>
      <span className="session-status-state">{status}</span>
    </div>
  );
}
