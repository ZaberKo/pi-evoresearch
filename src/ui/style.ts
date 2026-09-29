import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

/** Theme-owned surfaces work in both light and dark Pi themes. */
export function surface(
  theme: Theme,
  text: string,
  width: number,
  selected = false,
): string {
  const line = truncateToWidth(text, width);
  const padded = line + " ".repeat(Math.max(0, width - visibleWidth(line)));
  const background = selected ? "selectedBg" : "userMessageBg";
  // Restore the surface after badge resets and Pi's truncation resets. Keep
  // the latter's foreground/style reset; only the enclosing background resumes.
  const ansi = theme.getBgAnsi?.(background);
  return (
    theme.bg?.(
      background,
      ansi
        ? padded
            .replaceAll("\x1b[49m", ansi)
            .replaceAll("\x1b[0m", "\x1b[0m" + ansi)
        : padded,
    ) ?? padded
  );
}

export function badge(
  theme: Theme,
  text: string,
  color: Parameters<Theme["fg"]>[0] = "accent",
): string {
  const value = theme.fg(color, " " + text + " ");
  return theme.bg?.("selectedBg", value) ?? value;
}

export function statusIcon(status: string): string {
  if (["interrupted", "abandoned", "cancelled"].includes(status)) return "○";
  if (["failed", "unknown"].includes(status)) return "!";
  if (["completed", "succeeded"].includes(status)) return "✓";
  if (["stopped", "idle", "saved", "ready"].includes(status)) return "○";
  if (
    [
      "paused",
      "pausing",
      "cancelling",
      "queued",
      "starting",
      "waiting for experiment",
    ].includes(status)
  )
    return "◷";
  return "●";
}

export function statusLabel(theme: Theme, status: string): string {
  return statusText(theme, statusIcon(status) + " " + status, status);
}

export function statusText(
  theme: Theme,
  status: string,
  kind = status,
): string {
  status ||= "unknown";
  kind ||= "unknown";
  const color =
    kind === "interrupted"
      ? "warning"
      : ["failed", "unknown"].includes(kind)
        ? "error"
        : ["completed", "succeeded"].includes(kind)
          ? "success"
          : [
                "queued",
                "cancelling",
                "starting",
                "paused",
                "pausing",
                "cancelling",
                "refresh_pending",
                "waiting for experiment",
              ].includes(kind)
            ? "warning"
            : ["stopped", "idle", "saved", "ready"].includes(kind)
              ? "muted"
              : "accent";
  return theme.fg(color, status);
}
