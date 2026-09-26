import { expect, it } from "vitest";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { PaneTextSelection } from "../src/ui/text-selection.js";

const lines = ["header", "alpha │ OTHER", "bravo │ PANEL", "footer"];
const region = { x: 0, y: 1, width: 5, height: 2 };

it("selects only the starting pane even when dragged beyond its bounds", () => {
  const selection = new PaneTextSelection(region, lines, 1, 1);
  selection.move(12, 8);
  expect(selection.finish(12, 8)).toBe("lpha\nbravo");
  expect(selection.render(lines).map(stripTerminalSequences)).toEqual(lines);
  expect(selection.render(lines)[1]).toContain("\x1b[7m");
  expect(selection.render(lines)[1]!.split("│")[1]).not.toContain("\x1b[7m");
});

it("supports reverse drags and nonzero right-pane coordinates", () => {
  const selection = new PaneTextSelection({ ...region, x: 8 }, lines, 12, 2);
  expect(selection.finish(-10, 1)).toBe("OTHER\nPANEL");
});

it("does not copy a click and finishes a drag only once", () => {
  const selection = new PaneTextSelection(region, lines, 1, 1);
  expect(selection.finish(1, 1)).toBeUndefined();
  expect(selection.finish(4, 2)).toBeUndefined();
});

it("snaps wide characters and strips styling from copied text without changing display width", () => {
  const styled = ["\x1b[32m中文🙂 é\x1b[0m │ right"];
  const selection = new PaneTextSelection(
    { x: 0, y: 0, width: 8, height: 1 },
    styled,
    1,
    0,
  );
  expect(selection.finish(5, 0)).toBe("中文🙂");
  const rendered = selection.render(styled);
  expect(visibleWidth(rendered[0]!)).toBe(visibleWidth(styled[0]!));
  expect(stripTerminalSequences(rendered[0]!)).toBe(
    stripTerminalSequences(styled[0]!),
  );
});

it("invalidates selection when its viewport changes, but ignores changes in the other pane", () => {
  const selection = new PaneTextSelection(region, lines, 1, 1);
  expect(selection.matches(lines, region)).toBe(true);
  expect(
    selection.matches(
      lines.map((line) => line.replace("OTHER", "CHANG")),
      region,
    ),
  ).toBe(true);
  expect(
    selection.matches(
      lines.map((line) => line.replace("alpha", "ALPHA")),
      region,
    ),
  ).toBe(false);
  expect(selection.matches(lines, { ...region, y: 0 })).toBe(false);
});
