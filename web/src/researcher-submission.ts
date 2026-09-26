/** Route supported slash commands to the same Supervisor command used by the TUI. */
export function researcherSubmission(text: string, mode: "queue" | "steer") {
  const input = text.trim();
  const compact = /^\/compact(?:\s+([\s\S]*))?$/.exec(input);
  if (compact)
    return {
      command: "compact",
      args: {
        target: "researcher",
        instructions: compact[1]?.trim() || undefined,
      },
    };
  if (input.startsWith("/"))
    throw new Error(
      "The dashboard supports /compact [instructions]. Use other Pi commands in the Pi TUI.",
    );
  return {
    command: "message",
    args: { text: input, mode, target: "researcher" },
  };
}
