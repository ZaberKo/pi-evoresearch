import { useBaselineProject } from "../support/baseline-project.js";
import { expect, it, vi } from "vitest";
import { writeFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { git, head } from "../../src/git.js";
import * as commands from "../../src/resources/commands.js";
import { checkTask } from "../../src/client.js";
import * as tooling from "../../src/evaluation/tooling.js";

const { fixture } = useBaselineProject();
it.each(["version", "filter"])(
  "retains the actual reason for a Git LFS %s check failure",
  async (stage) => {
    const f = await fixture();
    const execute = commands.executeCommand;
    vi.spyOn(commands, "executeCommand").mockImplementation(
      (command, args, options) => {
        if (
          (stage === "version" &&
            args.includes("lfs") &&
            args.includes("version")) ||
          (stage === "filter" && args.includes("filter.lfs.clean"))
        )
          return Promise.reject(
            Object.assign(new Error("Git configuration is unreadable"), {
              code: 128,
            }),
          );
        return execute(command, args, options);
      },
    );
    await expect(
      tooling.checkTooling(f.repo, await head(f.repo)),
    ).rejects.toThrow(
      stage === "version"
        ? /Cannot run git lfs version.*Git configuration is unreadable/
        : /Cannot read the Git LFS filter configuration.*Git configuration is unreadable/,
    );
  },
);

it("requires the committed gitignore to hide research state", async () => {
  const f = await fixture();
  await writeFile(join(f.repo, ".gitignore"), "data.txt\ncache/\n*.bin\n");
  await f.commit();
  await expect(checkTask(f.repo)).rejects.toThrow(
    /does not ignore \/\.evoresearch\//,
  );
  await writeFile(
    join(f.repo, ".gitignore"),
    "data.txt\ncache/\n*.bin\n/.evoresearch/\n!/.evoresearch/\n",
  );
  await f.commit();
  await expect(checkTask(f.repo)).rejects.toThrow(
    /does not ignore \/\.evoresearch\//,
  );
  await writeFile(
    join(f.repo, ".gitignore"),
    "data.txt\ncache/\n*.bin\n/.evoresearch/\n",
  );
  await f.commit();
  await expect(checkTask(f.repo)).resolves.toBeTruthy();
});

it.skipIf(process.platform === "win32")(
  "rejects a committed symlink even when its target text looks like an ignore rule",
  async () => {
    const f = await fixture();
    await rm(join(f.repo, ".gitignore"));
    await symlink("/.evoresearch/", join(f.repo, ".gitignore"));
    await git(f.repo, ["add", "--", ".gitignore"]);
    await git(f.repo, ["commit", "-qm", "symlinked ignore"]);
    await expect(
      tooling.checkTooling(f.repo, await head(f.repo)),
    ).rejects.toThrow(/does not ignore/);
  },
);
