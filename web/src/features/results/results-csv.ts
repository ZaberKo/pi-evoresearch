import { csvFormatRows } from "d3-dsv";
import {
  metricValue,
  type MetricAxis,
  type ProgressPoint,
} from "./chart-metrics";

export function resultsCsv(points: ProgressPoint[], axes: MetricAxis[]) {
  return csvFormatRows([
    [
      "source",
      "worker_id",
      "commit",
      "elapsed_seconds",
      ...axes.map((axis) => axis.id),
    ],
    ...points.map((point) => [
      point.source,
      point.worker_id ?? "",
      point.commit ?? "",
      String(point.elapsed / 1000),
      ...axes.map((axis) => String(metricValue(point, axis) ?? "")),
    ]),
  ]);
}

export function downloadResultsCsv(
  points: ProgressPoint[],
  axes: MetricAxis[],
  filename = "evoresearch-results.csv",
) {
  const url = URL.createObjectURL(
    new Blob([resultsCsv(points, axes)], { type: "text/csv;charset=utf-8" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
