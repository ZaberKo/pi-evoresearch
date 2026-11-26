import { asc, desc, eq, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { ListSort, Research, Worker } from "../protocol/index.js";
import { researchTask } from "../task/index.js";
import { fail } from "../util.js";
import { workers } from "./schema.js";

type WorkerOrder = {
  sort: ListSort;
  valueSql: SQLWrapper;
  orderBy: (value: SQLWrapper, id: SQLWrapper) => SQL;
  compare: (a: Worker, b: Worker) => number;
};

const invalidSort =
  "Invalid sort. Use field created_at/finished_at/primary and direction asc/desc; primary sorting also requires a declared key.";

/** A cursor must keep the same order when it moves from SQLite to replayed records. */
export function workerOrder(sort: ListSort, research: Research): WorkerOrder {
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

  let valueSql: SQLWrapper;
  let valueOf: (worker: Worker) => number | null;
  switch (field) {
    case "created_at":
      valueSql = workers.created_at;
      valueOf = (worker) => worker.created_at;
      break;
    case "finished_at":
      valueSql = sql`json_extract(${workers.data}, '$.finished_at')`;
      valueOf = (worker) => worker.finished_at;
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
      valueOf = (worker) =>
        worker.status === "completed"
          ? (worker.result?.primary[key] ?? null)
          : null;
      break;
    }
  }

  const ordered = direction === "asc" ? asc : desc;
  const sign = direction === "asc" ? 1 : -1;
  return {
    sort: { field, key: field === "primary" ? key : undefined, direction },
    valueSql,
    orderBy: (value, id) => sql`${ordered(value)} nulls last, ${asc(id)}`,
    compare(a, b) {
      const x = valueOf(a);
      const y = valueOf(b);
      if (x !== y) {
        if (x === null) return 1;
        if (y === null) return -1;
        return (x - y) * sign;
      }
      // SQLite breaks ties by ascending binary ID order.
      return Buffer.compare(Buffer.from(a.worker_id), Buffer.from(b.worker_id));
    },
  };
}
