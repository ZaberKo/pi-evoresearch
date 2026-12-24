# Subagents for Pi

Ask Pi to investigate, implement or review independent tasks in parallel. Each subagent has its own Pi session in the same Node.js process. Results return to the conversation that started the task.

## Install

Use the Node.js edition of Pi 1.10 or later in the 1.x series. EvoResearch includes this plugin. For standalone use, disable other extensions that provide the same tools and install the package.

```sh
pi install npm:@zaberchann/pi-subagents
```

To install from source, run these commands from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm --filter @zaberchann/pi-subagents build
pi install ./packages/subagents
```

## Use

Try “Have an explorer trace the login flow and a reviewer check the latest diff. Summarize their findings.”

The compact list below the editor shows up to three running direct children. `(+2)` means two descendants, including finished tasks.

With the editor empty, press **↓** to select a task and **Enter** to expand the tree. Use `/subagents` to open the full-screen tree directly, even after all tasks finish. Select a task with ↑ or ↓ and press Enter again to read its conversation. Click to select or double-click to open. Typing returns to the editor. You can still open tasks with the mouse without losing your draft.

The expanded list shows up to nine tasks. Use ↑ and ↓ to scroll. PgUp and PgDn still scroll Pi’s chat. Both views show branches with the most recently started tasks first. Full screen lets you page through the entire tree. Each full-screen row shows a task’s status icon, title, type, ID and elapsed time. When space is short, it omits the time first, then the type. The conversation header shows the full details.

Press **Esc** to return from the conversation or stop menu to the task tree. Press **Esc** in the tree to return to the compact list. It disappears when no tasks are running. At 104 columns or wider, the full-screen view shows the task tree and conversation side by side at equal widths.

- Use ↑ and ↓ to select a task. Press Enter to read its conversation, then ↑ and ↓ to scroll line by line. Tab switches panes. Use PgUp and PgDn to scroll the active pane.
- Scroll up to pause automatic scrolling. Click **Jump to latest message** (**Latest** when space is short) or press Ctrl+End to resume following. When both panes are visible, Ctrl+Home and Ctrl+End work from either one. The scrollbar follows Pi’s `fullscreenScrollbar` setting and can be dragged. Use Pi’s tool shortcut (Ctrl+O by default) to expand tool output and long subagent messages. Reports and messages longer than seven wrapped lines show the first six lines by default.
- In the task tree, press **S** to choose which tasks to stop. Select a branch or all running tasks with ↑ and ↓, then press Enter to confirm. Stopping a running task also stops its descendants and notifies its parent.

Ask the parent agent to send follow-up instructions.

| Tool | Behavior |
| --- | --- |
| `subagent_spawn` | Start one task. Requires `description` and `task`. Optional `agent_type`, `model` and `effort`. Returns the six-character `id` and `status` as JSON. |
| `subagent_status` | List direct children as a JSON array. Supply `id` for labelled text with the latest result in `<result>` tags when available. |
| `send_message` | Send `message` to a direct parent or child by `id`. Set `wait` to wait for the first new message or result from that agent. The default is 0 seconds. |
| `subagent_wait` | Return the first available message or result, or a JSON array of IDs and statuses if none are running or the wait expires. Set `ids` to limit the selection. `wait` defaults to 60 seconds. |
| `subagent_stop` | Stop a child and its descendants by `id`. Returns after all have stopped, with no separate notification. History remains readable. |

Both waits accept finite, non-negative seconds. Use 0 for an immediate return. A timeout leaves the task running. Busy recipients process messages after their current task unless already waiting for a reply. Messaging an idle, failed or interrupted child continues its session. Stopped children stay stopped.

Switching conversations with `/new`, `/resume` or `/fork` leaves tasks in saved sessions running. Return to the original session to receive pending results. Cancelling a parent reply with Esc leaves its children running. Quitting Pi interrupts unfinished work. Each child JSONL lives in a directory named after the parent session file without its `.jsonl` suffix. In-memory sessions have no durable history.

## Agent types

- `general` (default) starts a fresh task.
- `explorer` investigates a question. `reviewer` checks changes. Both disable `edit` and `write` and instruct the agent to use Bash only for inspection. Shell access still permits writes.
- `fork` copies the parent conversation and system prompt. Use the task to explain what to do next.

The first message tells each subagent its ID, its parent's ID and that its final response goes to the parent. A fork is also told to use the copied conversation as context for its task.

Subagents share the parent's working directory. Coordinate edits to avoid conflicts. Models and thinking levels default to the parent's settings. A tool argument takes precedence over the agent definition.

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

The supported Claude Code frontmatter subset includes required `name` and `description`, plus optional `tools`, `disallowedTools`, `model` and `effort`. Omit `effort` or pass `null` to use the agent’s configured level. If unset, it inherits the parent’s level. Only `model` accepts `inherit`. Use Pi tool names and model IDs. Tool lists accept comma-separated names or YAML arrays. The Markdown body adds instructions to the fresh session's system prompt.

A child can only narrow the parent's tool set. In ordinary Pi sessions the plugin reloads file-backed extensions and skills identified by the parent's tools and commands. Hook-only extensions and inline SDK factories without a source path may be unavailable. EvoResearch supplies its own role-specific resources and permissions.

## Limits

The defaults below apply without a configuration file. To override them, create `~/.pi/agent/subagents.json` or a trusted project's `.pi/subagents.json`. Project settings override individual global fields.

```json
{
  "maxSubagents": 8,
  "maxDepth": 2
}
```

- `maxSubagents` counts running subagents across all levels of one root session. The root and idle subagents do not count. At the limit, starting or reactivating a subagent fails immediately.
- `maxDepth` counts levels from the root (0). The default allows children and grandchildren. Agents at the limit have no `subagent_spawn` tool, including forks. Set this to 0 to disable spawning.

## License

MIT
