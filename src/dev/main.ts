const usage =
  "Usage: pnpm dev:fixtures [dashboard|tui] [running|paused|stopped]";
const [ui = "dashboard", status = "running", ...extra] = process.argv.slice(2);

if (ui === "--help" && process.argv.length === 3) console.log(usage);
else if (
  extra.length ||
  (ui !== "dashboard" && ui !== "tui") ||
  (status !== "running" && status !== "paused" && status !== "stopped")
) {
  console.error(usage);
  process.exitCode = 2;
} else if (ui === "dashboard") {
  const { previewDashboard } = await import("../../web/dev.js");
  await previewDashboard(status);
} else if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error("Open the TUI preview in an interactive terminal.");
  process.exitCode = 1;
} else {
  const { previewTui } = await import("./tui.js");
  await previewTui(status);
}
