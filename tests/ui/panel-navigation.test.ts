import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as pi from "@earendil-works/pi-coding-agent";
import * as client from "../../src/client.js";
import { panelFixture } from "../support/panel.js";
import type { Snapshot } from "../../src/protocol/index.js";
import {
  CURSOR_MARKER,
  renderFakeCursor,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { workerFixture } from "../support/research.js";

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

describe("Research panel navigation", () => {
  it("lists Workers by creation time regardless of ancestry and filters without adding ancestors", async () => {
    const { panel, data } = panelFixture({ activateInput: false });
    data.workers = [
      { worker_id: "first", parent_worker_id: null, created_at: 1 },
      { worker_id: "child", parent_worker_id: "first", created_at: 3 },
      { worker_id: "second", parent_worker_id: null, created_at: 2 },
    ].map((worker) => ({
      ...worker,
      status: worker.worker_id === "child" ? "completed" : "running",
      description:
        worker.worker_id === "child" ? "Tune the kernel" : worker.worker_id,
      assignment: { content: "Check memory use" },
      report:
        worker.worker_id === "child"
          ? { file_path: "report.md", content: "Verified cache savings" }
          : null,
    })) as Snapshot["workers"];
    await panel.refresh();
    panel.handleInput("\x1b");
    panel.handleInput("2");
    const output = panel.render(120).join("\n");
    expect(output.indexOf("Worker second")).toBeLessThan(
      output.indexOf("Worker child"),
    );
    panel.handleInput("\x06");
    vi.mocked(client.snapshot).mockClear();
    panel.handleInput("KERNEL");
    expect(panel.render(120).join("\n")).toContain("Filter › KERNEL");
    expect(panel.render(120).join("\n")).toContain("Worker second");
    expect(client.snapshot).not.toHaveBeenCalled();
    panel.handleInput("\r");
    await vi.waitFor(() =>
      expect(panel.render(120).join("\n")).toContain("filter “KERNEL”"),
    );
    expect(client.snapshot).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      undefined,
    );
    const filtered = panel.render(120).join("\n");
    expect(filtered).not.toContain("Filter › ");
    expect(filtered).toContain("filter “KERNEL”");
    expect(filtered).toContain("Worker child");
    expect(filtered).not.toContain("Worker first");
    expect(filtered).not.toContain("Worker second");

    for (const query of ["child", "MEMORY USE", "CACHE SAVINGS"]) {
      panel.handleInput("\x06");
      panel.handleInput("\x15");
      panel.handleInput(query);
      panel.handleInput("\r");
      await vi.waitFor(() =>
        expect(panel.render(120).join("\n")).toContain(`filter “${query}”`),
      );
      const output = panel.render(120).join("\n");
      expect(output).toContain("Baseline + 0 Workers");
    }
  });

  it("completes and applies a numeric expression, preserving the previous filter on error", async () => {
    const { panel, data } = panelFixture({ activateInput: false });
    data.task.auxiliary = [
      { key: "latency_ms", direction: "min", description: "Latency" },
    ];
    data.workers = [
      { id: "fast", status: "completed", loss: 0.15, latency: 20 },
      { id: "slow", status: "completed", loss: 0.25, latency: 60 },
      { id: "running", status: "running", loss: 0.1, latency: 1 },
    ].map(({ id, status, loss, latency }, i) => ({
      ...workerFixture(data.research, id),
      created_at: i,
      finished_at: i + 1,
      status: status as "completed" | "running",
      result: {
        primary: { loss },
        auxiliary: { latency_ms: latency },
        selected_runs: [1],
      },
    }));
    await panel.refresh();
    panel.handleInput("\x1b");
    panel.handleInput("2");
    const output = () => panel.render(120).join("\n");

    panel.handleInput("\x06");
    expect(output()).toContain("[Text]  Metrics");
    panel.handleInput("\x1b[Z"); // Shift+Tab
    expect(output()).toContain("Text  [Metrics]");
    expect(output()).toContain("e.g. loss <=");
    panel.handleInput("lo");
    expect(output()).toContain(
      "lo" + CURSOR_MARKER + renderFakeCursor("s") + "s",
    );
    panel.handleInput("\t");
    await vi.waitFor(() => expect(output()).toContain("loss " + CURSOR_MARKER));
    panel.handleInput("<= 0.2 && !(latency_ms >= 30)");
    expect(output()).toContain("Worker slow");
    panel.handleInput("\r");
    await vi.waitFor(() => expect(output()).toContain("1 matching Worker"));
    expect(output()).toContain("Worker fast");
    expect(output()).not.toContain("Worker slow");
    expect(output()).not.toContain("Worker running");

    panel.handleInput("\x06");
    panel.handleInput("\x15"); // Ctrl+U
    panel.handleInput("typo >= 0");
    panel.handleInput("\r");
    expect(output()).toContain('Unknown numeric metric "typo"');
    expect(output()).toContain("Worker fast");
    expect(output()).not.toContain("Worker slow");
    panel.handleInput("\x1b");
    panel.handleInput("\x06");
    expect(output()).toContain("loss <= 0.2 && !(latency_ms >= 30)");
    panel.handleInput("\x15");
    panel.handleInput("\r");
    await vi.waitFor(() => expect(output()).toContain("Baseline + 3 Workers"));
  });

  it("keeps selection and viewport together when paging or jumping in Population", async () => {
    const { panel, data } = panelFixture({ activateInput: false });
    data.workers = Array.from({ length: 20 }, (_, i) => ({
      worker_id: `worker-${i}`,
      worktree_path: `/tmp/worker-${i}`,
      status: "completed",
      created_at: i,
      description:
        i === 19 ? "Long proposal ".repeat(500) : `Group A proposal ${i}`,
      assignment: { content: `Assignment ${i}` },
      result: null,
    })).reverse() as Snapshot["workers"];
    const output = () => panel.render(120).join("\n");
    await vi.waitFor(() => expect(output()).toContain("History 99"));
    panel.handleInput("2");
    expect(output()).toContain(
      "↑↓ select   PgUp/PgDn page   Ctrl+Home/End first/last",
    );

    panel.handleInput("\x1b[1;5F"); // Ctrl+End
    expect(output()).toContain("› Worker worker-19");
    expect(output()).toContain("↵ details");
    panel.handleInput("\x1b[6~");
    expect(output()).toContain("› Worker worker-19");
    panel.handleInput("\r");
    expect(output()).toMatch(/^Worker worker-19  ✓ completed/m);
    panel.handleInput("\x1b[1;5F");
    expect(output()).toContain("Long proposal");
    panel.handleInput("\x1b");

    panel.handleInput("\x1b[1;5F");
    panel.handleInput("\x1b[5~"); // PgUp reaches an earlier Worker.
    const paged = Number(output().match(/^› Worker worker-(\d+) /m)?.[1]);
    expect(paged).toBeLessThan(18);
    const items = output().match(/Items \d+–\d+\/21/)?.[0];
    panel.handleInput("\x1b[B"); // Down continues from that Worker.
    expect(output()).toContain(`› Worker worker-${paged + 1} `);
    expect(output()).toContain(items!);
    panel.handleInput("\r");
    expect(output()).toContain(`Worker worker-${paged + 1}  ✓ completed`);
    panel.handleInput("\x1b");

    panel.handleInput("\x1b[1;5H"); // Ctrl+Home
    expect(output()).toContain("› Baseline");
    const body = panel
      .render(120)
      .findIndex((line) => line.startsWith("› Baseline"));
    panel.handleMouse({
      type: "wheel",
      x: 5,
      y: body,
      wheelDelta: 3,
    } as TuiMouseEvent);
    panel.handleInput("\r");
    expect(output()).toMatch(/^Worker worker-0  ✓ completed/m);
    panel.handleInput("\x1b");

    panel.handleInput("\x06"); // Ctrl+F
    panel.handleInput("Group A");
    panel.handleInput("\r");
    await vi.waitFor(() => expect(output()).toContain("filter “Group A”"));
    panel.handleInput("\x1b[1;5F");
    expect(output()).toContain("› Worker worker-18");

    panel.handleInput("\x06");
    panel.handleInput("\x15");
    panel.handleInput("No matches");
    panel.handleInput("\r");
    await vi.waitFor(() => expect(output()).toContain("filter “No matches”"));
    panel.handleInput("\x1b[1;5F");
    expect(output()).toContain("› Baseline");
  });

  it("pages by complete Population items and selects the first item on the new screen", async () => {
    const { panel, data, tui } = panelFixture({ activateInput: false });
    data.workers = Array.from({ length: 4 }, (_, i) => ({
      worker_id: `worker-${i}`,
      status: "completed",
      created_at: i,
      description: i === 1 ? "A\nfive\nline\nlong\nproposal" : `Proposal ${i}`,
      assignment: { content: `Assignment ${i}` },
      result: null,
    })) as Snapshot["workers"];
    const output = () => panel.render(120).join("\n");
    await vi.waitFor(() => expect(output()).toContain("History 99"));
    Object.assign(tui.terminal, { rows: 18 });
    panel.handleInput("2");
    panel.handleInput("\x1b[B");
    expect(output()).toContain("Items 1–2/5");
    expect(output()).toContain("› Worker worker-0");
    panel.handleInput("\x1b[5~");
    expect(output()).toContain("Items 1–2/5");
    expect(output()).toContain("› Worker worker-0");

    panel.handleInput("\x1b[6~");
    expect(output()).toContain("Items 3–4/5");
    expect(output()).toContain("› Worker worker-1");
    panel.handleInput("\x1b[B");
    expect(output()).toContain("› Worker worker-2");
    panel.handleInput("\x1b[5~");
    expect(output()).toContain("Items 1–2/5");
    expect(output()).toContain("› Baseline");

    panel.handleInput("\x1b[6~");
    panel.handleInput("\x1b[6~");
    expect(output()).toContain("Items 5–5/5");
    expect(output()).toContain("› Worker worker-3");
    panel.handleInput("\x1b[6~");
    expect(output()).toContain("Items 5–5/5");
    expect(output()).toContain("› Worker worker-3");
    panel.handleInput("\x1b[5~");
    expect(output()).toContain("Items 3–4/5");
    expect(output()).toContain("› Worker worker-1");
  });

  it.each([false, true])(
    "keeps the filtered Worker selected after clearing the filter and refreshing details (fullscreen=%s)",
    async (fullscreen) => {
      const { panel, data } = panelFixture({
        activateInput: false,
        fullscreen,
      });
      data.workers = Array.from({ length: 15 }, (_, i) => ({
        worker_id: `worker-${i}`,
        status: "running",
        created_at: i,
        description: `Proposal ${i}`,
        assignment: { content: `Assignment ${i}` },
        worktree_path: `/tmp/worker-${i}`,
        result: null,
      })) as Snapshot["workers"];
      await vi.waitFor(() =>
        expect(panel.render(120).join("\n")).toContain("History 99"),
      );
      panel.handleInput("\x1b");
      panel.handleInput("2");
      panel.handleInput("\x06");
      panel.handleInput("Proposal 14");
      panel.handleInput("\r");
      await vi.waitFor(() =>
        expect(panel.render(120).join("\n")).toContain("filter “Proposal 14”"),
      );
      panel.handleInput("\x06");
      panel.handleInput("\x1b");
      expect(panel.render(120).join("\n")).toContain("› Worker worker-14");
      panel.handleInput("\r");
      const details = () => panel.render(120).join("\n");
      expect(details()).toContain("Worker worker-14  ● running");
      expect(details()).toContain("Assignment 14");
      await panel.refresh();
      expect(details()).toContain("Worker worker-14  ● running");
      panel.handleInput("c");
      await vi.waitFor(() =>
        expect(client.sessionLog).toHaveBeenLastCalledWith(
          expect.anything(),
          "worker-14",
          1,
          "context",
          undefined,
          { terminal: true },
        ),
      );
    },
  );

  it("selects Baseline when clearing a filter with no matching Workers", async () => {
    const { panel, data } = panelFixture({ activateInput: false });
    data.workers = [
      {
        worker_id: "first",
        status: "running",
        created_at: 1,
        description: "First proposal",
        assignment: { content: "First assignment" },
        result: null,
      },
    ] as Snapshot["workers"];
    await vi.waitFor(() =>
      expect(panel.render(120).join("\n")).toContain("History 99"),
    );
    panel.handleInput("\x1b");
    panel.handleInput("2");
    panel.handleInput("\x06");
    panel.handleInput("no-match");
    panel.handleInput("\r");
    await vi.waitFor(() =>
      expect(panel.render(120).join("\n")).toContain("filter “no-match”"),
    );
    panel.handleInput("\x06");
    panel.handleInput("\x1b");
    panel.handleInput("\r");
    expect(panel.render(120).join("\n")).toMatch(
      /^Baseline(?:  PF)?(?: +Lines [^\n]+)?$/m,
    );
    await panel.refresh();
    expect(panel.render(120).join("\n")).toMatch(
      /^Baseline(?:  PF)?(?: +Lines [^\n]+)?$/m,
    );
  });

  it.each([60, 120])(
    "opens full-width Population details and returns to the list at width %i",
    async (width) => {
      const { panel, data } = panelFixture({ activateInput: false });
      data.task.auxiliary = [
        { key: "notes", description: "Recorded evidence" },
      ];
      data.research.baseline.result.auxiliary.notes = Array.from(
        { length: 80 },
        (_, i) => `Evidence ${i}`,
      );
      data.workers = Array.from(
        { length: 40 },
        (_, i) =>
          ({
            worker_id: `worker-${i}`,
            worktree_path: `/tmp/worker-${i}`,
            parent_worker_id: null,
            status: "completed",
            description: `Proposal ${i}`,
            assignment: { content: `Assignment ${i}` },
            result: null,
          }) as Snapshot["workers"][number],
      );
      await panel.refresh();
      panel.handleInput("2");
      const output = () => panel.render(width).join("\n");
      const range = (name: string) =>
        output().match(new RegExp(`${name} \\d+–\\d+/\\d+`))?.[0];
      const initialList = range("Items");
      expect(initialList).toMatch(/^Items 1–\d+\/41$/);
      expect(output()).not.toContain("Primary objectives");
      panel.handleInput("\r");
      expect(output()).toMatch(/^Baseline(?:  PF)?(?: +Lines [^\n]+)?$/m);
      const initialDetails = range("Lines");
      const detailHeader = panel
        .render(width)
        .findIndex(
          (line) => line.startsWith("Baseline") && line.includes("Lines "),
        );
      panel.handleMouse({
        type: "wheel",
        x: 5,
        y: detailHeader + 2,
        wheelDelta: 8,
      } as TuiMouseEvent);
      expect(range("Lines")).not.toBe(initialDetails);
      panel.handleInput("\x1b[1;5F");
      expect(output()).toContain("Evidence 79");
      panel.handleInput("\x1b");
      expect(range("Items")).toBe(initialList);
      panel.handleInput("\x1b[B");
      panel.handleInput("\r");
      expect(output()).toContain("Worker worker-0  ✓ completed");
      expect(output()).toContain("Assignment 0");
      panel.handleInput("\x1b");
      expect(output()).toContain("› Worker worker-0");
      expect(client.command).not.toHaveBeenCalled();
    },
  );

  it("turns an already open Researcher read-only when the research stops", async () => {
    const { panel, data } = panelFixture();
    await vi.waitFor(() =>
      expect(panel.render(120).join("\n")).toContain("History 99"),
    );
    panel.editor.setText("Keep this draft");
    data.research.status = "stopped";
    data.research.researcher_status = "stopped";
    await panel.refresh();
    expect(panel.editor.focused).toBe(false);
    expect(panel.render(120).join("\n")).toContain(
      "Stopped research. Message input unavailable",
    );
    panel.handleInput("\x0e");
    expect(panel.editor.focused).toBe(false);
    panel.editor.onSubmit?.("Do not send this");
    expect(client.command).not.toHaveBeenCalled();
    expect(panel.editor.getText()).toBe("");
  });

  it("keeps Population selection stable when a new child is inserted in an earlier branch", async () => {
    const { panel, data } = panelFixture({ activateInput: false });
    await vi.waitFor(() =>
      expect(panel.render(120).join("\n")).toContain("History 99"),
    );
    const add = (id: string, parent: string | null, created: number) =>
      data.workers.push({
        worker_id: id,
        parent_worker_id: parent,
        status: "running",
        created_at: created,
        description: "Description " + id,
        assignment: { content: "Assignment" },
        worktree_path: "/tmp/" + id,
      } as Snapshot["workers"][number]);
    add("first", null, 1);
    add("selected", null, 2);
    await panel.refresh();
    panel.handleInput("\x1b");
    panel.handleInput("2");
    panel.handleInput("\x1b[B");
    panel.handleInput("\x1b[B");
    add("new-child", "first", 3);
    await panel.refresh();
    panel.render(120);
    panel.handleInput("\r");
    expect(panel.render(120).join("\n")).toContain(
      "Worker selected  ● running",
    );
    panel.handleInput("c");
    await vi.waitFor(() =>
      expect(client.sessionLog).toHaveBeenLastCalledWith(
        expect.anything(),
        "selected",
        1,
        "context",
        undefined,
        { terminal: true },
      ),
    );
  });

  it("opens Worker and nested Reviewer sessions read-only and preserves an opened session after completion", async () => {
    const { panel, data } = panelFixture({ activateInput: false });
    data.workers.push({
      worker_id: "worker-a",
      parent_worker_id: null,
      status: "reviewing",
      created_at: 1,
      description: "Investigate caching",
      assignment: { content: "Investigate caching" },
      worktree_path: "/tmp/worker-a",
    } as Snapshot["workers"][number]);
    await vi.waitFor(() =>
      expect(panel.render(120).join("\n")).toContain("History 99"),
    );
    panel.handleInput("\x1b");
    expect(panel.render(120).join("\n")).toContain("└─ Reviewer");
    const agentLines = panel.render(120);
    const workerRow = agentLines.findIndex((line) =>
      line.includes("Worker worker-a"),
    );
    expect(workerRow).toBeGreaterThan(0);
    expect(agentLines[workerRow]).not.toContain("Investigate caching");
    const descriptionRow = agentLines.findIndex((line) =>
      line.includes("Investigate caching"),
    );
    expect(descriptionRow).toBeGreaterThan(workerRow);
    panel.handleMouse({
      type: "click",
      button: "left",
      x: 8,
      y: descriptionRow,
      screenX: 8,
      screenY: descriptionRow,
      width: 120,
      height: 45,
      shift: false,
      alt: false,
      ctrl: false,
    });
    await vi.waitFor(() =>
      expect(client.sessionLog).toHaveBeenLastCalledWith(
        expect.anything(),
        "worker-a",
        1,
        "context",
        undefined,
        { terminal: true },
      ),
    );
    expect(panel.render(120)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^Agents › Worker worker-a {2,}\[Context\]$/),
        "Session: /tmp/session.jsonl",
        expect.stringMatching(/^ *READ ONLY .*◆ Worker worker-a/),
      ]),
    );
    expect(panel.render(120).join("\n")).toContain("c full history");
    panel.handleInput("c");
    expect(panel.render(120)).toContain("Session: /tmp/session.jsonl");
    await vi.waitFor(() =>
      expect(client.sessionLog).toHaveBeenLastCalledWith(
        expect.anything(),
        "worker-a",
        1,
        "history",
        undefined,
        { terminal: true },
      ),
    );
    expect(panel.render(120)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /^Agents › Worker worker-a {2,}\[Full History\]$/,
        ),
      ]),
    );
    expect(panel.render(52)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^Agents › .*\[Full History\]$/),
      ]),
    );
    expect(panel.render(120).join("\n")).toContain("c context");
    panel.handleInput("c");
    expect(panel.render(120).join("\n")).toContain("c full history");
    panel.handleInput("\r");
    expect(panel.editor.focused).toBe(false);
    panel.handleInput("\x1b");
    panel.handleInput("\x1b[B");
    panel.handleInput("\r");
    expect(panel.render(120).join("\n")).toContain("No reviews recorded yet.");
    data.reviews.push({
      worker_id: "worker-a",
      review_id: "review-a",
      reviewer_id: "reviewer-a",
      status: "running",
      decision: null,
    } as Snapshot["reviews"][number]);
    await vi.waitFor(async () => {
      await panel.refresh();
      expect(client.sessionLog).toHaveBeenLastCalledWith(
        expect.anything(),
        "review:review-a",
        1,
        "context",
        undefined,
        { terminal: true },
      );
    });
    data.workers[0]!.status = "completed";
    data.reviews[0]!.status = "completed";
    await panel.refresh();
    expect(panel.render(120)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /^Agents › Worker worker-a › Review 1 {2,}\[Context\]$/,
        ),
        "Session: /tmp/session.jsonl",
        expect.stringMatching(/^ *READ ONLY .*◆ Reviewer reviewer-a/),
      ]),
    );
    expect(panel.editor.focused).toBe(false);
    const beforeScroll = panel.render(120).join("\n");
    expect(beforeScroll).toContain("↓ following");
    panel.handleInput("\x1b[A");
    expect(panel.render(120).join("\n")).toContain("↑ scrolled up");
    expect(panel.render(120).join("\n")).toContain("› Review 1");
    panel.handleInput("\x1b");
    const tree = panel.render(120).join("\n");
    expect(tree).not.toContain("Worker worker-a");
    expect(tree).toContain("0 active Workers");
    expect(client.command).not.toHaveBeenCalled();
  });

  it("opens a finished review from an evaluating Worker's conversation and returns to the Worker", async () => {
    const { panel, data } = panelFixture({ activateInput: false });
    data.workers.push({
      worker_id: "worker-a",
      status: "evaluating",
      created_at: 1,
      description: "Evaluate caching",
      assignment: { content: "Evaluate caching" },
    } as Snapshot["workers"][number]);
    await vi.waitFor(() =>
      expect(panel.render(120).join("\n")).toContain("History 99"),
    );
    panel.handleInput("\x1b");
    panel.handleInput("\x1b[B");
    panel.handleInput("\r");
    const view = () => panel.render(120).join("\n");
    expect(view()).not.toContain("r reviews");
    panel.handleInput("r");
    expect(view()).not.toContain("› Review");

    data.reviews.push({
      review_id: "review-a",
      reviewer_id: "reviewer-a",
      worker_id: "worker-a",
      status: "completed",
      decision: "approved",
    } as Snapshot["reviews"][number]);
    await vi.waitFor(async () => {
      await panel.refresh();
      expect(view()).toContain("r reviews");
    });
    panel.handleInput("r");
    await vi.waitFor(() =>
      expect(client.sessionLog).toHaveBeenLastCalledWith(
        expect.anything(),
        "review:review-a",
        1,
        "context",
        undefined,
        { terminal: true },
      ),
    );
    expect(view()).toContain("Worker worker-a › Review 1");
    expect(view()).toContain("approved");

    panel.handleInput("\x1b");
    expect(view()).not.toContain("› Review");
    expect(view()).toContain("r reviews");
  });

  it("keeps page navigation separate from conversation input and preserves drafts", () => {
    const { panel } = panelFixture();
    panel.handleInput("1234567");
    panel.handleInput("\x1b[D");
    expect(panel.editor.getText()).toBe("1234567");
    expect(panel.editor.getCursor().col).toBe(6);
    panel.handleInput("\x1b");
    panel.handleInput("\x1b[D");
    expect(panel.render(120).join("\n")).toContain("[3 Settings]");
    panel.handleInput("\x1b[C");
    expect(panel.render(120).join("\n")).toContain("[1 Agents]");
    panel.handleInput("\r");
    expect(panel.editor.focused).toBe(false);
    expect(panel.editor.getText()).toBe("1234567");
    panel.handleInput("\x0e");
    expect(panel.editor.focused).toBe(true);
    expect(client.command).not.toHaveBeenCalled();
  });

  it("opens conversations from Agents in browse mode and enables only Researcher input", () => {
    const { panel } = panelFixture({ activateInput: false });
    expect(panel.editor.focused).toBe(false);
    const dock = panel.render(120).join("\n");
    expect(dock).toContain("Enter or Ctrl+N to write to Researcher");
    expect(dock).not.toContain("click");
    panel.handleInput("3");
    expect(panel.render(120).join("\n")).toContain("[3 Settings]");
    panel.handleInput("1");
    panel.handleInput("\r");
    expect(panel.editor.focused).toBe(false);
    panel.handleInput("\x0e");
    panel.handleInput("1234567");
    panel.handleInput("\x1b[D");
    panel.handleInput("x");
    expect(panel.editor.getText()).toBe("123456x7");
    panel.handleInput("\x1b"); // browse
    panel.handleInput("\x1b"); // tree
    expect(panel.render(120).join("\n")).not.toContain("Agents › Researcher");
    panel.handleInput("\r");
    expect(panel.editor.focused).toBe(false);
    expect(panel.editor.getText()).toBe("123456x7");
  });

  it("shows stopped Researcher history with disabled input", async () => {
    const { panel, data } = panelFixture({ readOnly: true });
    data.research.status = "stopped";
    data.research.researcher_status = "stopped";
    await panel.refresh();
    const output = () => panel.render(120).join("\n");
    expect(output()).toContain("Stopped research. Message input unavailable");
    expect(output()).toContain("READ ONLY");
    panel.handleInput("\x0e");
    expect(output().match(/message input unavailable/gi)).toHaveLength(1);
    panel.handleInput("Cannot send this");
    expect(panel.editor.focused).toBe(false);
    expect(panel.editor.getText()).toBe("");
    panel.editor.onSubmit?.("Cannot bypass read-only mode");
    expect(client.command).not.toHaveBeenCalled();
    panel.handleInput("\x1b");
    expect(panel.render(120).join("\n")).toContain("[1 Agents]");
  });

  it("shows running Agents in a read-only viewer without granting input authority", async () => {
    const { panel, data } = panelFixture({ readOnly: true });
    data.workers.push({
      worker_id: "worker-a",
      status: "reviewing",
      created_at: 1,
      description: "Inspect the current implementation",
      assignment: { content: "Inspect the current implementation" },
      worktree_path: "/tmp/worker-a",
    } as Snapshot["workers"][number]);
    await panel.refresh();
    await vi.waitFor(() =>
      expect(panel.render(120).join("\n")).toContain("History 99"),
    );
    let text = panel.render(120).join("\n");
    expect(text).toContain("Attach to the running research to send messages");
    expect(text).not.toContain("stopped");
    panel.handleInput("\x0e");
    panel.editor.onSubmit?.("Cannot control another Pi's research");
    expect(panel.editor.focused).toBe(false);
    expect(client.command).not.toHaveBeenCalled();

    panel.handleInput("\x1b");
    text = panel.render(120).join("\n");
    expect(text).toContain("Current agents");
    expect(text).toContain("1 active Workers");
    expect(text).toContain("Worker worker-a");
    expect(text).toContain("Reviewer");
    panel.handleInput("\x1b[B");
    panel.handleInput("\r");
    await vi.waitFor(() =>
      expect(client.sessionLog).toHaveBeenLastCalledWith(
        expect.anything(),
        "worker-a",
        1,
        "context",
        undefined,
        { terminal: true },
      ),
    );
    expect(panel.render(120)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^Agents › Worker worker-a {2,}\[Context\]$/),
        expect.stringMatching(/^ *READ ONLY .*◆ Worker worker-a/),
      ]),
    );
    expect(client.command).not.toHaveBeenCalled();
  });
});
