import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
vi.mock("@earendil-works/pi-coding-agent", async (load) => ({
  ...(await load<typeof import("@earendil-works/pi-coding-agent")>()),
  getShellConfig: () => ({
    shell: "/bin/bash",
    args: ["-s"],
    commandTransport: "stdin",
  }),
}));
import { executeShell } from "../../src/runner/shell-process.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});
it.skipIf(process.platform === "win32")(
  "native stdin command transport holds experimental code until durable registration",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "evo-shell-stdin-"));
    roots.push(root);
    let allow!: () => void;
    let spawned!: () => void;
    const ready = new Promise<void>((resolve) => {
      spawned = resolve;
    });
    const registered = new Promise<void>((resolve) => {
      allow = resolve;
    });
    let text = "";
    const running = executeShell({
      args: [
        "--noprofile",
        "--norc",
        "-c",
        'IFS= read -r evoresearch_start && test "$evoresearch_start" = go && eval "$1"',
        "evoresearch",
        "cat > result <<'PAYLOAD'\nquote'and \"space\"\n$(touch unexpected) `touch unexpected` \\ literal\nPAYLOAD\nprintf done",
      ],
      cwd: root,
      env: { ...process.env, LC_ALL: "C" },
      releaseInput: "go\n",
      beforeStart: async () => {
        spawned();
        await registered;
      },
      onData: (chunk) => {
        text += chunk.toString();
      },
      waitForGroup: true,
    });
    await ready;
    await expect(access(join(root, "result"))).rejects.toThrow();
    allow();
    await expect(running).resolves.toMatchObject({ exitCode: 0 });
    expect(text).toBe("done");
    expect(await readFile(join(root, "result"), "utf8")).toBe(
      'quote\'and "space"\n$(touch unexpected) `touch unexpected` \\ literal\n',
    );
    await expect(access(join(root, "unexpected"))).rejects.toThrow();
  },
);
