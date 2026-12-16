import type Database from "better-sqlite3";
import { migrateRuntimes } from "./migrations/v14.js";
import { migratePaths } from "./migrations/v13.js";
import { fail } from "../util.js";

// Covers SQL structure and the serialized data and events.
export const DATA_FORMAT_VERSION = 16;
const FIRST_MIGRATABLE_VERSION = 11;

// Each entry upgrades the database by one format. A missing entry ends the path.
type Upgrade = {
  sql: URL;
  migrateData?: (db: Database.Database, path: string) => void;
};
const upgrades = new Map<number, Upgrade>([
  [11, { sql: new URL("../../drizzle/0001_v11_to_v12.sql", import.meta.url) }],
  [
    12,
    {
      sql: new URL("../../drizzle/0002_v12_to_v13.sql", import.meta.url),
      migrateData: migratePaths,
    },
  ],
  [
    13,
    {
      sql: new URL("../../drizzle/0003_v13_to_v14.sql", import.meta.url),
      migrateData: migrateRuntimes,
    },
  ],
  [14, { sql: new URL("../../drizzle/0004_v14_to_v15.sql", import.meta.url) }],
  [15, { sql: new URL("../../drizzle/0005_v15_to_v16.sql", import.meta.url) }],
]);

export function databaseFormat(db: Database.Database): number {
  return db.pragma("user_version", { simple: true }) as number;
}

function unsupportedUpgrade(reason: string, path: string): never {
  fail(
    `${reason}. To create a fresh database, stop all research using the database at ${path}, close the Pi instances using it, and back it up. Then delete these files if present:\n` +
      [path, path + "-wal", path + "-shm"]
        .map((file) => "- " + file)
        .join("\n") +
      "\nThis clears saved research records for all projects using this database. Project files, Git branches and native Pi sessions remain.",
    "unsupported_schema",
  );
}

export function databaseMigrationPath(
  from: number,
  to: number,
  path: string,
): Upgrade[] {
  if (from > to)
    fail(
      `SQLite data format ${from} at ${path} is newer than the supported format ${to}. Open it with an EvoResearch version that supports this database.`,
      "unsupported_schema",
    );
  if (from < FIRST_MIGRATABLE_VERSION)
    unsupportedUpgrade(
      `Unsupported SQLite data format ${from}. Migration support starts at format ${FIRST_MIGRATABLE_VERSION}`,
      path,
    );
  const steps: Upgrade[] = [];
  for (let version = from; version < to; version++) {
    const step = upgrades.get(version);
    if (!step)
      unsupportedUpgrade(
        `Cannot migrate SQLite data format ${from} to ${to}. No migration from format ${version} to ${version + 1} is available`,
        path,
      );
    steps.push(step);
  }
  return steps;
}

export function requireCurrentDatabaseFormat(
  db: Database.Database,
  path: string,
): void {
  const version = databaseFormat(db);
  if (version === DATA_FORMAT_VERSION) return;
  databaseMigrationPath(version, DATA_FORMAT_VERSION, path);
  fail(
    `SQLite data format ${version} at ${path} requires an upgrade to format ${DATA_FORMAT_VERSION}. Stop all research using this database, close other Pi instances using it, then run /evoresearch migrate-db in the updated Pi.`,
    "migration_required",
  );
}
