import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, stat, realpath } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import type { TaskSpec } from "../protocol/index.js";
import { inside } from "../util.js";

export type InputFingerprints = Record<string, string>;
async function fileDigest(path: string): Promise<string> {
  const before = await stat(path, { bigint: true });
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  const after = await stat(path, { bigint: true });
  if (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.size !== after.size ||
    before.mtimeNs !== after.mtimeNs ||
    before.ctimeNs !== after.ctimeNs
  )
    throw new Error("Evaluation input changed while hashing: " + path);
  return digest.digest("hex");
}
async function directoryDigest(
  path: string,
  ancestors = new Set<string>(),
): Promise<string> {
  const canonical = await realpath(path);
  if (ancestors.has(canonical))
    throw new Error("Cyclic evaluation input directory: " + path);
  const visited = new Set(ancestors);
  visited.add(canonical);
  const before = await stat(path, { bigint: true });
  const names = (await readdir(path)).sort();
  const entries: string[] = [];
  for (const name of names) {
    const child = join(path, name),
      info = await stat(child);
    if (info.isFile())
      entries.push(JSON.stringify([name, "file", await fileDigest(child)]));
    else if (info.isDirectory())
      entries.push(
        JSON.stringify([
          name,
          "directory",
          await directoryDigest(child, visited),
        ]),
      );
    else
      throw new Error(
        "Evaluation inputs must contain only regular files/directories: " +
          child,
      );
  }
  const after = await stat(path, { bigint: true });
  if (
    before.mtimeNs !== after.mtimeNs ||
    JSON.stringify(names) !== JSON.stringify((await readdir(path)).sort())
  )
    throw new Error(
      "Evaluation input directory changed while hashing: " + path,
    );
  return createHash("sha256").update(entries.join("\n")).digest("hex");
}
/**
 * Capture at research creation; verify the same map before and after a full run.
 * Repository-relative declared inputs follow each Worker's independent worktree.
 * Directory hashes include sorted names, file bytes, and recursively hashed directories.
 */
export async function verifyInputs(
  task: TaskSpec,
  worktree = task.repo,
  expected?: InputFingerprints,
): Promise<InputFingerprints> {
  const actual: InputFingerprints = Object.create(null) as InputFingerprints;
  if (
    expected &&
    Object.keys(expected).sort().join("\0") !==
      task.evaluation.inputs
        .map((input) => input.name)
        .sort()
        .join("\0")
  )
    throw new Error("Recorded evaluation input set does not match the task.");
  for (const input of task.evaluation.inputs) {
    const path = inside(task.repo, input.path)
      ? resolve(worktree, relative(task.repo, input.path))
      : input.path;
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(path);
    } catch {
      throw new Error(
        "Evaluation input is not accessible: " + input.name + " (" + path + ")",
      );
    }
    const kind = info.isFile()
      ? "sha256"
      : info.isDirectory()
        ? "sha256-tree"
        : null;
    if (!kind)
      throw new Error(
        "Evaluation input must be a regular file or directory: " + input.name,
      );
    const digest =
      kind === "sha256" ? await fileDigest(path) : await directoryDigest(path);
    const fingerprint = kind + ":" + digest;
    actual[input.name] = fingerprint;
    if (input.fingerprint) {
      const declared = input.fingerprint.trim();
      if (!/^(?:sha256|sha256-tree):[a-fA-F0-9]{64}$/.test(declared))
        throw new Error(
          "Unsupported evaluation input fingerprint for " +
            input.name +
            ". Supply sha256:<64 hex digits> for a file or sha256-tree:<64 hex digits> for a directory.",
        );
      if (declared.toLowerCase() !== fingerprint)
        throw new Error(
          "Declared evaluation input fingerprint does not match: " + input.name,
        );
    }
    if (expected && expected[input.name] !== fingerprint)
      throw new Error(
        "Evaluation input changed from the research baseline: " + input.name,
      );
  }
  return actual;
}
