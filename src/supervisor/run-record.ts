import type { GuardCleanup } from "../resources/guard-report.js";

export interface SupervisorRun {
  started_at: string | null;
  /** Frozen before draining orphan writers, including when repair must retry. */
  last_activity_at?: string;
  /** The Supervisor owns repository commands separately from Agent tools. */
  guard?: {
    pid: number;
    start_identity: string | null;
    cleanup: GuardCleanup;
  };
  /** Operator attestation, separate from the guard's own cleanup result. */
  manual_cleanup_confirmed_at?: string;
  /** Written only after every shutdown correction is complete. */
  exit?: {
    recorded_at: string;
    reason: "normal_exit" | "user_stop" | "supervisor_error" | "unclean_exit";
  };
}
export const supervisorRunKey = (researchId: string, instance: string) =>
  "supervisor_run:" + researchId + ":" + instance;
