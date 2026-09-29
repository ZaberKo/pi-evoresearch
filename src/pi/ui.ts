import { AsyncLocalStorage } from "node:async_hooks";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SlashCommand } from "@earendil-works/pi-tui";
import type { ResearchSession } from "./session.js";

export function researchCommands(handle: ResearchSession): SlashCommand[] {
  return [
    { name: "compact", description: "Compact this research session when idle" },
    ...handle.session.extensionRunner
      .getRegisteredCommands()
      .map((command) => ({
        name: command.invocationName,
        description: command.description,
      })),
    ...handle.session.promptTemplates.map(({ name, description }) => ({
      name,
      description,
    })),
    ...handle.loader.getSkills().skills.map(({ name, description }) => ({
      name: "skill:" + name,
      description,
    })),
  ];
}

interface PanelInput {
  handle: ResearchSession;
  error?: Error;
}
const inputKey = Symbol.for("pi-evoresearch:panel-input");
const inputGlobal = globalThis as typeof globalThis & {
  [inputKey]?: AsyncLocalStorage<PanelInput>;
};
const inputs = (inputGlobal[inputKey] ??= new AsyncLocalStorage<PanelInput>());

/** Last native input hook: earlier plugins may handle or transform slash input. */
export function researchInputGuard(pi: ExtensionAPI): void {
  pi.on("input", (event) => {
    const input = inputs.getStore();
    if (!input) return;
    const command = event.text.trimStart().match(/^\/([^\s]+)/)?.[1];
    if (
      command &&
      !researchCommands(input.handle).some((item) => item.name === command)
    ) {
      input.error = new Error(
        "Unsupported command in the research panel: /" +
          command +
          ". Use the ordinary Pi editor for built-in commands such as /model, /reload, and /quit.",
      );
      // Throwing here is insufficient: Pi reports hook errors and continues.
      return { action: "handled" };
    }
  });
}

/** Native dispatch runs registered commands and each input hook exactly once. */
export async function submitResearchInput(
  handle: ResearchSession,
  text: string,
  mode: "queue" | "steer",
  accepted?: () => void,
): Promise<void> {
  const input = text.trimStart();
  if (/^\/compact(?:\s|$)/.test(input)) {
    accepted?.();
    await handle.compactWhenIdle(
      input.slice("/compact".length).trim() || undefined,
    );
    return;
  }
  const state: PanelInput = { handle };
  await inputs.run(state, () =>
    handle.promptWhenReady(input, {
      streamingBehavior: mode === "steer" ? "steer" : "followUp",
      preflightResult: (success) => {
        if (success && !state.error) accepted?.();
      },
    }),
  );
  if (state.error) throw state.error;
}
