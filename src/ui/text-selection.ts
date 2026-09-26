import {
  sliceByColumn,
  stripTerminalSequences,
  visibleWidth,
} from "@earendil-works/pi-tui";

interface Region {
  x: number;
  y: number;
  width: number;
  height: number;
}
interface Cell {
  x: number;
  y: number;
}

/** A selection belongs to the viewport where the drag started, never its neighbour. */
export class PaneTextSelection {
  private anchor: Cell;
  private end: Cell;
  private content: string[];
  private dragging = true;
  private moved = false;

  constructor(
    private region: Region,
    lines: string[],
    x: number,
    y: number,
  ) {
    this.content = this.extract(lines);
    this.anchor = this.end = this.clamp(x, y);
  }

  private extract(lines: string[]): string[] {
    return lines
      .slice(this.region.y, this.region.y + this.region.height)
      .map((line) =>
        stripTerminalSequences(
          sliceByColumn(line, this.region.x, this.region.width),
        ),
      );
  }

  private clamp(x: number, y: number): Cell {
    return {
      x: Math.max(0, Math.min(this.region.width - 1, x - this.region.x)),
      y: Math.max(0, Math.min(this.region.height - 1, y - this.region.y)),
    };
  }

  move(x: number, y: number) {
    if (!this.dragging) return;
    this.end = this.clamp(x, y);
    this.moved ||= this.end.x !== this.anchor.x || this.end.y !== this.anchor.y;
  }

  finish(x: number, y: number): string | undefined {
    if (!this.dragging) return;
    this.move(x, y);
    this.dragging = false;
    if (!this.moved) return;
    return this.ranges()
      .map(({ y, start, end }) =>
        sliceByColumn(this.content[y] ?? "", start, end - start).trimEnd(),
      )
      .join("\n")
      .trimEnd();
  }

  private ranges() {
    const forward =
      this.anchor.y < this.end.y ||
      (this.anchor.y === this.end.y && this.anchor.x <= this.end.x);
    const [first, last] = forward
      ? [this.anchor, this.end]
      : [this.end, this.anchor];
    return Array.from({ length: last.y - first.y + 1 }, (_, i) => {
      const y = first.y + i;
      const text = this.content[y] ?? "";
      // Snap to whole graphemes, including either cell of a wide CJK character.
      const start = visibleWidth(
        sliceByColumn(text, 0, y === first.y ? first.x : 0, true),
      );
      const end = visibleWidth(
        sliceByColumn(text, 0, y === last.y ? last.x + 1 : this.region.width),
      );
      return { y, start, end };
    });
  }

  matches(lines: string[], region: Region): boolean {
    const content = this.extract(lines);
    return (
      Object.entries(this.region).every(
        ([key, value]) => region[key as keyof Region] === value,
      ) &&
      content.length === this.content.length &&
      content.every((line, i) => line === this.content[i])
    );
  }

  render(lines: string[]): string[] {
    if (!this.moved) return lines;
    const rendered = [...lines];
    for (const { y, start, end } of this.ranges()) {
      if (end <= start) continue;
      const line = lines[this.region.y + y] ?? "";
      const from = this.region.x + start,
        to = this.region.x + end;
      rendered[this.region.y + y] =
        sliceByColumn(line, 0, from) +
        "\x1b[0m\x1b[7m" +
        sliceByColumn(this.content[y] ?? "", start, end - start) +
        "\x1b[0m" +
        sliceByColumn(line, to, Math.max(0, visibleWidth(line) - to));
    }
    return rendered;
  }
}
