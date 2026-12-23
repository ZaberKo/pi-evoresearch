import {
  getMarkdownTheme,
  type Theme,
  type ThemeColor,
  type MessageRenderer,
  type MessageRenderOptions,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import {
  Markdown,
  Text,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import type { Info, Status } from "./runtime-types.js";

export function label(value: string) {
  return stripTerminalSequences(value).replace(/\s+/g, " ").trim();
}

export function shortcutHint(theme: Theme, key: string, action: string) {
  return theme.fg("accent", `[${key}]`) + theme.fg("muted", " " + action);
}

export type Shortcut = [key: string, action: string, drop: number];

/** Shortcuts that fit in the width. Higher `drop` values are left out first. */
export function shortcutHints(theme: Theme, keys: Shortcut[], width: number) {
  const shown = [...keys];
  const gap = width < 48 ? "  " : "   ";
  for (;;) {
    const text = shown
      .map(([key, action]) => shortcutHint(theme, key, action))
      .join(gap);
    if (visibleWidth(text) <= width || shown.length <= 1) return text;
    const drop = Math.max(...shown.map((key) => key[2]));
    shown.splice(
      shown.findIndex((key) => key[2] === drop),
      1,
    );
  }
}

export function fit(text: string, width: number) {
  return truncateToWidth(text, Math.max(0, width), "…", true);
}

/** Content on both edges of a row. The left side is shortened when needed. */
export function spread(left: string, right: string, width: number) {
  return fit(left, width - visibleWidth(right)) + right;
}

// Truncation resets all styles around its ellipsis. Restore the background so
// the highlight covers the whole row.
export function highlight(theme: Theme, line: string) {
  const background = theme.getBgAnsi?.("selectedBg") ?? "";
  return theme.bg(
    "selectedBg",
    line.replaceAll("\x1b[0m", "\x1b[0m" + background),
  );
}

export function modelLabel(
  agent: Pick<Info, "model" | "effort">,
  width?: number,
) {
  const level = "  " + label(agent.effort);

  const model = label(agent.model);
  const name = model.slice(model.indexOf("/") + 1);
  return (
    (width === undefined
      ? name
      : truncateToWidth(name, Math.max(0, width - visibleWidth(level)), "…")) +
    level
  );
}

const states: Record<Status, [ThemeColor, icon: string, name: string]> = {
  running: ["accent", "●", "Running"],
  idle: ["success", "✓", "Idle"],
  failed: ["error", "×", "Failed"],
  interrupted: ["warning", "!", "Interrupted"],
  stopped: ["muted", "■", "Stopped"],
};

export function stateIcon(theme: Theme, status: Status) {
  const [color, icon] = states[status];
  return theme.fg(color, icon);
}

export function stateName(theme: Theme, status: Status) {
  const [color, , name] = states[status];
  return theme.fg(color, name);
}

export function state(theme: Theme, status: Status) {
  return stateIcon(theme, status) + " " + stateName(theme, status);
}

/** Icon and title. Settled tasks are muted, so active ones and failures stand out. */
export function taskTitle(
  theme: Theme,
  agent: Info,
  selected: boolean,
  width: number,
) {
  // Shorten before styling so the ellipsis has the same color as the title.
  const text = stripTerminalSequences(
    truncateToWidth(label(agent.description), Math.max(0, width - 2), "…"),
  );
  const settled = agent.status === "idle" || agent.status === "stopped";
  return (
    stateIcon(theme, agent.status) +
    " " +
    (selected || !settled ? theme.bold(text) : theme.fg("muted", text))
  );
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
  { outputPad: padding, expanded, keyText }: MessageRenderOptions,
) {
  const text = stripTerminalSequences(content);
  const [first, ...rest] = text.split("\n");
  const result =
    kind === "completion" &&
    /^Subagent ([a-z0-9]{6}) (finished|failed|stopped)\.$/.exec(first!);
  const sender =
    kind === "message" && /^Message from ([a-z0-9]{6}):$/.exec(first!);
  let tone: ThemeColor = "accent";
  let title: string;
  if (result) {
    const outcome = result[2];
    let status: string;
    [tone, status] =
      outcome === "finished"
        ? ["success", "✓ Completed"]
        : outcome === "failed"
          ? ["error", "× Failed"]
          : ["warning", "■ Stopped"];
    const task = rest.shift();
    title =
      theme.fg(tone, theme.bold(status)) +
      "   " +
      theme.fg("muted", "Subagent " + result[1]) +
      (task ? "   " + theme.bold(task) : "");
  } else if (sender) {
    title = theme.fg(tone, theme.bold("↳ Message from " + sender[1]));
  } else {
    title = theme.bold(
      kind === "completion" ? "Subagent result" : "Agent message",
    );
  }
  const heading = new Text(title, padding, 0);
  const body = result || sender ? rest.join("\n") : text;
  const markdown = body
    ? new Markdown(body, padding, 0, getMarkdownTheme(), {
        color: (t) => theme.fg("text", t),
      })
    : undefined;
  const rail = theme.fg(tone, "│");
  const shortcut = keyText("app.tools.expand");
  return {
    invalidate() {
      heading.invalidate();
      markdown?.invalidate();
    },
    render(width: number) {
      if (width < 2) return [];
      const lines = heading.render(width - 1);
      const rows = markdown?.render(width - 1) ?? [];
      // Count wrapped Markdown rows. Replacing just one row with a hint saves no space.
      const limit = 6;
      if (expanded || !shortcut || rows.length <= limit + 1)
        return lines.concat(rows).map((line) => rail + line);
      const hint =
        " " +
        shortcutHint(theme, shortcut, `Show ${rows.length - limit} more lines`);
      return lines
        .concat(rows.slice(0, limit), truncateToWidth(hint, width - 1, "…"))
        .map((line) => rail + line);
    },
  };
}

export const messageRenderers = new Map<string, MessageRenderer>();
for (const kind of ["completion", "message"] as const) {
  messageRenderers.set("subagent." + kind, (message, options, theme) =>
    agentMessage(kind, String(message.content), theme, options),
  );
}

// Pi also calls renderCall while the model is still generating arguments.
function argument(args: unknown, key: string) {
  const value = (args as Record<string, unknown> | undefined)?.[key];
  return typeof value === "string" ? stripTerminalSequences(value) : "";
}

export const spawnRenderer: ToolRenderers = {
  renderCall(args, theme) {
    return new Text(
      theme.fg("toolTitle", theme.bold("Start subagent")) +
        "   " +
        argument(args, "description"),
      0,
      0,
    );
  },
  renderResult(result, _options, theme, context) {
    const info = result.details as Partial<Info> | undefined;
    if (
      !context.isError &&
      info?.id &&
      info.agent_type &&
      info.model &&
      info.effort
    ) {
      return new Text(
        theme.fg("accent", label(info.agent_type)) +
          "  " +
          theme.fg(
            "muted",
            label(info.id) +
              "    " +
              modelLabel({ model: info.model, effort: info.effort }),
          ),
        0,
        0,
      );
    }
    return new Text(
      result.content
        .map((block) => (block.type === "text" ? block.text : ""))
        .join("\n"),
      0,
      0,
    );
  },
};

export const sendRenderer: ToolRenderers = {
  renderCall(args, theme) {
    return new Text(
      theme.fg("toolTitle", theme.bold("Message to " + argument(args, "id"))) +
        "   " +
        argument(args, "message"),
      0,
      0,
    );
  },
};
