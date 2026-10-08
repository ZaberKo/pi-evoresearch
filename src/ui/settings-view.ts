import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { Markdown } from "@earendil-works/pi-tui";
import type { DashboardSettings, Research } from "../protocol/index.js";
import { surface } from "./style.js";

export type DashboardDisplaySettings = DashboardSettings & {
  basic_auth: boolean;
};

export function settingsView(
  research: Research,
  theme: Theme,
  width: number,
  dashboard?: DashboardDisplaySettings,
): string[] {
  const sections: [string, unknown][] = [
    ["Task limits · current", research.limits],
    [
      "Pi model defaults · captured at start",
      research.config.pi_model_defaults,
    ],
    ["Role overrides", research.config.effective.roles],
    ["Model request concurrency", research.config.effective.llm],
    ["Dashboard · current attachment", dashboard ?? "Unavailable"],
    ["Configuration sources · captured at start", research.config.sources],
  ];
  return [
    theme.fg(
      "muted",
      "Read only · roles and LLM settings were captured at start.",
    ),
    ...new Markdown(
      "Dashboard settings were read when this Pi attached. Detach and attach again to apply file changes.",
      0,
      0,
      getMarkdownTheme(),
    ).render(width),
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
