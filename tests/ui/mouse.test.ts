import { expect, it, vi } from "vitest";
import type { TUI } from "@earendil-works/pi-tui";
import { PanelMouse } from "../../src/ui/mouse.js";

function setup(mode = "regular") {
  const write = vi.fn(),
    dispatch = vi.fn();
  const mouse = new PanelMouse(
    { mode, terminal: { columns: 120, rows: 40, write } } as unknown as TUI,
    dispatch,
  );
  return { mouse, write, dispatch };
}
it("captures only while focused and disables capture even without private-mode restore support", () => {
  const { mouse, write, dispatch } = setup();
  mouse.setActive(true);
  expect(write).toHaveBeenLastCalledWith(
    expect.stringContaining("\x1b[?1006h"),
  );
  mouse.setActive(true);
  expect(write).toHaveBeenCalledTimes(1);
  mouse.handleInput("\x1b[<64;10;12M");
  expect(dispatch).toHaveBeenLastCalledWith(
    expect.objectContaining({ type: "wheel", x: 9, y: 11, wheelDelta: -3 }),
  );
  mouse.setActive(false);
  expect(write).toHaveBeenLastCalledWith(
    expect.stringContaining("\x1b[?1000l"),
  );
  expect(write).toHaveBeenLastCalledWith(
    expect.stringContaining("\x1b[?1006l"),
  );
  mouse.handleInput("\x1b[<65;10;12M");
  expect(dispatch).toHaveBeenCalledTimes(1);
  mouse.setActive(false);
  expect(write).toHaveBeenCalledTimes(2);
  mouse.setActive(true);
  mouse.handleInput("\x1b[<65;10;12M");
  expect(dispatch).toHaveBeenLastCalledWith(
    expect.objectContaining({ wheelDelta: 3 }),
  );
});
it("preserves keyboard input, validates mouse coordinates, and clicks only at the pressed cell", () => {
  const { mouse, dispatch } = setup();
  mouse.setActive(true);
  expect(mouse.handleInput("typed text")).toBe(false);
  for (const sequence of [
    "\x1b[<64;0;1M",
    "\x1b[<64;121;1M",
    "\x1b[<64;1;41M",
    "\x1b[<badM",
    "\x1b[<66;1;1M",
    "\x1b[<64;1;1m",
  ])
    expect(mouse.handleInput(sequence)).toBe(true);
  expect(dispatch).not.toHaveBeenCalled();
  mouse.handleInput("\x1b[<0;10;12M");
  mouse.handleInput("\x1b[<0;11;12m");
  expect(dispatch.mock.calls.map(([event]) => event.type)).toEqual([
    "press",
    "release",
  ]);
  mouse.handleInput("\x1b[<0;10;12M");
  mouse.handleInput("\x1b[<0;10;12m");
  expect(dispatch).toHaveBeenLastCalledWith(
    expect.objectContaining({ type: "click", button: "left", x: 9, y: 11 }),
  );
});
it("reports dragging and does not turn a drag back to its origin into a click", () => {
  const { mouse, dispatch, write } = setup();
  mouse.setActive(true);
  expect(write).toHaveBeenCalledWith(expect.stringContaining("\x1b[?1002h"));
  mouse.handleInput("\x1b[<0;10;12M");
  mouse.handleInput("\x1b[<32;15;13M");
  mouse.handleInput("\x1b[<32;10;12M");
  mouse.handleInput("\x1b[<0;10;12m");
  expect(dispatch.mock.calls.map(([event]) => event.type)).toEqual([
    "press",
    "drag",
    "drag",
    "release",
  ]);
});
it("leaves native fullscreen mouse capture and dispatch untouched", () => {
  const { mouse, write, dispatch } = setup("fullscreen");
  mouse.setActive(true);
  expect(mouse.handleInput("\x1b[<64;10;12M")).toBe(false);
  mouse.setActive(false);
  expect(write).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
});
