import type { Theme } from "@earendil-works/pi-coding-agent";

export function statusText(theme: Theme, status: string): string {
  status ||= "unknown";
  const color = ["failed", "needs_decision", "unknown"].includes(status)
    ? "error"
    : ["completed", "succeeded"].includes(status)
      ? "success"
      : [
            "queued",
            "starting",
            "paused",
            "pausing",
            "refresh_pending",
            "waiting for experiment",
          ].includes(status)
        ? "warning"
        : ["stopped", "idle"].includes(status)
          ? "muted"
          : "accent";
  return theme.fg(color, status);
}
