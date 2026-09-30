import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

/** A key (or key list) and the action it performs, rendered like Pi's key hints. */
export type Hint = readonly [keys: string, action: string];

/** Pi's hint style: dim keys, muted actions, wrapped only between hints. */
export function hintLines(theme: Theme, hints: Hint[], width: number): string[] {
  const separator = theme.fg("dim", " · ");
  const lines: string[] = [];
  let line = "";
  for (const [keys, action] of hints) {
    const hint = theme.fg("dim", keys) + theme.fg("muted", " " + action);
    const next = line ? line + separator + hint : hint;
    if (line && visibleWidth(next) > width) {
      lines.push(line);
      line = hint;
    } else line = next;
  }
  if (line) lines.push(line);
  return lines.map((text) => truncateToWidth(text, width));
}

/**
 * Left and right content on one row. The left side may shrink to `minLeft`
 * columns; beyond that the right side is dropped instead.
 */
export function spread(
  left: string,
  right: string,
  width: number,
  minLeft = visibleWidth(left),
): string {
  const room = width - visibleWidth(right) - 2;
  if (!right || room < Math.max(1, minLeft))
    return truncateToWidth(left, width);
  const fitted = truncateToWidth(left, room);
  return (
    fitted + " ".repeat(width - visibleWidth(fitted) - visibleWidth(right)) + right
  );
}

export function bold(theme: Theme, text: string): string {
  return theme.bold?.(text) ?? text;
}

export type TabRegion = { x: number; y: number; width: number; tab: number };

/** Numbered tabs; the selected one keeps its brackets so it reads without color. */
export function tabBar(
  theme: Theme,
  tabs: readonly string[],
  selected: number,
  width: number,
  right = "",
): { lines: string[]; regions: TabRegion[] } {
  const lines = [""];
  const regions: TabRegion[] = [];
  let column = 0;
  for (const [index, tab] of tabs.entries()) {
    const label =
      index === selected ? `[${index + 1} ${tab}]` : `${index + 1} ${tab}`;
    if (column && column + 2 + label.length > width) {
      lines.push("");
      column = 0;
    }
    if (column) {
      lines[lines.length - 1] += "  ";
      column += 2;
    }
    regions.push({
      x: column,
      y: lines.length - 1,
      width: Math.min(label.length, width - column),
      tab: index,
    });
    lines[lines.length - 1] +=
      index === selected
        ? bold(theme, theme.fg("accent", label))
        : theme.fg("muted", label);
    column += label.length;
  }
  if (right) {
    const last = lines.length - 1;
    const fitted = spread(lines[last]!, right, width);
    if (fitted.endsWith(right)) lines[last] = fitted;
    else lines.push(truncateToWidth(right, width));
  }
  return { lines, regions };
}

export function rule(theme: Theme, width: number): string {
  return theme.fg("borderMuted", "─".repeat(Math.max(0, width)));
}
