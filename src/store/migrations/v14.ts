import type Database from "better-sqlite3";
import {
  storedAgentRuntime,
  type RoleRuntime,
} from "../../supervisor/role-runtime.js";
import type { SupervisorRun } from "../../supervisor/run-record.js";

type LegacyRun = Pick<SupervisorRun, "guard"> & {
  started_at: string | null;
  last_activity_at?: string;
  manual_cleanup_confirmed_at?: string;
  exit?: {
    recorded_at: string;
    reason: NonNullable<SupervisorRun["exit"]>["reason"];
  };
};

function milliseconds(value: string) {
  const time = Date.parse(value);
  if (!Number.isFinite(time))
    throw new Error("Invalid Supervisor timestamp: " + value);
  return time;
}

function migrateRun(run: LegacyRun): SupervisorRun {
  return {
    started_at: run.started_at === null ? null : milliseconds(run.started_at),
    guard: run.guard,
    ...(run.last_activity_at && {
      last_activity_at: milliseconds(run.last_activity_at),
    }),
    ...(run.manual_cleanup_confirmed_at && {
      manual_cleanup_confirmed_at: milliseconds(
        run.manual_cleanup_confirmed_at,
      ),
    }),
    ...(run.exit && {
      exit: { ...run.exit, recorded_at: milliseconds(run.exit.recorded_at) },
    }),
  };
}

export function migrateRuntimes(db: Database.Database) {
  const runs = db.prepare(
    "INSERT INTO supervisor_runtimes (research_id,instance_id,data) VALUES (?,?,?)",
  );
  const agents = db.prepare(`
    INSERT INTO agent_runtimes (research_id,role,agent_id,data) VALUES (?,?,?,?)
    ON CONFLICT (research_id,role,agent_id) DO UPDATE SET data=excluded.data
    WHERE json_extract(agent_runtimes.data,'$.guard.cleanup.status') IS NULL
       OR json_extract(agent_runtimes.data,'$.guard.cleanup.status')='confirmed'`);
  const reviewer = db
    .prepare(
      "SELECT json_extract(data,'$.reviewer_id') FROM reviews WHERE research_id=? AND worker_id=? AND id=?",
    )
    .pluck();
  // Each review round used its own key. Insertion order distinguishes rounds
  // even if they started in the same millisecond or the system clock changed.
  const records = db.prepare<
    [number],
    { rowid: number; key: string; value: string }
  >(`
    SELECT rowid,key,value FROM metadata WHERE rowid > ? AND (key GLOB 'supervisor_run:*' OR key GLOB 'runtime:*')
    ORDER BY rowid LIMIT 256`);
  let after = 0;
  for (;;) {
    const batch = records.all(after);
    if (!batch.length) break;
    for (const { rowid, key, value } of batch) {
      after = rowid;
      const [, kind, researchId, target] =
        /^(supervisor_run|runtime):([^:]+):(.+)$/.exec(key) ?? [];
      if (!researchId || !target)
        throw new Error("Malformed runtime key: " + key);
      if (kind === "supervisor_run") {
        runs.run(
          researchId,
          target,
          JSON.stringify(migrateRun(JSON.parse(value))),
        );
        continue;
      }
      const runtime: RoleRuntime = JSON.parse(value);
      let agentId: unknown;
      switch (runtime.role) {
        case "researcher":
          if (target === "researcher") agentId = researchId;
          break;
        case "worker":
          if (target === runtime.worker_id) agentId = runtime.worker_id;
          break;
        case "reviewer":
          if (runtime.request_id && target === "review:" + runtime.request_id)
            agentId = reviewer.get(
              researchId,
              runtime.worker_id,
              runtime.request_id,
            );
          break;
      }
      if (typeof agentId !== "string" || !agentId)
        throw new Error("Cannot identify Agent for " + key);
      if (
        !agents.run(
          researchId,
          runtime.role,
          agentId,
          JSON.stringify(storedAgentRuntime(runtime)),
        ).changes
      )
        throw new Error(
          "Cannot replace an earlier runtime with unresolved cleanup for " +
            key,
        );
    }
  }
  db.exec(`
    DELETE FROM metadata WHERE key GLOB 'supervisor_run:*' OR key GLOB 'runtime:*'
      OR key = 'cursor_key' OR key GLOB 'evaluation_cancelled:*';
    DELETE FROM metadata WHERE key GLOB 'researcher_context:*'
      AND json_extract(value, '$.applied_session_id') IS NOT NULL;
  `);
}
