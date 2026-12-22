import {
  isBackgroundNotification,
  BACKGROUND_JOBS_TITLE,
} from "@zaberchann/pi-background-bash/notification";

/** Friendly titles for both live and recorded conversations. Never rewrite the JSONL. */
export function notificationTitle(type: unknown): string | undefined {
  if (isBackgroundNotification(type)) return BACKGROUND_JOBS_TITLE;
  switch (type) {
    case "evoresearch.inbox":
    case "evoresearch-inbox":
      return "Research update";
    case "subagent.completion":
      return "Subagent result";
    case "subagent.message":
      return "Agent message";
  }
}
