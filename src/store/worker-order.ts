import { asc, desc, eq, sql, type SQLWrapper } from "drizzle-orm";
import type { ListSort, Research } from "../protocol/index.js";
import { researchTask } from "../task/index.js";
import { fail } from "../util.js";
import { workers } from "./schema.js";

const invalidSort =
  "Invalid sort. Use field created_at/finished_at/primary and direction asc/desc; primary sorting also requires a declared key.";

export function normalizeWorkerSort(sort: ListSort): ListSort {
  if (!sort || typeof sort !== "object" || Array.isArray(sort))
    fail(invalidSort);
  if (
    Object.keys(sort).some(
      (key) => !["field", "key", "direction"].includes(key),
    )
  )
    fail(
      "Unknown sort field. sort accepts field, key, direction. Received: " +
        Object.keys(sort).join(", "),
    );
  const { field, key } = sort;
  const direction = sort.direction ?? "desc";
  if (
    !["created_at", "finished_at", "primary"].includes(field) ||
    !["asc", "desc"].includes(direction)
  )
    fail(invalidSort);
  return { field, key: field === "primary" ? key : undefined, direction };
}

export function workerOrder(sort: ListSort, research: Research) {
  const { field, key, direction } = sort;
  let valueSql: SQLWrapper;
  switch (field) {
    case "created_at":
      valueSql = workers.created_at;
      break;
    case "finished_at":
      valueSql = sql`json_extract(${workers.data}, '$.finished_at')`;
      break;
    case "primary": {
      const objectives = researchTask(research).primary;
      if (
        key === undefined ||
        !objectives.some((objective) => objective.key === key)
      )
        fail(
          "Unknown primary sort key: " +
            JSON.stringify(key) +
            ". Use one of: " +
            objectives.map((objective) => objective.key).join(", "),
        );
      valueSql = sql`case when ${eq(workers.status, "completed")} then json_extract(${workers.data}, ${"$.result.primary." + JSON.stringify(key)}) end`;
      break;
    }
  }

  const ordered = direction === "asc" ? asc : desc;
  return sql`${ordered(valueSql)} nulls last, ${asc(workers.id)}`;
}
