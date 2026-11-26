import jsep from "jsep";
import type { ExperimentResult, TaskSpec, Worker } from "../protocol/index.js";

export function matchesWorkerText(
  worker: Pick<Worker, "worker_id" | "description" | "assignment">,
  query: string,
): boolean {
  return [worker.worker_id, worker.description, worker.assignment.content].some(
    (text) => text.toLowerCase().includes(query),
  );
}

export type FilterMetric = {
  key: string;
  source: "primary" | "auxiliary";
  direction: "min" | "max";
};

export function populationFilterMetrics(
  task: Pick<TaskSpec, "primary" | "auxiliary">,
): FilterMetric[] {
  return [
    ...task.primary.map(({ key, direction }) => ({
      key,
      source: "primary" as const,
      direction,
    })),
    // The task spec gives a direction to every scalar numeric observation.
    ...task.auxiliary.flatMap(({ key, direction }) =>
      direction ? [{ key, source: "auxiliary" as const, direction }] : [],
    ),
  ];
}

function metricToken(key: string) {
  return /^[$a-z_][$\w]*$/i.test(key) &&
    !["true", "false", "null", "this"].includes(key)
    ? key
    : JSON.stringify(key);
}

export function metricFilterExample(
  metric: FilterMetric | undefined,
  baseline: ExperimentResult | undefined,
): string {
  if (!metric) return "";
  const value = baseline?.[metric.source][metric.key];
  const target =
    typeof value === "number" && Number.isFinite(value) ? value : 1;
  return `${metricToken(metric.key)} ${metric.direction === "min" ? "<=" : ">="} ${target}`;
}

export const metricFilterMaxLength = 1024;

/** Completion locates a metric token at the caret. jsep owns the grammar. */
export function metricCompletions(
  metrics: readonly FilterMetric[],
  text: string,
  cursor: number,
) {
  if (text.length > metricFilterMaxLength) return null;
  const slot =
    /(?:^|&&|\|\||[(!])\s*("(?:[^"\\\r\n]|\\.)*|[\p{L}\p{N}_$.@:-]+)?$/u.exec(
      text.slice(0, cursor),
    );
  if (!slot) return null;
  const prefix = slot[1] ?? "";
  const quoted = prefix.startsWith('"');
  const after = text.slice(cursor);
  const tail = quoted
    ? /^(?:[^"\\\r\n]|\\.)*"/u.exec(after)?.[0]
    : /^(?:[\p{L}\p{N}_$.@:-]+|"(?:[^"\\\r\n]|\\.)*")/u.exec(after)?.[0];
  const current = prefix + (tail ?? "");
  const normalized = prefix.toLowerCase();
  const choices = metrics.flatMap((metric) => {
    const value = quoted ? JSON.stringify(metric.key) : metricToken(metric.key);
    if (!(quoted ? value : metric.key).toLowerCase().startsWith(normalized))
      return [];
    return [{ ...metric, value }];
  });
  // A fully typed metric at the end of a condition needs an operator next.
  if (
    !choices.length ||
    (!tail && choices.some(({ value }) => value === current))
  )
    return null;
  return {
    from: cursor - prefix.length,
    to: cursor + (tail?.length ?? 0),
    choices,
  };
}

export function insertMetricCompletion(
  text: string,
  { from, to }: { from: number; to: number },
  metric: string,
) {
  const tail = text.slice(to);
  const inserted = tail ? metric : metric + " ";
  return {
    value: text.slice(0, from) + inserted + tail,
    cursor: from + inserted.length,
  };
}

const comparisons = new Map<
  string,
  (actual: number, expected: number) => boolean
>([
  ["<", (a, b) => a < b],
  ["<=", (a, b) => a <= b],
  [">", (a, b) => a > b],
  [">=", (a, b) => a >= b],
  ["==", (a, b) => a === b],
  ["===", (a, b) => a === b],
  ["!=", (a, b) => a !== b],
  ["!==", (a, b) => a !== b],
]);

function comparisonValue(node: jsep.CoreExpression): number {
  if (
    node.type === "Literal" &&
    typeof node.value === "number" &&
    Number.isFinite(node.value)
  )
    return node.value;
  if (
    node.type === "UnaryExpression" &&
    (node.operator === "-" || node.operator === "+")
  ) {
    const argument = node.argument as jsep.CoreExpression;
    if (argument.type === "Literal") {
      const number = comparisonValue(argument);
      return node.operator === "-" ? -number : number;
    }
  }
  throw new Error("Enter a finite number after the comparison operator.");
}

function metricName(node: jsep.CoreExpression): string {
  if (node.type === "Identifier") return node.name;
  if (
    node.type === "Literal" &&
    typeof node.value === "string" &&
    node.raw.startsWith('"')
  ) {
    try {
      return JSON.parse(node.raw) as string;
    } catch {
      throw new Error("Check the quoted metric name.");
    }
  }
  throw new Error("Put a metric name before the comparison operator.");
}

export type MetricFilter = {
  expression: string;
  matches: (worker: Pick<Worker, "status" | "result">) => boolean;
};

export function compileMetricFilter(
  input: string,
  metrics: readonly FilterMetric[],
): MetricFilter | null {
  const expression = input.trim();
  if (!expression) return null;
  if (expression.length > metricFilterMaxLength)
    throw new Error(
      `Use at most ${metricFilterMaxLength} characters in a metric filter.`,
    );
  let tree: jsep.Expression;
  try {
    tree = jsep(expression);
  } catch (error) {
    const { index, description } = error as {
      index?: number;
      description?: string;
    };
    if (index !== undefined && expression[index] === "=")
      throw new Error("Use == for equality.");
    throw new Error(
      index === undefined || !description
        ? "Check the filter expression."
        : `${description} at character ${Math.min(index + 1, expression.length)}.`,
    );
  }
  const byName = new Map(metrics.map((metric) => [metric.key, metric]));
  const used = new Set<FilterMetric>();
  type TestResult = (result: ExperimentResult) => boolean;
  function compile(node: jsep.CoreExpression): TestResult {
    if (node.type === "UnaryExpression" && node.operator === "!") {
      const test = compile(node.argument as jsep.CoreExpression);
      return (result) => !test(result);
    }
    if (node.type === "BinaryExpression") {
      if (node.operator === "&&" || node.operator === "||") {
        const left = compile(node.left as jsep.CoreExpression);
        const right = compile(node.right as jsep.CoreExpression);
        return node.operator === "&&"
          ? (result) => left(result) && right(result)
          : (result) => left(result) || right(result);
      }
      const compare = comparisons.get(node.operator);
      if (compare) {
        const key = metricName(node.left as jsep.CoreExpression);
        const metric = byName.get(key);
        if (!metric)
          throw new Error(`Unknown numeric metric ${JSON.stringify(key)}.`);
        const expected = comparisonValue(node.right as jsep.CoreExpression);
        used.add(metric);
        return (result) =>
          compare(result[metric.source][metric.key] as number, expected);
      }
    }
    throw new Error("Use metric comparisons joined with &&, || or !.");
  }
  const test = compile(tree as jsep.CoreExpression);
  const required = [...used];
  return {
    expression,
    matches({ status, result }) {
      return (
        status === "completed" &&
        result !== null &&
        required.every(({ source, key }) =>
          Number.isFinite(result[source][key]),
        ) &&
        test(result)
      );
    },
  };
}
