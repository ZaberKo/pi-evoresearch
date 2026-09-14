import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionContext,
  ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import type { Research, Worker } from "../src/protocol/index.js";
import { roleGuard } from "../src/runner/guards.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
describe("Worker edit boundaries", () => {
  it("enforces explicit deny rules on its own records and keeps ancestor records immutable", async () => {
    const root = mkdtempSync(join(tmpdir(), "evoresearch-guards-"));
    roots.push(root);
    const own = "evo-abcdefghijkl",
      ancestor = "evo-bcdefghijklm";
    mkdirSync(join(root, own));
    mkdirSync(join(root, ancestor));
    const research = {
      task: {
        scope: {
          allow: ["evo-*/**"],
          deny: [own + "/private.md"],
          description: "",
        },
      },
    } as Research;
    const worker = {
      worktree: root,
      record_directory: own,
      status: "running",
    } as Worker;
    const ctx = {
      cwd: root,
      sessionManager: { getSessionId: () => "owner" },
    } as unknown as ExtensionContext;
    const guard = roleGuard("worker", research, worker, true);
    const edit = (path: string) =>
      guard(
        {
          toolName: "write",
          toolCallId: path,
          input: { path, content: "record" },
        } as ToolCallEvent,
        ctx,
      );
    expect(await edit(own + "/report.md")).toBeUndefined();
    expect(await edit(own + "/private.md")).toMatchObject({
      block: true,
      reason: expect.stringContaining("outside task scope"),
    });
    expect(await edit(ancestor + "/report.md")).toMatchObject({
      block: true,
      reason: expect.stringContaining("Ancestor records"),
    });
  });
});
