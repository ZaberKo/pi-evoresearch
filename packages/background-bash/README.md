# Background Bash for Pi

Run long shell commands while Pi works on something else. Pi gets a task ID and a log path, then one notification when the task finishes. Command output stays in the log until the agent reads it.

## Install

Requires Pi 1.10 or later in the 1.x series and Node.js 22.19 or newer. On Windows use Git Bash.

EvoResearch includes this plugin. For standalone use, disable other extensions that provide the same tools and install the package.

```sh
pi install npm:@zaberchann/pi-background-bash
```

To install from source, run these commands from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm --filter @zaberchann/pi-background-bash build
pi install ./packages/background-bash
```

## Use

Ask Pi to run a command with `background_bash`. For example, “Run the test suite in the background. Investigate open TODOs while it runs, then read the log and summarize any failures.”

| Tool | Behavior |
| --- | --- |
| `background_bash` | Starts a non-interactive command. Accepts `command`, optional `cwd`, `description`, `wait` and `timeout`. |
| `bash_job` with `action: "list"` | Returns active tasks as a JSON array. Use `include_finished: true` for the latest 20 finished tasks as well. If older tasks are omitted, the last item gives their count in `omitted_finished`. |
| `bash_job` with `action: "get"` | Looks up a `job_id` immediately, or waits up to `wait` seconds. |
| `bash_job` with `action: "stop"` | Requests cancellation of the command and its process tree by `job_id`. |

`background_bash` waits up to 3 seconds by default. Set `wait` to 0 for an immediate return after registration or `null` to wait until the command finishes. The command continues if this wait expires. The separate `timeout` option limits execution time in seconds. Cancelling the initial call requests a stop. Cancelling a later `get` only ends that wait. The `get` action accepts finite non-negative waits and defaults to 0.

Start and stop receipts omit the description and working directory. Both remain available in task queries and completion notices.

If a start, get or stop call already delivered the final status, Pi skips the notification. Listing tasks leaves notifications pending.

Pi exposes both tools directly to the model. Nested calls via `ctx.executeTool()` cannot record delivery of the final status, so these tools are unavailable there.

## Sessions and logs

Each task belongs to the Pi session that started it. Closing or replacing that session stops its active tasks. Pi can still inspect saved job records after resuming the session. Interrupted commands do not restart automatically.

Commands use the session's shell path and command prefix even when their working directory has different project settings.

Pi stores the command, status and combined stdout and stderr under `~/.pi/agent/background-jobs/<session-hash>/<job-id>/` by default. These files can contain sensitive data. Use the returned log path to inspect specific lines with Pi's `read` tool.

On Windows, process tree cleanup uses Job Objects when available and falls back to best-effort termination. Some child processes may survive a forced stop.

## License

MIT
