import { sql } from "drizzle-orm";
import type { Json, ResearchEvent } from "../protocol/index.js";
import type { Store } from "../store/index.js";
import {
  evaluations,
  events,
  inbox,
  researches,
  reviews,
  workers,
} from "../store/schema.js";

/** Shift the disposable timeline to this launch. Native session prefixes and
 * Git evidence stay byte-for-byte intact in the cached seed. */
export function rebaseFixtureClock(
  store: Store,
  directory: string,
  offset: number,
) {
  function rebase(value: Json, field = ""): Json {
    if (
      typeof value === "number" &&
      [
        "created_at",
        "finished_at",
        "acknowledged_at",
        "cancellation.requested_at",
      ].includes(field)
    )
      return value + offset;
    if (typeof value === "string" && field === "last_error.occurred_at")
      return new Date(Date.parse(value) + offset).toISOString();
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      (!field || field === "last_error" || field === "cancellation")
    ) {
      for (const [key, item] of Object.entries(value))
        value[key] = rebase(item, field ? field + "." + key : key);
    }
    return value;
  }
  store.db.function("fixture_rebase", (raw: string) =>
    JSON.stringify(rebase(JSON.parse(raw))),
  );
  store.db.function("fixture_rebase_event", (raw: string) => {
    const effects = JSON.parse(raw) as ResearchEvent["effects"];
    for (const kind of [
      "research",
      "worker",
      "review",
      "evaluation",
      "message",
    ] as const) {
      for (const change of effects[kind]?.changes ?? []) {
        if (change.operation !== "set") continue;
        change.value = rebase(change.value, change.path.join("."));
        if (kind === "research" && !change.path.length)
          (change.value as Record<string, Json>).directory = directory;
      }
    }
    return JSON.stringify(effects);
  });
  store.immediate(() => {
    // Live instance metadata belongs in the run directory. Task, worktree and
    // session references deliberately still resolve to the cached evidence.
    store.orm
      .update(researches)
      .set({
        data: sql`json_set(fixture_rebase(${researches.data}), '$.directory', ${directory})`,
      })
      .run();
    store.orm
      .update(workers)
      .set({
        created_at: sql`${workers.created_at} + ${offset}`,
        data: sql`fixture_rebase(${workers.data})`,
      })
      .run();
    store.orm
      .update(reviews)
      .set({ data: sql`fixture_rebase(${reviews.data})` })
      .run();
    store.orm
      .update(evaluations)
      .set({ data: sql`fixture_rebase(${evaluations.data})` })
      .run();
    store.orm
      .update(inbox)
      .set({
        acknowledged_at: sql`${inbox.acknowledged_at} + ${offset}`,
        data: sql`fixture_rebase(${inbox.data})`,
      })
      .run();
    store.orm
      .update(events)
      .set({
        created_at: sql`${events.created_at} + ${offset}`,
        effects: sql`fixture_rebase_event(${events.effects})`,
      })
      .run();
  });
}
