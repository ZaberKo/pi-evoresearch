import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { Snapshot, Worker } from "@evo/protocol";
import { WorkerDetail } from "./WorkerDetail";

it.each([
  ["paused", "idle", false, true],
  ["paused", "api_error", false, true],
  ["paused", "failed", false, true],
  ["running", "starting", false, true],
  ["running", "idle", true, true],
  ["running", "idle", false, false],
  ["running", "running", false, false],
] as const)(
  "only offers a Researcher suggestion when input is available (%s/%s, read only: %s)",
  (status, researcherStatus, readonly, disabled) => {
    const snapshot = {
      research: {
        status,
        researcher_status: researcherStatus,
      },
      evaluations: [],
    } as unknown as Snapshot;
    const worker = {
      worker_id: "worker",
      description: "Measured implementation",
      status: "completed",
      result: null,
      parent_commit: "a".repeat(40),
      final_commit: "b".repeat(40),
    } as unknown as Worker;
    const html = renderToStaticMarkup(
      <WorkerDetail
        worker={worker}
        snapshot={snapshot}
        onClose={vi.fn()}
        onContinue={vi.fn()}
        readonly={readonly}
        historical={false}
        onOpenAgent={vi.fn()}
        metrics={{ selected: null, onChange: vi.fn() }}
      />,
    );
    const buttons = html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? [];
    const suggestion = buttons.find((button) =>
      button.includes("Suggest continuing from here"),
    );
    expect(suggestion).toBeDefined();
    expect(suggestion!.includes('disabled=""')).toBe(disabled);
    const conversation = buttons.find((button) =>
      button.includes("View Worker conversation"),
    );
    expect(conversation).toBeDefined();
    expect(conversation).not.toContain('disabled=""');
  },
);
