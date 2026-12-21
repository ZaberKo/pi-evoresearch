/** Only the owning role can change research state. */
export const RESEARCH_MUTATIONS = new Set([
  "launch_worker",
  "stop_worker",
  "request_review",
  "complete_worker",
  "refresh_researcher",
  "approve_review",
  "request_changes",
]);

/** Inspection tools shared by a Reviewer and its delegated helpers. */
export const REVIEWER_HELPER_TOOLS = [
  "read",
  "grep",
  "find",
  "ls",
  "bash",
  "background_bash",
  "bash_job",
  "tool_search",
  "watchdog_diff",
  "list_workers",
  "get_worker",
  "get_result_frontier",
  "subagent_spawn",
  "subagent_status",
  "subagent_wait",
  "subagent_stop",
  "send_message",
  "web_enable",
  "web_search",
  "source_check",
  "fetch_content",
  "get_search_content",
];
