import type { Json, JsonChange } from "../protocol/index.js";

const object = (value: unknown): value is Record<string, Json> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function changesBetween(
  before: unknown,
  after: unknown,
  path: string[] = [],
): JsonChange[] {
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  if (after === undefined) return [{ operation: "remove", path }];
  if (object(before) && object(after)) {
    return [
      ...new Set([...Object.keys(before), ...Object.keys(after)]),
    ].flatMap((key) =>
      changesBetween(
        Object.hasOwn(before, key) ? before[key] : undefined,
        Object.hasOwn(after, key) ? after[key] : undefined,
        [...path, key],
      ),
    );
  }
  return [{ operation: "set", path, value: structuredClone(after) as Json }];
}

/** Mutates exclusively owned replay state; never pass a published snapshot. */
export function applyChangesInPlace<T>(
  before: T | undefined,
  changes: JsonChange[],
): T {
  let value: any = before;
  for (const change of changes) {
    if (!change.path.length) {
      value =
        change.operation === "set" ? structuredClone(change.value) : undefined;
      continue;
    }
    let target = value;
    for (const key of change.path.slice(0, -1)) {
      if (!object(target) || !Object.hasOwn(target, key))
        throw new Error("Invalid event change path");
      target = target[key];
    }
    if (!object(target)) throw new Error("Invalid event change target");
    const key = change.path.at(-1)!;
    if (change.operation === "remove") delete target[key];
    else
      Object.defineProperty(target, key, {
        value: structuredClone(change.value),
        enumerable: true,
        writable: true,
        configurable: true,
      });
  }
  return value as T;
}
