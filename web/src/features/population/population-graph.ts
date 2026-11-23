import type { Worker } from "@evo/protocol";

const columnWidth = 290;
const defaultHeight = 130;
const rowGap = 24;

/** Shared ancestry, branch counts and layout for one recorded Population. */
export class PopulationGraph {
  private readonly parents = new Map<string, string>();
  private readonly descendants = new Map<string, number>();
  private readonly columns = new Map<number, string[]>([[0, ["baseline"]]]);

  constructor(workers: readonly Worker[]) {
    const ordered = [...workers].sort(
      (a, b) =>
        a.created_at - b.created_at || a.worker_id.localeCompare(b.worker_id),
    );
    const children = new Map<string, string[]>();
    for (const worker of ordered) {
      const parent = worker.parent_worker_id ?? "baseline";
      this.parents.set(worker.worker_id, parent);
      const siblings = children.get(parent) ?? [];
      siblings.push(worker.worker_id);
      children.set(parent, siblings);
    }
    const depths = new Map([["baseline", 0]]);
    const visited = ["baseline"];
    for (const parent of visited) {
      for (const child of children.get(parent) ?? []) {
        if (depths.has(child)) continue;
        depths.set(child, depths.get(parent)! + 1);
        visited.push(child);
      }
    }
    // Creation order within each column keeps appended Workers from moving
    // existing cards. Unreachable/cyclic records remain browsable as a fallback.
    for (const worker of ordered) {
      const depth = depths.get(worker.worker_id) ?? 1;
      const column = this.columns.get(depth) ?? [];
      column.push(worker.worker_id);
      this.columns.set(depth, column);
    }
    for (const id of visited.reverse()) {
      this.descendants.set(
        id,
        (children.get(id) ?? []).reduce(
          (count, child) => count + 1 + (this.descendants.get(child) ?? 0),
          0,
        ),
      );
    }
  }

  ancestors(id: string): Set<string> {
    const result = new Set<string>();
    let current: string | undefined = id;
    while (current && !result.has(current)) {
      result.add(current);
      current = this.parents.get(current);
    }
    return result;
  }

  descendantCount(id: string): number {
    return this.descendants.get(id) ?? 0;
  }

  positions(
    measurements: Record<string, { height: number }> = {},
    visibleIds?: ReadonlySet<string>,
  ) {
    const positions = new Map<string, { x: number; y: number }>();
    for (const [depth, column] of this.columns) {
      let y = 0;
      for (const id of column) {
        if (visibleIds && !visibleIds.has(id)) continue;
        positions.set(id, { x: depth * columnWidth, y });
        y += (measurements[id]?.height ?? defaultHeight) + rowGap;
      }
    }
    return positions;
  }
}
