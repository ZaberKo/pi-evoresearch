import type { Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { Snapshot } from "../protocol/index.js";
import { activeAgents } from "./agents.js";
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
  const heading =
    theme.fg("accent", saved ? "Saved research" : "Current agents") +
    theme.fg(
      "muted",
      " · " +
        nodes.filter((node) => node.role === "worker").length +
        " active Workers",
    );
  return {
    target: selected.target,
    // Hit regions use body-relative coordinates and never extend into the dock.
    regions: visible
      .map(({ node }, offset) => ({ node, y: 2 + offset }))
      .filter(({ y }) => y < height),
    lines: [
      heading,
      "",
      ...visible.map(({ line }) => line),
      "",
      theme.fg("border", "─".repeat(width)),
      ...description.slice(0, 3),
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
