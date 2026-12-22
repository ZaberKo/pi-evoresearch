import {
  getMarkdownTheme,
  type Theme,
  type ThemeColor,
  type MessageRenderer,
} from "@earendil-works/pi-coding-agent";
import {
  Box,
  Markdown,
  Spacer,
  Text,
  mixColors,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import type { Info, Status } from "./runtime-types.js";

export function label(value: string) {
  return stripTerminalSequences(value).replace(/\s+/g, " ").trim();
}

export function fit(text: string, width: number) {
  const clipped = truncateToWidth(text, Math.max(0, width));
  return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

export function modelLabel(agent: Info, width: number) {
  const level = "  " + label(agent.effort);
  const available = Math.max(0, width - visibleWidth(level));
  const model = label(agent.model);
  const name = model.slice(model.indexOf("/") + 1);
  return truncateToWidth(name, available) + level;
}

const states: Record<Status, [ThemeColor, string]> = {
  running: ["accent", "● Running"],
  idle: ["success", "✓ Idle"],
  failed: ["error", "× Failed"],
  interrupted: ["warning", "! Interrupted"],
  stopped: ["muted", "■ Stopped"],
};

export function state(theme: Theme, status: Status) {
  const [color, text] = states[status];
  return theme.fg(color, text);
}

export function elapsed(agent: Info) {
  const seconds = Math.max(
    0,
    Math.floor(((agent.ended ?? Date.now()) - agent.started) / 1000),
  );
  if (seconds < 60) return seconds + "s";
  if (seconds < 3600)
    return Math.floor(seconds / 60) + "m " + (seconds % 60) + "s";
  return (
    Math.floor(seconds / 3600) + "h " + Math.floor((seconds / 60) % 60) + "m"
  );
}

// Only the presentation changes. The original message and receipt remain in Pi's history.
function agentMessage(
  kind: "completion" | "message",
  content: string,
  theme: Theme,
  padding: number,
) {
  // Pi rebuilds custom messages whenever its theme changes.
  const bg = mixColors(
    theme.colors.userMessageBg,
    theme.colors.toolSuccessBg,
    0.5,
  );
  const box = new Box(padding, 1, (text) => theme.style(text, { bg }));
  const text = stripTerminalSequences(content);
  const [first, ...rest] = text.split("\n");
  const result =
    kind === "completion" &&
    /^Subagent ([a-z0-9]{6}) (finished|failed|stopped)\.$/.exec(first!);
  const sender =
    kind === "message" && /^Message from ([a-z0-9]{6}):$/.exec(first!);
  let title = kind === "completion" ? "Subagent result" : "Agent message";
  if (result) title = `Subagent ${result[1]} ${result[2]}`;
  if (sender) title = `Message from ${sender[1]}`;
  box.addChild(new Text(theme.fg("border", theme.bold(title)), 0, 0));
  if (result && rest.length)
    box.addChild(new Text(theme.bold(rest.shift()!), 0, 0));
  const body = result || sender ? rest.join("\n") : text;
  if (body) {
    box.addChild(new Spacer(1));
    box.addChild(
      new Markdown(body, 0, 0, getMarkdownTheme(), {
        color: (t) => theme.fg("text", t),
      }),
    );
  }
  return box;
}

export const messageRenderers = new Map<string, MessageRenderer>();
for (const kind of ["completion", "message"] as const) {
  messageRenderers.set("subagent." + kind, (message, { outputPad }, theme) =>
    agentMessage(kind, String(message.content), theme, outputPad),
  );
}
