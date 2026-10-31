import { expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Research, Snapshot, Worker } from "@evo/protocol";
import { ResearcherComposer } from "./ResearcherComposer";
import { Topbar } from "@/app/Shell";
import { workerState } from "@/lib/status";

function composer(
  status: Research["status"],
  researcherStatus: Research["researcher_status"],
) {
  return renderToStaticMarkup(
    <ResearcherComposer
      text="draft"
      onTextChange={vi.fn()}
      mode="queue"
      onModeChange={vi.fn()}
      readonly={false}
      research={{ status, researcher_status: researcherStatus }}
      viewerOnly={false}
      onSend={vi.fn()}
      onError={vi.fn()}
    />,
  );
}

it.each([
  ["paused", "idle", "Research paused"],
  ["paused", "api_error", "Researcher API error"],
  ["paused", "failed", "Researcher failed"],
  ["running", "starting", "Researcher starting"],
] as const)(
  "disables all Researcher input controls for %s/%s",
  (status, researcherStatus, label) => {
    const html = composer(status, researcherStatus);
    expect(html).toContain(label);
    expect(html.match(/disabled=""/g)).toHaveLength(3);
  },
);
it("keeps a healthy running Researcher editable", () => {
  expect(composer("running", "idle")).not.toContain('disabled=""');
});
it("shows Pause after resume has released requests, without a Keep paused action", () => {
  const snapshot = {
    research: {
      status: "running",
      researcher_status: "starting",
      pause_reason: null,
      last_error: { source: "researcher", message: "internal failure" },
    },
    task: { title: "Task" },
  } as unknown as Snapshot;
  const html = renderToStaticMarkup(
    <Topbar
      snapshot={snapshot}
      pageTitle="Agents"
      readonly={false}
      onCommand={vi.fn()}
    />,
  );
  expect(html).toContain("Pause");
  expect(html).not.toContain('disabled=""');
  expect(html).not.toContain("Keep paused");
});
it("does not replace API errors with experiment-queue labels", () => {
  expect(
    workerState(
      { evaluation_queue: ["worker"] } as Snapshot,
      { worker_id: "worker", status: "api_error" } as Worker,
    ),
  ).toEqual({ status: "api_error", label: "API error" });
});

it("allows resume to release a paused initialization without launching a replacement", () => {
  const snapshot = {
    research: {
      status: "paused",
      researcher_status: "starting",
      pause_reason: "user",
      last_error: null,
    },
    task: { title: "Task" },
  } as unknown as Snapshot;
  const html = renderToStaticMarkup(
    <Topbar
      snapshot={snapshot}
      pageTitle="Agents"
      readonly={false}
      onCommand={vi.fn()}
    />,
  );
  expect(html).toContain("Resume");
  expect(html).not.toContain('disabled=""');
});
