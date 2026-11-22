import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { main } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import type { ResearchStatus } from "../protocol/index.js";
import { ResearchPanel } from "../ui/panel.js";
import { panelPreferences } from "../ui/preferences.js";
import type { FixtureSize } from "./fixture-data.js";
import { startFixture } from "./fixtures.js";

export async function previewTui(
  status: ResearchStatus,
  size: FixtureSize,
  refreshCache: boolean,
) {
  const cwd = process.cwd();
  const fixture = await startFixture({
    ui: "tui",
    status,
    size,
    refreshCache,
    report: console.log,
  });
  const directory = fixture.connection.research.directory;
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      process.chdir(cwd);
      await fixture.close();
    })());
  try {
    const agentDir = join(directory, "pi");
    await mkdir(agentDir);
    // There is no saved session to resume, so Pi exits without printing a transcript.
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({ fullscreenExitOutput: "resume-hint" }),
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
        "--no-context-files",
        "--no-prompt-templates",
        "--no-themes",
        "--no-tools",
        "--tui-mode",
        "fullscreen",
      ],
      {
        extensionFactories: [
          (pi) => {
            pi.on("session_shutdown", close);
            pi.on("session_start", async (_event, ctx) => {
              let removeInterrupt: (() => void) | undefined;
              try {
                await ctx.ui.custom<void>(
                  (tui, theme, keys, done) => {
                    const panel = new ResearchPanel(
                      tui,
                      theme,
                      fixture.connection,
                      () => done(),
                      keys,
                      fixture.dashboard,
                      panelPreferences(pi.getSettings()),
                    );
                    removeInterrupt = ctx.ui.onTerminalInput((input) => {
                      if (panel.editor.focused || !matchesKey(input, "ctrl+c"))
                        return;
                      done();
                      return { consume: true };
                    });
                    return panel;
                  },
                  {
                    overlay: true,
                    overlayOptions: {
                      width: "100%",
                      maxHeight: "100%",
                      anchor: "top-left",
                    },
                  },
                );
              } finally {
                removeInterrupt?.();
                ctx.shutdown();
              }
            });
          },
        ],
      },
    );
  } finally {
    await close();
  }
}
