import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai";
import { isKeyRelease, matchesKey } from "@earendil-works/pi-tui";
import { main, type ExtensionFactory } from "@earendil-works/pi-coding-agent";

export async function previewPi(
  command: string,
  ...extensions: ExtensionFactory[]
) {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.some((arg) => arg !== "--light")) {
    console.log(`Usage: ${command} [--light]`);
    if (!args.includes("--help")) process.exitCode = 2;
    return;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error(`Run ${command} in an interactive terminal.`);
    process.exitCode = 1;
    return;
  }

  const original = process.cwd();
  const directory = await mkdtemp(join(tmpdir(), "pi-plugins-preview-"));
  const agentDir = join(directory, "agent");
  let closed: Promise<void> | undefined;
  const close = () =>
    (closed ??= (async () => {
      process.chdir(original);
      await rm(directory, { recursive: true, force: true });
    })());
  try {
    await mkdir(agentDir);
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({
        defaultProvider: "demo",
        defaultModel: "code",
        theme: args.includes("--light") ? "light" : "dark",
        fullscreenExitOutput: "resume-hint",
      }),
    );
    process.chdir(directory);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    await main(
      [
        "--offline",
        "--no-session",
        "--session-dir",
        join(agentDir, "sessions"),
        "--no-extensions",
        "--no-skills",
        "--no-tools",
        "--no-context-files",
        "--no-prompt-templates",
        "--no-themes",
        "--tui-mode",
        "fullscreen",
      ],
      {
        extensionFactories: [
          (pi) => {
            pi.registerProvider(
              fauxProvider({ provider: "demo", models: [{ id: "code" }] })
                .provider,
            );
            pi.on("session_start", (_event, ctx) => {
              // Pi calls raw listeners before filtering key releases. One Esc
              // must not close both the overlay and the preview underneath it.
              ctx.ui.onTerminalInput((input) => {
                if (isKeyRelease(input)) return { consume: true };
                if (matchesKey(input, "ctrl+c")) return { data: "\x1b" };
              });
            });
            pi.on("session_shutdown", close);
          },
          ...extensions,
        ],
      },
    );
  } finally {
    await close();
  }
}
