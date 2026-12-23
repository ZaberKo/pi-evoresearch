# Background Bash for Pi

## [0.1.2]

- Keep the package version in sync with EvoResearch 0.1.2. No runtime changes.

## [0.1.1]

- State in the `background_bash` description that command output is written only to the log.
- Explain how to find task IDs when a task is unknown, and use clearer wording when the session is closing.

## [0.1.0]

- Launch shell commands with `background_bash` and receive a notification when each job finishes.
- Check progress, wait for completion or stop a job with `bash_job`. Each job has its own output log.
