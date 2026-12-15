import { like } from "drizzle-orm";
import type { Role, SessionRef } from "../protocol/index.js";
import type { GuardCleanup } from "../resources/guard-report.js";
import type { Store } from "../store/index.js";
import { metadata } from "../store/schema.js";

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

const runtimeKey = (researchId: string, target: string) =>
  `runtime:${researchId}:${target}`;

export function readRoleRuntime(
  store: Store,
  researchId: string,
  target: string,
) {
  return store.metadata<RoleRuntime>(runtimeKey(researchId, target));
}

export function listRoleRuntimes(
  store: Store,
  researchId: string,
): RoleRuntimeEntry[] {
  const prefix = runtimeKey(researchId, "");
  return store.orm
    .select()
    .from(metadata)
    .where(like(metadata.key, prefix + "%"))
    .all()
    .map(({ key, value }) => ({
      target: key.slice(prefix.length),
      runtime: store.readMetadata<RoleRuntime>(key, value),
    }));
}

export function writeRoleRuntime(
  store: Store,
  researchId: string,
  target: string,
  runtime: RoleRuntime,
) {
  store.setMetadata(runtimeKey(researchId, target), runtime);
}
