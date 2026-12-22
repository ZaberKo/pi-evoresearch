import { parsePreview, previewUsage } from "./preview-options.js";

async function main() {
  const [ui = "", ...args] = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    console.log(previewUsage(ui));
    return;
  }

  let options;
  try {
    options = parsePreview(ui, args, process.env.EVORESEARCH_SERVER);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    console.error(previewUsage(ui));
    process.exitCode = 2;
    return;
  }

  if (options.ui === "live") {
    const { previewLiveDashboard } = await import("../../web/dev.js");
    await previewLiveDashboard(options.target);
    return;
  }
  const { status, size, refreshCache } = options;
  if (options.ui === "dashboard") {
    const { previewDashboard } = await import("../../web/dev.js");
    await previewDashboard(status, size, refreshCache);
  } else if (process.stdin.isTTY && process.stdout.isTTY) {
    const { previewTui } = await import("./tui.js");
    await previewTui(status, size, refreshCache);
  } else {
    console.error("Open the TUI preview in an interactive terminal.");
    process.exitCode = 1;
  }
}

await main();
