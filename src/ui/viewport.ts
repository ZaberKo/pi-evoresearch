import {
  CURSOR_MARKER,
  ScrollView,
  VStack,
  type Component,
} from "@earendil-works/pi-tui";

export function renderedLines(lines: string[]): Component {
  return { render: () => lines, invalidate() {} };
}

/**
 * Pi's regular-mode custom overlays receive render(width), not a constrained
 * layout root. Supply their height explicitly while keeping all scroll/follow
 * state in the public native ScrollView. Both host modes use this same adapter.
 */
export class PanelViewport {
  readonly scroll: ScrollView;
  private prepended?: Component[];
  constructor(
    content: Component,
    requestRender: () => void,
    follow: "end" | "none" = "end",
  ) {
    this.scroll = new ScrollView(content, { follow, overscroll: "contain" });
    this.requestRender = requestRender;
  }
  private requestRender: () => void;

  get prependPending(): boolean {
    return this.prepended !== undefined;
  }

  preserveAfterPrepend(added: Component[]) {
    this.prepended = added;
  }

  clearPrepend() {
    this.prepended = undefined;
  }

  render(width: number, height: number): string[] {
    const { scrollTop, isFollowingEnd } = this.scroll;
    const lines = this.scroll.render(width);
    this.scroll.updateLayout(lines.length, height, this.requestRender);
    const added = this.prepended;
    this.clearPrepend();
    if (added && !isFollowingEnd) {
      const contentWidth = this.scroll.getContentWidth(width);
      const rows = added.reduce(
        (count, component) => count + component.render(contentWidth).length,
        0,
      );
      this.scroll.scrollTo(scrollTop + rows, { disableFollow: true });
    }
    return lines.slice(this.scroll.scrollTop, this.scroll.scrollTop + height);
  }
}

/** Fixed regions padded/clipped by Pi's stack, including short transcripts. */
export function panelStack(
  width: number,
  regions: { lines: string[]; height: number }[],
): string[] {
  return (
    new VStack(
      regions.map(({ lines, height }) => ({
        component: renderedLines(lines),
        basis: height,
      })),
    )
      .render(width)
      // Native messages carry OSC 133 A/B/C scrollback marks. A repainting panel
      // must not emit them: iTerm2 retains their gutter triangles after it closes.
      // Pi's fullscreen layout painter strips these too, but regular overlays
      // call render(width) directly. Keep other controls (cursor, links, images).
      .map((line) => line.replace(/\x1b\]133;[ABC](?:\x07|\x1b\\)/g, ""))
  );
}

/** Reserve an input dock and at least one transcript row in a short terminal. */
export function panelRegions(
  height: number,
  header: string[],
  editor: string[],
  footer: string[],
) {
  height = Math.max(1, Math.floor(height));
  const footerHeight = Math.min(
    footer.length,
    Math.max(0, height - 1 - Math.min(editor.length, 3)),
  );
  const editorHeight = Math.min(editor.length, height - footerHeight - 1);
  const headerHeight = Math.min(
    header.length,
    height - footerHeight - editorHeight - 1,
  );
  const bodyHeight = height - headerHeight - editorHeight - footerHeight;
  // The native editor normally limits its own height. When the entire overlay
  // is shorter than its dock, retain the cursor rather than clipping it away.
  const cursor = editor.findIndex((line) => line.includes(CURSOR_MARKER));
  const editorStart =
    cursor < editorHeight ? 0 : Math.max(0, cursor - editorHeight + 1);
  return {
    header: header.slice(0, headerHeight),
    editor: editor.slice(editorStart, editorStart + editorHeight),
    editorStart,
    footer: footer.slice(0, footerHeight),
    bodyHeight,
    editorY: headerHeight + bodyHeight,
  };
}
