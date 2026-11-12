import { useBaselineProject } from "../support/baseline-project.js";
import { expect, it, vi } from "vitest";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { mkdtemp, mkdir, readFile, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../../src/git.js";
import { checkTask, startResearch, statePath } from "../../src/client.js";
import * as tooling from "../../src/evaluation/tooling.js";
import { subagentsPackagePath } from "../support/research-session.js";

const { roots, fixture } = useBaselineProject();
it("check/start identify the current Git repository before reading task files", async () => {
  const f = await fixture();
  const directory = await mkdtemp(join(tmpdir(), "evo-copied-task-"));
  roots.push(directory);
  const file = join(directory, "research.md");
  await writeFile(file, f.task.raw);
  await writeFile(join(directory, "research_spec.json"), f.task.spec.raw);
  for (const run of [checkTask, startResearch]) {
    await expect(run(directory)).rejects.toThrow(
      `Cannot determine the Git repository root from ${directory}`,
    );
  }
  expect(await readFile(file, "utf8")).toBe(f.task.raw);
  expect((await git(f.repo, ["status", "--porcelain"])).trim()).toBe("");
  await expect(readFile(statePath())).rejects.toMatchObject({ code: "ENOENT" });
});

it("checks root task files from a subdirectory and ignores a nested task file", async () => {
  const f = await fixture();
  const nested = join(f.repo, "cache", "nested");
  await mkdir(nested, { recursive: true });
  await writeFile(
    join(nested, "research.md"),
    "This is not the project's task.",
  );
  const checked = await checkTask(nested);
  expect(checked.repo).toBe(f.repo);
  expect(checked.path).toBe(f.taskPath);
  expect(checked.baseline.directory).toBe(f.directory);
});

it("requires the Git root's own project resource trust when invoked from a subdirectory", async () => {
  const f = await fixture();
  const nested = join(f.repo, "cache");
  const extensions = join(f.repo, ".pi", "extensions");
  await mkdir(nested);
  await mkdir(extensions, { recursive: true });
  await writeFile(join(extensions, "project.js"), "export default () => {};");
  await f.commit();
  expect((await checkTask(nested, true)).projectTrusted).toBe(false);
  const trust = new ProjectTrustStore(f.agentDir);
  trust.set(f.repo, true);
  expect((await checkTask(nested, true)).projectTrusted).toBe(true);
  expect((await checkTask(nested, false)).projectTrusted).toBe(false);
});

it.skipIf(process.platform === "win32")(
  "resolves a symlinked Pi working directory to the same project root",
  async () => {
    const f = await fixture();
    const aliases = await mkdtemp(join(tmpdir(), "evo-project-alias-"));
    roots.push(aliases);
    const alias = join(aliases, "project");
    await symlink(f.repo, alias, "dir");
    const checked = await checkTask(alias);
    expect(checked.repo).toBe(f.repo);
    expect(checked.path).toBe(f.taskPath);
  },
);

it("uses a nested Git repository rather than its parent project's task", async () => {
  const f = await fixture();
  const nested = join(f.repo, "cache", "separate-project");
  await mkdir(nested, { recursive: true });
  await git(nested, ["init", "--quiet"]);
  await expect(checkTask(nested)).rejects.toThrow(
    `Cannot read research task ${join(nested, "research.md")}`,
  );
});

it("check/start report the root task path when the repository has no task", async () => {
  const root = await mkdtemp(join(tmpdir(), "evo-no-task-"));
  roots.push(root);
  await git(root, ["init", "--quiet"]);
  const nested = join(root, "nested");
  await mkdir(nested);
  for (const run of [checkTask, startResearch]) {
    await expect(run(nested)).rejects.toThrow(
      `Cannot read research task ${join(root, "research.md")}`,
    );
  }
});

it.each([{}, { packages: [{ source: subagentsPackagePath, extensions: [] }] }])(
  "check/start reject a missing or disabled required plugin (%j)",
  async (settings) => {
    const f = await fixture();
    await writeFile(
      join(f.agentDir, "settings.json"),
      JSON.stringify(settings),
    );
    await expect(checkTask(f.repo)).rejects.toThrow(
      "pi install npm:pi-subagents",
    );
    await expect(startResearch(f.repo)).rejects.toThrow(
      "pi install npm:pi-subagents",
    );
    await expect(readFile(statePath())).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

it.each(["commit", "branch", "dirty"])(
  "start rejects a %s change during tooling preflight before creating research state",
  async (change) => {
    const f = await fixture();
    const checkTooling = tooling.checkTooling;
    vi.spyOn(tooling, "checkTooling").mockImplementationOnce(
      async (...args) => {
        const result = await checkTooling(...args);
        if (change === "commit")
          await git(f.repo, [
            "commit",
            "--quiet",
            "--allow-empty",
            "-m",
            "concurrent change",
          ]);
        else if (change === "branch")
          await git(f.repo, ["switch", "-c", "concurrent-branch"]);
        else await writeFile(join(f.repo, "model.py"), "uncommitted change\n");
        return result;
      },
    );
    await expect(startResearch(f.repo)).rejects.toThrow(
      change === "commit"
        ? "HEAD changed during preflight"
        : change === "branch"
          ? "Expected current branch"
          : "Working tree is not clean",
    );
    await expect(readFile(statePath())).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(readFile(join(f.repo, ".evoresearch"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);
