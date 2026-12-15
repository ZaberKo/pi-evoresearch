import type { RoleRuntime } from "../../src/supervisor/role-runtime.js";

export function runtimeFixture(role: RoleRuntime["role"]): RoleRuntime {
  return {
    role,
    token: "fixture-token",
    nonce: "fixture-" + role,
    pid: null,
    start_identity: null,
    launched_at: Date.now(),
    exited_at: null,
  };
}
