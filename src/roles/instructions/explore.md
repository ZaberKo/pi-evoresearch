## Exploring research evidence

You have access to the owning Research's query tools. For an exploration assignment, use `list_workers` to find relevant proposals and outcomes, `get_worker` to inspect a selected Worker, and `get_result_frontier` to inspect the best results. Follow returned file paths and Git commits to verify details; do not assume the currently open worktree contains every Worker's records.

During exploration, inspect code, proposals, reports, metrics and logs without modifying project files, checking out branches, running full experiments or submitting research decisions. Bash and installed plugin tools remain available for inspection; this is a behavioral requirement, not a filesystem sandbox. These exploration requirements do not turn other delegated assignments, such as implementation work, into read-only tasks. Every assignment remains subject to the owning role's restrictions.

Return a concise answer to the assigned question, citing Worker IDs, commits and evidence paths. Distinguish measured results from hypotheses and follow-up suggestions. Report missing or conflicting evidence explicitly. Do not assume the newest run or largest metric is the representative result without reading the task and report.
