import { readRoleRuntime } from "../../src/supervisor/role-runtime.js";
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
import { changesBetween } from "../../src/store/changes.js";
import { Store } from "../../src/store/index.js";
import {
  DATA_FORMAT_VERSION,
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
function format12Database(path: string) {
  mkdirSync(dirname(path), { recursive: true });
  const db = legacyDatabase(path);
  db.exec(
    readFileSync(
      new URL("../../drizzle/0001_v11_to_v12.sql", import.meta.url),
      "utf8",
    ),
  );
  db.pragma("user_version=12");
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
    // Recreate the expanded JSON persisted by format 11, including historical changes.
    store.db
      .prepare("UPDATE researches SET data=?")
      .run(JSON.stringify(store.getResearch(id)));
    store.db
      .prepare("UPDATE workers SET data=?")
      .run(JSON.stringify(store.worker(id, worker.worker_id)));
    store.db
      .prepare("UPDATE evaluations SET data=?")
      .run(JSON.stringify(evaluation));
    for (const event of events)
      store.db
        .prepare("UPDATE events SET effects=? WHERE seq=?")
        .run(JSON.stringify(event.effects), event.seq);
    const legacy = legacyDatabase(":memory:");
    for (const { sql } of legacy
      .prepare(
        "SELECT sql FROM sqlite_master WHERE tbl_name IN ('rpc_calls','llm_requests') AND sql IS NOT NULL",
      )
      .all() as { sql: string }[])
      store.db.exec(sql);
    legacy.close();
    store.db.exec(
      "DROP INDEX evaluations_status; DROP TABLE supervisor_runtimes; DROP TABLE agent_runtimes; ALTER TABLE researches DROP COLUMN parent_research_id; PRAGMA user_version=11",
    );
  } finally {
    store.close();
  }
  expect(() => new Store(path)).toThrow("/evoresearch migrate-db");

  const result = await migrateDatabase(path);
  expect(result.status).toBe("migrated");
  if (result.status !== "migrated")
    throw new Error("Expected a migrated database");
  expect(result).toMatchObject({ from: 11, to: DATA_FORMAT_VERSION });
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
      version: DATA_FORMAT_VERSION,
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
  expect(() =>
    databaseMigrationPath(11, DATA_FORMAT_VERSION + 1, "state.sqlite"),
  ).toThrow(
    `No migration from format ${DATA_FORMAT_VERSION} to ${DATA_FORMAT_VERSION + 1} is available`,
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
      expect(confirm).toHaveBeenCalledExactlyOnceWith(11, DATA_FORMAT_VERSION);
      expect(databaseFormat(db)).toBe(11);
      expect(parentColumn(db)).toBeUndefined();
      expect(readdirSync(dirname(path))).toEqual(["state.sqlite"]);
    } finally {
      db.close();
    }
  },
);

it.each([10, DATA_FORMAT_VERSION + 1])(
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
      to: DATA_FORMAT_VERSION,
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
      new RegExp(
        `commit database format ${DATA_FORMAT_VERSION}.*SQLite database is busy.*rolled back.*Backup:`,
        "s",
      ),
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

it("removes the format 12 RPC mailbox and keeps the old messages only in the backup", async () => {
  const path = tempDatabasePath();
  const db = format12Database(path);
  db.exec(
    "INSERT INTO rpc_calls (id,research_id,target,method,args,created_at) VALUES ('old','r','supervisor','session','{}',1)",
  );
  db.close();
  const result = await migrateDatabase(path);
  if (result.status !== "migrated") throw new Error("Expected migration");
  const updated = new Store(path);
  const backup = new Database(result.backupPath, { readonly: true });
  try {
    expect(databaseFormat(updated.db)).toBe(DATA_FORMAT_VERSION);
    expect(
      updated.db
        .prepare("SELECT name FROM sqlite_master WHERE tbl_name='rpc_calls'")
        .all(),
    ).toEqual([]);
    expect(backup.prepare("SELECT id FROM rpc_calls").get()).toEqual({
      id: "old",
    });
  } finally {
    updated.close();
    backup.close();
  }
});

it("compacts format 12 paths without rewriting user data, inbox or replayed tool results", async () => {
  const root = dirname(tempDatabasePath());
  const path = join(root, "evoresearch", "state.sqlite");
  const r = researchFixture(join(root, "repo"));
  const id = r.research_id;
  r.status = "stopped";
  r.researcher_status = "stopped";
  const ref = legacySession(root, "first");
  r.researcher_session = ref;
  const w = workerFixture(r);
  w.researcher_session_snapshot = ref;
  w.report = {
    file_path: join(w.experiment_path, "report.md"),
    content: "See " + w.worktree_path,
  };
  const result = {
    primary: { loss: 1 },
    auxiliary: { trace: { file_path: w.worktree_path } },
    selected_runs: [1],
  };
  const completion = {
    worker_id: w.worker_id,
    branch: w.branch,
    worktree_path: w.worktree_path,
    experiment_path: w.experiment_path,
    report_path: w.branch + "/report.md",
    result_path: w.branch + "/result.json",
    status: "completed",
    final_commit: "b".repeat(40),
    result,
  };
  const message = {
    message_id: "message",
    research_id: id,
    role: "researcher",
    worker_id: w.worker_id,
    kind: "worker_update",
    text: w.worktree_path,
    mode: "queue",
    created_at: 0,
    acknowledged_at: null,
  };
  const db = format12Database(path);
  try {
    db.prepare("INSERT INTO researches(id,data) VALUES (?,?)").run(
      id,
      JSON.stringify(r),
    );
    db.prepare(
      "INSERT INTO workers(id,research_id,status,created_at,data) VALUES (?,?,?,?,?)",
    ).run(w.worker_id, id, w.status, w.created_at, JSON.stringify(w));
    db.prepare("INSERT INTO session_files VALUES (?,?,?)").run(
      id,
      ref.session_id,
      ref.file_path,
    );
    db.prepare("INSERT INTO receipts VALUES (?,?,?,?,NULL)").run(
      id,
      "done",
      "result_recorded",
      JSON.stringify({ result: completion, seq: 1 }),
    );
    db.prepare("INSERT INTO inbox VALUES (?,?,NULL,?)").run(
      message.message_id,
      id,
      JSON.stringify(message),
    );
    db.prepare("INSERT INTO metadata VALUES (?,?)").run(
      "researcher_context:" + id,
      JSON.stringify({ source: ref }),
    );
  } finally {
    db.close();
  }
  const migration = await migrateDatabase(path);
  if (migration.status !== "migrated") throw new Error("Expected migration");
  expect(migration).toMatchObject({ from: 12, to: DATA_FORMAT_VERSION });
  const updated = new Store(path);
  try {
    expect(updated.getResearch(id)).toEqual(r);
    expect(updated.worker(id, w.worker_id)).toEqual(w);
    expect(updated.replay(id, "result_recorded", "done")?.result).toEqual(
      completion,
    );
    expect(updated.messages(id)).toEqual([message]);
    expect(updated.metadata("researcher_context:" + id)).toEqual({
      source: ref,
    });
    expect(
      updated.db.prepare("SELECT file_path FROM session_files").pluck().get(),
    ).toBe("./pi/first.jsonl");
    const receipt = JSON.parse(
      updated.db
        .prepare("SELECT response FROM receipts")
        .pluck()
        .get() as string,
    );
    expect(receipt.result).toEqual({
      worker_id: w.worker_id,
      status: "completed",
      final_commit: completion.final_commit,
      result,
    });
    const row = JSON.parse(
      updated.db.prepare("SELECT data FROM workers").pluck().get() as string,
    );
    expect(row.report).toEqual({ content: w.report.content });
    expect(row.researcher_session_snapshot).not.toHaveProperty("file_path");
  } finally {
    updated.close();
  }
});

function legacySession(root: string, session_id: string) {
  return {
    session_id,
    file_path: join(root, "sessions", "pi", session_id + ".jsonl"),
    branch_hash: "hash",
    leaf_id: "leaf",
    last_entry_id: "leaf",
  };
}

it("rebuilds missing session paths from current rows, historical replacements and review receipts", async () => {
  const root = dirname(tempDatabasePath());
  const path = join(root, "evoresearch", "state.sqlite");
  const ref = (session: string) => legacySession(root, session);
  const r = researchFixture(join(root, "repo"));
  const id = r.research_id;
  r.status = "stopped";
  r.state_version = 2;
  r.researcher_session = ref("researcher");
  const w = workerFixture(r);
  w.session = ref("current");
  w.researcher_session_snapshot = ref("snapshot");
  const review = {
    review_id: "review",
    research_id: id,
    worker_id: w.worker_id,
    session: ref("reviewer"),
  };
  const receipt = { ...review, session: ref("receipt") };
  const previous = {
    ...w,
    session: ref("first"),
    researcher_session_snapshot: ref("old-snapshot"),
  };
  const next = { ...previous, session: ref("second") };
  const db = format12Database(path);
  try {
    db.prepare("INSERT INTO researches(id,data) VALUES (?,?)").run(
      id,
      JSON.stringify(r),
    );
    db.prepare(
      "INSERT INTO workers(id,research_id,status,created_at,data) VALUES (?,?,?,?,?)",
    ).run(w.worker_id, id, w.status, w.created_at, JSON.stringify(w));
    db.prepare("INSERT INTO reviews VALUES (?,?,?,?)").run(
      review.review_id,
      id,
      w.worker_id,
      JSON.stringify(review),
    );
    db.prepare("INSERT INTO receipts VALUES (?,?,?,?,NULL)").run(
      id,
      "review",
      "implementation_reviewed",
      JSON.stringify({ result: receipt, seq: 1 }),
    );
    const event = db.prepare(
      "INSERT INTO events VALUES (?,?,'session_updated',0,?)",
    );
    event.run(
      id,
      1,
      JSON.stringify({
        worker: {
          entity_id: w.worker_id,
          changes: changesBetween(undefined, previous),
        },
      }),
    );
    event.run(
      id,
      2,
      JSON.stringify({
        worker: {
          entity_id: w.worker_id,
          changes: changesBetween(previous, next),
        },
        usage_session: ref("usage"),
      }),
    );
  } finally {
    db.close();
  }
  await migrateDatabase(path);
  const updated = new Store(path);
  try {
    expect(updated.getResearch(id)).toEqual(r);
    expect(updated.worker(id, w.worker_id)).toEqual(w);
    expect(updated.reviews(id)).toEqual([review]);
    expect(
      updated.replay(id, "implementation_reviewed", "review")?.result,
    ).toEqual(receipt);
    expect(updated.events(id, 0)[0]?.effects.worker?.changes).toEqual(
      changesBetween(undefined, previous),
    );
    expect(updated.researchSessionReferences(id, 2)).toEqual([
      ref("first"),
      ref("second"),
      ref("usage"),
    ]);
  } finally {
    updated.close();
  }
});

it("keeps the original database if a legacy worktree would resolve to a different location", async () => {
  const path = tempDatabasePath();
  const r = researchFixture(dirname(path));
  r.status = "stopped";
  const worker = workerFixture(r);
  worker.worktree_path = join(r.directory, "custom");
  const raw = JSON.stringify(worker);
  const db = format12Database(path);
  try {
    db.prepare("INSERT INTO researches(id,data) VALUES (?,?)").run(
      r.research_id,
      JSON.stringify(r),
    );
    db.prepare(
      "INSERT INTO workers(id,research_id,status,created_at,data) VALUES (?,?,?,?,?)",
    ).run(
      worker.worker_id,
      r.research_id,
      worker.status,
      worker.created_at,
      raw,
    );
    await expect(migrateDatabase(path)).rejects.toThrow(
      /Cannot derive worktree_path[\s\S]*rolled back/,
    );
    expect(databaseFormat(db)).toBe(12);
    expect(db.prepare("SELECT data FROM workers").pluck().get()).toBe(raw);
  } finally {
    db.close();
  }
});

it("rolls back format 13 when the session index disagrees with a Worker", async () => {
  const path = tempDatabasePath();
  const r = researchFixture(dirname(path));
  r.status = "stopped";
  const w = workerFixture(r);
  w.session = legacySession(dirname(path), "worker-session");
  const raw = JSON.stringify(w);
  const db = format12Database(path);
  try {
    db.prepare("INSERT INTO researches(id,data) VALUES (?,?)").run(
      r.research_id,
      JSON.stringify(r),
    );
    db.prepare(
      "INSERT INTO workers(id,research_id,status,created_at,data) VALUES (?,?,?,?,?)",
    ).run(w.worker_id, r.research_id, w.status, w.created_at, raw);
    db.prepare("INSERT INTO session_files VALUES (?,?,?)").run(
      r.research_id,
      w.session.session_id,
      "different.jsonl",
    );
  } finally {
    db.close();
  }
  await expect(migrateDatabase(path)).rejects.toThrow(
    /Conflicting session paths.*worker-session[\s\S]*rolled back/,
  );
  const original = new Database(path, { readonly: true });
  try {
    expect(databaseFormat(original)).toBe(12);
    expect(original.prepare("SELECT data FROM workers").pluck().get()).toBe(
      raw,
    );
    expect(
      original.prepare("SELECT file_path FROM session_files").pluck().get(),
    ).toBe("different.jsonl");
    expect(
      original.prepare("SELECT COUNT(*) FROM rpc_calls").pluck().get(),
    ).toBe(0);
  } finally {
    original.close();
  }
});

it("rolls back both the RPC table removal and path changes when a research has no usable project root", async () => {
  const path = tempDatabasePath();
  const before = format12Database(path);
  const r = researchFixture(dirname(path));
  r.status = "stopped";
  const raw = JSON.stringify(r);
  before.exec(
    "INSERT INTO rpc_calls (id,research_id,target,method,args,created_at) VALUES ('pending','r','supervisor','session','{}',1)",
  );
  const add = before.prepare("INSERT INTO researches(id,data) VALUES (?,?)");
  add.run(r.research_id, raw);
  add.run(
    "invalid",
    JSON.stringify({ ...r, research_id: "invalid", baseline: null }),
  );
  before.close();
  await expect(migrateDatabase(path)).rejects.toThrow(
    /12 → 13[\s\S]*rolled back/,
  );
  const db = new Database(path, { readonly: true });
  try {
    expect(databaseFormat(db)).toBe(12);
    expect(db.prepare("SELECT id FROM rpc_calls").pluck().get()).toBe(
      "pending",
    );
    expect(
      db
        .prepare("SELECT data FROM researches WHERE id=?")
        .pluck()
        .get(r.research_id),
    ).toBe(raw);
  } finally {
    db.close();
  }
});

function format13WithResearch(path: string) {
  const db = format12Database(path);
  db.exec(
    readFileSync(
      new URL("../../drizzle/0002_v12_to_v13.sql", import.meta.url),
      "utf8",
    ),
  );
  db.pragma("user_version=13");
  db.prepare("INSERT INTO researches(id,data) VALUES (?,?)").run(
    "r",
    JSON.stringify({ status: "stopped", supervisor_pid: null }),
  );
  return db;
}

it("rolls back the migration if a reused Reviewer would lose unconfirmed cleanup evidence", async () => {
  const path = tempDatabasePath();
  const db = format13WithResearch(path);
  try {
    for (const id of ["first", "second"]) {
      db.prepare("INSERT INTO reviews VALUES (?,?,?,?)").run(
        id,
        "r",
        "w",
        JSON.stringify({ reviewer_id: "same" }),
      );
      db.prepare("INSERT INTO metadata VALUES (?,?)").run(
        "runtime:r:review:" + id,
        JSON.stringify({
          role: "reviewer",
          worker_id: "w",
          request_id: id,
          cleanup: { status: id === "first" ? "unconfirmed" : "confirmed" },
        }),
      );
    }
  } finally {
    db.close();
  }
  await expect(migrateDatabase(path)).rejects.toThrow(
    /unresolved cleanup[\s\S]*rolled back/,
  );
  const original = new Database(path, { readonly: true });
  try {
    expect(databaseFormat(original)).toBe(13);
    expect(
      original.prepare("SELECT COUNT(*) FROM metadata").pluck().get(),
    ).toBe(2);
    expect(
      original
        .prepare("SELECT name FROM sqlite_master WHERE name='agent_runtimes'")
        .get(),
    ).toBeUndefined();
  } finally {
    original.close();
  }
});

it("moves v13 runtimes, preserving recovery evidence and only the latest launch of a reused Reviewer", async () => {
  const path = tempDatabasePath();
  const db = format13WithResearch(path);
  const insert = db.prepare("INSERT INTO metadata VALUES (?,?)");
  const stamp = "2026-05-12T00:00:00.000Z";
  const guard = {
    pid: 123,
    start_identity: null,
    cleanup: { status: "unconfirmed", error: "missing" },
  };
  insert.run(
    "supervisor_run:r:s1",
    JSON.stringify({
      started_at: stamp,
      guard,
      last_activity_at: stamp,
      manual_cleanup_confirmed_at: stamp,
      exit: { reason: "unclean_exit", recorded_at: stamp },
    }),
  );
  insert.run("supervisor_run:r:s2", JSON.stringify({ started_at: null }));
  const common = {
    pid: null,
    start_identity: null,
    launched_at: 1,
    exited_at: 2,
    done: true,
    token: "test",
    guard_pid: 111,
    guard_start_identity: "guard",
    cleanup: { status: "confirmed" },
  };
  insert.run(
    "runtime:r:researcher",
    JSON.stringify({
      ...common,
      role: "researcher",
      nonce: "a",
      session: { file_path: "./test.jsonl" },
    }),
  );
  insert.run(
    "runtime:r:w",
    JSON.stringify({ ...common, role: "worker", worker_id: "w", nonce: "b" }),
  );
  for (const review of ["older", "newer"]) {
    db.prepare("INSERT INTO reviews VALUES (?,?,?,?)").run(
      review,
      "r",
      "w",
      JSON.stringify({ reviewer_id: "reviewer-1" }),
    );
    insert.run(
      "runtime:r:review:" + review,
      JSON.stringify({
        ...common,
        role: "reviewer",
        worker_id: "w",
        request_id: review,
        nonce: review,
      }),
    );
  }
  // Exercise more than one migration batch with independent Worker identities.
  for (let i = 0; i < 260; i++) {
    const worker_id = "batch-" + i;
    insert.run(
      "runtime:r:" + worker_id,
      JSON.stringify({
        ...common,
        role: "worker",
        worker_id,
        nonce: worker_id,
      }),
    );
  }
  insert.run("cursor_key", '"secret"');
  insert.run("evaluation_cancelled:r:request", "true");
  insert.run("researcher_context:r", '{"applied_session_id":"s"}');
  insert.run("llm_schedule_sequence/r", "5");
  insert.run("project_owner:/repo", '"r"');
  db.close();
  await expect(migrateDatabase(path)).resolves.toMatchObject({
    from: 13,
    to: DATA_FORMAT_VERSION,
  });
  const store = new Store(path);
  try {
    const time = Date.parse(stamp);
    expect(
      store.supervisorRun({ research_id: "r", instance_id: "s1" }),
    ).toEqual({
      started_at: time,
      guard,
      last_activity_at: time,
      manual_cleanup_confirmed_at: time,
      exit: { recorded_at: time, reason: "unclean_exit" },
    });
    expect(
      store.supervisorRun({ research_id: "r", instance_id: "s2" }),
    ).toEqual({ started_at: null });
    expect(
      store.db
        .prepare(
          "SELECT role,agent_id FROM agent_runtimes WHERE agent_id NOT LIKE 'batch-%' ORDER BY role",
        )
        .all(),
    ).toEqual([
      { role: "researcher", agent_id: "r" },
      { role: "reviewer", agent_id: "reviewer-1" },
      { role: "worker", agent_id: "w" },
    ]);
    expect(
      store.db.prepare("SELECT count(*) FROM agent_runtimes").pluck().get(),
    ).toBe(263);
    expect(readRoleRuntime(store, "r", "review:older")).toBeUndefined();
    expect(readRoleRuntime(store, "r", "review:newer")).toMatchObject({
      ...common,
      worker_id: "w",
      request_id: "newer",
      nonce: "newer",
    });
    expect(readRoleRuntime(store, "r", "researcher")?.session?.file_path).toBe(
      join(dirname(dirname(path)), "sessions", "test.jsonl"),
    );
    expect(store.db.prepare("SELECT count(*) FROM reviews").pluck().get()).toBe(
      2,
    );
    expect(
      store.db.prepare("SELECT key FROM metadata ORDER BY key").pluck().all(),
    ).toEqual(["project_owner:/repo"]);
  } finally {
    store.close();
  }
});

it("removes only LLM scheduling records in format 15 and keeps the old rows in the backup", async () => {
  const path = tempDatabasePath();
  const db = format13WithResearch(path);
  db.exec(
    readFileSync(
      new URL("../../drizzle/0003_v13_to_v14.sql", import.meta.url),
      "utf8",
    ),
  );
  db.exec(`PRAGMA user_version=14;
    INSERT INTO llm_requests VALUES ('id','r',1,'old','worker','active',1);
    INSERT INTO metadata VALUES ('llm_schedule_sequence/r','2'),('llm_last_source/r/worker:one','1'),('project_owner:/repo','"r"');`);
  db.close();
  const result = await migrateDatabase(path);
  if (result.status !== "migrated") throw new Error("Expected migration");
  expect(result).toMatchObject({ from: 14, to: DATA_FORMAT_VERSION });
  const updated = new Store(path);
  const backup = new Database(result.backupPath, { readonly: true });
  try {
    expect(
      updated.db.prepare("SELECT key FROM metadata").pluck().all(),
    ).toEqual(["project_owner:/repo"]);
    expect(
      updated.db
        .prepare("SELECT name FROM sqlite_master WHERE tbl_name='llm_requests'")
        .all(),
    ).toEqual([]);
    expect(backup.prepare("SELECT id FROM llm_requests").pluck().get()).toBe(
      "id",
    );
    expect(backup.prepare("SELECT count(*) FROM metadata").pluck().get()).toBe(
      3,
    );
  } finally {
    updated.close();
    backup.close();
  }
});

function expectSchedulingIndexes(db: Database.Database) {
  // A wrong JSON path still lets SQLite use the research_id prefix of the index.
  for (const [index, query] of [
    [
      "evaluations_status",
      `SELECT data FROM evaluations WHERE research_id=?
       AND json_extract(data, '$.status') IN ('starting','running','unknown')
       ORDER BY rowid`,
    ],
    [
      "agent_runtimes_cleanup",
      `SELECT role, agent_id, json_extract(data, '$.worker_id')
       FROM agent_runtimes WHERE research_id=?
       AND json_extract(data, '$.guard.cleanup.status') IN ('pending','unconfirmed')`,
    ],
  ] as const) {
    const plan = db.prepare("EXPLAIN QUERY PLAN " + query).all("research");
    expect(plan).toContainEqual(
      expect.objectContaining({
        detail: expect.stringContaining(
          `${index} (research_id=? AND <expr>=?)`,
        ),
      }),
    );
  }
}

it("indexes scheduling queries by research and status on fresh databases", () => {
  const store = new Store(tempDatabasePath());
  try {
    expectSchedulingIndexes(store.db);
  } finally {
    store.close();
  }
});

it("adds both scheduling indexes to format 15 without rewriting records", async () => {
  const path = tempDatabasePath();
  const source = new Store(path);
  source.db.exec(`
    DROP INDEX evaluations_status;
    DROP INDEX agent_runtimes_cleanup;
    PRAGMA user_version=15;
    INSERT INTO evaluations VALUES ('run', 'research', 'worker', '{"status":"unknown"}');
  `);
  source.close();
  expect(await migrateDatabase(path)).toMatchObject({
    from: 15,
    to: DATA_FORMAT_VERSION,
  });
  const store = new Store(path);
  try {
    expect(store.db.prepare("SELECT data FROM evaluations").pluck().get()).toBe(
      '{"status":"unknown"}',
    );
    expectSchedulingIndexes(store.db);
  } finally {
    store.close();
  }
});
