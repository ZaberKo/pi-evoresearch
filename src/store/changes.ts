import type {
  Json,
  JsonChange,
  ResearchEvent,
  SessionRef,
} from "../protocol/index.js";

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

/** Replay only session fields. A session replacement can change its ID and
 * path in separate operations, so publish the reference after both apply.
 * Returned references are mutable replay state. */
export class SessionChanges {
  private current = new Map<string, SessionRef | null>();

  apply(effects: ResearchEvent["effects"], { includeSnapshots = false } = {}) {
    const refs: SessionRef[] = [];
    for (const kind of ["research", "worker", "review"] as const) {
      const effect = effects[kind];
      if (!effect) continue;
      const field = kind === "research" ? "researcher_session" : "session";
      const key = kind + ":" + effect.entity_id;
      const ref = this.update(key, field, effect.changes);
      if (ref) refs.push(ref);
      // Worker snapshots need a file mapping but are not a new usage prefix.
      if (includeSnapshots && kind === "worker") {
        const snapshot = this.update(
          "snapshot:" + effect.entity_id,
          "researcher_session_snapshot",
          effect.changes,
        );
        if (snapshot) refs.push(snapshot);
      }
    }
    if (effects.usage_session) refs.push(effects.usage_session);
    return refs;
  }

  private update(key: string, field: string, changes: JsonChange[]) {
    let ref = this.current.get(key) ?? null;
    let touched = false;
    for (const change of changes) {
      if (!change.path.length) {
        const value =
          change.operation === "set"
            ? (change.value as Record<string, unknown>)[field]
            : null;
        ref = structuredClone(value as SessionRef | null) ?? null;
      } else if (change.path[0] === field) {
        ref =
          applyChangesInPlace(ref, [
            { ...change, path: change.path.slice(1) },
          ]) ?? null;
      } else continue;
      touched = true;
    }
    if (!touched) return;
    this.current.set(key, ref);
    return ref;
  }
}
