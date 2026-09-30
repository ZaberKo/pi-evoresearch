import { visibleWidth } from "@earendil-works/pi-tui";
import type { TaskSpec, Metrics } from "../protocol/index.js";

function metricValue(value: unknown): string {
  if (
    value === undefined ||
    (typeof value === "number" && !Number.isFinite(value))
  )
    return "Not measured";
  if (typeof value === "object") return JSON.stringify(value, null, 2);
  return value === "" ? '""' : String(value);
}

/** Full values belong in the inspector; only the population overview rounds. */
export function workerMetrics(
  worker: { result: Metrics | null },
  task: TaskSpec,
  width = 70,
  heading: (title: string) => string = (title) => title,
): string[] {
  const section = (title: string, entries: [string, unknown][]) => {
    const labelWidth = Math.min(
      30,
      Math.floor(width / 2),
      Math.max(0, ...entries.map(([label]) => visibleWidth(label) + 1)),
    );
    return [
      heading(title),
      ...(!entries.length
        ? ["  None defined"]
        : entries.flatMap(([label, value]) => {
            const text = metricValue(value);
            if (visibleWidth(label) + 1 > labelWidth || text.includes("\n"))
              return [
                "  " + label + ":",
                ...text.split("\n").map((line) => "    " + line),
              ];
            return [
              "  " +
                label +
                ":" +
                " ".repeat(labelWidth - visibleWidth(label)) +
                text,
            ];
          })),
    ];
  };
  return [
    ...section(
      "Primary objectives",
      task.primary.map((o) => [
        o.key + (o.direction === "min" ? " ↓ minimize" : " ↑ maximize"),
        worker.result?.primary[o.key],
      ]),
    ),
    "",
    ...section(
      "Auxiliary observables",
      (task.auxiliary ?? []).map((o) => [
        o.key +
          (o.direction === "min"
            ? " ↓ lower is better"
            : o.direction === "max"
              ? " ↑ higher is better"
              : ""),
        worker.result && Object.hasOwn(worker.result.auxiliary, o.key)
          ? worker.result.auxiliary[o.key]
          : undefined,
      ]),
    ),
  ];
}

export function workerMetricSummary(
  worker: { result: Metrics | null },
  task: TaskSpec,
): string[] {
  const compact = (value: unknown) => {
    if (typeof value !== "number" || !Number.isFinite(value)) return "—";
    const rounded = Number(value.toPrecision(6));
    return (rounded === value ? "" : "≈") + String(rounded);
  };
  const primary = task.primary.map(
    (o) =>
      o.key +
      (o.direction === "min" ? "↓ " : "↑ ") +
      compact(worker.result?.primary[o.key]),
  );
  const auxiliary = (task.auxiliary ?? []).flatMap((o) => {
    const value = worker.result?.auxiliary[o.key];
    return typeof value === "number" && Number.isFinite(value)
      ? [o.key + " " + compact(value)]
      : [];
  });
  return [
    "Primary · " + (primary.join(" · ") || "None defined"),
    "Aux · " + (auxiliary.join(" · ") || "No numeric values"),
  ];
}
