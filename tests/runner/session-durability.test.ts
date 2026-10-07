import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as fileSystem from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { reference } from "../../src/pi/context.js";
import { durableSessionReference } from "../../src/runner/lifecycle.js";

vi.mock("node:fs/promises", async (load) => {
  const actual = await load<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open) };
});
const native = await vi.importActual<typeof fileSystem>("node:fs/promises");
const roots: string[] = [];
beforeEach(() => {
  vi.mocked(fileSystem.open).mockImplementation(native.open);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    roots
      .splice(0)
      .map((root) => fileSystem.rm(root, { recursive: true, force: true })),
  );
});
async function session() {
  const root = await fileSystem.mkdtemp(
    join(tmpdir(), "evo-session-durability-"),
  );
  roots.push(root);
  const manager = SessionManager.create(root, join(root, "sessions"));
  manager.appendMessage({
    role: "user",
    content: "Continue",
    timestamp: Date.now(),
  });
  manager.appendMessage(fauxAssistantMessage("Recorded response"));
  return manager;
}

it("publishes an unchanged session when syncing requires Windows write access", async () => {
  const manager = await session();
  const ref = reference(manager);
  const before = await fileSystem.readFile(ref.file_path);
  vi.mocked(fileSystem.open).mockImplementation(async (path, flags, mode) => {
    const file = await native.open(path, flags, mode);
    const sync = file.sync.bind(file);
    vi.spyOn(file, "sync").mockImplementation(() =>
      flags === "r"
        ? Promise.reject(
            Object.assign(new Error("FlushFileBuffers requires write access"), {
              code: "EPERM",
            }),
          )
        : sync(),
    );
    return file;
  });
  await expect(durableSessionReference(manager)).resolves.toEqual(ref);
  expect(await fileSystem.readFile(ref.file_path)).toEqual(before);
});

it("closes the session handle and rejects publication when its flush fails", async () => {
  const manager = await session();
  const failure = new Error("Session flush failed");
  let closed: ReturnType<typeof vi.spyOn> | undefined;
  vi.mocked(fileSystem.open).mockImplementation(async (path, flags, mode) => {
    const file = await native.open(path, flags, mode);
    vi.spyOn(file, "sync").mockRejectedValue(failure);
    closed = vi.spyOn(file, "close");
    return file;
  });
  await expect(durableSessionReference(manager)).rejects.toBe(failure);
  expect(closed).toHaveBeenCalledOnce();
});
