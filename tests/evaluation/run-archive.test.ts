import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  archiveRunOutputs,
  validateRunOutputCommit,
  readRunFile,
  readRunLog,
  runOutputRef,
} from "../../src/evaluation/run-archive.js";
import { withCommandGuard } from "../../src/resources/commands.js";
import { ProcessGuard } from "../../src/resources/process-guard.js";
import { git, head, readAt } from "../../src/git.js";
import type { Worker, Evaluation } from "../../src/protocol/index.js";

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "evo-run-archive-test-"));
  roots.push(root);
  await git(root, ["init", "--quiet"]);
  await git(root, ["config", "user.email", "test@example.invalid"]);
  await git(root, ["config", "user.name", "Test"]);
  await writeFile(join(root, "source.txt"), "original\n");
  await writeFile(join(root, ".gitignore"), "*.log\n");
  await git(root, ["add", "."]);
  await git(root, ["commit", "--quiet", "-m", "initial"]);
  const code = await head(root);
  const worker = {
    research_id: "research1234",
    worker_id: "abcdefghijkl",
    branch: (await git(root, ["symbolic-ref", "--short", "HEAD"])).trim(),
    worktree_path: root,
    experiment_path: join(root, "evo-abcdefghijkl"),
  } as Worker;
  const directory = join(worker.experiment_path, "run-1");
  const run = {
    research_id: worker.research_id,
    worker_id: worker.worker_id,
    run_number: 1,
    code_commit: code,
    output_commit: null,
    archive_error: null,
    output_directory: directory,
  } as Evaluation;
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "metrics.json"), '{"primary":{"loss":1}}');
  await writeFile(join(directory, "execution.log"), "one\ntwo\nthree\n");
  return { root, code, worker, run, directory };
}

async function archiveWithLog(worker: Worker, run: Evaluation) {
  const archive = await archiveRunOutputs(worker, run, run.code_commit);
  expect(archive?.hasExecutionLog).toBe(true);
  return archive!.commit;
}

it("archives only run files including ignored logs, preserving unrelated staging", async () => {
  const { root, code, worker, run, directory } = await fixture();
  await writeFile(join(root, "source.txt"), "changed\n");
  await git(root, ["add", "source.txt"]);
  const output = await archiveWithLog(worker, run);
  expect(output).toBe(await head(root));
  expect(await readAt(root, output, "source.txt")).toBe("original\n");
  expect((await git(root, ["diff", "--cached", "--name-only"])).trim()).toBe(
    "source.txt",
  );
  expect(
    await git(root, ["diff", "--name-only", output, "--", "evo-abcdefghijkl"]),
  ).toBe("");
  expect(await readFile(join(directory, "execution.log"), "utf8")).toBe(
    "one\ntwo\nthree\n",
  );
  expect((await git(root, ["rev-parse", output + "^"])).trim()).toBe(code);
});

it("does not count a nested execution.log as the run log", async () => {
  const { worker, run, directory } = await fixture();
  await rm(join(directory, "execution.log"));
  await mkdir(join(directory, "logs"));
  await writeFile(join(directory, "logs", "execution.log"), "other log");
  const archive = await archiveRunOutputs(worker, run, run.code_commit);
  expect(archive?.hasExecutionLog).toBe(false);
});

it("does not resume a saved output commit or repair HEAD and index", async () => {
  const { root, code, worker, run } = await fixture();
  const output = await archiveWithLog(worker, run);
  await expect(archiveRunOutputs(worker, run, run.code_commit)).rejects.toThrow(
    "already exists",
  );
  await git(root, ["reset", "--mixed", code]);
  const status = await git(root, ["status", "--porcelain"]);
  await expect(archiveRunOutputs(worker, run, run.code_commit)).rejects.toThrow(
    "already exists",
  );
  expect(await head(root)).toBe(code);
  expect(await git(root, ["status", "--porcelain"])).toBe(status);
  expect((await git(root, ["rev-parse", runOutputRef(run)])).trim()).toBe(
    output,
  );
});

it("keeps archived output readable after clean reset and Git garbage collection", async () => {
  const { root, code, worker, run } = await fixture();
  run.output_commit = await archiveWithLog(worker, run);
  await git(root, ["reset", "--hard", code]);
  await git(root, ["reflog", "expire", "--expire=now", "--all"]);
  await git(root, ["gc", "--prune=now"]);
  expect((await git(root, ["rev-parse", runOutputRef(run)])).trim()).toBe(
    run.output_commit,
  );
  expect(await readRunFile(root, worker, run, "metrics.json")).toBe(
    '{"primary":{"loss":1}}',
  );
  expect(await readRunLog(root, worker, run, 9)).toBe("three\n");
});

it("rejects changed HEAD and symlink outputs, and skips missing outputs", async () => {
  const { root, worker, run, directory } = await fixture();
  await git(root, ["commit", "--allow-empty", "--quiet", "-m", "other"]);
  await expect(archiveRunOutputs(worker, run, run.code_commit)).rejects.toThrow(
    "HEAD changed",
  );
  await git(root, ["reset", "--hard", run.code_commit]);
  await symlink(join(root, "source.txt"), join(directory, "link"));
  await expect(archiveRunOutputs(worker, run, run.code_commit)).rejects.toThrow(
    "symbolic links",
  );
  await rm(directory, { recursive: true });
  expect(await archiveRunOutputs(worker, run, run.code_commit)).toBeNull();
});

it("refuses to reuse a run directory already present in the measured commit", async () => {
  const { root, worker, run } = await fixture();
  await git(root, ["add", "-f", "evo-abcdefghijkl"]);
  await git(root, ["commit", "--quiet", "-m", "premade"]);
  run.code_commit = await head(root);
  await expect(archiveRunOutputs(worker, run, run.code_commit)).rejects.toThrow(
    "already existed",
  );
});

it("reads LFS logs and metrics from the saved commit after rollback", async () => {
  const { root, worker, run, directory } = await fixture();
  await git(root, ["lfs", "install", "--local"]);
  await git(root, ["lfs", "track", "*.log", "metrics.json"]);
  await git(root, ["add", ".gitattributes"]);
  await git(root, ["commit", "--quiet", "-m", "track outputs"]);
  run.code_commit = await head(root);
  await writeFile(
    join(directory, "execution.log"),
    "header\n" + "entry\n".repeat(10000) + "final\n",
  );
  run.output_commit = await archiveWithLog(worker, run);
  expect(
    await readAt(
      root,
      run.output_commit,
      "evo-abcdefghijkl/run-1/execution.log",
    ),
  ).toContain("oid sha256:");
  await git(root, ["reset", "--hard", run.code_commit]);
  vi.stubEnv("GIT_LFS_SKIP_SMUDGE", "1");
  await git(root, ["config", "lfs.fetchexclude", "*"]);
  expect(await readRunLog(root, worker, run, 20)).toBe("entry\nentry\nfinal\n");
  expect(await readRunFile(root, worker, run, "metrics.json")).toBe(
    '{"primary":{"loss":1}}',
  );
});

it("validates recorded output commits and preserves staging when duplicate saving is refused", async () => {
  const { root, code, worker, run, directory } = await fixture();
  const output = await archiveWithLog(worker, run);
  expect(await validateRunOutputCommit(worker, run, output)).toBe(code);
  await writeFile(join(directory, "metrics.json"), '{"changed":true}');
  await git(root, ["add", "evo-abcdefghijkl/run-1/metrics.json"]);
  await expect(archiveRunOutputs(worker, run, run.code_commit)).rejects.toThrow(
    "already exists",
  );
  expect(
    await git(root, ["show", ":evo-abcdefghijkl/run-1/metrics.json"]),
  ).toBe('{"changed":true}');
  await git(root, ["reset", "--hard", code]);
  await writeFile(join(root, "source.txt"), "different");
  await git(root, ["add", "source.txt"]);
  await git(root, ["commit", "--quiet", "-m", "foreign"]);
  await git(root, ["update-ref", runOutputRef(run), await head(root)]);
  await expect(
    validateRunOutputCommit(worker, run, await head(root)),
  ).rejects.toThrow("outside its run directory");
});

it("uses fallback Git identity only for missing fields", async () => {
  const { root, worker, run } = await fixture();
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_CONFIG_GLOBAL", join(root, "absent-config"));
  await git(root, ["config", "--unset", "user.email"]);
  const output = await archiveWithLog(worker, run);
  expect(
    (await git(root, ["show", "-s", "--format=%an <%ae>", output])).trim(),
  ).toBe("Test <pi-evoresearch@localhost>");
});

it("registers streamed archive reads with the active process guard", async () => {
  const { root, worker, run } = await fixture();
  run.output_commit = await archiveWithLog(worker, run);
  const guard = new ProcessGuard();
  const spy = vi.spyOn(guard, "spawn");
  try {
    expect(
      await withCommandGuard(guard, () => readRunLog(root, worker, run)),
    ).toBe("one\ntwo\nthree\n");
    expect(spy.mock.calls.some(([, args]) => args[0] === "cat-file")).toBe(
      true,
    );
  } finally {
    await guard.close();
  }
});

it("reports missing local LFS content without contacting a remote", async () => {
  const { root, worker, run } = await fixture();
  await git(root, ["lfs", "install", "--local"]);
  await git(root, ["lfs", "track", "*.log"]);
  await git(root, ["add", ".gitattributes"]);
  await git(root, ["commit", "--quiet", "-m", "track logs"]);
  run.code_commit = await head(root);
  run.output_commit = await archiveWithLog(worker, run);
  const pointer = await readAt(
    root,
    run.output_commit,
    "evo-abcdefghijkl/run-1/execution.log",
  );
  const oid = /oid sha256:([a-f0-9]+)/.exec(pointer)![1]!;
  const media = /^LocalMediaDir=(.*)$/m.exec(
    await git(root, ["lfs", "env"]),
  )![1]!;
  await rm(join(media, oid.slice(0, 2), oid.slice(2, 4), oid));
  await git(root, ["config", "lfs.url", "http://127.0.0.1:1/never-contact"]);
  await expect(readRunLog(root, worker, run)).rejects.toMatchObject({
    code: "ENOENT",
  });
});
