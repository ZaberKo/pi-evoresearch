import { afterEach, describe, expect, it, vi } from "vitest";
import { scheduleTimeout } from "../../src/util.js";

const MAX_DELAY = 2_147_483_647;
afterEach(() => vi.useRealTimers());

describe("long timeout scheduling", () => {
  it("waits across the native timer limit and fires once at its deadline", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const callback = vi.fn();
    scheduleTimeout(MAX_DELAY + 1234, callback);
    vi.advanceTimersByTime(MAX_DELAY);
    expect(callback).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1233);
    expect(callback).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(callback).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([0, 100, MAX_DELAY + 100, Number.MAX_VALUE, Infinity])(
    "cancels the pending timer for a %s ms budget",
    (delay) => {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "performance"],
      });
      const callback = vi.fn();
      const cancel = scheduleTimeout(delay, callback);
      if (delay > MAX_DELAY) {
        vi.advanceTimersByTime(MAX_DELAY);
        expect(callback).not.toHaveBeenCalled();
      }
      cancel();
      cancel();
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(MAX_DELAY);
      expect(callback).not.toHaveBeenCalled();
    },
  );
});
