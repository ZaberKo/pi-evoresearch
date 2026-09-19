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
  $and,
  $or,
  $nor,
  $not,
} from "@ucast/mongo";
import { interpret } from "@ucast/js";
import type { ListFilters } from "../protocol/index.js";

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
  $and,
  $or,
  $nor,
  $not,
});
/** UCAST owns parsing and matching; the application only limits the query scope. */
export function resultFilter(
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
        const root = field.split(".")[0];
        if (!["primary", "auxiliary", "selected_runs"].includes(root!))
          throw new Error(
            "Fields must be relative to result: primary.*, auxiliary.* or selected_runs",
          );
      }
      if (["and", "or", "nor", "not"].includes(node.operator))
        for (const child of node.value as (typeof condition)[]) visit(child);
    };
    visit(condition);
    return (result) => interpret(condition, result);
  } catch (error) {
    throw new Error(
      "Invalid result filters: " +
        (error instanceof Error ? error.message : String(error)),
    );
  }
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
