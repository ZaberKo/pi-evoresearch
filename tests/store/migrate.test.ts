import Database from "better-sqlite3";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as processState from "../../src/process/state.js";
import type { Evaluation } from "../../src/protocol/index.js";
import { Store } from "../../src/store/index.js";
import {
  databaseFormat,
  databaseMigrationPath,
} from "../../src/store/format.js";
import { migrateDatabase } from "../../src/store/migrate.js";
import { Queries } from "../../src/store/queries.js";
import { researchFixture, workerFixture } from "../support/research.js";

const failures = vi.hoisted(() => ({
  backup: null as Error | null,
  rollback: null as Error | null,
}));
vi.mock("better-sqlite3", async (importOriginal) => {
  const { default: RealDatabase } = await importOriginal<{
    default: typeof Database;
  }>();
  class TestDatabase extends RealDatabase {
    override backup(path: string) {
      if (failures.backup) return Promise.reject(failures.backup);
      return super.backup(path);
    }

    override exec(sql: string) {
      if (sql === "ROLLBACK" && failures.rollback) throw failures.rollback;
      return super.exec(sql);
    }
  }
  return { default: TestDatabase };
});

const directories: string[] = [];
function tempDatabasePath() {
  const root = mkdtempSync(join(tmpdir(), "evo-migration-"));
  directories.push(root);
  return join(root, "state.sqlite");
}
function legacyDatabase(path: string, foreignKeys = true) {
  const db = new Database(path);
  const sql = readFileSync(
    new URL("../../drizzle/0000_baseline_v11.sql", import.meta.url),
    "utf8",
  );
  db.exec(
    foreignKeys
      ? sql
      : sql.replaceAll(
          /,\n\s+FOREIGN KEY \(`research_id`\) REFERENCES `researches`\(`id`\) ON UPDATE no action ON DELETE no action/g,
          "",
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
  failures.backup = failures.rollback = null;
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
  expect(() => new Store(path)).toThrow("/evoresearch migrate-db");

  const result = await migrateDatabase(path);
  expect(result.status).toBe("migrated");
  if (result.status !== "migrated")
    throw new Error("Expected a migrated database");
  expect(result).toMatchObject({ from: 11, to: 12 });
  expect(basename(dirname(result.backupPath))).toMatch(
    /^state-backup-\d{8}-\d{6}-[a-z\d]{6}$/i,
  );
  expect(basename(result.backupPath)).toBe("state.sqlite");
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
      readdirSync(dirname(path)).filter((name) =>
        name.startsWith("state-backup-"),
      ),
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

it.each([false, true])(
  "allows another writer during confirmation and rechecks before migrating (confirmed=%s)",
  async (confirmed) => {
    const path = tempDatabasePath();
    const db = legacyDatabase(path);
    try {
      const confirm = vi.fn(async () => {
        db.transaction(() => {
          db.prepare("INSERT INTO researches (id, data) VALUES (?, ?)").run(
            "abcdefghijkl",
            JSON.stringify({ status: "running", supervisor_pid: null }),
          );
        }).immediate();
        return confirmed;
      });
      const result = migrateDatabase(path, confirm);
      if (confirmed)
        await expect(result).rejects.toThrow("still needs shutdown recovery");
      else await expect(result).resolves.toEqual({ status: "cancelled" });
      expect(confirm).toHaveBeenCalledExactlyOnceWith(11, 12);
      expect(databaseFormat(db)).toBe(11);
      expect(parentColumn(db)).toBeUndefined();
      expect(readdirSync(dirname(path))).toEqual(["state.sqlite"]);
    } finally {
      db.close();
    }
  },
);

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

it("includes committed WAL data in a standalone database backup", async () => {
  const path = tempDatabasePath();
  const source = legacyDatabase(path);
  try {
    source.pragma("journal_mode=WAL");
    source.pragma("wal_autocheckpoint=0");
    source.pragma("wal_checkpoint(TRUNCATE)");
    source
      .prepare("INSERT INTO metadata (key, value) VALUES (?, ?)")
      .run("backup-test", JSON.stringify("committed in WAL"));
    expect(existsSync(path + "-wal")).toBe(true);
    expect(existsSync(path + "-shm")).toBe(true);

    const result = await migrateDatabase(path);
    if (result.status !== "migrated") throw new Error("Expected a migration");
    expect(readdirSync(dirname(result.backupPath))).toEqual(["state.sqlite"]);
    expect(existsSync(path + "-wal")).toBe(true);
    expect(existsSync(path + "-shm")).toBe(true);

    const backup = new Database(result.backupPath, { readonly: true });
    try {
      expect(databaseFormat(backup)).toBe(11);
      expect(
        backup
          .prepare("SELECT value FROM metadata WHERE key=?")
          .pluck()
          .get("backup-test"),
      ).toBe(JSON.stringify("committed in WAL"));
    } finally {
      backup.close();
    }
  } finally {
    source.close();
  }
});

it("rolls back failed migrations and saves separate backups within one second", async () => {
  const path = tempDatabasePath();
  const db = legacyDatabase(path);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-20T14:30:52Z"));
  try {
    db.exec("DROP INDEX workers_research_status");
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(migrateDatabase(path)).rejects.toThrow(
        /validate the migrated database[\s\S]*Unsupported SQLite schema for table workers[\s\S]*rolled back[\s\S]*Backup:/,
      );
    }
    const backups = readdirSync(dirname(path)).filter((name) =>
      name.startsWith("state-backup-20261120-143052-"),
    );
    expect(backups).toHaveLength(2);
    for (const backup of backups)
      expect(readdirSync(join(dirname(path), backup))).toEqual([
        "state.sqlite",
      ]);
    expect(databaseFormat(db)).toBe(11);
    expect(parentColumn(db)).toBeUndefined();
  } finally {
    vi.useRealTimers();
    db.close();
  }
});

it("rolls back when a required foreign key is missing even without orphaned rows", async () => {
  const path = tempDatabasePath();
  const db = legacyDatabase(path, false);
  try {
    await expect(migrateDatabase(path)).rejects.toThrow(
      /Foreign key definitions do not match[\s\S]*rolled back[\s\S]*Backup:/,
    );
    expect(databaseFormat(db)).toBe(11);
    expect(parentColumn(db)).toBeUndefined();
  } finally {
    db.close();
  }
});

it("preserves the failed migration step and backup path when rollback also fails", async () => {
  const path = tempDatabasePath();
  const db = legacyDatabase(path);
  try {
    db.exec("ALTER TABLE researches ADD COLUMN parent_research_id TEXT");
    failures.rollback = new Database.SqliteError(
      "simulated rollback I/O error",
      "SQLITE_IOERR",
    );
    await expect(migrateDatabase(path)).rejects.toThrow(
      /apply migration 11 → 12[\s\S]*duplicate column name[\s\S]*Rollback failed[\s\S]*simulated rollback I\/O error[\s\S]*Backup:/,
    );
    const directory = readdirSync(dirname(path)).find((entry) =>
      entry.startsWith("state-backup-"),
    );
    expect(readdirSync(join(dirname(path), directory!))).toEqual([
      "state.sqlite",
    ]);
    expect(databaseFormat(db)).toBe(11);
  } finally {
    db.close();
  }
});

it("preserves the database when the backup runs out of disk space", async () => {
  const path = tempDatabasePath();
  const db = legacyDatabase(path);
  try {
    failures.backup = new Database.SqliteError(
      "database or disk is full",
      "SQLITE_FULL",
    );
    await expect(migrateDatabase(path)).rejects.toThrow(
      /create the pre-migration backup[\s\S]*Backup location:[\s\S]*disk is full[\s\S]*Free space/,
    );
    expect(databaseFormat(db)).toBe(11);
    expect(parentColumn(db)).toBeUndefined();
    expect(readdirSync(dirname(path))).toEqual(["state.sqlite"]);
  } finally {
    db.close();
  }
});

it.each([
  { status: "running", owner: "alive", hint: "/evoresearch stop" },
  { status: "paused", owner: "alive", hint: "/evoresearch stop" },
  { status: "stopped", owner: "unknown", hint: "Check the process" },
  { status: "running", owner: "exited", hint: "still needs shutdown recovery" },
] as const)(
  "rejects migration for $status research when its Supervisor is $owner",
  async ({ status, owner, hint }) => {
    const path = tempDatabasePath();
    const db = legacyDatabase(path);
    const id = "abcdefghijkl";
    const pid = 1234;
    const identity = "supervisor-identity";
    const inspect = vi
      .spyOn(processState, "inspectProcess")
      .mockResolvedValue(owner);
    try {
      db.prepare("INSERT INTO researches (id, data) VALUES (?, ?)").run(
        id,
        JSON.stringify({
          status,
          supervisor_pid: pid,
          supervisor_start_identity: identity,
        }),
      );
      await expect(migrateDatabase(path)).rejects.toMatchObject({
        message: expect.stringContaining(hint),
      });
      expect(inspect).toHaveBeenCalledWith(pid, identity);
      expect(databaseFormat(db)).toBe(11);
      expect(parentColumn(db)).toBeUndefined();
      expect(readdirSync(dirname(path))).toEqual(["state.sqlite"]);
    } finally {
      inspect.mockRestore();
      db.close();
    }
  },
);

it("requires a released Pi attachment even after research is stopped", async () => {
  const path = tempDatabasePath();
  const db = legacyDatabase(path);
  const id = "abcdefghijkl";
  try {
    db.prepare("INSERT INTO researches (id, data) VALUES (?, ?)").run(
      id,
      JSON.stringify({ status: "stopped", supervisor_pid: null }),
    );
    db.prepare("INSERT INTO metadata (key, value) VALUES (?, ?)").run(
      "attachment_owner:" + id,
      JSON.stringify({ pid: process.pid, start_identity: null }),
    );
    await expect(migrateDatabase(path)).rejects.toThrow(
      `A Pi attachment for research ${id} (PID ${process.pid})`,
    );
    expect(databaseFormat(db)).toBe(11);
    expect(parentColumn(db)).toBeUndefined();
    expect(readdirSync(dirname(path))).toEqual(["state.sqlite"]);
  } finally {
    db.close();
  }
});

it("reports a busy database and migrates once the write lock is released", async () => {
  const path = tempDatabasePath();
  const db = legacyDatabase(path);
  try {
    db.exec("BEGIN IMMEDIATE");
    await expect(migrateDatabase(path)).rejects.toThrow(
      /acquire the SQLite write lock[\s\S]*SQLite database is busy/,
    );
    expect(databaseFormat(db)).toBe(11);
    expect(parentColumn(db)).toBeUndefined();
    expect(readdirSync(dirname(path))).toEqual(["state.sqlite"]);
    db.exec("ROLLBACK");
    await expect(migrateDatabase(path)).resolves.toMatchObject({
      status: "migrated",
      from: 11,
      to: 12,
    });
  } finally {
    db.close();
  }
});

it("rolls back the schema and version if SQLite cannot commit past a reader", async () => {
  const path = tempDatabasePath();
  const reader = legacyDatabase(path);
  try {
    reader.exec("BEGIN");
    reader.prepare("SELECT id FROM researches").all();
    await expect(migrateDatabase(path)).rejects.toThrow(
      /commit database format 12[\s\S]*SQLite database is busy[\s\S]*rolled back[\s\S]*Backup:/,
    );
    reader.exec("ROLLBACK");
    expect(databaseFormat(reader)).toBe(11);
    expect(parentColumn(reader)).toBeUndefined();
  } finally {
    reader.close();
  }
});

it("reports a missing database without creating it", async () => {
  const path = tempDatabasePath();
  expect(await migrateDatabase(path)).toEqual({ status: "missing" });
  expect(existsSync(path)).toBe(false);
});

it("reports an empty database without forcing users to delete it", async () => {
  const path = tempDatabasePath();
  writeFileSync(path, "");
  await expect(migrateDatabase(path)).resolves.toEqual({ status: "empty" });
  expect(readFileSync(path)).toHaveLength(0);
  expect(readdirSync(dirname(path))).toEqual(["state.sqlite"]);
});

it("reports the path when it points to a directory or an invalid SQLite file", async () => {
  const path = tempDatabasePath();
  mkdirSync(path);
  await expect(migrateDatabase(path)).rejects.toThrow(
    /open the database at .*state\.sqlite[\s\S]*regular SQLite database file/,
  );
  rmSync(path, { recursive: true });
  writeFileSync(path, "not a SQLite database");
  await expect(migrateDatabase(path)).rejects.toThrow(
    /read the database format at .*state\.sqlite[\s\S]*file is not a database[\s\S]*known-good backup/,
  );
});

it("reports a missing old table before creating a backup", async () => {
  const path = tempDatabasePath();
  const db = legacyDatabase(path);
  try {
    db.exec("DROP TABLE researches");
    await expect(migrateDatabase(path)).rejects.toThrow(
      /check the old database[\s\S]*no such table: researches/,
    );
    expect(databaseFormat(db)).toBe(11);
    expect(readdirSync(dirname(path))).toEqual(["state.sqlite"]);
  } finally {
    db.close();
  }
});
