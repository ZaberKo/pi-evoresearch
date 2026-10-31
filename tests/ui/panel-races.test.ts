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
  it("disables input after losing the Supervisor and preserves the draft until reconnect", async () => {
    const { panel, data } = panelFixture();
    await panel.refresh();
    await vi.waitFor(() =>
      expect(panel.render(120).join("\n")).toContain("input"),
    );
    panel.editor.setText("Keep this draft");
    vi.mocked(client.snapshot).mockRejectedValue(
      new Error("Supervisor disconnected"),
    );
    await vi.waitFor(async () => {
      await panel.refresh();
      expect(panel.render(120).join("\n")).toContain(
        "Disconnected · message input unavailable",
      );
    });
    panel.handleInput("\r");
    expect(client.command).not.toHaveBeenCalled();
    expect(panel.editor.getText()).toBe("Keep this draft");
    vi.mocked(client.snapshot).mockResolvedValue(data);
    await panel.refresh();
    panel.handleInput("\x0e");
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

  it("shows failed-Researcher recovery guidance and restores the rejected draft", async () => {
    const { panel, data } = panelFixture();
    data.research.status = "paused";
    data.research.pause_reason = "researcher_failed";
    data.research.researcher_status = "failed";
    vi.mocked(client.command).mockRejectedValue(
      Object.assign(
        new Error(
          "Researcher has failed. Fix the reported cause and run /evoresearch resume before sending another message.",
        ),
        { code: "researcher_unavailable" },
      ),
    );
    await panel.refresh();
    panel.editor.setText("Continue after quota recovery");
    panel.handleInput("\r");
    await vi.waitFor(() => expect(panel.editor.disableSubmit).toBe(false));
    expect(client.command).toHaveBeenCalledOnce();
    expect(panel.editor.getText()).toBe("Continue after quota recovery");
    expect(panel.render(160).join("\n")).toContain("/evoresearch resume");
  });
});
