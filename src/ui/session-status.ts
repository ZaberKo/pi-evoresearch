import type { AgentSession, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type {
  Review,
  SessionContext,
  SessionDisplay,
} from "../protocol/index.js";
import { sessionDisplay } from "../pi/session-display.js";
import { spread } from "./chrome.js";
import { tokenCount } from "./session-format.js";
import { statusText, surface } from "./style.js";

/** Always describes the selected role, never the host Pi session. */
export function sessionStatusLines(options: {
  theme: Theme;
  width: number;
  role: string;
  status: string;
  reviewDecision?: Review["decision"];
  mode: "input" | "browse" | "read only";
  following: boolean;
  session?: AgentSession;
  live?: boolean;
  isCompacting?: boolean;
  recordedModel: string | null;
  recordedDisplay?: SessionContext | null;
  responseSpeed?: SessionDisplay["response_speed"];
}): string[] {
  const { theme, width, role, mode, following, session, recordedModel } =
    options;
  const state =
    (session?.isCompacting ?? (options.live && options.isCompacting))
      ? "compacting"
      : options.status;
  const liveDisplay = session ? sessionDisplay(session) : undefined;
  const display = liveDisplay ?? options.recordedDisplay;
  const model = display?.model_name ?? recordedModel ?? "model unavailable";
  const usage = display?.context_usage;
  const context =
    usage?.tokens != null
      ? `context ${tokenCount(usage.tokens)}/${tokenCount(usage.contextWindow)}` +
        (usage.percent == null ? "" : ` (${Math.round(usage.percent)}%)`)
      : usage
        ? `context ?/${tokenCount(usage.contextWindow)}`
        : "context unavailable";
  const inset = width > 2 ? " " : "";
  const columns = width - inset.length * 2;
  const gap = "   ";
  const join = (values: string[]) => values.join(gap);
  const modeLabel = theme.fg(
    mode === "input" ? "success" : "muted",
    mode.toUpperCase(),
  );
  const followLabel = theme.fg(
    following ? "accent" : "warning",
    following ? "↓ following" : "↑ scrolled up",
  );
  const decision = state === "completed" ? options.reviewDecision : null;
  const stateLabel =
    decision === "approved"
      ? theme.fg("success", "approved")
      : decision === "changes_requested"
        ? theme.fg("warning", "changes requested")
        : statusText(theme, state);
  const roleLabel = theme.fg("accent", "◆ " + role);
  const saved =
    !session && !options.live && width >= 110
      ? theme.fg("muted", "saved session")
      : "";
  const identity = join([modeLabel, roleLabel, ...(saved ? [saved] : [])]);
  const showFollow =
    width >= 60 &&
    visibleWidth(join([identity, stateLabel, followLabel])) <= columns;
  const first = spread(
    identity,
    showFollow ? join([stateLabel, followLabel]) : stateLabel,
    columns,
    visibleWidth(modeLabel),
  );
  const percent = usage?.percent;
  const contextColor =
    (percent ?? 0) >= 90
      ? "error"
      : (percent ?? 0) >= 70
        ? "warning"
        : "success";
  const filled =
    percent == null
      ? 0
      : Math.round((Math.max(0, Math.min(100, percent)) / 100) * 8);
  const bar =
    percent == null || width < 120
      ? ""
      : theme.fg(contextColor, "█".repeat(filled)) +
        theme.fg("borderMuted", "░".repeat(8 - filled)) +
        " ";
  const contextLabel =
    width >= 80
      ? context
      : percent != null
        ? `${Math.round(percent)}% ctx`
        : width >= 55
          ? "context unavailable"
          : "ctx ?";
  const pendingMessages = session?.pendingMessageCount;
  const queue = pendingMessages
    ? theme.fg(
        "warning",
        width >= 100
          ? `${pendingMessages} queued messages`
          : `${pendingMessages} queued`,
      )
    : "";
  const speed = liveDisplay
    ? liveDisplay.response_speed
    : options.live
      ? options.responseSpeed
      : null;
  const speedLabel =
    width >= 60
      ? theme.fg(
          "accent",
          speed ? `TPS: ${speed.tokens_per_second.toFixed(1)} tok/s` : "TPS: —",
        )
      : "";
  const details = join([
    theme.fg("thinkingText", "think:" + (display?.thinking_level ?? "?")),
    bar + theme.fg(percent == null ? "muted" : contextColor, contextLabel),
    ...(queue && width >= 160 ? [queue] : []),
  ]);
  const metricsRoom = columns - (speedLabel ? visibleWidth(speedLabel) + 2 : 0);
  const modelRoom = metricsRoom - visibleWidth(details) - gap.length;
  const metrics =
    modelRoom > 0
      ? join([truncateToWidth(theme.fg("accent", model), modelRoom), details])
      : details;
  const second = spread(metrics, speedLabel, columns, 1);
  return [first, second].map((row) => surface(theme, inset + row, width));
}
