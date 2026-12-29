# Subagents for Pi

## [0.1.4]

- On Pi 1.11 and later, standalone subagents release their model runtime on shutdown or startup failure. Host-provided runtimes remain available to other sessions.

## [0.1.3]

- `subagent_stop` no longer sends a duplicate completion that could block a subsequent review. Manual stops still notify the parent.
- Return only `id` and `status` on spawn and when a wait yields no message. List subagents as JSON. Single-agent queries preserve Markdown inside `<result>` tags.
- Subagent limits now use `subagents.json`. If you configured them in `settings.json`, move the contents of `@zaberchann/pi-subagents` into `subagents.json` in the same directory. Rename `maxConcurrent` to `maxSubagents`. The defaults remain 8 running subagents and 2 levels of delegation.
- Agents at `maxDepth` no longer receive the `subagent_spawn` tool. Set `maxDepth` to 0 to disable delegation from the root session.

## [0.1.2]

- Keep the package version in sync with EvoResearch 0.1.2. No runtime changes.

## [0.1.1]

- Expose each subagent’s creation order to the host scheduler and preserve it across follow-ups and session resumes.
- In full screen, show each task on one row with its status icon, title, type, ID and elapsed time, and count tasks in every state.
- Mute the titles of idle and stopped tasks.
- Size the columns below the editor to their content, so titles are no longer shortened while space is free.
- Highlight the rule above the active pane.
- Add a draggable scrollbar to conversations that follows Pi’s `fullscreenScrollbar` setting. It replaces the position and following labels in the header.
- Name the task in the stop menu and put the number of affected tasks first.
- Split the full-screen view into two equal panes.
- Adapt to narrow terminals: drop key hints one at a time and keep Esc, add columns only while titles have room, and show state names for every count or for none.
- Fix the selection highlight ending early on shortened titles.
- Fix Ctrl+Home and Ctrl+End doing nothing while the task tree has focus beside the conversation.
- Hide the agent IDs and added instructions around a task in every conversation, including those with host instructions.
- Keep task titles on one line, so completion messages no longer show part of the title as the result.
- Tell each subagent that its final response goes to its parent, and tell forks how to use the copied conversation.
- Report when a subagent finishes without a final response.
- List the available agent types, including `fork`, under a heading in the `subagent_spawn` description.
- Explain how to fix unknown agent types, models and IDs in tool errors.
- Fix missing borders and broken rows while scrolling a conversation in terminals such as Rex.

## [0.1.0]

- Delegate tasks to independent Pi sessions or fork the current conversation.
- Exchange messages, wait for results and continue earlier sessions.
- Inspect nested tasks and conversations in the terminal with `/subagents`.
