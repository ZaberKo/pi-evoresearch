export {
  validWorkers,
  resultPoints,
  type ResultPoint,
  paretoFront as frontier,
} from "@evo/domain/frontier";
import { TERMINAL_WORKERS, type Snapshot } from "@evo/protocol";
export const terminal = TERMINAL_WORKERS;
export function normalize(
  value: number,
  range: [number, number],
  direction: "min" | "max",
) {
  const span = range[1] - range[0];
  const raw =
    range[0] === range[1]
      ? value === range[0]
        ? 0.5
        : value < range[0]
          ? -1
          : 2
      : Number.isFinite(span)
        ? (value - range[0]) / span
        : (value / 2 - range[0] / 2) / (range[1] / 2 - range[0] / 2);
  return direction === "max" ? raw : 1 - raw;
}
export function display(value: unknown): string {
  if (value === undefined) return "Not measured";
  if (typeof value === "number") return String(value);
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}
export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60
    ? s + "s"
    : s < 3600
      ? Math.floor(s / 60) + "m " + (s % 60) + "s"
      : Math.floor(s / 3600) + "h " + Math.floor((s % 3600) / 60) + "m";
}
export function hasSnapshot(value: unknown): value is Snapshot {
  return (
    !!value &&
    typeof value === "object" &&
    "research" in value &&
    "as_of_seq" in value &&
    Array.isArray((value as Snapshot).workers)
  );
}

export function compactNumber(value: number, precision = 6): string {
  return Number.isFinite(value)
    ? String(Number(value.toPrecision(precision)))
    : String(value);
}
