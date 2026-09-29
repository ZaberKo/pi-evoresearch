/** All input is interpreted by the owning Researcher, just like the TUI. */
export function researcherSubmission(text: string, mode: "queue" | "steer") {
  const input = text.trim();
  return {
    command: "message",
    args: { text: input, mode, target: "researcher" },
  };
}
