# Subagents for Pi

Ask Pi to investigate, implement or review independent tasks in parallel. Each subagent has its own Pi session in the same Node.js process. Results return to the conversation that started the task.

## Install

Use the Node.js edition of Pi 1.10 or later in the 1.x series. EvoResearch includes this plugin. To use it on its own, disable any other extension that registers the same tools, then run these commands from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm --filter @zaberko/pi-subagents build
pi install ./packages/subagents
```

## Use

Try “Have an explorer trace the login flow and a reviewer check the latest diff. Summarize their findings.” Open `/subagents` to inspect or stop tasks. Use ↑ and ↓ to navigate, Enter to read the conversation, Esc to go back, **s** to stop one subtree or **a** to stop all. Stopping requires confirmation. Ask the parent agent to send follow-up instructions.

| Tool | Behavior |
| --- | --- |
| `subagent_spawn` | Start one task. Requires `description` and `task`. Optional `agent_type`, `model`, `effort` and `cwd`. Returns a six-character ID immediately. |
| `subagent_status` | List direct children or supply `id` for one child's latest result. |
| `send_message` | Send `message` to a direct parent or child by `id`. Optional `wait` defaults to 0 seconds. |
| `subagent_wait` | Wait up to 60 seconds for a message or result. Optionally set `ids` and `wait`. |
| `subagent_stop` | Stop a child and all its descendants by `id`. History remains readable. |

Both waits accept finite, non-negative seconds. Use 0 for an immediate return. A timeout leaves the task running. Busy recipients process messages after their current task unless already waiting for a reply. Messaging an idle, failed or interrupted child continues its session. Stopped children stay stopped.

Switching conversations with `/new`, `/resume` or `/fork` leaves tasks in saved sessions running. Return to the original session to receive pending results. Cancelling a parent reply with Esc leaves its children running. Quitting Pi interrupts unfinished work. Each child JSONL lives in a directory named after the parent session file without its `.jsonl` suffix. In-memory sessions have no durable history.

## Agent types

- `general` (default) starts a fresh task.
- `explorer` investigates a question. `reviewer` checks changes. Both disable `edit` and `write` and instruct the agent to use Bash only for inspection. Shell access still permits writes.
- `fork` copies the parent conversation and system prompt. Use the task to explain what to do next.

Subagents share the parent's working directory unless given a different `cwd`. Coordinate edits to avoid conflicts. Models and thinking levels default to the parent's settings. A tool argument takes precedence over the agent definition.

## Custom agents

Put a Markdown file in `~/.pi/agent/agents/` or a trusted project's `.pi/agents/`. Project definitions override user definitions, which override built-ins. The name `fork` is reserved.

```markdown
---
name: test-planner
description: Identify missing regression cases for a proposed change.
tools: read, bash, send_message
model: inherit
effort: high
---

Read the tests and their callers. Suggest a minimal reproduction and the assertions that would have caught the bug. Leave the working tree unchanged.
```

The supported Claude Code frontmatter subset includes required `name` and `description`, plus optional `tools`, `disallowedTools`, `model` and `effort`. Use Pi tool names and model IDs. Tool lists accept comma-separated names or YAML arrays. The Markdown body adds instructions to the fresh session's system prompt.

A child can only narrow the parent's tool set. In ordinary Pi sessions the plugin reloads file-backed extensions and skills identified by the parent's tools and commands. Hook-only extensions and inline SDK factories without a source path may be unavailable. EvoResearch supplies its own role-specific resources and permissions.

## Limits

Set these defaults in `~/.pi/agent/settings.json` or a trusted project's `.pi/settings.json`.

```json
{
  "@zaberko/pi-subagents": {
    "maxConcurrent": 8,
    "maxDepth": 2
  }
}
```

All active descendants of one root share the limit. The root is at depth 0. A depth of 2 permits children and grandchildren. Spawns over either limit fail immediately. An idle child releases its slot.

## License

MIT
