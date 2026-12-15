import { expect, it } from "vitest";
import {
  errorPreview,
  executionErrorText,
  rawError,
} from "../../src/error-text.js";

it("quotes system errors once and leaves the surrounding instructions readable", () => {
  const diagnostic = Object.assign(new Error("disk offline"), { code: "EIO" });
  expect(executionErrorText(diagnostic)).toBe(rawError(diagnostic));
  const prefixed = "Could not save log.\n" + rawError(diagnostic);
  expect(
    executionErrorText(Object.assign(new Error(prefixed), { code: "EIO" })),
  ).toBe(prefixed);
  expect(executionErrorText(new Error("Check the output path."))).toBe(
    "Check the output path.",
  );
});

it("keeps raw diagnostics separate from the next message even after truncation", () => {
  const incomplete = "<raw_error>\nfirst line";
  expect(errorPreview(incomplete, 100)).toBe(incomplete + "\n</raw_error>");
  expect(errorPreview(incomplete, 17)).toBe(
    "<raw_error>\nfirst…\n</raw_error>",
  );
  expect(errorPreview("Reason:\n" + incomplete, 13)).toBe("Reason:\n…");
});
