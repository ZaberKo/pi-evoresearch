import { and, eq, inArray, sql } from "drizzle-orm";
import type { Role, SessionRef } from "../protocol/index.js";
import type { GuardCleanup } from "../resources/guard-report.js";
import type { Store } from "../store/index.js";
import { agentRuntimes, reviews } from "../store/schema.js";
import { mapSessionPath, sessionsRoot } from "../store/paths.js";
import { fail } from "../util.js";

/** Persisted identity and cleanup state for one Agent process. */
export interface RoleRuntime {
  role: Role;
  worker_id?: string;
  request_id?: string;
  nonce: string;
  token: string;
  pid: number | null;
  start_identity: string | null;
  launched_at: number;
  guard_pid?: number;
  guard_start_identity?: string | null;
  cleanup?: GuardCleanup;
  done?: boolean;
  error?: string;
  session?: SessionRef;
  reviewed_commit?: string;
  /** Observed child process exit; null when the exit time is unknown. */
  exited_at: number | null;
}

export interface RoleRuntimeEntry {
  target: string;
  runtime: RoleRuntime;
}

// The Supervisor routes operations by review request, but successive rounds
// can reuse a Reviewer. Only the latest round owns that Agent's runtime.
export function reviewIdentity(
  store: Store,
  researchId: string,
  reviewId: string,
) {
  return store.orm
    .select({
      workerId: reviews.worker_id,
      reviewerId: sql<string>`json_extract(${reviews.data}, '$.reviewer_id')`,
    })
    .from(reviews)
    .where(and(eq(reviews.research_id, researchId), eq(reviews.id, reviewId)))
    .get();
}

export type StoredAgentRuntime = Omit<
  RoleRuntime,
  "role" | "request_id" | "guard_pid" | "guard_start_identity" | "cleanup"
> & {
  review_id?: string;
  guard?: {
    pid?: number;
    start_identity?: string | null;
    cleanup?: GuardCleanup;
  };
};

export function storedAgentRuntime(runtime: RoleRuntime): StoredAgentRuntime {
  const {
    role,
    worker_id,
    request_id,
    guard_pid,
    guard_start_identity,
    cleanup,
    ...data
  } = runtime;
  return {
    ...data,
    ...(role === "reviewer" && { worker_id, review_id: request_id }),
    ...((guard_pid !== undefined || cleanup) && {
      guard: { pid: guard_pid, start_identity: guard_start_identity, cleanup },
    }),
  };
}

function runtimeTarget(role: Role, agentId: string, reviewId?: string) {
  if (role === "researcher") return "researcher";
  if (role === "worker") return agentId;
  if (!reviewId) fail("Missing review ID for Reviewer " + agentId);
  return "review:" + reviewId;
}

function loadRuntime(
  store: Store,
  row: typeof agentRuntimes.$inferSelect,
): RoleRuntimeEntry {
  const { role, agent_id } = row;
  const { guard, review_id, ...data } = mapSessionPath(
    "session",
    row.data,
    sessionsRoot(store.path),
    "load",
  );
  const target = runtimeTarget(role, agent_id, review_id);
  return {
    target,
    runtime: {
      ...data,
      role,
      ...(role === "worker" && { worker_id: agent_id }),
      ...(role === "reviewer" && { request_id: review_id }),
      ...(guard && {
        guard_pid: guard.pid,
        guard_start_identity: guard.start_identity,
        cleanup: guard.cleanup,
      }),
    },
  };
}

export function readRoleRuntime(
  store: Store,
  researchId: string,
  target: string,
) {
  if (target === "researcher")
    return readAgentRuntime(store, researchId, "researcher", researchId);
  if (!target.startsWith("review:"))
    return readAgentRuntime(store, researchId, "worker", target);
  const review = reviewIdentity(
    store,
    researchId,
    target.slice("review:".length),
  );
  if (review)
    return readReviewerRuntime(store, researchId, review.reviewerId, target);
}

export function readReviewerRuntime(
  store: Store,
  researchId: string,
  reviewerId: string,
  target: string,
) {
  const runtime = readAgentRuntime(store, researchId, "reviewer", reviewerId);
  return runtime && "review:" + runtime.request_id === target
    ? runtime
    : undefined;
}

function readAgentRuntime(
  store: Store,
  researchId: string,
  role: Role,
  agentId: string,
) {
  const row = store.orm
    .select()
    .from(agentRuntimes)
    .where(
      and(
        eq(agentRuntimes.research_id, researchId),
        eq(agentRuntimes.role, role),
        eq(agentRuntimes.agent_id, agentId),
      ),
    )
    .get();
  return row && loadRuntime(store, row).runtime;
}

/** Use the Worker's indexed review history to find its distinct Reviewer processes. */
export function workerReviewers(
  store: Store,
  researchId: string,
  workerId: string,
): RoleRuntimeEntry[] {
  const reviewerIds = store.orm
    .select({ id: sql<string>`json_extract(${reviews.data}, '$.reviewer_id')` })
    .from(reviews)
    .where(
      and(eq(reviews.research_id, researchId), eq(reviews.worker_id, workerId)),
    );
  return store.orm
    .select()
    .from(agentRuntimes)
    .where(
      and(
        eq(agentRuntimes.research_id, researchId),
        eq(agentRuntimes.role, "reviewer"),
        inArray(agentRuntimes.agent_id, reviewerIds),
      ),
    )
    .all()
    .filter((row) => row.data.worker_id === workerId)
    .map((row) => loadRuntime(store, row));
}

/** A Worker or its Reviewer can still hold a slot after the Worker finishes. */
export function workersAwaitingCleanup(store: Store, researchId: string) {
  return store.orm
    .select({
      role: agentRuntimes.role,
      id: agentRuntimes.agent_id,
      worker: sql<
        string | null
      >`json_extract(${agentRuntimes.data}, '$.worker_id')`,
    })
    .from(agentRuntimes)
    .where(
      and(
        eq(agentRuntimes.research_id, researchId),
        inArray(
          sql`json_extract(${agentRuntimes.data}, '$.guard.cleanup.status')`,
          ["pending", "unconfirmed"],
        ),
      ),
    )
    .all()
    .flatMap(({ role, id, worker }) =>
      role === "worker" ? [id] : worker ? [worker] : [],
    );
}

export function listRoleRuntimes(
  store: Store,
  researchId: string,
): RoleRuntimeEntry[] {
  return store.orm
    .select()
    .from(agentRuntimes)
    .where(eq(agentRuntimes.research_id, researchId))
    .all()
    .map((row) => loadRuntime(store, row));
}

export function writeRoleRuntime(
  store: Store,
  researchId: string,
  target: string,
  runtime: RoleRuntime,
) {
  const { role } = runtime;
  const review =
    role === "reviewer" && runtime.request_id
      ? reviewIdentity(store, researchId, runtime.request_id)
      : undefined;
  const agent_id =
    role === "researcher"
      ? researchId
      : role === "worker"
        ? runtime.worker_id
        : review?.reviewerId;
  if (
    !agent_id ||
    (review && review.workerId !== runtime.worker_id) ||
    runtimeTarget(role, agent_id, runtime.request_id) !== target
  )
    fail("Missing or inconsistent Agent identity for " + target);
  const data = mapSessionPath(
    "session",
    storedAgentRuntime(runtime),
    sessionsRoot(store.path),
    "store",
  );
  store.orm
    .insert(agentRuntimes)
    .values({ research_id: researchId, role, agent_id, data })
    .onConflictDoUpdate({
      target: [
        agentRuntimes.research_id,
        agentRuntimes.role,
        agentRuntimes.agent_id,
      ],
      set: { data },
    })
    .run();
}
