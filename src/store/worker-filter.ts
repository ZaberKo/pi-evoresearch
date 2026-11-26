import {
  MongoQueryParser,
  $eq,
  $ne,
  $lt,
  $lte,
  $gt,
  $gte,
  $in,
  $nin,
  $exists,
  $all,
  $size,
  $regex,
  $options,
  $and,
  $or,
  $nor,
  $not,
} from "@ucast/mongo";
import {
  createJsInterpreter,
  allInterpreters,
  getObjectField,
  lt,
  type JsInterpreter,
} from "@ucast/js";
import type { ListFilters, Worker } from "../protocol/index.js";
import { WORKER_STATUSES } from "../protocol/index.js";

const regexOptions: typeof $options = {
  ...$options,
  parse(instruction, value, context) {
    const { query } = context as typeof context & { query: object };
    // UCAST drops $options from the AST, even when it has no corresponding regex.
    if (typeof value !== "string" || !Object.hasOwn(query, "$regex"))
      throw new Error("$options must be a string used alongside $regex.");
    return $options.parse!(instruction, value, context);
  },
};

const parser = new MongoQueryParser({
  $eq,
  $ne,
  $lt,
  $lte,
  $gt,
  $gte,
  $in,
  $nin,
  $exists,
  $all,
  $size,
  $regex: {
    ...$regex,
    validate(_instruction, value) {
      if (typeof value !== "string")
        throw new Error("$regex expects a pattern string.");
    },
  },
  $options: regexOptions,
  $and,
  $or,
  $nor,
  $not,
});
function orderedComparison(matches: (order: number) => boolean): typeof lt {
  return (condition, value, context) => {
    // UCAST orders null/missing values before numbers. A missing timestamp or
    // metric is not a measured value and must not satisfy a range condition.
    const actual = context.get(value, condition.field);
    const test = (item: unknown) =>
      ["number", "string", "boolean"].includes(typeof item) &&
      typeof item === typeof condition.value &&
      matches(context.compare(item, condition.value));
    return Array.isArray(actual) ? actual.some(test) : test(actual);
  };
}
function literalMetric<C extends Parameters<typeof allInterpreters.eq>[0]>(
  apply: JsInterpreter<C>,
): JsInterpreter<C> {
  return (condition, value, context) => {
    const [, section, key] =
      /^result\.(primary|auxiliary)\.(.*)$/s.exec(condition.field) ?? [];
    if (!key?.includes(".")) return apply(condition, value, context);
    const fields = getObjectField(value, "result." + section) as
      Record<string, unknown> | undefined;
    const field =
      fields && Object.hasOwn(fields, key)
        ? { metric: fields[key] }
        : undefined;
    if (!field && section === "auxiliary")
      return apply(condition, value, context);
    // Run the same operator on the resolved field so existence, null and list
    // comparisons behave just as they do for metric names without dots.
    return apply({ ...condition, field: "metric" }, field ?? {}, context);
  };
}
const interpret = createJsInterpreter({
  ...allInterpreters,
  eq: literalMetric(allInterpreters.eq),
  ne: literalMetric(allInterpreters.ne),
  exists: literalMetric(allInterpreters.exists),
  within: literalMetric(allInterpreters.within),
  nin: literalMetric(allInterpreters.nin),
  all: literalMetric(allInterpreters.all),
  size: literalMetric(allInterpreters.size),
  regex: literalMetric(allInterpreters.regex),
  lt: literalMetric(orderedComparison((order) => order < 0)),
  lte: literalMetric(orderedComparison((order) => order <= 0)),
  gt: literalMetric(orderedComparison((order) => order > 0)),
  gte: literalMetric(orderedComparison((order) => order >= 0)),
});
/** These fields are shared by validation and the model-facing tool description. */
export const workerFilterFields = {
  worker_id: "Worker ID",
  parent_worker_id: "direct parent Worker ID; null means baseline",
  description: "short proposal description",
  "assignment.content": "full text of the recorded assignment Markdown",
  "report.content": "full text of the recorded report Markdown",
  status: WORKER_STATUSES.join(", "),
  created_at: "creation time, Unix milliseconds",
  finished_at:
    "end time, Unix milliseconds; null until an end time is recorded",
  "result.primary.*": "declared primary metric keys from research_spec.json",
  "result.auxiliary.*":
    "declared auxiliary keys from research_spec.json; dot paths may also address nested values, with exact keys taking precedence",
  "result.selected_runs": "selected run numbers",
} as const;
function allowedField(field: string): boolean {
  return Object.keys(workerFilterFields).some((key) =>
    key.endsWith(".*")
      ? field.startsWith(key.slice(0, -1)) && field.length > key.length - 1
      : field === key,
  );
}
/** UCAST parses and matches queries with the allowed fields and typed ranges above. */
export function workerFilter(
  filters: ListFilters,
): (result: unknown) => boolean {
  try {
    const condition = parser.parse(filters);
    const visit = (node: typeof condition) => {
      if ("field" in node) {
        const scalar = (value: unknown) =>
          value === null ||
          typeof value === "string" ||
          typeof value === "boolean" ||
          (typeof value === "number" && Number.isFinite(value));
        if (
          ["eq", "ne", "lt", "lte", "gt", "gte"].includes(node.operator) &&
          !scalar(node.value)
        )
          throw new Error(
            "Comparisons require scalar values; use supported MongoDB operators, not nested objects or unknown operators",
          );
        if (
          ["within", "nin", "all"].includes(node.operator) &&
          !(node.value as unknown[]).every(scalar)
        )
          throw new Error("Array conditions require scalar elements");
        const field = String(node.field);
        if (
          ["created_at", "finished_at"].includes(field) &&
          ["lt", "lte", "gt", "gte"].includes(node.operator) &&
          typeof node.value !== "number"
        )
          throw new Error(
            "Timestamp bounds must be Unix milliseconds (numbers)",
          );
        if (!allowedField(field))
          throw new Error(
            "Allowed fields: " + Object.keys(workerFilterFields).join(", "),
          );
      }
      if (["and", "or", "nor", "not"].includes(node.operator))
        for (const child of node.value as (typeof condition)[]) visit(child);
    };
    visit(condition);
    return (result) => interpret(condition, result);
  } catch (error) {
    throw new Error(
      "Invalid Worker filters: " +
        (error instanceof Error ? error.message : String(error)),
    );
  }
}

export function workerListFilter(filters: ListFilters): {
  status?: string;
  matches?: (worker: Worker) => boolean;
} {
  const { status, ...otherFilters } = filters;
  // A plain status equality can use the indexed column in current queries.
  const exactStatus =
    typeof status === "string" && Object.hasOwn(filters, "status")
      ? status
      : undefined;
  const remaining = exactStatus === undefined ? filters : otherFilters;
  if (!Object.keys(remaining).length) return { status: exactStatus };
  const matches = workerFilter(remaining);
  return {
    status: exactStatus,
    matches(worker) {
      // Match the same result visibility as the summary returned to callers.
      return matches(
        worker.status !== "completed" && worker.result !== null
          ? { ...worker, result: null }
          : worker,
      );
    },
  };
}

/** JSON object key order is immaterial; array order is preserved. */
export function canonicalFilter(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalFilter);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonicalFilter(item)]),
    );
  return value;
}
