import type Database from "better-sqlite3";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import * as tables from "./schema.js";
import { fail } from "../util.js";

// Covers both SQL structure and JSON/event semantics. No migration is performed.
const DATA_FORMAT_VERSION = 10;

export const initialSchema = `
PRAGMA user_version=${DATA_FORMAT_VERSION};
CREATE TABLE researches(id TEXT PRIMARY KEY NOT NULL,data TEXT NOT NULL);
CREATE TABLE workers(id TEXT PRIMARY KEY NOT NULL,research_id TEXT NOT NULL REFERENCES researches(id),parent_worker_id TEXT,status TEXT NOT NULL,created_at REAL NOT NULL,data TEXT NOT NULL);
CREATE INDEX workers_research_status ON workers(research_id,status,created_at);
CREATE TABLE events(research_id TEXT NOT NULL REFERENCES researches(id),seq INTEGER NOT NULL,type TEXT NOT NULL,created_at REAL NOT NULL,effects TEXT NOT NULL,PRIMARY KEY(research_id,seq));
CREATE TABLE reviews(id TEXT PRIMARY KEY NOT NULL,research_id TEXT NOT NULL,worker_id TEXT NOT NULL,data TEXT NOT NULL);
CREATE INDEX reviews_worker ON reviews(research_id,worker_id);
CREATE TABLE evaluations(id TEXT PRIMARY KEY NOT NULL,research_id TEXT NOT NULL,worker_id TEXT NOT NULL,data TEXT NOT NULL);
CREATE INDEX evaluations_worker ON evaluations(research_id,worker_id);
CREATE TABLE inbox(id TEXT PRIMARY KEY NOT NULL,research_id TEXT NOT NULL,acknowledged_at REAL,data TEXT NOT NULL);
CREATE INDEX inbox_pending ON inbox(research_id,acknowledged_at);
CREATE TABLE receipts(research_id TEXT NOT NULL,request_id TEXT NOT NULL,kind TEXT NOT NULL,response TEXT NOT NULL,request_hash TEXT,PRIMARY KEY(research_id,request_id));
CREATE TABLE metadata(key TEXT PRIMARY KEY NOT NULL,value TEXT NOT NULL);
CREATE TABLE capabilities(token_hash TEXT PRIMARY KEY NOT NULL,research_id TEXT NOT NULL,role TEXT NOT NULL,worker_id TEXT);
CREATE TABLE llm_requests(id TEXT PRIMARY KEY NOT NULL,research_id TEXT NOT NULL,owner_pid INTEGER NOT NULL,owner_start_identity TEXT NOT NULL,source TEXT NOT NULL,status TEXT NOT NULL,created_at REAL NOT NULL);
CREATE INDEX llm_requests_queue ON llm_requests(research_id,status,created_at,id);
CREATE TABLE rpc_calls(id TEXT PRIMARY KEY NOT NULL,research_id TEXT NOT NULL,target TEXT NOT NULL,method TEXT NOT NULL,args TEXT NOT NULL,result TEXT,error_message TEXT,error_code TEXT,created_at REAL NOT NULL,finished_at REAL);
CREATE INDEX rpc_calls_pending ON rpc_calls(research_id,target,finished_at);
CREATE TABLE session_files(research_id TEXT NOT NULL,session_id TEXT NOT NULL,file_path TEXT NOT NULL,PRIMARY KEY(research_id,session_id));
`;

const journalRetryDelay = new Int32Array(new SharedArrayBuffer(4));

function enableWal(db: Database.Database): void {
  const deadline = performance.now() + 5_000;
  for (;;) {
    try {
      db.exec("PRAGMA journal_mode=WAL");
      return;
    } catch (error) {
      if (
        (error as { code?: string }).code !== "SQLITE_BUSY" ||
        performance.now() >= deadline
      )
        throw error;
      // WAL mode is set before the first transaction. A simultaneous opener
      // can make SQLite return BUSY immediately, regardless of busy_timeout.
      Atomics.wait(
        journalRetryDelay,
        0,
        0,
        Math.min(20, deadline - performance.now()),
      );
    }
  }
}

function hasBusinessTables(db: Database.Database): boolean {
  return Boolean(
    db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' LIMIT 1",
      )
      .get(),
  );
}

function incompatibleDatabase(reason: string, path: string): never {
  return fail(
    reason +
      " at " +
      path +
      ". This version does not migrate older databases. " +
      "To continue, stop all running research and close Pi instances using this database, then delete the following files and retry:\n" +
      [path, path + "-wal", path + "-shm"]
        .map((file) => "- " + file)
        .join("\n") +
      "\nThis clears saved research records for all projects using this database. Project files, Git branches and native Pi sessions remain. Back up the database first if you need to keep its records.",
    "unsupported_schema",
  );
}

/** Only an empty database is initialized; existing schemas are never repaired. */
export function initializeDatabase(db: Database.Database, path: string): void {
  db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON");
  enableWal(db);
  db.exec("PRAGMA synchronous=FULL");
  const validate = () => {
    validateSchema(db, path);
    if (db.pragma("user_version", { simple: true }) !== DATA_FORMAT_VERSION)
      incompatibleDatabase("Unsupported SQLite data format", path);
  };
  if (hasBusinessTables(db)) {
    db.transaction(validate).deferred();
    return;
  }
  // Recheck under the write lock: another process may have initialized the
  // empty database after our first observation.
  db.transaction(() => {
    if (!hasBusinessTables(db)) db.exec(initialSchema);
    validate();
  }).immediate();
}

function validateSchema(db: Database.Database, path: string): void {
  for (const table of Object.values(tables)) {
    const config = getTableConfig(table);
    const reject = () =>
      incompatibleDatabase(
        "Unsupported SQLite schema for table " + config.name,
        path,
      );
    const columns = db
      .prepare(
        'SELECT name,type,"notnull",pk FROM pragma_table_info(?) ORDER BY cid',
      )
      .all(config.name) as {
      name: string;
      type: string;
      notnull: number;
      pk: number;
    }[];
    const keys = config.primaryKeys.flatMap((key) =>
      key.columns.map((column) => column.name),
    );
    if (!keys.length)
      keys.push(
        ...config.columns
          .filter((column) => column.primary)
          .map((column) => column.name),
      );
    if (
      columns.length !== config.columns.length ||
      columns.some((column, index) => {
        const expected = config.columns[index]!;
        return (
          column.name !== expected.name ||
          column.type.toLowerCase() !== expected.getSQLType() ||
          !!column.notnull !== expected.notNull ||
          column.pk !== keys.indexOf(expected.name) + 1
        );
      })
    )
      reject();
    const indexes = db
      .prepare(
        "SELECT name,\"unique\",partial FROM pragma_index_list(?) WHERE origin='c'",
      )
      .all(config.name) as { name: string; unique: number; partial: number }[];
    for (const expected of config.indexes) {
      const actual = indexes.find(
        (index) => index.name === expected.config.name,
      );
      if (
        !actual ||
        !!actual.unique !== expected.config.unique ||
        actual.partial
      )
        reject();
      const indexed = db
        .prepare("SELECT name FROM pragma_index_info(?) ORDER BY seqno")
        .all(expected.config.name) as { name: string }[];
      if (
        indexed.length !== expected.config.columns.length ||
        indexed.some((column, index) => {
          const field = expected.config.columns[index]!;
          return column.name !== ("name" in field ? field.name : undefined);
        })
      )
        reject();
    }
  }
}
