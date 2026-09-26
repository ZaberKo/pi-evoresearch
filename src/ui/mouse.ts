import type { TUI, TuiMouseEvent } from "@earendil-works/pi-tui";

// Xterm private-mode save/restore keeps the host's mouse settings intact.
const SAVE_MODES = "\x1b[?1000;1002;1003;1006;1016s";
const CAPTURE = "\x1b[?1003l\x1b[?1016l\x1b[?1000h\x1b[?1002h\x1b[?1006h";
// Explicitly disable capture first. Terminals without XTSAVE/XTRESTORE (such
// as xterm.js) then fall back to regular Pi's normal, uncaptured mouse state.
const RESTORE_MODES =
  "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1016l\x1b[?1000;1002;1003;1006;1016r";

/** Fullscreen Pi already dispatches mouse events. Regular Pi needs scoped capture. */
export class PanelMouse {
  private active = false;
  private pressed:
    | { button: number; x: number; y: number; moved: boolean }
    | undefined;
  constructor(
    private tui: TUI,
    private dispatch: (event: TuiMouseEvent) => void,
  ) {}

  setActive(active: boolean) {
    if (this.tui.mode !== "regular" || active === this.active) return;
    this.active = active;
    this.pressed = undefined;
    this.tui.terminal.write(active ? SAVE_MODES + CAPTURE : RESTORE_MODES);
  }

  handleInput(input: string): boolean {
    if (this.tui.mode !== "regular" || !input.startsWith("\x1b[<"))
      return false;
    // SGR mouse reporting: CSI < button ; column ; row M/m, coordinates one-based.
    const match = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/.exec(input);
    if (!match || !this.active) return true;
    const button = Number(match[1]),
      x = Number(match[2]) - 1,
      y = Number(match[3]) - 1;
    const { columns: width, rows: height } = this.tui.terminal;
    if (
      ![button, x, y].every(Number.isSafeInteger) ||
      button < 0 ||
      button > 255 ||
      x < 0 ||
      y < 0 ||
      x >= width ||
      y >= height
    )
      return true;
    const event: TuiMouseEvent = {
      type: "press",
      button: ["left", "middle", "right", "none"][
        button & 3
      ] as TuiMouseEvent["button"],
      x,
      y,
      screenX: x,
      screenY: y,
      width,
      height,
      shift: !!(button & 4),
      alt: !!(button & 8),
      ctrl: !!(button & 16),
    };
    if (button & 64) {
      if (match[4] === "M" && (button & 3) < 2)
        this.dispatch({
          ...event,
          type: "wheel",
          wheelDelta: button & 1 ? 3 : -3,
        });
    } else if (button & 32) {
      if (this.pressed) {
        this.pressed.moved ||= this.pressed.x !== x || this.pressed.y !== y;
        this.dispatch({ ...event, type: "drag" });
      }
    } else if (!(button & 128)) {
      if (match[4] === "M") {
        this.pressed = { button: button & 3, x, y, moved: false };
        this.dispatch(event);
      } else {
        this.dispatch({ ...event, type: "release" });
        if (
          this.pressed?.button === (button & 3) &&
          !this.pressed.moved &&
          this.pressed.x === x &&
          this.pressed.y === y
        )
          this.dispatch({ ...event, type: "click" });
        this.pressed = undefined;
      }
    }
    return true;
  }
}
