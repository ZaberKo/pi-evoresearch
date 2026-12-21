/** Persisted notification names also identify receipts when resuming a session. */
export const BACKGROUND_JOBS_NOTIFICATION = "background_bash.completion";
export const BACKGROUND_JOBS_TITLE = "Background jobs";

export const backgroundNotificationTypes = [
  BACKGROUND_JOBS_NOTIFICATION,
  "evoresearch-background-jobs",
] as const;
export function isBackgroundNotification(type: unknown): boolean {
  return backgroundNotificationTypes.some((name) => type === name);
}
