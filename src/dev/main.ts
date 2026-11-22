const args = process.argv.slice(2);
const size = args[0] === "--10k" ? "10k" : "standard";
if (size === "10k") args.shift();
const refreshCache = args.at(-1) === "--refresh-cache";
if (refreshCache) args.pop();
const script = size === "10k" ? "dev:fixtures-10k" : "dev:fixtures";
const usage = `Usage: pnpm ${script} [dashboard|tui] [running|paused|stopped] [--refresh-cache]`;
const [ui = "dashboard", status = "running", ...extra] = args;

if (ui === "--help" && args.length === 1) console.log(usage);
else if (
  extra.length ||
  (ui !== "dashboard" && ui !== "tui") ||
  (status !== "running" && status !== "paused" && status !== "stopped")
) {
  console.error(usage);
  process.exitCode = 2;
} else if (ui === "tui" && (!process.stdin.isTTY || !process.stdout.isTTY)) {
  console.error("Open the TUI preview in an interactive terminal.");
  process.exitCode = 1;
} else {
  if (ui === "dashboard") {
    const { previewDashboard } = await import("../../web/dev.js");
    await previewDashboard(status, size, refreshCache);
  } else {
    const { previewTui } = await import("./tui.js");
    await previewTui(status, size, refreshCache);
  }
}
