export {
  validWorkers,
  resultPoints,
  type ResultPoint,
  paretoFront as frontier,
} from "@evo/domain/frontier";
import { TERMINAL_WORKERS } from "@evo/protocol";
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
export { duration } from "@evo/domain/research";
export function compactNumber(value: number, precision = 6): string {
  return Number.isFinite(value)
    ? String(Number(value.toPrecision(precision)))
    : String(value);
}
