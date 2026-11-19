import Database from "better-sqlite3";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { Evaluation } from "../../src/protocol/index.js";
import { Store } from "../../src/store/index.js";
import {
  databaseFormat,
  databaseMigrationPath,
} from "../../src/store/format.js";
import { migrateDatabase } from "../../src/store/migrate.js";
import { Queries } from "../../src/store/queries.js";
import { researchFixture, workerFixture } from "../support/research.js";

const directories: string[] = [];
function tempDatabasePath() {
  const root = mkdtempSync(join(tmpdir(), "evo-migration-"));
  directories.push(root);
  return join(root, "state.sqlite");
}
function legacyDatabase(path: string) {
  const db = new Database(path);
  db.exec(
    readFileSync(
      new URL("../../drizzle/0000_baseline_v11.sql", import.meta.url),
      "utf8",
    ),
  );
  db.pragma("user_version=11");
  return db;
}
const parentColumn = (db: Database.Database) =>
  db
    .prepare(
      "SELECT name FROM pragma_table_info('researches') WHERE name='parent_research_id'",
    )
    .get();

afterEach(() => {
  for (const root of directories.splice(0))
    rmSync(root, { recursive: true, force: true });
});

it("migrates format 11 and lets a fork read source results without changing source replay", async () => {
  const path = tempDatabasePath();
  const store = new Store(path);
  const research = researchFixture(dirname(path));
  research.status = "stopped";
  research.researcher_status = "stopped";
  const worker = workerFixture(research);
  const metrics = { primary: { loss: 0.8 }, auxiliary: {} };
  const evaluation: Evaluation = {
    evaluation_id: "run",
    research_id: research.research_id,
    worker_id: worker.worker_id,
    run_number: 1,
    output_directory: join(worker.experiment_path, "run-1"),
    code_commit: "b".repeat(40),
    output_commit: "c".repeat(40),
    archive_error: null,
    command: "evaluate",
    status: "succeeded",
    created_at: worker.created_at,
    finished_at: worker.created_at + 1000,
    pid: null,
    process_start_identity: null,
    exit_code: 0,
    metrics,
    log_path: join(worker.experiment_path, "run-1", "execution.log"),
    error: null,
  };
  const id = research.research_id;
  let events;
  let snapshots;
  try {
    store.createResearch(research);
    store.mutate(id, "worker_queued", (m) => store.saveWorker(m, worker));
    store.mutate(id, "worker_completed", (m) => {
      store.saveWorker(m, {
        ...worker,
        status: "completed",
        result: { ...metrics, selected_runs: [1] },
        final_commit: "d".repeat(40),
        finished_at: evaluation.finished_at,
      });
      store.saveEvaluation(m, evaluation);
    });
    events = store.events(id, 0);
    snapshots = events.map(({ seq }) => store.snapshot(id, seq));
    store.db.exec(
      "ALTER TABLE researches DROP COLUMN parent_research_id; PRAGMA user_version=11",
    );
  } finally {
    store.close();
  }
  expect(() => new Store(path)).toThrow("/evoresearch migrate");

  const result = await migrateDatabase(path);
  expect(result.status).toBe("migrated");
  if (result.status !== "migrated")
    throw new Error("Expected a migrated database");
  expect(result).toMatchObject({ from: 11, to: 12 });
  const backup = new Database(result.backupPath, { readonly: true });
  const updated = new Store(path);
  try {
    expect(databaseFormat(backup)).toBe(11);
    expect(parentColumn(backup)).toBeUndefined();
    expect(backup.prepare("SELECT count(*) FROM events").pluck().get()).toBe(
      events.length,
    );
    expect(updated.events(id, 0)).toEqual(events);
    expect(events.map(({ seq }) => updated.snapshot(id, seq))).toEqual(
      snapshots,
    );
    expect(updated.db.pragma("foreign_key_list(researches)")).toMatchObject([
      { table: "researches", from: "parent_research_id", to: "id" },
    ]);
    expect(
      updated.db
        .prepare("SELECT parent_research_id FROM researches WHERE id=?")
        .pluck()
        .get(id),
    ).toBeNull();
    expect(await migrateDatabase(path)).toEqual({
      status: "current",
      version: 12,
    });
    expect(
      readdirSync(dirname(path)).filter((name) => name.includes(".backup-")),
    ).toHaveLength(1);

    const fork = researchFixture(dirname(path), "zyxwvutsrqpo");
    updated.createResearch(fork, { parentResearchId: id });
    const queries = new Queries(updated, fork.research_id);
    await expect(queries.get(worker.worker_id)).resolves.toMatchObject({
      result: { ...metrics, selected_runs: [1] },
      runs: [{ run_number: 1, output_commit: evaluation.output_commit }],
    });
    expect(updated.workers(fork.research_id)).toEqual([]);
    expect(updated.events(id, 0)).toEqual(events);
  } finally {
    backup.close();
    updated.close();
  }
});

it("finds a missing later step before returning any scripts to execute", () => {
  expect(() => databaseMigrationPath(11, 13, "state.sqlite")).toThrow(
    "No migration from format 12 to 13 is available",
  );
});

it.each([10, 13])(
  "rejects format %i without creating a backup or changing the database",
  async (version) => {
    const path = tempDatabasePath();
    const db = legacyDatabase(path);
    try {
      db.pragma(`user_version=${version}`);
      await expect(migrateDatabase(path)).rejects.toThrow(
        version < 11
          ? "Then delete these files"
          : "newer than the supported format",
      );
      expect(databaseFormat(db)).toBe(version);
      expect(parentColumn(db)).toBeUndefined();
      expect(readdirSync(dirname(path))).toEqual(["state.sqlite"]);
    } finally {
      db.close();
    }
  },
);

it("leaves the old schema and format intact if final validation fails", async () => {
  const path = tempDatabasePath();
  const db = legacyDatabase(path);
  try {
    db.exec("DROP INDEX workers_research_status");
    await expect(migrateDatabase(path)).rejects.toThrow(
      /Unsupported SQLite schema for table workers[\s\S]*Backup:/,
    );
    expect(databaseFormat(db)).toBe(11);
    expect(parentColumn(db)).toBeUndefined();
  } finally {
    db.close();
  }
});

it("requires stopped research and a released Pi attachment before migration", async () => {
  const path = tempDatabasePath();
  const db = legacyDatabase(path);
  const id = "abcdefghijkl";
  try {
    db.prepare("INSERT INTO researches (id, data) VALUES (?, ?)").run(
      id,
      JSON.stringify({ status: "paused", supervisor_pid: process.pid }),
    );
    await expect(migrateDatabase(path)).rejects.toThrow(
      `Research ${id} has not been stopped`,
    );
    db.prepare("UPDATE researches SET data=? WHERE id=?").run(
      JSON.stringify({ status: "stopped", supervisor_pid: null }),
      id,
    );
    db.prepare("INSERT INTO metadata (key, value) VALUES (?, ?)").run(
      "attachment_owner:" + id,
      JSON.stringify({ pid: process.pid, start_identity: null }),
    );
    await expect(migrateDatabase(path)).rejects.toThrow("A Pi attachment");
    expect(databaseFormat(db)).toBe(11);
    expect(parentColumn(db)).toBeUndefined();
    expect(readdirSync(dirname(path))).toEqual(["state.sqlite"]);
  } finally {
    db.close();
  }
});

it("reports a missing database without creating it", async () => {
  const path = tempDatabasePath();
  expect(await migrateDatabase(path)).toEqual({ status: "missing" });
  expect(existsSync(path)).toBe(false);
});
