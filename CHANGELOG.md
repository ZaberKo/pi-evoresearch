# EvoResearch

## [0.1.4]

- Update the development and container builds to Pi 1.12.0. On Pi 1.11 and later, research sessions wait for pending credential writes before releasing their model runtime.

## [0.1.3]

- Fix a duplicate stop notification that could block `request_review` after `subagent_stop` returned.
- Shorten subagent and background command receipts and return task lists as JSON. Remove repeated status text from `stop_worker`.
- Subagent limits now use `subagents.json`. If you configured them in `settings.json`, move the contents of `@zaberchann/pi-subagents` into `subagents.json` in the same directory. Rename `maxConcurrent` to `maxSubagents`. The defaults remain 8 running subagents and 2 levels of delegation.
- Agents at `maxDepth` no longer receive the `subagent_spawn` tool. Set `maxDepth` to 0 to disable delegation from the root session.
- Update `/evoresearch help` to describe the task, baseline and Git checks. Clarify installation and optional web search in the README.

## [0.1.2]

- Make npm release retries skip identical packages and allow up to 10 minutes for each upload to become available. No runtime changes.

## [0.1.1]

- Deliver final Worker notifications after the Worker and its Reviewers release their slot. Report unconfirmed cleanup separately so the Researcher can alert the user.
- Prioritize queued Reviewer requests over Workers and Workers over the Researcher. Rotate among peers and serve newer subagents before older ones and their parent.
- Name the affected path, field, commit or tool in validation and permission errors, and explain how to continue without losing work.
- Tell the Researcher what it waits for after ending its turn.
- Shorten the `list_workers` declaration and divide the `get_result_frontier` description into points.

## [0.1.0]

- Prepare a baseline and define the search task, metrics and evaluation rules with Pi skills.
- Run proposals in parallel Git worktrees with a Researcher, Workers and independent implementation reviews.
- Explore results, Pareto frontiers and Worker ancestry in the terminal and web dashboard.
- Delegate tasks and run background commands with the included Subagents and Background Bash extensions.
