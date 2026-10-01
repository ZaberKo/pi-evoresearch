import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { Markdown } from "@earendil-works/pi-tui";
import type { Research } from "../protocol/index.js";
import { surface } from "./style.js";

export function settingsView(
  research: Research,
  theme: Theme,
  width: number,
): string[] {
  const sections: [string, unknown][] = [
    ["Task limits · current", research.limits],
    [
      "Pi model defaults · captured at start",
      research.config.pi_model_defaults,
    ],
    ["Role overrides", research.config.effective.roles],
    ["Model request concurrency", research.config.effective.llm],
    [
      "Dashboard",
      {
        dashboard_ip: research.config.effective.dashboard_ip,
        dashboard_port: research.config.effective.dashboard_port,
        dashboard_tls: research.config.effective.dashboard_tls,
      },
    ],
    ["Configuration sources", research.config.sources],
  ];
  return [
    theme.fg(
      "muted",
      "Read only · framework settings are fixed when the research starts.",
    ),
    "",
    ...sections.flatMap(([title, value]) => [
      surface(theme, theme.fg("accent", "◇ " + title), width),
      ...new Markdown(
        "```json\n" + JSON.stringify(value, null, 2) + "\n```",
        0,
        0,
        getMarkdownTheme(),
      ).render(width),
      "",
    ]),
  ];
}
