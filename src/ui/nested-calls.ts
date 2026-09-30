import type { NestedToolCalls } from "@earendil-works/pi-ai";
import { Text, type Component } from "@earendil-works/pi-tui";

/** Shows Pi's bounded native record, never inventing missing nested results. */
export class NestedCallsView implements Component {
  private expanded = false;
  constructor(public record: NestedToolCalls) {}
  setExpanded(expanded: boolean) {
    this.expanded = expanded;
  }
  invalidate() {}
  render(width: number): string[] {
    const lines = [`  Nested calls · ${this.record.calls.length}`];
    if (this.expanded)
      for (const call of this.record.calls) {
        lines.push(`  ${call.name} · ${call.status}`);
        if (call.arguments !== undefined)
          lines.push(`    ${JSON.stringify(call.arguments)}`);
        else if (call.argumentsBytes !== undefined)
          lines.push(`    Arguments omitted (${call.argumentsBytes} bytes)`);
        if (call.error) lines.push(`    ${call.error}`);
      }
    if (!this.record.complete)
      lines.push("  Nested call record is incomplete.");
    return new Text(lines.join("\n"), 0, 0).render(width);
  }
}
