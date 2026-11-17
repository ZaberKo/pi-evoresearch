import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as pi from "@earendil-works/pi-coding-agent";
import * as client from "../../src/client.js";
import { panelFixture } from "../support/panel.js";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { ConversationView } from "../../src/ui/conversation.js";
import type { TuiMouseEvent } from "@earendil-works/pi-tui";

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

describe("Research panel history", () => {
  it("resumes following on submission, but does not undo a later manual scroll when delivery finishes", async () => {
    const { panel } = panelFixture();
    await vi.waitFor(() =>
      expect(panel.render(120).join("\n")).toContain("History 99"),
    );
    panel.handleMouse({ type: "wheel", wheelDelta: -15 } as TuiMouseEvent);
    expect(panel.render(120).join("\n")).not.toContain("History 99");
    let delivered!: () => void;
    vi.mocked(client.command).mockReturnValue(
      new Promise((resolve) => {
        delivered = () => resolve({ commit_seq: 2 });
      }),
    );
    panel.editor.setText("Continue research");
    panel.handleInput("\r");
    expect(panel.render(120).join("\n")).toContain("History 99");
    panel.handleMouse({ type: "wheel", wheelDelta: -15 } as TuiMouseEvent);
    const history = () =>
      panel.render(120).flatMap((line) => line.match(/History \d+/g) ?? []);
    const before = history();
    delivered();
    await vi.waitFor(() => expect(panel.editor.disableSubmit).toBe(false));
    expect(history()).toEqual(before);
  });

  it("follows later output after scrolling down to the end, including an extra wheel tick at the end", async () => {
    const { panel, data } = panelFixture({ activateInput: false });
    await vi.waitFor(() =>
      expect(panel.render(120).join("\n")).toContain("History 99"),
    );
    panel.handleMouse({ type: "wheel", wheelDelta: -12 } as TuiMouseEvent);
    expect(panel.render(120).join("\n")).not.toContain("History 99");
    panel.handleMouse({ type: "wheel", wheelDelta: 1000 } as TuiMouseEvent);
    expect(panel.render(120).join("\n")).toContain("History 99");
    panel.handleMouse({ type: "wheel", wheelDelta: 3 } as TuiMouseEvent);
    vi.mocked(client.sessionLog).mockResolvedValue({
      model: null,
      display: null,
      entries: [
        {
          message: fauxAssistantMessage([
            {
              type: "text",
              text: Array.from({ length: 120 }, (_, i) => `History ${i}`).join(
                "\n\n",
              ),
            },
          ]),
        },
      ],
      total: 1,
      next_before: null,
      path: "/tmp/session.jsonl",
      system_prompt: "System",
    });
    data.as_of_seq++;
    data.research.researcher_session = {
      session_id: "researcher-session",
      file_path: "/tmp/session.jsonl",
      last_entry_id: "new-entry",
      leaf_id: "new-entry",
      branch_hash: "a".repeat(64),
    };
    await panel.refresh();
    expect(panel.render(120).join("\n")).toContain("History 119");
  });

  it("keeps the scrolled conversation visible while a closing live session switches to saved history", async () => {
    const manager = pi.SessionManager.inMemory();
    manager.appendMessage(
      fauxAssistantMessage([
        {
          type: "text",
          text: Array.from({ length: 100 }, (_, i) => `History ${i}`).join(
            "\n\n",
          ),
        },
      ]),
    );
    const entries = manager.getBranch();
    const { panel } = panelFixture({ activateInput: false });
    vi.mocked(client.get).mockResolvedValue({
      live: true,
      epoch: "role-one",
      sequence: 0,
      events: [],
      reset: {
        entries,
        cwd: "/tmp",
        path: "/tmp/session.jsonl",
        system_prompt: "System",
        display: null,
        commands: [],
        pending_tool_calls: [],
      },
    });
    await vi.waitFor(() =>
      expect(panel.render(120).join("\n")).toContain("History 99"),
    );
    await vi.waitFor(() =>
      expect(client.get).toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining("epoch=role-one"),
      ),
    );
    panel.handleInput("\x1b[5~"); // Scroll above the latest messages.
    const before = panel
      .render(120)
      .flatMap((line) => line.match(/History \d+/g) ?? []);
    expect(before.length).toBeGreaterThan(0);
    let resolveLog!: (
      value: Awaited<ReturnType<typeof client.sessionLog>>,
    ) => void;
    vi.mocked(client.sessionLog).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveLog = resolve;
        }),
    );
    vi.mocked(client.sessionLog).mockClear();
    vi.mocked(client.get).mockResolvedValue({
      live: false,
      epoch: "role-one",
      sequence: 0,
      events: [],
    });
    await vi.waitFor(() => expect(client.sessionLog).toHaveBeenCalled());
    expect(
      panel.render(120).flatMap((line) => line.match(/History \d+/g) ?? []),
    ).toEqual(before);
    resolveLog({
      entries,
      total: 1,
      next_before: null,
      path: "/tmp/session.jsonl",
      system_prompt: "System",
    } as Awaited<ReturnType<typeof client.sessionLog>>);
    await vi.waitFor(() =>
      expect(
        panel.render(120).flatMap((line) => line.match(/History \d+/g) ?? []),
      ).toEqual(before),
    );
    await panel.refresh();
    expect(
      panel.render(120).flatMap((line) => line.match(/History \d+/g) ?? []),
    ).toEqual(before);
  });

  it("scrolls history only in browse focus and restores native thinking visibility with Ctrl+T", async () => {
    const { panel } = panelFixture();
    await vi.waitFor(() => expect(client.sessionLog).toHaveBeenCalled());
    await vi.waitFor(() =>
      expect(panel.render(120).join("\n")).toContain("History 99"),
    );
    panel.handleInput("\x1b[5~");
    expect(panel.render(120).join("\n")).toContain("History 99");
    panel.handleInput("\x1b");
    panel.handleInput("\x1b[5~");
    expect(panel.render(120).join("\n")).not.toContain("History 99");
    panel.handleInput("\x1b[1;5F");
    expect(panel.render(120).join("\n")).toContain("History 99");
    const toggle = vi.spyOn(ConversationView.prototype, "setHideThinking");
    panel.handleInput("\x14");
    expect(toggle).toHaveBeenLastCalledWith(true);
    panel.handleInput("\x0e");
    panel.handleInput("\x14");
    expect(toggle).toHaveBeenLastCalledWith(false);
    expect(panel.editor.getText()).toBe("");
  });

  it("uses native thinking components for both existing and newly received messages", () => {
    const { tui } = panelFixture();
    const view = new ConversationView(tui, "/tmp");
    const message = fauxAssistantMessage([
      { type: "thinking", thinking: "PRIVATE THOUGHT" },
      { type: "text", text: "Answer" },
    ]);
    view.reset([{ message: message as unknown as Record<string, unknown> }]);
    const output = () =>
      view.components.flatMap((c) => c.render(100)).join("\n");
    expect(output()).toContain("PRIVATE THOUGHT");
    view.setHideThinking(true);
    expect(output()).not.toContain("PRIVATE THOUGHT");
    view.event({ type: "message_start", message });
    expect(output()).not.toContain("PRIVATE THOUGHT");
    view.setHideThinking(false);
    expect(output()).toContain("PRIVATE THOUGHT");
    view.dispose();
  });
});
