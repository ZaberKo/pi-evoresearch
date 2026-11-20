import { beforeEach, describe, expect, it, vi } from "vitest";
import * as client from "../../src/client.js";
import { panelFixture } from "../support/panel.js";

vi.mock("../../src/client.js", async (original) => ({
  ...(await original<typeof client>()),
  snapshot: vi.fn(),
  command: vi.fn(),
  sessionLog: vi.fn(),
  get: vi.fn(),
}));
beforeEach(() => vi.resetAllMocks());

describe("Researcher input during HTTP submission", () => {
  it("clears and disables input after losing the Supervisor", async () => {
    const { panel, data } = panelFixture();
    await panel.refresh();
    await vi.waitFor(() =>
      expect(panel.render(120).join("\n")).toContain("INPUT"),
    );
    panel.editor.setText("Keep this draft");
    vi.mocked(client.snapshot).mockRejectedValue(
      new Error("Supervisor disconnected"),
    );
    await vi.waitFor(async () => {
      await panel.refresh();
      expect(panel.render(120).join("\n")).toContain(
        "Disconnected. Message input unavailable",
      );
    });
    panel.handleInput("\r");
    expect(client.command).not.toHaveBeenCalled();
    expect(panel.editor.getText()).toBe("");
    vi.mocked(client.snapshot).mockResolvedValue(data);
    await panel.refresh();
    panel.handleInput("\x0e");
    panel.editor.setText("New instruction after reconnect");
    panel.handleInput("\r");
    await vi.waitFor(() => expect(client.command).toHaveBeenCalledOnce());
  });
  it("keeps a new draft typed while the previous message is being sent", async () => {
    const { panel } = panelFixture();
    let delivered!: (value: { commit_seq: number }) => void;
    vi.mocked(client.command).mockReturnValue(
      new Promise((resolve) => {
        delivered = resolve;
      }),
    );
    await vi.waitFor(() => expect(client.snapshot).toHaveBeenCalled());
    panel.editor.setText("First message");
    panel.handleInput("\r");
    await vi.waitFor(() => expect(client.command).toHaveBeenCalledOnce());
    panel.editor.setText("Second message draft");
    delivered({ commit_seq: 2 });
    await vi.waitFor(() => expect(panel.editor.disableSubmit).toBe(false));
    expect(panel.editor.getText()).toBe("Second message draft");
  });

  it("restores an unsent message after an HTTP failure", async () => {
    const { panel } = panelFixture();
    vi.mocked(client.command).mockRejectedValue(new Error("Connection lost"));
    panel.editor.setText("Do not lose this instruction");
    panel.handleInput("\r");
    await vi.waitFor(() =>
      expect(panel.render(120).join("\n")).toContain("Connection lost"),
    );
    expect(panel.editor.getText()).toBe("Do not lose this instruction");
    await panel.refresh();
    expect(panel.render(120).join("\n")).toContain("Connection lost");
  });

  it("clears and disables failed Researcher input and shows the cause", async () => {
    const { panel, data } = panelFixture();
    await vi.waitFor(() =>
      expect(panel.render(120).join("\n")).toContain("History 99"),
    );
    panel.editor.setText("Continue after quota recovery");
    data.research.status = "paused";
    data.research.pause_reason = "researcher_error";
    data.research.researcher_status = "failed";
    data.research.last_error = {
      source: "researcher",
      operation: "run",
      occurred_at: new Date().toISOString(),
      message: "HTTP 429: quota exhausted",
    };
    await panel.refresh();
    expect(panel.editor.focused).toBe(false);
    panel.handleInput("\r");
    panel.handleInput("\x0e");
    panel.handleInput("Do not edit the draft");
    panel.editor.onSubmit?.("Cannot bypass disabled input");
    expect(client.command).not.toHaveBeenCalled();
    expect(panel.editor.getText()).toBe("");
    const rendered = panel.render(160).join("\n");
    expect(rendered).toContain("Researcher failed. Message input unavailable");
    expect(rendered).toContain("HTTP 429: quota exhausted");
    expect(rendered).toContain("/evoresearch resume");

    // A healthy Researcher is also blocked during a global pause.
    data.research.researcher_status = "idle";
    data.research.pause_reason = "user";
    data.research.last_error = null;
    await panel.refresh();
    panel.handleInput("\x0e");
    expect(panel.editor.getText()).toBe("");
    panel.editor.setText("Cannot submit during pause");
    panel.handleInput("\r");
    expect(client.command).not.toHaveBeenCalled();
    expect(panel.render(160).join("\n")).toContain(
      "Research paused. Message input unavailable",
    );
    data.research.status = "running";
    data.research.pause_reason = null;
    await panel.refresh();
    panel.handleInput("\x0e");
    panel.editor.setText("Continue after quota recovery");
    panel.handleInput("\r");
    await vi.waitFor(() => expect(client.command).toHaveBeenCalledOnce());
    expect(client.command).toHaveBeenCalledWith(expect.anything(), "message", {
      text: "Continue after quota recovery",
      mode: "steer",
      request_id: expect.any(String),
    });
  });
  it("clears the editor when a running Researcher enters API error", async () => {
    const { panel, data } = panelFixture();
    await vi.waitFor(() =>
      expect(panel.render(160).join("\n")).toContain("History 99"),
    );
    panel.editor.setText("unfinished instruction");
    data.research.researcher_status = "api_error";
    data.research.status = "paused";
    data.research.pause_reason = "researcher_error";
    await panel.refresh();
    expect(panel.editor.getText()).toBe("");
    panel.editor.onSubmit?.("Cannot bypass API error");
    expect(client.command).not.toHaveBeenCalled();
    expect(panel.render(160).join("\n")).toContain(
      "Researcher API error. Message input unavailable",
    );
  });
});
