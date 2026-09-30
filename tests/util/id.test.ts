import { expect, it, vi } from "vitest";
import { randomInt } from "node:crypto";
import { id } from "../../src/util.js";

vi.mock("node:crypto", async (original) => ({
  ...(await original<typeof import("node:crypto")>()),
  randomInt: vi.fn(),
}));

it("uses all lowercase letters and digits in twelve-character IDs", () => {
  for (let i = 0; i < 36; i++)
    vi.mocked(randomInt).mockReturnValueOnce(i as never);
  expect([id(), id(), id()]).toEqual([
    "abcdefghijkl",
    "mnopqrstuvwx",
    "yz0123456789",
  ]);
  expect(randomInt).toHaveBeenCalledTimes(36);
  expect(randomInt).toHaveBeenCalledWith(36);
});
