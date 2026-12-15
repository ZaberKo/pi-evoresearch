import { SessionChanges } from "../changes.js";
import { mapEffects } from "../event-paths.js";
import type Database from "better-sqlite3";
import { isAbsolute, join } from "node:path";
import type {
  Evaluation,
  Research,
  Review,
  Worker,
  ResearchEvent,
  SessionRef,
} from "../../protocol/index.js";
import {
  ResearchPaths,
  mapSessionPath,
  sessionPath,
  sessionsRoot,
  storedResearch,
  storedWorker,
  storedEvaluation,
  storedReview,
} from "../paths.js";

// Reject an unexpected layout rather than silently changing what a legacy
// record points to when its derived fields are dropped.
function checkPaths<T extends object>(
  id: string,
  row: T,
  expected: Partial<T>,
) {
  for (const key in expected)
    if (row[key] !== expected[key])
      throw new Error(
        `Cannot derive ${key} for ${id}: expected ${expected[key]}, found ${row[key]}`,
      );
}

/** Format 12 stored the public objects verbatim. Convert one row at a time
 * inside the migration transaction, without reading Git or session files. */
export function migratePaths(db: Database.Database, path: string) {
  const root = sessionsRoot(path);
  const owners = new Map<string, ResearchPaths>();
  const owner = (id: string) => {
    const paths = owners.get(id);
    if (!paths) throw new Error("Missing project root for research " + id);
    return paths;
  };
  // Every path removed from a reference must be recoverable from session_files.
  const references = new Map<string, Map<string, string>>();
  function remember(id: string, ref?: SessionRef | null) {
    if (ref == null) return;
    const { session_id: session, file_path: file } = ref;
    if (
      typeof session !== "string" ||
      !session ||
      typeof file !== "string" ||
      !file
    )
      throw new Error(
        `Invalid session reference for research ${id} (session ${session})`,
      );
    let files = references.get(id);
    if (!files) references.set(id, (files = new Map()));
    if (files.has(session) && files.get(session) !== file)
      throw new Error(
        `Conflicting session paths for research ${id}, session ${session}`,
      );
    files.set(session, file);
  }

  db.function("compact_research", (id: string, raw: string) => {
    const row = JSON.parse(raw) as Research;
    if (
      row.research_id !== id ||
      !row.baseline?.directory ||
      !isAbsolute(row.baseline.directory)
    )
      throw new Error(
        "Invalid baseline directory or identity for research " + id,
      );
    remember(id, row.researcher_session);
    const data = storedResearch(row);
    checkPaths(id, row, {
      directory: join(data.project_root, ".evoresearch", id),
    });
    owners.set(
      id,
      new ResearchPaths(data.project_root, id, () => {
        throw new Error("Unexpected session read during migration");
      }),
    );
    return JSON.stringify(data);
  });
  db.exec("UPDATE researches SET data=compact_research(id,data)");

  db.function("compact_worker", (id: string, raw: string) => {
    const worker = JSON.parse(raw) as Worker;
    remember(id, worker.session);
    remember(id, worker.researcher_session_snapshot);
    const paths = owner(id).worker(worker.worker_id);
    const { worktree_path, experiment_path, branch } = paths;
    checkPaths(worker.worker_id, worker, {
      worktree_path,
      experiment_path,
      branch,
    });
    checkPaths(worker.worker_id, worker.assignment, {
      file_path: paths.assignment,
    });
    if (worker.report)
      checkPaths(worker.worker_id, worker.report, { file_path: paths.report });
    return JSON.stringify(storedWorker(worker));
  });
  function checkRun(id: string, run: Evaluation) {
    const { output_directory, log_path } = owner(id).evaluation(run);
    checkPaths(run.evaluation_id, run, { output_directory, log_path });
  }
  db.function("compact_evaluation", (id: string, raw: string) => {
    const run = JSON.parse(raw) as Evaluation;
    checkRun(id, run);
    return JSON.stringify(storedEvaluation(run));
  });
  db.function("compact_review", (id: string, raw: string) => {
    const review = JSON.parse(raw) as Review;
    remember(id, review.session);
    return JSON.stringify(storedReview(review));
  });
  db.function("compact_receipt", (id: string, kind: string, raw: string) => {
    const response = JSON.parse(raw);
    if (kind === "implementation_reviewed")
      remember(id, response.result?.session);
    if (
      response.result &&
      (kind === "evaluation_started" || kind === "evaluation_finished")
    )
      checkRun(id, response.result);
    if (response.result && kind === "result_recorded")
      checkPaths(
        response.result.worker_id,
        response.result,
        owner(id).completionPaths(response.result),
      );
    response.result = owner(id).receipt(kind, response.result, "store");
    return JSON.stringify(response);
  });
  db.function("compact_session", (file: string) => sessionPath(root, file));
  db.function("compact_metadata", (key: string, raw: string) =>
    JSON.stringify(
      mapSessionPath(
        key.startsWith("runtime:") ? "session" : "source",
        JSON.parse(raw),
        root,
        "store",
      ),
    ),
  );
  db.exec(`
    UPDATE workers SET data=compact_worker(research_id,data);
    UPDATE evaluations SET data=compact_evaluation(research_id,data);
    UPDATE reviews SET data=compact_review(research_id,data);
    UPDATE receipts SET response=compact_receipt(research_id,kind,response)
      WHERE kind IN ('evaluation_started','evaluation_finished','implementation_reviewed','result_recorded');
    UPDATE metadata SET value=compact_metadata(key,value)
      WHERE key GLOB 'runtime:*' OR key GLOB 'researcher_context:*';
  `);

  // Only history may still reference a replaced session. Process in sequence,
  // bounding memory without keeping a read cursor open during writes.
  const events = db.prepare<[string, number], { seq: number; effects: string }>(
    "SELECT seq,effects FROM events WHERE research_id=? AND seq>? ORDER BY seq LIMIT 64",
  );
  const update = db.prepare(
    "UPDATE events SET effects=? WHERE research_id=? AND seq=?",
  );
  for (const [id, paths] of owners) {
    const sessions = new SessionChanges();
    let after = 0;
    for (;;) {
      const batch = events.all(id, after);
      if (!batch.length) break;
      for (const { seq, effects: raw } of batch) {
        const effects = JSON.parse(raw) as ResearchEvent["effects"];
        for (const ref of sessions.apply(effects, { includeSnapshots: true }))
          remember(id, ref);
        update.run(
          JSON.stringify(mapEffects(paths, effects, "store")),
          id,
          seq,
        );
        after = seq;
      }
    }
  }

  const lookup = db
    .prepare(
      "SELECT file_path FROM session_files WHERE research_id=? AND session_id=?",
    )
    .pluck();
  const insert = db.prepare(
    "INSERT INTO session_files (research_id,session_id,file_path) VALUES (?,?,?)",
  );
  for (const [id, files] of references)
    for (const [session, file] of files) {
      const recorded = lookup.get(id, session);
      if (recorded === undefined) insert.run(id, session, file);
      else if (recorded !== file)
        throw new Error(
          `Conflicting session paths for research ${id}, session ${session}`,
        );
    }
  db.exec("UPDATE session_files SET file_path=compact_session(file_path)");
}
