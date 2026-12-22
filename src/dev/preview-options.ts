import type { ResearchStatus } from "../protocol/index.js";
import type { FixtureSize } from "./fixture-data.js";

type Preview =
  | { ui: "live"; target: string }
  | {
      ui: "dashboard" | "tui";
      size: FixtureSize;
      status: ResearchStatus;
      refreshCache: boolean;
    };

export function previewUsage(ui: string) {
  const usage = `pnpm dev:${ui} [fixtures|fixtures-10k] [running|paused|stopped] [--refresh-cache]
Defaults: fixtures running. Use --refresh-cache to regenerate the selected dataset.`;
  return ui === "dashboard"
    ? usage +
        "\n\nEVORESEARCH_SERVER=https://127.0.0.1:<port> pnpm dev:dashboard live\nLive mode sends actions to the connected research."
    : usage;
}

export function parsePreview(
  ui: string,
  args: string[],
  server?: string,
): Preview {
  if (ui !== "dashboard" && ui !== "tui")
    throw new Error("Choose pnpm dev:dashboard or pnpm dev:tui.");
  if (ui === "dashboard" && args[0] === "live") {
    if (args.length !== 1)
      throw new Error("Live mode does not accept fixture options.");
    const url = server && URL.parse(server);
    if (!url || url.protocol !== "https:" || url.href !== url.origin + "/")
      throw new Error(
        "Set EVORESEARCH_SERVER to the HTTPS Dashboard address without the token or a path.",
      );
    return { ui: "live", target: url.origin };
  }

  const refreshCache = args.at(-1) === "--refresh-cache";
  const positional = refreshCache ? args.slice(0, -1) : [...args];
  const size = positional[0] === "fixtures-10k" ? "10k" : "standard";
  if (size === "10k" || positional[0] === "fixtures") positional.shift();
  const [status = "running", ...extra] = positional;
  if (
    extra.length ||
    (status !== "running" && status !== "paused" && status !== "stopped")
  )
    throw new Error("Invalid fixture options.");
  return { ui, size, status, refreshCache };
}
