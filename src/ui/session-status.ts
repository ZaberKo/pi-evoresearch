import type { AgentSession, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { badge, statusLabel, surface } from "./style.js";

function count(value: number): string {
  return value < 1000
    ? String(Math.round(value))
    : (value / 1000).toFixed(1) + "k";
}

/** Always describes the selected role, never the host Pi session. */
export function sessionStatusLines(options: {
  theme: Theme;
  width: number;
  role: string;
  status: string;
  mode: "input" | "browse" | "read only";
  following: boolean;
  session?: AgentSession;
  recordedModel: string | null;
}): string[] {
  const { theme, width, role, mode, following, session, recordedModel } =
    options;
  const state = session?.isCompacting ? "compacting" : options.status;
  const model = session?.model
    ? session.model.provider + "/" + session.model.id
    : recordedModel;
  const usage = session?.getContextUsage();
  const context =
    usage?.tokens != null
      ? `context ≈${count(usage.tokens)}/${count(usage.contextWindow)}` +
        (usage.percent == null ? "" : ` (${Math.round(usage.percent)}%)`)
      : "context unavailable";
  const gap = theme.fg("border", " · ");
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
  const stateLabel = statusLabel(theme, state);
  const roleLabel = badge(theme, "◆ " + role);
  if (
    visibleWidth(join([roleLabel, stateLabel, modeLabel, followLabel])) > width
  )
    followLabel = theme.fg(
      following ? "accent" : "warning",
      following ? "↓ following" : "↑ history",
    );
  const follow = width >= 60 ? [followLabel] : [];
  const stateRoom = Math.max(
    0,
    width - visibleWidth(join([modeLabel, ...follow])) - visibleWidth(gap),
  );
  const right = join([
    ...(stateRoom ? [truncateToWidth(stateLabel, stateRoom)] : []),
    modeLabel,
    ...follow,
  ]);
  const saved =
    !session && width >= 110 ? theme.fg("muted", "saved session") : "";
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
    percent == null || width < 100
      ? ""
      : theme.fg(contextColor, "█".repeat(filled)) +
        theme.fg("borderMuted", "░".repeat(8 - filled)) +
        " ";
  const contextLabel =
    width >= 100
      ? context
      : percent != null
        ? `${Math.round(percent)}% context`
        : width >= 55
          ? "context unavailable"
          : "ctx ?";
  const queue = session?.pendingMessageCount
    ? theme.fg(
        "warning",
        width >= 100
          ? `${session.pendingMessageCount} queued messages`
          : `${session.pendingMessageCount} queued`,
      )
    : "";
  const secondRight = join([
    bar + theme.fg(percent == null ? "muted" : contextColor, contextLabel),
    ...(queue ? [queue] : []),
  ]);
  const secondLeft = join([
    theme.fg("accent", "◇ " + (model ?? "model unavailable")),
    ...(session && width >= 100
      ? [theme.fg("thinkingText", "thinking " + session.thinkingLevel)]
      : []),
  ]);
  return [first, fit(secondLeft, secondRight)];
}
