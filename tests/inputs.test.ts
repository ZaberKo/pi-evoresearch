import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile, rm, cp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import type { TaskSpec } from "../src/protocol/index.js";
import { verifyInputs } from "../src/evaluation/inputs.js";
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "evo-inputs-"));
  roots.push(root);
  const repo = join(root, "repo"),
    worker = join(root, "worker");
  await mkdir(repo);
  await mkdir(worker);
  return { root, repo, worker };
}
function task(repo: string, path: string, fingerprint?: string): TaskSpec {
  return {
    repo,
    evaluation: {
      inputs: [
        { name: "dataset", path, ...(fingerprint ? { fingerprint } : {}) },
      ],
    },
  } as TaskSpec;
}
describe("frozen evaluation inputs", () => {
  it("captures missing fingerprints from real bytes and verifies the independent Worker copy", async () => {
    const { repo, worker } = await fixture();
    await writeFile(join(repo, "data.json"), '{"value":1}');
    await cp(join(repo, "data.json"), join(worker, "data.json"));
    const spec = task(repo, join(repo, "data.json"));
    const baseline = await verifyInputs(spec);
    expect(baseline.dataset).toBe(
      "sha256:" + createHash("sha256").update('{"value":1}').digest("hex"),
    );
    expect(await verifyInputs(spec, worker, baseline)).toEqual(baseline);
    await writeFile(join(worker, "data.json"), '{"value":2}');
    await expect(verifyInputs(spec, worker, baseline)).rejects.toThrow(
      "changed from the research baseline",
    );
  });
  it("checks explicit digests and retains the external path across Worker worktrees", async () => {
    const { root, repo, worker } = await fixture();
    const external = join(root, "external.txt");
    await writeFile(external, "abc");
    const digest = createHash("sha256").update("abc").digest("hex");
    expect(
      (await verifyInputs(task(repo, external, "sha256:" + digest), worker))
        .dataset,
    ).toBe("sha256:" + digest);
    await expect(
      verifyInputs(task(repo, external, "sha256:" + "0".repeat(64)), worker),
    ).rejects.toThrow("does not match");
  });
  it("detects changes to nested directory contents and added filenames", async () => {
    const { repo, worker } = await fixture();
    await mkdir(join(repo, "data/sub"), { recursive: true });
    await writeFile(join(repo, "data/sub/a"), "a");
    await cp(join(repo, "data"), join(worker, "data"), { recursive: true });
    const spec = task(repo, join(repo, "data")),
      baseline = await verifyInputs(spec);
    expect(baseline.dataset).toMatch(/^sha256-tree:/);
    expect(await verifyInputs(spec, worker, baseline)).toEqual(baseline);
    await writeFile(join(worker, "data/sub/b"), "a");
    await expect(verifyInputs(spec, worker, baseline)).rejects.toThrow(
      "changed",
    );
  });
  it("rejects missing inputs and unsupported fingerprints instead of silently weakening checks", async () => {
    const { repo } = await fixture();
    await expect(
      verifyInputs(task(repo, join(repo, "missing"))),
    ).rejects.toThrow("not accessible");
    await writeFile(join(repo, "a"), "a");
    await expect(
      verifyInputs(task(repo, join(repo, "a"), "unverified-label")),
    ).rejects.toThrow("Unsupported");
  });
});
