import { describe, expect, it } from "vitest";
import { activeAgents } from "../../src/ui/agents.js";
import { agentsView } from "../../src/ui/agents-view.js";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Snapshot, Worker } from "../../src/protocol/index.js";

function snapshot(): Parameters<typeof activeAgents>[0] {
  return {
    research: { researcher_status: "running" },
    workers: [
      { worker_id: "finished", status: "completed", created_at: 0 },
      {
        worker_id: "review",
        status: "reviewing",
        created_at: 2,
        description: "Review proposal",
      },
      {
        worker_id: "queued",
        status: "queued",
        created_at: 1,
        description: "New proposal",
      },
      { worker_id: "failed", status: "failed", created_at: 3 },
      {
        worker_id: "evaluate",
        status: "running",
        created_at: 4,
        description: "Evaluate proposal",
      },
    ] as Worker[],
    evaluation_queue: ["evaluate"],
    reviews: [
      {
        review_id: "current-review",

        reviewer_id: "reviewer-test",
        decision: "approved" as const,
        research_id: "research",
        worker_id: "review",
        reviewed_commit: "a".repeat(40),

        status: "running",
        created_at: 2,
        finished_at: null,
        last_error: null,
        session: null,
        feedback: "",
      },
    ],
  };
}

describe("active Agent tree", () => {
  it("keeps inherited Workers as siblings under the Researcher", () => {
    const data = snapshot();
    data.workers.find((w) => w.worker_id === "review")!.parent_worker_id =
      "queued";
    data.workers.find((w) => w.worker_id === "evaluate")!.parent_worker_id =
      "review";
    const nodes = activeAgents(data);
    expect(
      nodes.filter((node) => node.role === "worker").map((node) => node.prefix),
    ).toEqual(["├─ ", "├─ ", "└─ "]);
    expect(nodes.find((node) => node.role === "reviewer")?.prefix).toBe(
      "│  └─ ",
    );
  });
  it("shows current delegation with a Reviewer beneath only its reviewing Worker", () => {
    const nodes = activeAgents(snapshot());
    expect(nodes.map(({ target }) => target)).toEqual([
      "researcher",
      "queued",
      "review",
      "reviewer:review",
      "evaluate",
    ]);
    expect(
      nodes.find(({ target }) => target === "reviewer:review"),
    ).toMatchObject({
      role: "reviewer",
      workerId: "review",
      prefix: "│  └─ ",
    });
    expect(nodes.at(-1)).toMatchObject({
      status: "waiting for experiment",
      prefix: "└─ ",
    });
  });
  it("removes finished reviews and Workers as their lifecycle changes", () => {
    const data = snapshot();
    const worker = data.workers.find((w) => w.worker_id === "review")!;
    worker.status = "running";
    data.reviews[0]!.status = "completed";
    expect(activeAgents(data).some((node) => node.role === "reviewer")).toBe(
      false,
    );
    worker.status = "completed";
    expect(activeAgents(data).some((node) => node.workerId === "review")).toBe(
      false,
    );
  });
  it("keeps the saved Researcher accessible after stop without presenting old Workers as live", () => {
    expect(activeAgents(snapshot(), true)).toMatchObject([
      { target: "researcher", status: "stopped" },
    ]);
  });

  it("keeps Agent click regions inside the visible body when the terminal shrinks", () => {
    const theme = { fg: (_: string, text: string) => text } as Theme;
    const data = snapshot();
    for (const height of [0, 1, 2, 3, 10, 30]) {
      const view = agentsView({
        snapshot: {
          ...data,
          research: {
            ...data.research,
            created_at: 0,
            status: "running",
          },
          timing: {
            recorded_at: 0,
            stopped_at: null,
            stop_time_estimated: false,
          },
        } as Snapshot,
        saved: false,
        target: "review",
        theme,
        width: 80,
        height,
      });
      expect(view.lines.length).toBeLessThanOrEqual(height);
      for (const region of view.regions) {
        expect(region.y).toBeLessThan(height);
        expect(view.lines[region.y]).toBeDefined();
      }
    }
  });
});
