import { ChartNoAxesColumn } from "lucide-react";
import { EmptyState } from "@/components/ui";
import { compactNumber, normalize } from "@/lib/model";
import type { MetricAxis } from "./chart-metrics";
import type { Range } from "./plot-viewport";

/** SVG layout in user units; width is replaced by the measured container width. */
export const chartFrame = {
  height: 235,
  left: 78,
  right: 26,
  top: 24,
  bottom: 40,
  xLabelHeight: 15,
};

/** Keep off-screen line segments finite for SVG clipping. */
export function plotFraction(value: number, range: Range) {
  return Math.max(-10_000, Math.min(10_000, normalize(value, range, "max")));
}

// Results axis labels use 12px monospace text. Allow 8px per character
// to cover the font advance and a small margin for fallback fonts.
export function axisLabelBudget(pixels: number) {
  return Math.floor(pixels / 8);
}

export function formatAxisNumber(value: number, budget: number, precision = 6) {
  for (let digits = precision; digits > 0; digits--) {
    const plain = compactNumber(value, digits);
    if (plain.length <= budget && Number.isFinite(Number(plain))) return plain;
    const exponential = value.toExponential(digits - 1).replace("e+", "e");
    if (exponential.length <= budget) return exponential;
  }
  return value.toExponential(0).replace("e+", "e");
}

export function resultChartHeight(width: number) {
  return (
    Math.round(Math.max(chartFrame.height, Math.min(450, width * 0.46))) +
    chartFrame.xLabelHeight
  );
}

export function ChartEmpty() {
  return (
    <EmptyState
      compact
      icon={ChartNoAxesColumn}
      title="No measured values for this selection."
    >
      Missing measurements are never plotted as zero.
    </EmptyState>
  );
}

export function directionLabel(axis: Pick<MetricAxis, "direction">) {
  return axis.direction === "min"
    ? "↓ minimize"
    : axis.direction === "max"
      ? "↑ maximize"
      : "Observation";
}
