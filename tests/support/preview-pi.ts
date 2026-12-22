import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
  main,
  SessionManager,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";

export async function previewPi(
  command: string,
  extensions: ExtensionFactory[],
  seed?: (session: SessionManager) => void,
) {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.some((arg) => arg !== "--light")) {
    console.log(
      `Usage: ${command} [--light]\nUse the light theme for this preview only. The default is dark.`,
    );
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
    const sessionDir = join(agentDir, "sessions");
    // Replay native Pi entries through the same renderers as a resumed session.
    const session = seed && SessionManager.create(directory, sessionDir);
    if (session) seed(session);
    const file = session?.getSessionFile();
    await main(
      [
        "--offline",
        ...(file ? ["--session", file] : ["--no-session"]),
        "--session-dir",
        sessionDir,
        "--no-extensions",
        "--no-skills",
        "--no-builtin-tools",
        "--no-context-files",
        "--no-prompt-templates",
        "--no-themes",
        "--tui-mode",
        "fullscreen",
      ],
      {
        extensionFactories: [
          (pi) => {
            const demo = fauxProvider({
              provider: "demo",
              models: [{ id: "code" }],
            });
            pi.registerProvider(demo.provider);
            pi.on("before_agent_start", () => {
              demo.setResponses([
                fauxAssistantMessage(
                  "This offline preview uses sample conversations. No request was sent to a model.",
                ),
              ]);
            });
            pi.on("user_bash", () => ({
              result: {
                output: "Shell commands are disabled in this preview.",
                exitCode: 1,
                cancelled: false,
                truncated: false,
              },
            }));
            pi.on("session_shutdown", ({ reason }) => {
              if (reason === "quit") return close();
            });
          },
          ...extensions,
        ],
      },
    );
  } finally {
    await close();
  }
}
