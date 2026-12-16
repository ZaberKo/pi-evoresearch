import type Database from "better-sqlite3";
import { getTableName } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import * as tables from "./schema.js";
import {
  databaseFormat,
  DATA_FORMAT_VERSION,
  requireCurrentDatabaseFormat,
} from "./format.js";
import { fail } from "../util.js";

export const initialSchema = `
PRAGMA user_version=${DATA_FORMAT_VERSION};
CREATE TABLE researches(id TEXT PRIMARY KEY NOT NULL,data TEXT NOT NULL,parent_research_id TEXT REFERENCES researches(id));
CREATE TABLE workers(id TEXT PRIMARY KEY NOT NULL,research_id TEXT NOT NULL REFERENCES researches(id),parent_worker_id TEXT,status TEXT NOT NULL,created_at REAL NOT NULL,data TEXT NOT NULL);
CREATE INDEX workers_research_status ON workers(research_id,status,created_at);
CREATE TABLE events(research_id TEXT NOT NULL REFERENCES researches(id),seq INTEGER NOT NULL,type TEXT NOT NULL,created_at REAL NOT NULL,effects TEXT NOT NULL,PRIMARY KEY(research_id,seq));
CREATE TABLE reviews(id TEXT PRIMARY KEY NOT NULL,research_id TEXT NOT NULL,worker_id TEXT NOT NULL,data TEXT NOT NULL);
CREATE INDEX reviews_worker ON reviews(research_id,worker_id);
CREATE TABLE evaluations(id TEXT PRIMARY KEY NOT NULL,research_id TEXT NOT NULL,worker_id TEXT NOT NULL,data TEXT NOT NULL);
CREATE INDEX evaluations_worker ON evaluations(research_id,worker_id);
CREATE INDEX evaluations_status ON evaluations(research_id,json_extract(data, '$.status'));
CREATE TABLE inbox(id TEXT PRIMARY KEY NOT NULL,research_id TEXT NOT NULL,acknowledged_at REAL,data TEXT NOT NULL);
CREATE INDEX inbox_pending ON inbox(research_id,acknowledged_at);
CREATE TABLE receipts(research_id TEXT NOT NULL,request_id TEXT NOT NULL,kind TEXT NOT NULL,response TEXT NOT NULL,request_hash TEXT,PRIMARY KEY(research_id,request_id));
CREATE TABLE supervisor_runtimes(research_id TEXT NOT NULL REFERENCES researches(id),instance_id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(research_id,instance_id));
CREATE TABLE agent_runtimes(research_id TEXT NOT NULL REFERENCES researches(id),role TEXT NOT NULL,agent_id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(research_id,role,agent_id));
CREATE INDEX agent_runtimes_cleanup ON agent_runtimes(research_id,json_extract(data, '$.guard.cleanup.status'));
CREATE TABLE metadata(key TEXT PRIMARY KEY NOT NULL,value TEXT NOT NULL);
CREATE TABLE capabilities(token_hash TEXT PRIMARY KEY NOT NULL,research_id TEXT NOT NULL,role TEXT NOT NULL,worker_id TEXT);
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

export function hasBusinessTables(db: Database.Database): boolean {
  return Boolean(
    db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' LIMIT 1",
      )
      .get(),
  );
}

/** Only an empty database is initialized; existing schemas are never repaired. */
export function initializeDatabase(db: Database.Database, path: string): void {
  db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON");
  const validate = () => {
    requireCurrentDatabaseFormat(db, path);
    validateSchema(db, path);
  };
  const empty = () => !hasBusinessTables(db) && databaseFormat(db) === 0;
  const needsInitialization = db
    .transaction(() => {
      if (empty()) return true;
      validate();
      return false;
    })
    .deferred();
  enableWal(db);
  db.exec("PRAGMA synchronous=FULL");
  if (!needsInitialization) return;
  // Recheck under the write lock: another process may have initialized the
  // empty database after our first observation.
  db.transaction(() => {
    if (empty()) db.exec(initialSchema);
    validate();
  }).immediate();
}

function foreignKeysMatch(
  db: Database.Database,
  config: ReturnType<typeof getTableConfig>,
): boolean {
  const rows = db
    .prepare(
      `SELECT id, "table", "from", "to", on_update, on_delete
       FROM pragma_foreign_key_list(?) ORDER BY id, seq`,
    )
    .all(config.name) as {
    id: number;
    table: string;
    from: string;
    to: string;
    on_update: string;
    on_delete: string;
  }[];
  const groups = new Map<number, string[][]>();
  for (const row of rows) {
    const columns = groups.get(row.id) ?? [];
    columns.push([row.table, row.from, row.to, row.on_update, row.on_delete]);
    groups.set(row.id, columns);
  }
  const actual = Array.from(groups.values(), (columns) =>
    JSON.stringify(columns),
  ).sort();
  const expected = config.foreignKeys
    .map((key) => {
      const { columns, foreignColumns, foreignTable } = key.reference();
      return JSON.stringify(
        columns.map((column, index) => [
          getTableName(foreignTable),
          column.name,
          foreignColumns[index]!.name,
          (key.onUpdate ?? "no action").toUpperCase(),
          (key.onDelete ?? "no action").toUpperCase(),
        ]),
      );
    })
    .sort();
  return (
    actual.length === expected.length &&
    actual.every((key, index) => key === expected[index])
  );
}

export function validateSchema(db: Database.Database, path: string): void {
  for (const table of Object.values(tables)) {
    const config = getTableConfig(table);
    const reject = (detail = "") =>
      fail(
        `Unsupported SQLite schema for table ${config.name} at ${path}.${detail} Check the database or restore a backup with the expected schema.`,
        "unsupported_schema",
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
        .prepare("SELECT name,cid FROM pragma_index_info(?) ORDER BY seqno")
        .all(expected.config.name) as { name: string | null; cid: number }[];
      if (
        indexed.length !== expected.config.columns.length ||
        indexed.some((column, index) => {
          const field = expected.config.columns[index]!;
          // SQLite reports expression keys with cid = -2 and no column name.
          return "name" in field
            ? column.name !== field.name
            : column.cid !== -2;
        })
      )
        reject();
    }
    if (!foreignKeysMatch(db, config))
      reject(" Foreign key definitions do not match the expected schema.");
  }
}
