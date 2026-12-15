import { expect, it, vi } from "vitest";
import {
  OperationQueue,
  PENDING_OPERATION,
} from "../../src/supervisor/operation-queue.js";
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

it("keeps experiment admission FIFO across pending retries without blocking session publication", async () => {
  let release!: (value: unknown) => void;
  const dispatch = vi.fn((id: string) =>
    id === "first"
      ? new Promise((resolve) => {
          release = resolve;
        })
      : Promise.resolve({ accepted: id }),
  );
  const failed = vi.fn();
  const queue = new OperationQueue({
    dispatch,
    retired: () => false,
    failed,
  });
  const first = queue.submit("first", "begin_evaluation", {});
  const second = queue.submit("second", "begin_evaluation", {});
  const session = queue.submit("session", "session", {});
  queue.pump();
  queue.pump();
  await settle();
  expect(dispatch.mock.calls.map(([id]) => id)).toEqual(["first", "session"]);
  await expect(session).resolves.toEqual({ accepted: "session" });
  release(PENDING_OPERATION);
  await settle();
  expect(queue.pendingCount).toBe(2);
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
  await expect(Promise.all([first, second])).resolves.toEqual([
    { accepted: "first" },
    { accepted: "second" },
  ]);
  expect(failed).not.toHaveBeenCalled();
});

it("does not write a late response after the owning supervisor has retired", async () => {
  let retired = false;
  let release!: (value: unknown) => void;
  const queue = new OperationQueue({
    dispatch: () =>
      new Promise((resolve) => {
        release = resolve;
      }),
    retired: () => retired,
    failed: vi.fn(),
  });
  const late = queue.submit("late", "session", {});
  await settle();
  retired = true;
  queue.close();
  await expect(late).rejects.toMatchObject({ code: "request_cancelled" });
  release({});
  await settle();
  expect(queue.size).toBe(0);
  expect(queue.pendingCount).toBe(0);
});

it("shares identical outstanding requests and rejects conflicting reuse", async () => {
  const dispatch = vi.fn(async () => PENDING_OPERATION);
  const queue = new OperationQueue({
    dispatch,
    retired: () => false,
    failed: vi.fn(),
  });
  const a = queue.submit("a", "request_review", { worker: "w" });
  const b = queue.submit("a", "request_review", { worker: "w" });
  await expect(
    queue.submit("a", "request_review", { worker: "other" }),
  ).rejects.toMatchObject({ code: "conflict" });
  expect(dispatch).toHaveBeenCalledTimes(1);
  queue.finish("a", { ok: true });
  await expect(Promise.all([a, b])).resolves.toEqual([
    { ok: true },
    { ok: true },
  ]);
  expect(queue.pendingCount).toBe(0);
});
