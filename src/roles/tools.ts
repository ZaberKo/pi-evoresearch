// These calls can start a run or deliver its result and usage.
export const SUBAGENT_RUN_TOOLS = new Set([
  "subagent",
  "subagent_workflow",
  "subagent_resume",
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
  ...SUBAGENT_RUN_TOOLS,
  "subagent_agents",
  "subagent_status",
  "subagent_steer",
  "subagent_stop",
  "subagent_reply",
  "subagents_enable",
  "contact_supervisor",
  "subagent_supervisor",
  "web_enable",
  "web_search",
  "source_check",
  "fetch_content",
  "get_search_content",
];
