import Database from "better-sqlite3";
import { isNotNull, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import {
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { join, parse } from "node:path";
import { fileURLToPath } from "node:url";
import { attachmentKey } from "../attachment.js";
import { inspectProcess } from "../process/state.js";
import { errorCode, errorMessage, fail } from "../util.js";
import { hasBusinessTables, validateSchema } from "./bootstrap.js";
import { metadata, researches } from "./schema.js";
import {
  databaseFormat,
  databaseMigrationPath,
  DATA_FORMAT_VERSION,
} from "./format.js";

type MigrationResult =
  | { status: "missing" | "empty" | "cancelled" }
  | { status: "current"; version: number }
  | { status: "migrated"; from: number; to: number; backupPath: string };

function migrationError(error: unknown): string {
  const message = errorMessage(error);
  const code = errorCode(error);
  if (/^SQLITE_(BUSY|LOCKED)(_|$)/.test(code))
    return `SQLite database is busy (${message}). Wait for the other operation to finish or close the other Pi using the database, then retry /evoresearch migrate-db.`;
  if (/^(SQLITE_(CANTOPEN|READONLY|PERM)(_|$)|EACCES$|EPERM$)/.test(code))
    return `${message}. Check the file path and write permissions for the database and its directory.`;
  if (["SQLITE_FULL", "ENOSPC", "EDQUOT"].includes(code))
    return `${message}. Free space or check the storage quota on the filesystem containing the database, then retry.`;
  if (/^SQLITE_(NOTADB|CORRUPT)(_|$)/.test(code))
    return `${message}. Verify the database path and keep the original file while checking for a known-good backup.`;
  if (code === "EIO" || /^SQLITE_IOERR(_|$)/.test(code))
    return `${message}. Check the filesystem hosting the database before retrying.`;
  return message;
}

async function requireOfflineDatabase(db: Database.Database): Promise<void> {
  const orm = drizzle(db);
  // Read only the ownership fields available before and after migration.
  const research = orm
    .select({ id: researches.id, data: researches.data })
    .from(researches)
    .where(
      or(
        sql`json_extract(${researches.data}, '$.status') is not ${"stopped"}`,
        isNotNull(sql`json_extract(${researches.data}, '$.supervisor_pid')`),
      ),
    )
    .limit(1)
    .get();
  if (research) {
    const { id, data: state } = research;
    const pid = state.supervisor_pid ?? null;
    const owner = await inspectProcess(
      pid,
      state.supervisor_start_identity ?? null,
    );
    if (owner === "alive")
      fail(
        `The Supervisor for research ${id} is still running (PID ${pid}; research status: ${state.status}). In the previous EvoResearch version, connect with /evoresearch attach ${id} and run /evoresearch stop. Close that Pi before retrying migration.`,
      );
    if (owner === "unknown")
      fail(
        `Cannot confirm that the Supervisor for research ${id} (PID ${pid}) has exited. Check the process on the host that started it. Use the previous EvoResearch version to stop the research or finish shutdown recovery before retrying migration.`,
      );
    fail(
      `Research ${id} still needs shutdown recovery. In the previous EvoResearch version, run /evoresearch attach ${id} to finish saving the interrupted state, then close that Pi and retry migration.`,
    );
  }

  const attachmentPrefix = attachmentKey("");
  // Decode each owner in the loop so a later malformed value cannot mask a blocker.
  const owners = orm
    .select({ key: metadata.key, value: sql<string>`${metadata.value}` })
    .from(metadata)
    .where(sql`${metadata.key} glob ${attachmentPrefix + "*"}`)
    .all();
  for (const { key, value } of owners) {
    const owner = JSON.parse(value) as {
      pid: number;
      start_identity: string | null;
    };
    if ((await inspectProcess(owner.pid, owner.start_identity)) !== "exited")
      fail(
        `A Pi attachment for research ${key.slice(attachmentPrefix.length)} (PID ${owner.pid}) may still be using this database. Run /evoresearch detach there or close that Pi, then retry migration.`,
      );
  }
}

async function backupDatabase(path: string): Promise<string> {
  const { dir, name, base } = parse(path);
  const timestamp = new Date()
    .toISOString()
    .slice(0, 19)
    .replaceAll(/[-:]/g, "")
    .replace("T", "-");
  const prefix = join(dir, `${name}-backup-${timestamp}-`);
  let directory: string | undefined;
  try {
    directory = mkdtempSync(prefix);
    const backupPath = join(directory, base);
    const partialPath = backupPath + ".partial";
    // A separate reader can include committed WAL data while the migration
    // connection holds the write reservation.
    const source = new Database(path, { readonly: true, fileMustExist: true });
    try {
      await source.backup(partialPath);
    } finally {
      source.close();
    }
    renameSync(partialPath, backupPath);
    return backupPath;
  } catch (error) {
    let message = `Backup location: ${directory ?? prefix + "*"}\n${migrationError(error)}`;
    if (directory) {
      try {
        rmSync(directory, { recursive: true, force: true });
      } catch (cleanupError) {
        message += `\nCould not remove the incomplete backup at ${directory}. ${migrationError(cleanupError)}`;
      }
    }
    throw new Error(message, { cause: error });
  }
}

export async function migrateDatabase(
  path: string,
  confirm?: (from: number, to: number) => Promise<boolean>,
): Promise<MigrationResult> {
  let db: Database.Database | undefined;
  let activity = "open the database";
  let backupPath: string | undefined;
  try {
    const file = statSync(path, { throwIfNoEntry: false });
    if (!file) return { status: "missing" };
    if (!file.isFile()) fail("Expected a regular SQLite database file.");
    const connection = new Database(path, { fileMustExist: true, timeout: 0 });
    db = connection;
    activity = "read the database format";
    const from = connection
      .transaction(() => {
        const version = databaseFormat(connection);
        if (version === 0 && !hasBusinessTables(connection)) return null;
        if (version === DATA_FORMAT_VERSION) {
          activity = "validate the current database";
          validateSchema(connection, path);
        }
        return version;
      })
      .deferred();
    if (from === null) return { status: "empty" };
    if (from === DATA_FORMAT_VERSION)
      return { status: "current", version: from };
    activity = "find a supported migration path";
    const scripts = databaseMigrationPath(from, DATA_FORMAT_VERSION, path).map(
      ({ sql: file, migrateData }, index) => {
        const step = `${from + index} → ${from + index + 1}`;
        activity = `read the packaged migration ${step}`;
        try {
          const sql = readFileSync(file, "utf8");
          return { step, sql, migrateData };
        } catch (error) {
          throw new Error(
            `Migration file: ${fileURLToPath(file)}\n${errorMessage(error)}. Check the installation or reinstall EvoResearch, then retry.`,
            { cause: error },
          );
        }
      },
    );
    if (confirm) {
      activity = "check the old database";
      await requireOfflineDatabase(connection);
      activity = "confirm database migration";
      if (!(await confirm(from, DATA_FORMAT_VERSION)))
        return { status: "cancelled" };
    }
    activity = "acquire the SQLite write lock";
    // Keep the reservation across the asynchronous ownership check and backup.
    connection.exec(
      "PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; BEGIN IMMEDIATE",
    );
    activity = "check the old database";
    if (databaseFormat(connection) !== from)
      fail(
        "Database format changed while preparing migration. Retry /evoresearch migrate-db.",
      );
    await requireOfflineDatabase(connection);
    activity = "create the pre-migration backup";
    backupPath = await backupDatabase(path);
    for (const { step, sql, migrateData } of scripts) {
      activity = `apply migration ${step}`;
      connection.exec(sql);
      migrateData?.(connection, path);
    }
    activity = "validate the migrated database";
    validateSchema(connection, path);
    const violation = connection.prepare("PRAGMA foreign_key_check").get() as
      { table: string; parent: string } | undefined;
    if (violation)
      fail(
        `Foreign key check failed in ${violation.table} (references ${violation.parent}).`,
      );
    activity = `commit database format ${DATA_FORMAT_VERSION}`;
    connection.pragma(`user_version=${DATA_FORMAT_VERSION}`);
    connection.exec("COMMIT");
    return { status: "migrated", from, to: DATA_FORMAT_VERSION, backupPath };
  } catch (error) {
    const lines = [`Could not ${activity} at ${path}.`, migrationError(error)];
    if (db?.inTransaction) {
      try {
        db.exec("ROLLBACK");
        if (backupPath) lines.push("Migration changes were rolled back.");
      } catch (rollbackError) {
        lines.push(
          `Rollback failed. ${migrationError(rollbackError)} Verify the database before using it or retrying migration.`,
        );
      }
    }
    if (backupPath) lines.push(`Backup: ${backupPath}`);
    throw new Error(lines.join("\n"), { cause: error });
  } finally {
    db?.close();
  }
}
