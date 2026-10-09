import { afterEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Snapshot } from "@evo/protocol";
import { ResearchStats } from "./ResearchOverview";

const start = 1_700_000_000_000;
function snapshot(status: string, stoppedAt: number | null): Snapshot {
  return {
    research: { status, created_at: start, limits: {} },
    timing: {
      recorded_at: start + 90_000,
      stopped_at: stoppedAt,
      stop_time_estimated: false,
    },
    task: { primary: [] },
    workers: [],
    reviews: [],
    evaluations: [],
    llm: { active: 0, queued: 0, limit: 4 },
  } as unknown as Snapshot;
}
function clockText(data: Snapshot, historical = false) {
  const html = renderToStaticMarkup(
    <ResearchStats snapshot={data} historical={historical} />,
  );
  return html.slice(html.indexOf("RESEARCH TIME"));
}
afterEach(() => vi.restoreAllMocks());

it("shows unlimited live LLM concurrency without a capacity meter", () => {
  const data = snapshot("running", null);
  data.llm = { active: 6, queued: 0, limit: null };
  const html = renderToStaticMarkup(
    <ResearchStats snapshot={data} historical={false} />,
  );
  const occupancy = html.slice(0, html.indexOf("ACTIVE WORKERS"));
  expect(occupancy).toContain("6 / ∞");
  expect(occupancy).toContain("0 waiting");
  expect(occupancy).not.toContain("stat-meter");
});

it("shows the recorded final duration instead of time since stopping", () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(start + 86_400_000);
  const data = snapshot("stopped", start + 3_660_000);
  const before = clockText(data);
  expect(before).toContain("1h 1m");
  expect(before).toContain("Stopped");
  expect(before).not.toContain("stat-meter");
  clock.mockReturnValue(start + 172_800_000);
  expect(clockText(data)).toBe(before);
  expect(clockText(data, true)).toBe(before);
});
it("uses the selected event's time during replay", () => {
  vi.spyOn(Date, "now").mockReturnValue(start + 86_400_000);
  expect(clockText(snapshot("running", null), true)).toContain("1m 30s");
});
it("shows the stable crash estimate with its meaning", () => {
  vi.spyOn(Date, "now").mockReturnValue(start + 86_400_000);
  const data = snapshot("stopped", start + 3_660_000);
  data.timing.stop_time_estimated = true;
  expect(clockText(data)).toContain("1h 1m");
  expect(clockText(data)).toContain("Estimated from last activity");
  expect(clockText(data, true)).toBe(clockText(data));
});

it("leaves historical and stopped occupancy empty while preserving recorded facts", () => {
  const replay = snapshot("running", null);
  const historical = renderToStaticMarkup(
    <ResearchStats snapshot={replay} historical />,
  );
  expect(historical.slice(0, historical.indexOf("ACTIVE WORKERS"))).toContain(
    "Live only",
  );
  const stopped = snapshot("stopped", start + 1000);
  stopped.llm = { active: null, queued: null, limit: 4 };
  const html = renderToStaticMarkup(
    <ResearchStats snapshot={stopped} historical={false} />,
  );
  const occupancy = html.slice(0, html.indexOf("ACTIVE WORKERS"));
  expect(occupancy).toContain("—");
  expect(occupancy).toContain("Stopped");
  expect(occupancy).not.toContain("waiting");
  expect(occupancy).not.toContain("stat-meter");
});

it("renders historical cumulative tokens and cache hit rate without enabling live occupancy", () => {
  const data = snapshot("running", null);
  data.usage = {
    input: 1000,
    output: 1000,
    cache_read: 3000,
    cache_write: 0,
    total_tokens: 5000,
    cache_hit_rate: 0.75,
    incomplete: false,
  };
  const html = renderToStaticMarkup(
    <ResearchStats snapshot={data} historical />,
  );
  const tokens = html.slice(
    html.indexOf("TOTAL TOKENS"),
    html.indexOf("RESEARCH TIME"),
  );
  expect(tokens).toContain("5.0k");
  expect(tokens).toContain("cache hit 75.0%");
  expect(tokens).not.toContain("Usage unavailable");
  expect(html.slice(0, html.indexOf("ACTIVE WORKERS"))).toContain("Live only");
});
