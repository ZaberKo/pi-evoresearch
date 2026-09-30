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
});
