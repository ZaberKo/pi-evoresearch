import type { Metrics, TaskSpec } from "@evo/protocol";
import { JsonCode } from "@/components/JsonCode";
import { DisclosureSummary, MetricDirection } from "@/components/ui";
import { display } from "@/lib/model";
import type { MetricAxis } from "@/features/results/chart-metrics";
import { DetailSection } from "./DetailPanel";

/** Baseline and Worker measurements share order, precision and value rendering. */
export function MetricValues({
  task,
  result,
  axes,
  selected,
  onToggle,
}: {
  task: Pick<TaskSpec, "primary" | "auxiliary">;
  result: Metrics;
  axes: MetricAxis[];
  selected: ReadonlySet<string>;
  onToggle: (id: string) => void;
}) {
  const auxiliary = new Map(
    task.auxiliary.map((metric) => [metric.key, metric]),
  );
  const auxiliaryKeys = [
    ...new Set([...auxiliary.keys(), ...Object.keys(result.auxiliary)]),
  ];
  return (
    <>
      <DetailSection title="Primary objectives">
        <dl className="metric-values primary-values">
          {task.primary.map((metric) => (
            <MetricRow
              key={metric.key}
              name={metric.key}
              direction={metric.direction}
              values={result.primary}
              axis={axes.find(
                (axis) => axis.source === "primary" && axis.key === metric.key,
              )}
              selected={selected}
              onToggle={onToggle}
            />
          ))}
        </dl>
      </DetailSection>
      <DetailSection title="Auxiliary observables">
        <dl className="metric-values auxiliary-values">
          {auxiliaryKeys.map((key) => (
            <MetricRow
              key={key}
              name={key}
              direction={auxiliary.get(key)?.direction}
              values={result.auxiliary}
              axis={axes.find(
                (axis) => axis.source === "auxiliary" && axis.key === key,
              )}
              selected={selected}
              onToggle={onToggle}
            />
          ))}
        </dl>
      </DetailSection>
    </>
  );
}

function MetricRow({
  name,
  direction,
  values,
  axis,
  selected,
  onToggle,
}: {
  name: string;
  direction?: "min" | "max";
  values: Record<string, unknown>;
  axis?: MetricAxis;
  selected: ReadonlySet<string>;
  onToggle: (id: string) => void;
}) {
  const value = Object.hasOwn(values, name) ? values[name] : undefined;
  return (
    <div
      className={axis ? "selectable-metric" : undefined}
      data-selected={axis ? selected.has(axis.id) : undefined}
      onClick={axis ? () => onToggle(axis.id) : undefined}
    >
      <dt>
        {axis && (
          <input
            className="visually-hidden metric-row-toggle"
            type="checkbox"
            aria-label={name}
            checked={selected.has(axis.id)}
            onClick={(event) => event.stopPropagation()}
            onChange={() => onToggle(axis.id)}
          />
        )}
        <span className="metric-value-name">{name}</span>
        <MetricDirection direction={direction} />
      </dt>
      <dd>
        {value !== null && typeof value === "object" ? (
          <details
            className="disclosure structured-value"
            onClick={(event) => event.stopPropagation()}
          >
            <DisclosureSummary aria-label={`View ${name} data`}>
              View data
            </DisclosureSummary>
            <JsonCode text={display(value)} />
          </details>
        ) : (
          <span className="metric-value-text">{display(value)}</span>
        )}
      </dd>
    </div>
  );
}
