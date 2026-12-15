import {
  type AnySQLiteColumn,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";
import type { StoredAgentRuntime } from "../supervisor/role-runtime.js";
import type { SupervisorRun } from "../supervisor/run-record.js";
import type { Role, Worker, InboxMessage } from "../protocol/index.js";

import type { StoredEffects } from "./event-paths.js";
import type {
  StoredResearch,
  StoredWorker,
  StoredReview,
  StoredEvaluation,
} from "./paths.js";

// TODO: When Drizzle supports native SQLite JSONB, benchmark field queries
// and full reads into JavaScript per table before deciding which columns to migrate.

// JSON omits derived locations. Ordinary columns
// support identity, ownership and scheduling queries; Store writes them atomically.
export const researches = sqliteTable("researches", {
  id: text().primaryKey(),
  data: text({ mode: "json" }).$type<StoredResearch>().notNull(),
  parent_research_id: text().references((): AnySQLiteColumn => researches.id),
});
export const workers = sqliteTable(
  "workers",
  {
    id: text().primaryKey(),
    research_id: text()
      .notNull()
      .references(() => researches.id),
    parent_worker_id: text(),
    status: text().$type<Worker["status"]>().notNull(),
    created_at: real().notNull(),
    data: text({ mode: "json" }).$type<StoredWorker>().notNull(),
  },
  (t) => [
    index("workers_research_status").on(t.research_id, t.status, t.created_at),
  ],
);
export const events = sqliteTable(
  "events",
  {
    research_id: text()
      .notNull()
      .references(() => researches.id),
    seq: integer().notNull(),
    type: text().notNull(),
    created_at: real().notNull(),
    effects: text({ mode: "json" }).$type<StoredEffects>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.research_id, t.seq] })],
);
export const reviews = sqliteTable(
  "reviews",
  {
    id: text().primaryKey(),
    research_id: text().notNull(),
    worker_id: text().notNull(),
    data: text({ mode: "json" }).$type<StoredReview>().notNull(),
  },
  (t) => [index("reviews_worker").on(t.research_id, t.worker_id)],
);
export const evaluations = sqliteTable(
  "evaluations",
  {
    id: text().primaryKey(),
    research_id: text().notNull(),
    worker_id: text().notNull(),
    data: text({ mode: "json" }).$type<StoredEvaluation>().notNull(),
  },
  (t) => [index("evaluations_worker").on(t.research_id, t.worker_id)],
);
export const inbox = sqliteTable(
  "inbox",
  {
    id: text().primaryKey(),
    research_id: text().notNull(),
    acknowledged_at: real(),
    data: text({ mode: "json" }).$type<InboxMessage>().notNull(),
  },
  (t) => [index("inbox_pending").on(t.research_id, t.acknowledged_at)],
);
export const receipts = sqliteTable(
  "receipts",
  {
    research_id: text().notNull(),
    request_id: text().notNull(),
    kind: text().notNull(),
    response: text({ mode: "json" })
      .$type<{ result: unknown; seq: number }>()
      .notNull(),
    request_hash: text(),
  },
  (t) => [primaryKey({ columns: [t.research_id, t.request_id] })],
);
export const supervisorRuntimes = sqliteTable(
  "supervisor_runtimes",
  {
    research_id: text()
      .notNull()
      .references(() => researches.id),
    instance_id: text().notNull(),
    data: text({ mode: "json" }).$type<SupervisorRun>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.research_id, t.instance_id] })],
);
export const agentRuntimes = sqliteTable(
  "agent_runtimes",
  {
    research_id: text()
      .notNull()
      .references(() => researches.id),
    role: text().$type<Role>().notNull(),
    agent_id: text().notNull(),
    data: text({ mode: "json" }).$type<StoredAgentRuntime>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.research_id, t.role, t.agent_id] })],
);
export const metadata = sqliteTable("metadata", {
  key: text().primaryKey(),
  value: text({ mode: "json" }).$type<unknown>().notNull(),
});
export const capabilities = sqliteTable("capabilities", {
  token_hash: text().primaryKey(),
  research_id: text().notNull(),
  role: text().notNull(),
  worker_id: text(),
});
export const llmRequests = sqliteTable(
  "llm_requests",
  {
    id: text().primaryKey(),
    research_id: text().notNull(),
    owner_pid: integer().notNull(),
    owner_start_identity: text().notNull(),
    source: text().notNull(),
    status: text().$type<"queued" | "active">().notNull(),
    created_at: real().notNull(),
  },
  (t) => [
    index("llm_requests_queue").on(t.research_id, t.status, t.created_at, t.id),
  ],
);
/** File identity index for usage aggregation, never a historical content boundary. */
export const sessionFiles = sqliteTable(
  "session_files",
  {
    research_id: text().notNull(),
    session_id: text().notNull(),
    file_path: text().notNull(),
  },
  (t) => [primaryKey({ columns: [t.research_id, t.session_id] })],
);
