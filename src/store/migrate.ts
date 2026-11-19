import Database from "better-sqlite3";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { attachmentKey } from "../attachment.js";
import { inspectProcess } from "../process/state.js";
import { errorMessage, fail } from "../util.js";
import { validateSchema } from "./bootstrap.js";
import {
  databaseFormat,
  databaseMigrationPath,
  DATA_FORMAT_VERSION,
} from "./format.js";

type MigrationResult =
  | { status: "missing" }
  | { status: "current"; version: number }
  | { status: "migrated"; from: number; to: number; backupPath: string };

async function requireOfflineDatabase(db: Database.Database): Promise<void> {
  const research = db
    .prepare(
      `SELECT id FROM researches
       WHERE json_extract(data, '$.status') IS NOT 'stopped'
          OR json_extract(data, '$.supervisor_pid') IS NOT NULL
       LIMIT 1`,
    )
    .pluck()
    .get() as string | undefined;
  if (research)
    fail(
      `Research ${research} has not been stopped. Use the previous EvoResearch version to stop all research using this database or reconcile an interrupted exit, then retry migration.`,
    );

  const owners = db
    .prepare("SELECT value FROM metadata WHERE key GLOB ?")
    .pluck()
    .all(attachmentKey("") + "*") as string[];
  for (const value of owners) {
    const owner = JSON.parse(value) as {
      pid: number;
      start_identity: string | null;
    };
    if ((await inspectProcess(owner.pid, owner.start_identity)) !== "exited")
      fail(
        `A Pi attachment (PID ${owner.pid}) is still using this database or its exit cannot be confirmed. Detach there or close that Pi, then retry migration.`,
      );
  }
}

async function backupDatabase(path: string): Promise<string> {
  const directory = mkdtempSync(path + ".backup-");
  const backupPath = join(directory, basename(path));
  try {
    // A separate reader can include committed WAL data while the migration
    // connection holds the write reservation.
    const source = new Database(path, { readonly: true, fileMustExist: true });
    try {
      await source.backup(backupPath);
    } finally {
      source.close();
    }
    return backupPath;
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

export async function migrateDatabase(path: string): Promise<MigrationResult> {
  if (!existsSync(path)) return { status: "missing" };
  const db = new Database(path, { fileMustExist: true, timeout: 0 });
  let backupPath: string | undefined;
  try {
    const from = databaseFormat(db);
    if (from === DATA_FORMAT_VERSION) {
      db.transaction(() => validateSchema(db, path)).deferred();
      return { status: "current", version: from };
    }
    const scripts = databaseMigrationPath(from, DATA_FORMAT_VERSION, path).map(
      (file) => {
        try {
          return readFileSync(file, "utf8");
        } catch (error) {
          throw new Error(
            `Could not read a packaged database migration (${errorMessage(error)}). Reinstall EvoResearch and retry.`,
            { cause: error },
          );
        }
      },
    );
    db.exec("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
    if (databaseFormat(db) !== from)
      fail(
        "Database format changed while preparing migration. Retry the command.",
      );
    await requireOfflineDatabase(db);
    backupPath = await backupDatabase(path);
    for (const sql of scripts) db.exec(sql);
    validateSchema(db, path);
    const violation = db.prepare("PRAGMA foreign_key_check").get() as
      { table: string; parent: string } | undefined;
    if (violation)
      fail(
        `Foreign key check failed in ${violation.table} (references ${violation.parent}).`,
      );
    db.pragma(`user_version=${DATA_FORMAT_VERSION}`);
    db.exec("COMMIT");
    return { status: "migrated", from, to: DATA_FORMAT_VERSION, backupPath };
  } catch (error) {
    if (db.inTransaction) db.exec("ROLLBACK");
    if (backupPath)
      throw new Error(
        `Database migration failed: ${errorMessage(error)}\nBackup: ${backupPath}`,
        { cause: error },
      );
    throw error;
  } finally {
    db.close();
  }
}
