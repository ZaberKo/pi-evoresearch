import type { Metrics, TaskSpec } from "../protocol/index.js";
import { validateMeasurement } from "../task/spec.js";
import { errorMessage, fail } from "../util.js";

/** JSON persistence writes -0 as 0; compare decoded evidence in that same form. */
export function parseMeasurementJson(raw: string): unknown {
  return JSON.parse(raw, (_key, value) => (Object.is(value, -0) ? 0 : value));
}

export function readMetrics(
  raw: string,
  research: { task: TaskSpec },
): Metrics {
  let value: unknown;
  try {
    value = parseMeasurementJson(raw);
  } catch (error) {
    fail("metrics.json is not complete JSON: " + errorMessage(error));
  }
  return validateMetrics(value, research);
}
export function validateMetrics(
  value: unknown,
  research: { task: TaskSpec },
): Metrics {
  validateMeasurement(value, research.task, "metrics");
  return validateMetricValues(value, research);
}
export function validateMetricValues(
  value: unknown,
  research: { task: TaskSpec },
): Metrics {
  if (!value || typeof value !== "object" || Array.isArray(value))
    fail("metrics.json must contain a JSON object, not an array or null");
  const metrics = value as Metrics;
  if (
    Object.keys(metrics).sort().join(",") !== "auxiliary,primary" ||
    !metrics.primary ||
    typeof metrics.primary !== "object" ||
    Array.isArray(metrics.primary) ||
    !metrics.auxiliary ||
    typeof metrics.auxiliary !== "object" ||
    Array.isArray(metrics.auxiliary)
  )
    fail("metrics.json must contain only primary and auxiliary objects");
  const keys = research.task.primary.map((o) => o.key).sort();
  if (Object.keys(metrics.primary).sort().join("\0") !== keys.join("\0"))
    fail(
      "Primary metric keys do not match task. Expected " +
        JSON.stringify(keys) +
        "; received " +
        JSON.stringify(Object.keys(metrics.primary)) +
        ". Use the exact task keys in primary.",
    );
  for (const k of keys)
    if (
      typeof metrics.primary[k] !== "number" ||
      !Number.isFinite(metrics.primary[k])
    )
      fail(
        "Primary values must be finite numbers: primary." +
          k +
          " received " +
          JSON.stringify(metrics.primary[k]) +
          ". Write a JSON number, not text or null.",
      );
  for (const k of Object.keys(metrics.auxiliary))
    if (!research.task.auxiliary.some((o) => o.key === k))
      fail(
        "Undeclared auxiliary observation: " +
          k +
          ". Declared keys: " +
          JSON.stringify(research.task.auxiliary.map((o) => o.key)) +
          ". metrics.json accepts only declared observations; keep interpretation outside this file.",
      );
  const observations: [path: string, value: unknown][] = [
    ["auxiliary", metrics.auxiliary],
  ];
  while (observations.length) {
    const [path, item] = observations.pop()!;
    if (typeof item === "number" && !Number.isFinite(item))
      fail(
        `Auxiliary values must be finite JSON numbers: ${path} is ${item}. The value may exceed the JSON number range.`,
      );
    if (item && typeof item === "object")
      for (const [key, value] of Object.entries(item))
        observations.push([
          Array.isArray(item) ? `${path}[${key}]` : `${path}.${key}`,
          value,
        ]);
  }
  return metrics;
}
