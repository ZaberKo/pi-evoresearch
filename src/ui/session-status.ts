import type { AgentSession, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { badge, statusText, surface } from "./style.js";

import type { SessionContext, SessionDisplay } from "../protocol/index.js";
import { sessionDisplay } from "../pi/session-display.js";
import { tokenCount } from "./session-format.js";

/** Always describes the selected role, never the host Pi session. */
export function sessionStatusLines(options: {
  theme: Theme;
  width: number;
  role: string;
  status: string;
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
  const gap = theme.fg("border", " | ");
  const join = (values: string[]) => values.join(gap);
  const fit = (left: string, right: string) => {
    const rightWidth = Math.min(width, visibleWidth(right));
    const room = Math.max(0, width - rightWidth - (right ? 1 : 0));
    const text = truncateToWidth(left, room);
    return surface(
      theme,
      text +
        " ".repeat(Math.max(0, width - visibleWidth(text) - rightWidth)) +
        truncateToWidth(right, rightWidth),
      width,
    );
  };
  const modeLabel = badge(
    theme,
    mode.toUpperCase(),
    mode === "input" ? "success" : "muted",
  );
  let followLabel = theme.fg(
    following ? "accent" : "warning",
    following ? "↓ following" : "history · Ctrl+End latest",
  );
  const stateLabel = statusText(theme, state);
  const roleLabel = badge(theme, "◆ " + role);
  if (visibleWidth(join([roleLabel, modeLabel, followLabel])) > width)
    followLabel = theme.fg(
      following ? "accent" : "warning",
      following ? "↓ following" : "↑ history",
    );
  const follow = width >= 60 ? [followLabel] : [];
  const right = join([modeLabel, ...follow]);
  const saved =
    !session && !options.live && width >= 110
      ? theme.fg("muted", "saved session")
      : "";
  const first = fit(join([roleLabel, ...(saved ? [saved] : [])]), right);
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
  const speedLabel = speed
    ? `TPS: ${speed.tokens_per_second.toFixed(1)} tok/s`
    : "TPS: —";
  const secondRight = join([
    theme.fg("thinkingText", "think:" + (display?.thinking_level ?? "?")),
    bar + theme.fg(percent == null ? "muted" : contextColor, contextLabel),
    ...(width >= 60 ? [theme.fg("accent", speedLabel)] : []),
    ...(queue && width >= 160 ? [queue] : []),
    stateLabel,
  ]);
  const secondLeft = theme.fg("accent", model);
  const modelRoom = Math.max(
    0,
    width - visibleWidth(secondRight) - visibleWidth(gap),
  );
  const second = join([truncateToWidth(secondLeft, modelRoom), secondRight]);
  return [first, surface(theme, truncateToWidth(second, width), width)];
}
