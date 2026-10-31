import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { initializeDatabase } from "../../src/store/bootstrap.js";
import { Store } from "../../src/store/index.js";

const roots: string[] = [];
const stores: Store[] = [];
function database(): Store {
  const root = mkdtempSync(join(tmpdir(), "evo-schema-"));
  roots.push(root);
  const store = new Store(join(root, "state.sqlite"));
  stores.push(store);
  return store;
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function nextMessage(child: ChildProcess): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const received = (message: unknown) => {
      child.off("exit", exited);
      resolve(message);
    };
    const exited = (code: number | null) => {
      child.off("message", received);
      reject(new Error("SQLite opener exited before responding: " + code));
    };
    child.once("message", received);
    child.once("exit", exited);
  });
}

it("serializes simultaneous first opens from separate processes", async () => {
  const root = mkdtempSync(join(tmpdir(), "evo-first-open-"));
  const childCode = `
    import Database from "better-sqlite3";
    import { initializeDatabase } from "./src/store/bootstrap.ts";
    const path = process.argv[1];
    const db = new Database(path);
    process.send("ready");
    process.once("message", () => {
      try {
        initializeDatabase(db, path);
        process.send({ ok: true });
      } catch (error) {
        process.send({ ok: false, code: error.code, message: error.message });
      } finally {
        db.close();
        process.disconnect();
      }
    });
  `;
  try {
    for (let round = 0; round < 12; round++) {
      const path = join(root, `race-${round}.sqlite`);
      const children = Array.from({ length: 4 }, () =>
        spawn(
          process.execPath,
          ["--import", "tsx", "--input-type=module", "-e", childCode, path],
          { cwd: process.cwd(), stdio: ["ignore", "ignore", "ignore", "ipc"] },
        ),
      );
      const exits = children.map(
        (child) =>
          new Promise<void>((resolve) => child.once("exit", () => resolve())),
      );
      try {
        expect(await Promise.all(children.map(nextMessage))).toEqual(
          Array(4).fill("ready"),
        );
        const replies = children.map(nextMessage);
        for (const child of children) child.send("go");
        expect(await Promise.all(replies)).toEqual(Array(4).fill({ ok: true }));
        await Promise.all(exits);
      } finally {
        for (const child of children) if (child.exitCode === null) child.kill();
        await Promise.all(exits);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 45_000);

it("validates an existing database while another connection holds the write lock", () => {
  const store = database();
  const writer = new Database(store.path);
  let opened: Store | undefined;
  try {
    writer.exec("BEGIN IMMEDIATE");
    const started = performance.now();
    opened = new Store(store.path);
    expect(performance.now() - started).toBeLessThan(1_000);
  } finally {
    opened?.close();
    writer.exec("ROLLBACK");
    writer.close();
  }
});

it("accepts an extra diagnostic index while still requiring framework indexes", () => {
  const store = database();
  store.db.exec("CREATE INDEX diagnostic_event_type ON events(type)");
  const reopened = new Store(store.path);
  try {
    expect(reopened.db.open).toBe(true);
  } finally {
    reopened.close();
  }
});

it.each([
  "DROP TABLE session_files",
  "DROP INDEX rpc_calls_pending",
  "DROP INDEX llm_requests_queue; CREATE INDEX llm_requests_queue ON llm_requests(status,created_at)",
  "DROP TABLE researches; CREATE TABLE researches(id TEXT PRIMARY KEY NOT NULL,data TEXT)",
  "DROP TABLE researches; CREATE TABLE researches(id TEXT NOT NULL,data TEXT NOT NULL)",
])(
  "rejects an incomplete schema without adding or repairing objects: %s",
  (change) => {
    const store = database();
    store.db.exec(change);
    const path = store.path;
    store.close();
    const raw = new Database(path);
    try {
      const before = raw
        .prepare(
          "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name",
        )
        .all();
      expect(() => new Store(path)).toThrow("Unsupported SQLite schema");
      expect(
        raw
          .prepare(
            "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name",
          )
          .all(),
      ).toEqual(before);
    } finally {
      raw.close();
    }
  },
);

it("rolls back failed initialization so the same empty database can be initialized again", () => {
  const raw = new Database(":memory:");
  try {
    // A conflicting view makes the DDL fail after the first table is created.
    raw.exec("CREATE VIEW workers AS SELECT 1 AS id");
    expect(() => initializeDatabase(raw, ":memory:")).toThrow();
    expect(
      raw.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all(),
    ).toEqual([]);
    raw.exec("DROP VIEW workers");
    expect(() => initializeDatabase(raw, ":memory:")).not.toThrow();
  } finally {
    raw.close();
  }
});

it("uses research-scoped indexes for live queues without sorting mailbox insertion order", () => {
  const store = database();
  const plan = (query: string, ...args: string[]) =>
    (
      store.db.prepare("EXPLAIN QUERY PLAN " + query).all(...args) as {
        detail: string;
      }[]
    )
      .map((row) => row.detail)
      .join("\n");
  const requests = plan(
    "SELECT id FROM llm_requests WHERE research_id=? AND status=? ORDER BY created_at,id",
    "r",
    "queued",
  );
  expect(requests).toContain("llm_requests_queue");
  expect(requests).not.toContain("TEMP B-TREE");
  const pending = plan(
    "SELECT id FROM rpc_calls WHERE research_id=? AND target=? AND finished_at IS NULL ORDER BY rowid",
    "r",
    "supervisor",
  );
  expect(pending).toContain("rpc_calls_pending");
  expect(pending).not.toContain("TEMP B-TREE");
  expect(
    plan(
      "SELECT id FROM inbox WHERE research_id=? AND acknowledged_at IS NULL",
      "r",
    ),
  ).toContain("inbox_pending");
});

it("keeps the initial SQLite schema aligned with the typed Drizzle tables", async () => {
  const { getTableConfig } = await import("drizzle-orm/sqlite-core");
  const schema = await import("../../src/store/schema.js");
  const db = database();
  for (const table of Object.values(schema)) {
    const config = getTableConfig(table);
    const columns = db.db
      .prepare('SELECT name,type,"notnull",pk FROM pragma_table_info(?)')
      .all(config.name) as {
      name: string;
      type: string;
      notnull: number;
      pk: number;
    }[];
    expect(
      columns.map(({ name, type, notnull }) => ({
        name,
        type: type.toLowerCase(),
        notNull: !!notnull,
      })),
    ).toEqual(
      config.columns.map((column) => ({
        name: column.name,
        type: column.getSQLType(),
        notNull: column.notNull,
      })),
    );
    const expectedKeys = config.primaryKeys.flatMap((key) =>
      key.columns.map((c) => c.name),
    );
    if (!expectedKeys.length)
      expectedKeys.push(
        ...config.columns.filter((c) => c.primary).map((c) => c.name),
      );
    expect(
      columns
        .filter((c) => c.pk)
        .sort((a, b) => a.pk - b.pk)
        .map((c) => c.name),
    ).toEqual(expectedKeys);
    const indexes = db.db
      .prepare("SELECT name FROM pragma_index_list(?) WHERE origin='c'")
      .all(config.name) as { name: string }[];
    expect(indexes.map((i) => i.name).sort()).toEqual(
      config.indexes.map((i) => i.config.name).sort(),
    );
    for (const idx of config.indexes) {
      const fields = db.db
        .prepare("SELECT name FROM pragma_index_info(?) ORDER BY seqno")
        .all(idx.config.name) as { name: string }[];
      expect(fields.map((f) => f.name)).toEqual(
        idx.config.columns.map((c) => ("name" in c ? c.name : undefined)),
      );
    }
    const foreignKeys = db.db
      .prepare(
        'SELECT "table","from","to",on_update,on_delete FROM pragma_foreign_key_list(?) ORDER BY "from","to"',
      )
      .all(config.name);
    const expectedForeignKeys = config.foreignKeys
      .flatMap((key) => {
        const reference = key.reference();
        return reference.columns.map((column, index) => ({
          table: getTableConfig(reference.foreignTable).name,
          from: column.name,
          to: reference.foreignColumns[index]!.name,
          on_update: (key.onUpdate ?? "no action").toUpperCase(),
          on_delete: (key.onDelete ?? "no action").toUpperCase(),
        }));
      })
      .sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
    expect(foreignKeys).toEqual(expectedForeignKeys);
  }
});

it("reports an incompatible schema without rewriting or migrating its columns", async () => {
  const db = database();
  const path = db.path;
  db.db.exec("ALTER TABLE workers RENAME COLUMN status TO worker_status");
  db.close();
  expect(() => new Store(path)).toThrow(
    "Unsupported SQLite schema for table workers",
  );
  expect(() => new Store(path)).toThrow(
    "then delete the following files and retry",
  );
  expect(() => new Store(path)).toThrow(path + "-wal");
  const { default: Database } = await import("better-sqlite3");
  const raw = new Database(path);
  try {
    expect(
      raw
        .prepare(
          "SELECT name FROM pragma_table_info('workers') WHERE name='worker_status'",
        )
        .get(),
    ).toBeTruthy();
  } finally {
    raw.close();
  }
});

it.each([0, 9, 10])(
  "rejects unsupported data format %i without migrating the database",
  (version) => {
    const store = database();
    store.db.pragma(`user_version=${version}`);
    expect(() => new Store(store.path)).toThrow(
      "clears saved research records for all projects",
    );
    expect(() => new Store(store.path)).toThrow(store.path + "-shm");
    expect(() => new Store(store.path)).toThrow(
      "Unsupported SQLite data format",
    );
    expect(store.db.pragma("user_version", { simple: true })).toBe(version);
  },
);
