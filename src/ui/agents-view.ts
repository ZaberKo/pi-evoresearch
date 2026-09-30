import type { Theme } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth } from "@earendil-works/pi-tui";
import type { Snapshot } from "../protocol/index.js";
import { activeAgents } from "./agents.js";
import { spread } from "./chrome.js";
import { tokenCount } from "./session-format.js";
import { statusLabel } from "./style.js";

/** Native rendering stays separate from the Agent model shared with the browser. */
export function agentsView(options: {
  snapshot: Snapshot;
  saved: boolean;
  target: string;
  theme: Theme;
  width: number;
  height: number;
}) {
  const { snapshot, saved, target, theme, width, height } = options;
  const nodes = activeAgents(snapshot, saved);
  const selected = nodes.find((node) => node.target === target) ?? nodes[0]!;
  const description = new Text(
    selected.role === "worker"
      ? "Enter to read this Worker’s conversation · read only"
      : selected.description,
    0,
    0,
  ).render(width);
  const treeHeight = Math.max(1, height - Math.min(description.length, 3) - 4);
  const rows = nodes.flatMap((node) => {
    const chosen = node.target === selected.target;
    const title =
      (chosen ? theme.fg("accent", "› ") : "  ") +
      theme.fg("border", node.prefix) +
      theme.fg(chosen ? "accent" : "text", node.label) +
      "  " +
      statusLabel(theme, node.status);
    const lines = new Text(title, 0, 0).render(width);
    if (node.role === "worker") {
      const indent = " ".repeat(2 + node.prefix.length);
      lines.push(
        ...new Text(node.description, 0, 0)
          .render(Math.max(1, width - indent.length))
          .map((line) => indent + theme.fg("muted", line)),
      );
    }
    return lines.map((line) => ({ node, line }));
  });
  const selectedRow = rows.findIndex((row) => row.node === selected);
  const start = Math.max(
    0,
    Math.min(
      rows.length - treeHeight,
      selectedRow - Math.floor(treeHeight / 2),
    ),
  );
  const visible = rows.slice(start, start + treeHeight);
  const title =
    theme.fg("accent", saved ? "Saved research" : "Current agents") +
    theme.fg(
      "muted",
      " · " +
        nodes.filter((node) => node.role === "worker").length +
        " active Workers",
    );
  const usage = snapshot.usage;
  const tokens = usage
    ? theme.fg("muted", "Tokens ") +
      theme.fg("text", tokenCount(usage.total_tokens)) +
      theme.fg(
        "dim",
        ` (cache hit ${usage.cache_hit_rate === null ? "—" : (usage.cache_hit_rate * 100).toFixed(1) + "%"})${usage.incomplete ? " · partial records" : ""}`,
      )
    : "";
  const heading = spread(title, tokens, width);
  // Narrow terminals keep the usage on the spacer row instead of dropping it.
  const second = tokens && !heading.endsWith(tokens) ? tokens : "";
  return {
    target: selected.target,
    // Hit regions use body-relative coordinates and never extend into the dock.
    regions: visible
      .map(({ node }, offset) => ({ node, y: 2 + offset }))
      .filter(({ y }) => y < height),
    lines: [
      heading,
      truncateToWidth(second, width),
      ...visible.map(({ line }) => line),
      "",
      theme.fg("borderMuted", "─".repeat(width)),
      ...description.slice(0, 3).map((line) => theme.fg("muted", line)),
      ...(nodes.length === 1
        ? [
            theme.fg(
              "muted",
              "Completed Workers and their reviews are available in Population.",
            ),
          ]
        : []),
    ].slice(0, Math.max(0, height)),
  };
}
