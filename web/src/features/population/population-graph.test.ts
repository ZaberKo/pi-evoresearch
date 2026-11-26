import { describe, expect, it } from "vitest";
import type { Worker } from "@evo/protocol";
import { PopulationGraph } from "./population-graph";

function worker(id: string, parent: string | null = null) {
  return {
    worker_id: id,
    parent_worker_id: parent,
    created_at: Number(id),
  } as Worker;
}

describe("Population graph", () => {
  it("shares ancestry and descendant counts across branches", () => {
    const graph = new PopulationGraph([
      worker("1"),
      worker("2", "1"),
      worker("3", "1"),
      worker("4", "2"),
      worker("5"),
    ]);
    expect(graph.ancestorIds(["4"])).toEqual(
      new Set(["4", "2", "1", "baseline"]),
    );
    expect(graph.ancestorIds(["4", "3", "2", "4"])).toEqual(
      new Set(["4", "2", "1", "baseline", "3"]),
    );
    expect(graph.descendantIds(new Set(["1", "2"]))).toEqual(
      new Set(["2", "3", "4"]),
    );
    expect(graph.descendantCount("baseline")).toBe(5);
    expect(graph.descendantCount("1")).toBe(3);
    expect(graph.descendantCount("2")).toBe(1);
    expect(graph.descendantCount("4")).toBe(0);
  });

  it("lays out appended Workers without moving existing cards", () => {
    const first = [worker("1"), worker("2", "1")];
    const before = new PopulationGraph(first).positions();
    const after = new PopulationGraph([...first, worker("3")]).positions();
    for (const item of first)
      expect(after.get(item.worker_id)).toEqual(before.get(item.worker_id));
  });

  it("leaves a gap after each measured card, including cards that grow", () => {
    const graph = new PopulationGraph([worker("1"), worker("2"), worker("3")]);
    const before = graph.positions({
      "1": { height: 170 },
      "2": { height: 220 },
    });
    expect(before.get("2")!.y).toBeGreaterThan(before.get("1")!.y + 170);
    expect(before.get("3")!.y).toBeGreaterThan(before.get("2")!.y + 220);
    const after = graph.positions({
      "1": { height: 250 },
      "2": { height: 220 },
    });
    expect(after.get("2")!.y - before.get("2")!.y).toBe(80);
    expect(after.get("3")!.y - before.get("3")!.y).toBe(80);
  });

  it("resolves deep chains when timestamps tie and children sort first", () => {
    const chain = [5, 4, 3, 2, 1].map((id) => ({
      ...worker(String(id), id === 5 ? null : String(id + 1)),
      created_at: 1,
    }));
    const positions = new PopulationGraph(chain).positions();
    expect(positions.size).toBe(6);
    expect(positions.get("1")!.x).toBe(5 * 290);
  });

  it("keeps damaged ancestry finite and its records browsable", () => {
    const graph = new PopulationGraph([worker("1", "2"), worker("2", "1")]);
    expect(graph.ancestorIds(["1", "2"])).toEqual(new Set(["1", "2"]));
    expect(graph.descendantIds(new Set(["1"]))).toEqual(new Set(["2"]));
    expect(graph.positions().size).toBe(3);
  });
});
