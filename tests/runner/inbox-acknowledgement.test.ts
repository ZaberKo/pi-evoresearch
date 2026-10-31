import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import type { InboxMessage } from "../../src/protocol/index.js";
import { acknowledgeRecordedMessages } from "../../src/runner/notification-inbox.js";

function message(messageId: string): InboxMessage {
  return {
    research_id: "research",
    message_id: messageId,
    role: "researcher",
    worker_id: null,
    kind: "user",
    mode: "queue",
    text: "Continue the research",
    created_at: Date.now(),
    acknowledged_at: null,
  };
}

it("does not scan native history or save the session when the inbox is empty", async () => {
  const persist = vi.fn(async () => true);
  const acknowledge = vi.fn(async () => {});
  const seen = await acknowledgeRecordedMessages(
    [],
    {
      getBranch: () => {
        throw new Error("Empty inbox must not read history");
      },
    },
    persist,
    acknowledge,
  );
  expect(seen.size).toBe(0);
  expect(persist).not.toHaveBeenCalled();
  expect(acknowledge).not.toHaveBeenCalled();
});

it("confirms one batch only after its native session position is durable", async () => {
  const manager = SessionManager.inMemory(process.cwd());
  manager.appendCustomMessageEntry(
    "evoresearch-inbox",
    "Worker completed",
    true,
    {
      message_ids: ["first"],
    },
  );
  manager.appendCustomEntry("evoresearch.input_delivery", {
    message_id: "second",
  });
  let finishSave!: (saved: boolean) => void;
  const persist = vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        finishSave = resolve;
      }),
  );
  const acknowledge = vi.fn(async (_ids: string[]) => {});
  const work = acknowledgeRecordedMessages(
    [message("first"), message("unrecorded"), message("second")],
    manager,
    persist,
    acknowledge,
  );
  expect(persist).toHaveBeenCalledOnce();
  expect(acknowledge).not.toHaveBeenCalled();
  finishSave(true);
  const seen = await work;
  expect(acknowledge).toHaveBeenCalledExactlyOnceWith(["first", "second"]);
  expect(seen.has("unrecorded")).toBe(false);
});

it.each(["missing", "failed"])(
  "does not confirm messages when persistence is %s",
  async (mode) => {
    const manager = SessionManager.inMemory(process.cwd());
    manager.appendCustomEntry("evoresearch.input_delivery", {
      message_id: "recorded",
    });
    const persist = vi.fn(async () => {
      if (mode === "failed") throw new Error("Save failed");
      return false;
    });
    const acknowledge = vi.fn(async () => {});
    const work = acknowledgeRecordedMessages(
      [message("recorded")],
      manager,
      persist,
      acknowledge,
    );
    if (mode === "failed") await expect(work).rejects.toThrow("Save failed");
    else expect((await work).has("recorded")).toBe(true);
    expect(acknowledge).not.toHaveBeenCalled();
  },
);
