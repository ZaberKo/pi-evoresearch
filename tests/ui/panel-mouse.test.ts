import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as pi from "@earendil-works/pi-coding-agent";
import * as client from "../../src/client.js";
import { panelFixture } from "../support/panel.js";
import { TuiAltScreen, Text, type TuiMouseEvent } from "@earendil-works/pi-tui";

vi.mock("@earendil-works/pi-coding-agent", async (original) => ({
  ...(await original<typeof pi>()),
  copyToClipboard: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../src/client.js", async (original) => ({
  ...(await original<typeof client>()),
  snapshot: vi.fn(),
  sessionLog: vi.fn(),
  command: vi.fn(),
  get: vi.fn(),
}));
beforeEach(() => vi.resetAllMocks());
afterEach(() => vi.restoreAllMocks());

describe("Research panel mouse", () => {
  it.each([false, true])(
    "leaves Population text selection to the terminal (fullscreen=%s)",
    async (fullscreen) => {
      const copy = vi.mocked(pi.copyToClipboard);
      const { panel } = panelFixture({
        fullscreen: fullscreen,
        activateInput: false,
      });
      await panel.refresh();
      panel.handleInput("\x1b");
      panel.handleInput("2");
      const y = panel
        .render(120)
        .findIndex((line) => line.includes("Baseline · commit"));
      for (const type of ["press", "drag", "release"] as const) {
        expect(
          panel.handleMouse({
            type,
            button: "left",
            x: 20,
            y,
          } as TuiMouseEvent),
        ).not.toEqual({ capture: true });
      }
      expect(copy).not.toHaveBeenCalled();
      expect(panel.render(120).join("\n")).not.toContain("\x1b[7m");
    },
  );

  it("clicks page tabs and agent rows without activating message input", async () => {
    const { panel } = panelFixture();
    await vi.waitFor(() => expect(client.sessionLog).toHaveBeenCalled());
    const click = (x: number, y: number) =>
      panel.handleMouse({
        type: "click",
        button: "left",
        x,
        y,
        screenX: x,
        screenY: y,
        width: 32,
        height: 45,
        shift: false,
        alt: false,
        ctrl: false,
      });
    let lines = panel.render(32);
    const settingsRow = lines.findIndex((line) => line.includes("3 Settings"));
    click(lines[settingsRow]!.indexOf("3 Settings"), settingsRow);
    expect(panel.render(32).join("\n")).toContain("[3 Settings]");
    lines = panel.render(32);
    click(lines[1]!.indexOf("1 Agents"), 1);
    lines = panel.render(32);
    const researcher = lines.findIndex((line) => line.includes("› Researcher"));
    click(4, researcher);
    expect(panel.render(120).join("\n")).toContain(
      "Researcher · browse history",
    );
    expect(panel.editor.focused).toBe(false);
    panel.handleInput("\x0e");
    await vi.waitFor(async () => {
      await panel.refresh();
      expect(panel.render(120).join("\n")).toContain("History 99");
    });
    panel.handleMouse({ type: "wheel", wheelDelta: -10 } as TuiMouseEvent);
    expect(panel.render(120).join("\n")).not.toContain("History 99");
    panel.editor.setText("Mouse draft");
    lines = panel.render(120);
    click(
      1,
      lines.findIndex((line) => line.includes("Mouse draft")),
    );
    expect(panel.editor.focused).toBe(true);
    expect(client.command).not.toHaveBeenCalled();
  });

  it("receives mouse clicks through Pi's fullscreen overlay dispatcher", async () => {
    const { panel, tui, terminalInput } = panelFixture({ fullscreen: true });
    panel.handleInput("1"); // Still input until Escape.
    panel.handleInput("\x1b");
    panel.handleInput("1");
    tui.showOverlay(panel, {
      width: "100%",
      maxHeight: "100%",
      anchor: "top-left",
    });
    tui.start();
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
      terminalInput("\x1b[<0;20;2M");
      terminalInput("\x1b[<0;20;2m");
      await vi.waitFor(() =>
        expect(panel.render(120).join("\n")).toContain("[2 Population]"),
      );
      expect(panel.editor.focused).toBe(false);
    } finally {
      tui.stop();
    }
  });

  it.each([false, true])(
    "routes wheel input into the Agent conversation instead of the host transcript (fullscreen=%s)",
    async (fullscreen) => {
      const { panel, tui, terminalInput } = panelFixture({
        fullscreen: fullscreen,
        activateInput: false,
      });
      const screen = tui as TuiAltScreen;
      tui.addChild(
        new Text(
          Array.from({ length: 300 }, (_, i) => `Host ${i}`).join("\n"),
          0,
          0,
        ),
      );
      tui.showOverlay(panel, {
        width: "100%",
        maxHeight: "100%",
        anchor: "top-left",
      });
      tui.start();
      try {
        await vi.waitFor(() =>
          expect(panel.render(120).join("\n")).toContain("History 99"),
        );
        await new Promise((resolve) => setTimeout(resolve, 30));
        const hostTop = screen.viewportTop;
        for (let i = 0; i < 12; i++) terminalInput("\x1b[<64;20;15M");
        const history = () =>
          panel.render(120).flatMap((line) => line.match(/History \d+/g) ?? []);
        await vi.waitFor(() => expect(history()).not.toContain("History 99"));
        const scrolled = history();
        expect(scrolled.length).toBeGreaterThan(0);
        expect(panel.render(120).join("\n")).toContain("[1 Agents]");
        expect(screen.viewportTop).toBe(hostTop);
        await panel.refresh();
        expect(history()).toEqual(scrolled);
        for (let i = 0; i < 20; i++) terminalInput("\x1b[<65;20;15M");
        await vi.waitFor(() => expect(history()).toContain("History 99"));
        expect(screen.viewportTop).toBe(hostTop);
      } finally {
        tui.stop();
      }
    },
  );

  it("releases regular-mode mouse capture for nested dialogs and when the panel closes", () => {
    const { panel, tui } = panelFixture({ activateInput: false });
    const write = vi.spyOn(tui.terminal, "write");
    const view = tui.showOverlay(panel, {
      width: "100%",
      maxHeight: "100%",
      anchor: "top-left",
    });
    expect(write).toHaveBeenLastCalledWith(
      expect.stringContaining("\x1b[?1006h"),
    );
    const dialog = tui.showOverlay(new Text("Dialog", 0, 0));
    expect(write).toHaveBeenLastCalledWith(
      expect.stringContaining("\x1b[?1006l"),
    );
    dialog.hide();
    expect(write).toHaveBeenLastCalledWith(
      expect.stringContaining("\x1b[?1006h"),
    );
    view.hide();
    expect(write).toHaveBeenLastCalledWith(
      expect.stringContaining("\x1b[?1006l"),
    );
    const calls = write.mock.calls.length;
    panel.dispose();
    expect(write).toHaveBeenCalledTimes(calls);
  });
});
