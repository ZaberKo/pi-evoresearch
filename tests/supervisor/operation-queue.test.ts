import { expect, it, vi } from "vitest";
import {
  OperationQueue,
  PENDING_OPERATION,
} from "../../src/supervisor/operation-queue.js";
import { httpFixture } from "../support/http-server.js";

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

it("keeps experiment admission FIFO across pending retries without blocking session publication", async () => {
  const f = await httpFixture();
  const researchId = f.service.researchId;
  f.store.enqueue(researchId, "supervisor", "begin_evaluation", {}, "first");
  f.store.enqueue(researchId, "supervisor", "begin_evaluation", {}, "second");
  f.store.enqueue(researchId, "supervisor", "session", {}, "session");
  let release!: (value: unknown) => void;
  const dispatch = vi.fn((id: string) =>
    id === "first"
      ? new Promise((resolve) => {
          release = resolve;
        })
      : Promise.resolve({ accepted: id }),
  );
  const failed = vi.fn();
  const queue = new OperationQueue(f.store, researchId, {
    dispatch,
    retired: () => false,
    failed,
  });
  queue.pump();
  queue.pump();
  await settle();
  expect(dispatch.mock.calls.map(([id]) => id)).toEqual(["first", "session"]);
  expect(f.store.response("session")?.finished_at).not.toBeNull();
  release(PENDING_OPERATION);
  await settle();
  expect(f.store.response("first")?.finished_at).toBeNull();
  queue.pump();
  await settle();
  expect(dispatch.mock.calls.map(([id]) => id)).toEqual([
    "first",
    "session",
    "first",
  ]);
  release({ accepted: "first" });
  await settle();
  queue.pump();
  await settle();
  expect(dispatch.mock.calls.map(([id]) => id)).toEqual([
    "first",
    "session",
    "first",
    "second",
  ]);
  expect(queue.size).toBe(0);
  expect(failed).not.toHaveBeenCalled();
});

it("does not write a late response after the owning supervisor has retired", async () => {
  const f = await httpFixture();
  const researchId = f.service.researchId;
  f.store.enqueue(researchId, "supervisor", "session", {}, "late");
  let retired = false;
  let release!: (value: unknown) => void;
  const queue = new OperationQueue(f.store, researchId, {
    dispatch: () =>
      new Promise((resolve) => {
        release = resolve;
      }),
    retired: () => retired,
    failed: vi.fn(),
  });
  queue.pump();
  await settle();
  retired = true;
  release({});
  await settle();
  expect(queue.size).toBe(0);
  expect(f.store.response("late")?.finished_at).toBeNull();
});
