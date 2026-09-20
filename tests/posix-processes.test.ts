import { describe, expect, it } from "vitest";
import {
  inspectPosixGroupListing,
  inspectProcessGroup,
} from "../src/resources/process-group.js";
import { processIdentity, parseLinuxProcessStat } from "../src/util.js";

describe("portable process inspection", () => {
  it("reads procfs fields after the complete parenthesized name", () => {
    const fields = [
      "S",
      "1",
      "200",
      "200",
      ...Array(15).fill("0"),
      "9007199254740993",
    ];
    expect(
      parseLinuxProcessStat(
        "201 (name ) with\n spaces) " + fields.join(" "),
        201,
      ),
    ).toEqual({
      state: "S",
      processGroup: 200,
      sessionId: 200,
      start: "9007199254740993",
    });
    expect(
      parseLinuxProcessStat("202 (name) " + fields.join(" "), 201),
    ).toBeNull();
    fields[19] = "not-a-time";
    expect(
      parseLinuxProcessStat("201 (name) " + fields.join(" "), 201),
    ).toBeNull();
  });
  it("recognizes live descendants after the group leader has disappeared", () => {
    expect(inspectPosixGroupListing("201 200 S\n202 200 Z\n", 200)).toBe(
      "alive",
    );
    expect(inspectPosixGroupListing("202 200 Z+\n203 300 S\n", 200)).toBe(
      "exited",
    );
  });
  it("does not treat malformed process listings as proof of exit", () => {
    expect(inspectPosixGroupListing("unexpected output\n", 200)).toBe(
      "unknown",
    );
    expect(inspectPosixGroupListing("", 200)).toBe("exited");
  });
  it("uses ps for the macOS adapter without depending on procfs", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    try {
      Object.defineProperty(process, "platform", {
        ...descriptor,
        value: "darwin",
      });
      expect(await processIdentity(process.pid)).toMatch(/^darwin:/);
      // A deliberately wrong creation identity must never authorize this PID.
      expect(await inspectProcessGroup(process.pid, "another-process")).toBe(
        "exited",
      );
    } finally {
      Object.defineProperty(process, "platform", descriptor);
    }
  });
});
