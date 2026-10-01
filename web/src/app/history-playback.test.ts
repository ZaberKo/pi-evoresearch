import { expect, it } from "vitest";
import { ReplayClock } from "./history-playback";

it("advances by elapsed time even when no frames were loaded", () => {
  const clock = new ReplayClock(100, 1000, 50, 0);
  expect(clock.target(20)).toBe(101);
  // A slow request or throttled animation frame must not queue 102–109.
  expect(clock.target(200)).toBe(110);
  expect(clock.target(2000)).toBe(200);
});

it("changes speed without resetting progress or applying the new rate retroactively", () => {
  const clock = new ReplayClock(1, 1000, 50, 0);
  clock.setSpeed(100, 10); // Keep the half-event already elapsed.
  expect(clock.target(15)).toBe(2);
  clock.setSpeed(1, 20);
  expect(clock.target(520)).toBe(3);
});

it("caps advancement at the endpoint captured when playback starts", () => {
  const clock = new ReplayClock(8, 10, 100, 0);
  expect(clock.target(10_000)).toBe(10);
  expect(clock.target(20_000)).toBe(10);
});
