import { ChartNoAxesColumn } from "lucide-react";
import { EmptyState } from "@/components/ui";
import type { MetricAxis } from "./chart-metrics";

/** SVG layout in user units; width is replaced by the measured container width. */
export const chartFrame = {
  width: 660,
  height: 235,
  left: 56,
  right: 26,
  top: 24,
  bottom: 40,
};

export function ChartEmpty() {
  return (
    <EmptyState compact icon={ChartNoAxesColumn} title="No measured values for this selection.">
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
