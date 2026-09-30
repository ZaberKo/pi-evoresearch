import { describe, expect, it, vi } from "vitest";
import type { ResearchSession } from "../../src/pi/session.js";
import { researchCommands, submitResearchInput } from "../../src/pi/ui.js";

function handleFixture() {
  const runner = {
    getRegisteredCommands: () => [
      {
        invocationName: "search",
        description: "Search",
        getArgumentCompletions: vi.fn(),
      },
    ],
  };
  const handle = {
    session: {
      extensionRunner: runner,
      promptTemplates: [{ name: "plan", description: "Plan" }],
      prompt: vi.fn(async (_text, options) => options.preflightResult(true)),
      bindExtensions: vi.fn(),
      abort: vi.fn(),
    },
    loader: {
      getSkills: () => ({
        skills: [{ name: "papers", description: "Read papers" }],
      }),
    },
    manager: { getCwd: () => "/tmp" },
    compactWhenIdle: vi.fn(async () => {}),
    dispose: vi.fn(),
    runInScope: vi.fn((callback: () => unknown) => callback()),
  };
  Object.assign(handle, {
    promptWhenReady: async (
      ...args: Parameters<ResearchSession["promptWhenReady"]>
    ) => {
      return handle.session.prompt(args[0], args[1]);
    },
  });
  return {
    handle: handle as unknown as ResearchSession,
    actual: handle,
    runner,
  };
}

describe("live research session input", () => {
  it("uses native prompt and allows queued input before the model finishes", async () => {
    const { handle, actual } = handleFixture();
    let finish!: () => void;
    const accepted = vi.fn();
    actual.session.prompt.mockImplementation(async (_text, options) => {
      options.preflightResult(true);
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    const operation = submitResearchInput(
      handle,
      "@src/code.ts investigate",
      "steer",
      accepted,
    );
    await vi.waitFor(() => expect(accepted).toHaveBeenCalledOnce());
    expect(actual.session.prompt).toHaveBeenCalledWith(
      "@src/code.ts investigate",
      expect.objectContaining({ streamingBehavior: "steer" }),
    );
    finish();
    await operation;
  });
  it("passes installed commands, skills and templates through the session", async () => {
    const { handle, actual } = handleFixture();
    for (const command of [
      "/search papers",
      "/skill:papers examples",
      "/plan improve",
    ]) {
      await submitResearchInput(handle, command, "queue");
    }
    expect(actual.session.prompt).toHaveBeenCalledTimes(3);
    expect(researchCommands(handle).map((command) => command.name)).toEqual([
      "compact",
      "search",
      "plan",
      "skill:papers",
    ]);
  });
  it.each([" ", "\t", "\n"])(
    "recognizes /compact separated by %j without sending it to the model",
    async (separator) => {
      const { handle, actual } = handleFixture();
      await submitResearchInput(
        handle,
        "/compact" + separator + "protect experiments",
        "queue",
      );
      expect(actual.compactWhenIdle).toHaveBeenCalledWith(
        "protect experiments",
      );
      expect(actual.session.prompt).not.toHaveBeenCalled();
    },
  );
  it("propagates input failures without claiming the input was accepted", async () => {
    const { handle, actual } = handleFixture();
    actual.session.prompt.mockRejectedValue(new Error("Model missing"));
    const accepted = vi.fn();
    await expect(
      submitResearchInput(handle, "hello", "queue", accepted),
    ).rejects.toThrow("Model missing");
    expect(accepted).not.toHaveBeenCalled();
    expect(actual.session.prompt).toHaveBeenCalledOnce();
  });
});
