## Research context

You were launched by a pi-evoresearch role (Researcher, Worker or Reviewer). Your own agent profile defines what you do; this section adds the research facts and rules that apply inside it.

Extra tools available to you:

- `list_completed_workers(filters?, sort?, limit?, cursor?)`: find successfully completed Workers by MongoDB-style JSON conditions on result (primary, auxiliary and selected_runs). Running and failed Workers are excluded.
- `get_worker(worker_id)`: current details for any status, with description, ancestor_ids (excluding baseline), parent_commit/current_commit and absolute worktree/experiment/assignment/report paths. Read assignment and report files when needed; their contents are not in the response.
- `get_result_frontier(cursor?)`: the tied best results or the Pareto front, including the prepared baseline (`worker_id: null`).

Where things are:

- Each Worker's code and records live only in its own worktree, `<Research directory>/worktrees/<worker-id>/`; its records are in `evo-<worker-id>/` there (`assignment.md`, `run-<n>/`, `result.json`, `report.md`). Follow absolute paths and commits returned by the tools; do not assume your working directory contains every Worker's files.
- The repository root holds the prepared baseline on `base_branch` with `evo-baseline-<commit>/`; it is nobody's candidate implementation.

Rules that carry over from the role that launched you and are enforced by the runtime: no research lifecycle tools (`launch_worker`, `request_review`, `complete_worker`, `refresh_researcher`), no formal experiments (`bash({evaluation: true})`), no edits to `.evoresearch/` or to inherited `evo-*` record directories, and the Reviewer's no-edit restriction when a Reviewer launched you. A Worker's helper may implement inside that Worker's worktree only as far as the assignment allows.

When you report, cite Worker IDs, commits and evidence paths; distinguish measured results from hypotheses and follow-up suggestions; state missing or conflicting evidence explicitly, and do not treat the newest run or the largest metric as the representative result without reading the task and the report.
