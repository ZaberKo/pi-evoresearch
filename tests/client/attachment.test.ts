import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { Store } from "../../src/store/index.js";
import {
  claimAttachment,
  releaseAttachment,
  attachmentKey,
} from "../../src/attachment.js";
import { processIdentity } from "../../src/process/identity.js";
import { researchFixture } from "../support/supervisor.js";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "evo-attachment-"));
  const store = new Store(join(root, "state.sqlite"));
  const research = researchFixture(root);
  store.createResearch(research);
  onTestFinished(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  return { store, researchId: research.research_id };
}

async function peer(store: Store, researchId: string) {
  const child = fork(
    resolve("tests/fixtures/attachment-process.ts"),
    [store.path, researchId],
    {
      execArgv: ["--import", "tsx"],
      silent: true,
    },
  );
  onTestFinished(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill();
    await exited;
  });
  let errors = "";
  child.stderr?.on("data", (chunk) => {
    errors += String(chunk);
  });
  await new Promise<void>((resolve, reject) => {
    child.once("message", () => resolve());
    child.once("error", reject);
    child.once("exit", () =>
      reject(new Error(errors || "Peer exited before ready")),
    );
  });
  let request = 0;
  return {
    child,
    send(action: "claim" | "release") {
      return new Promise<{ acquired?: boolean; error?: string }>(
        (resolve, reject) => {
          const sequence = ++request;
          const receive = (message: {
            request: number;
            acquired?: boolean;
            error?: string;
          }) => {
            if (message.request !== sequence) return;
            child.off("message", receive);
            resolve(message);
          };
          child.on("message", receive);
          child.send({ request: sequence, action }, (error) => {
            if (error) reject(error);
          });
        },
      );
    },
  };
}

it("keeps ownership across extension reload and releases it explicitly", async () => {
  const { store, researchId } = await fixture();
  expect(await claimAttachment(store, researchId)).toBe(true);
  const recorded = store.metadata(attachmentKey(researchId));
  vi.resetModules();
  const reloaded = await import("../../src/attachment.js");
  expect(await reloaded.claimAttachment(store, researchId)).toBe(false);
  expect(store.metadata(attachmentKey(researchId))).toEqual(recorded);
  await reloaded.releaseAttachment(store, researchId);
  expect(store.metadata(attachmentKey(researchId))).toBeUndefined();
});

it("allows one claimant, hands over after detach, and reclaims a killed Pi", async () => {
  const { store, researchId } = await fixture();
  const first = await peer(store, researchId);
  const second = await peer(store, researchId);
  const results = await Promise.all([
    first.send("claim"),
    second.send("claim"),
  ]);
  expect(results.filter((r) => r.acquired)).toHaveLength(1);
  expect(results.filter((r) => r.error?.includes("another Pi"))).toHaveLength(
    1,
  );
  const winner = results[0]!.acquired ? first : second;
  const next = winner === first ? second : first;
  await expect(claimAttachment(store, researchId)).rejects.toThrow(
    "another Pi",
  );
  const previous = store.metadata(attachmentKey(researchId));
  await releaseAttachment(store, researchId);
  expect(store.metadata(attachmentKey(researchId))).toEqual(previous);
  await winner.send("release");
  expect((await next.send("claim")).acquired).toBe(true);
  const oldToken = store.issueToken(researchId, "admin");
  const exited = once(next.child, "exit");
  next.child.kill("SIGKILL");
  await exited;
  expect(await claimAttachment(store, researchId)).toBe(true);
  expect(store.capability(oldToken)).toBeUndefined();
  await releaseAttachment(store, researchId);
});

it("distinguishes PID reuse and refuses to steal an owner whose identity is unknown", async () => {
  const { store, researchId } = await fixture();
  const start = await processIdentity(process.pid);
  if (start !== null) {
    store.setMetadata(attachmentKey(researchId), {
      pid: process.pid,
      start_identity: "previous-start",
      nonce: "stale-owner",
    });
    expect(await claimAttachment(store, researchId)).toBe(true);
    await releaseAttachment(store, researchId);
  }
  store.setMetadata(attachmentKey(researchId), {
    pid: process.pid,
    start_identity: null,
    nonce: "unknown-owner",
  });
  await expect(claimAttachment(store, researchId)).rejects.toThrow(
    "another Pi",
  );
  expect(store.metadata(attachmentKey(researchId))).toMatchObject({
    nonce: "unknown-owner",
  });
});
