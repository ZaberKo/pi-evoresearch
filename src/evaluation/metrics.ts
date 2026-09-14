import type { Metrics, Research } from "../protocol/index.js";
import { fail } from "../util.js";
export function readMetrics(
  raw: string,
  research: Pick<Research, "task">,
): Metrics {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    fail("metrics.json is not complete JSON");
  }
  return validateMetrics(value, research);
}
export function validateMetrics(
  value: unknown,
  research: Pick<Research, "task">,
): Metrics {
  if (!value || typeof value !== "object" || Array.isArray(value))
    fail("Invalid metrics object");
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
    fail("Primary metric keys do not match task");
  for (const k of keys)
    if (
      typeof metrics.primary[k] !== "number" ||
      !Number.isFinite(metrics.primary[k])
    )
      fail("Primary values must be finite numbers");
  for (const k of Object.keys(metrics.auxiliary))
    if (!research.task.auxiliary.some((o) => o.key === k))
      fail("Undeclared auxiliary observation: " + k);
  const observations: unknown[] = [metrics.auxiliary];
  while (observations.length) {
    const item = observations.pop();
    if (typeof item === "number" && !Number.isFinite(item))
      fail("Auxiliary values must be finite JSON numbers");
    if (item && typeof item === "object")
      for (const value of Object.values(item)) observations.push(value);
  }
  return metrics;
}
