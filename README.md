# pi-evoresearch

A Pi extension for exploring improvements to a project through a population of code changes. Describe the goal, metrics and edit boundaries in `research.md`; a **Researcher** proposes changes, each **Worker** implements one proposal in its own Git branch and worktree, and a **Reviewer** checks the implementation before full experiments run.

Follow progress in Pi's TUI or a local dashboard. Compare results, inspect each Agent's conversation, and give the Researcher new instructions as it works.

[中文使用指南](docs/cn/USAGE.md) · [Command reference](docs/cn/COMMANDS.md) · [Configuration](docs/cn/CONFIGURATION.md)

## Install

Requirements: Node.js **22.19+** with `node:sqlite`, pnpm, Git, and an installed Pi with a working model. This checkout uses Pi **0.85.1** and includes pi-subagents **0.19.0** for research Agents.

In the plugin checkout:

```sh
pnpm install
pnpm build
pi install /absolute/path/to/pi-evoresearch
```

Then start a new Pi session **in the project you want to improve**:

```sh
cd /absolute/path/to/your-project
pi
```

Run `/evoresearch help` to check that the extension loaded. Install the whole package as above so both its extensions and preparation skill are available.

Linux and macOS have managed process cleanup; macOS still needs validation on a real Mac. Windows runs in best-effort mode with Pi's configured shell or Git Bash. Forced termination can leave processes behind on Windows; Job Objects and native Windows validation remain pending. See [platform and installation details](docs/cn/DEVELOPMENT.md).

## Usage

### 1. Prepare your project

Run `/skill:prepare-evoresearch` in Pi, with a description of your goal, what may change, and how to judge results. Optionally supply a domain preparation guide, such as the [PyTorch training optimization example](examples/domain-preparation-guide/pytorch-training-optimization.md).

The skill creates an `evo-prepare-<short-name>` branch, adapts the project's evaluation API and command, smoke-tests it, commits the prepared code, and writes and commits `research.md` in the project root. It does **not** start research automatically.

Review `research.md` before starting. It defines the baseline commit, proposal strategy, primary objectives, auxiliary observations, edit scope and evaluation method. Optional `max_workers`, `max_proposals` and `max_walltime` limits belong here. You can also prepare the project yourself using the [research template](skills/prepare-evoresearch/assets/research_template.md).

### 2. Check and start

In Pi's ordinary input editor:

```text
/evoresearch check research.md
/evoresearch start research.md
```

`check` validates the task file and repository references without calling an LLM or running experiments. `start` creates a Research and begins model calls; Workers may run the project's experiments. Keep this Pi process running.

### 3. Watch results and guide the Researcher

```text
/evoresearch view
/evoresearch dashboard
```

- **TUI:** F1 shows the population tree and the selected Worker's primary objectives and auxiliary observations. Use ↑/↓ to select a Worker, Enter to read its conversation, and F7 to inspect its reviews. PgUp/PgDn scroll the metric details on F1.
- **Talk to the Researcher:** F2 opens its conversation. Enter sends a message (**steer** when busy); Pi's follow-up shortcut queues it until current work ends. The default is Alt+Enter on Linux/macOS, Ctrl+Q on Windows/WSL; the panel shows your configured key. Steer does not kill a running experiment.
- **Browse conversations:** on the Researcher page, F10 switches between editing and browsing. In browse mode, PgUp/PgDn scroll history and Ctrl+End follows the latest message; in edit mode these keys keep their native editor behavior. Ctrl+T toggles thinking visibility, following Pi's binding.
- **Inspect context:** F9 switches a role's conversation between history and retained context; F8 loads earlier saved messages when available. Worker and Reviewer conversations are read-only.
- **Return to ordinary Pi:** Esc closes the panel. Use Pi's `/model` and `/reload` commands there. The Researcher panel supports loaded plugin commands, skills and file completion, but does not embed every built-in Pi command.
- **Dashboard:** use the URL opened or printed by the command. No Vite or second terminal is needed. It provides the population tree, metric charts and role conversations. Keep its authenticated link private.

See the [TUI usage and keyboard guide](docs/cn/USAGE.md#3-使用-tui) for all panel controls and the distinction between native Pi behavior and extension shortcuts.

### 4. Pause, reconnect and adjust limits

| Command | Use |
|---|---|
| `/evoresearch pause` | Stop accepting new proposals; already accepted Workers continue to finish |
| `/evoresearch resume` | Allow proposals again, subject to the remaining budget |
| `/evoresearch budget research.md` | Apply edited task limits without changing the research goal or resetting spent budget |
| `/evoresearch compact` | Compact only the Researcher's context, after its current operation finishes |
| `/evoresearch attach` | List saved Research IDs |
| `/evoresearch attach <research-id>` | Connect to an existing Research, recovering its coordinator if needed |
| `/evoresearch detach` | Disconnect this Pi's view from the Research |

Closing a panel or browser, or detaching, leaves research running **inside the Pi process that owns it**. Exiting that Pi stops its Agents and managed experiments. Reattaching restores records; it does not automatically resume interrupted training. Inspect interrupted Workers with the Researcher before continuing.

## Models and settings

No separate API credentials are needed. Research Agents use Pi's credentials and available providers. Unless you set a role override, they follow the connected Pi's model and thinking selection. Change `/model` in the ordinary Pi editor to affect subsequent requests; an active response finishes with its existing model.

| File | Purpose |
|---|---|
| `~/.pi/agent/evoresearch/config.json` | Global model, LLM concurrency and context settings |
| `<your-project>/.pi/evoresearch.json` | Project settings |
| `<your-project>/research.md` | Research goal, evaluation rules and task limits |

If `PI_CODING_AGENT_DIR` is set, the global configuration is at `$PI_CODING_AGENT_DIR/evoresearch/config.json` instead.

For example, limit concurrent model requests globally:

```json
{
  "llm": { "max_concurrent_requests": 4 }
}
```

Long shell experiments do not occupy a model request slot. This setting is separate from `max_workers`, which limits unfinished Workers. Run `/evoresearch config` to inspect settings; see [configuration and reload behavior](docs/cn/CONFIGURATION.md) for per-role overrides and applying changes.

## Find code, reports and results

Each Worker has a branch named `evo-<worker-id>` and its own worktree. Inside that worktree, its files are grouped under:

```text
evo-<worker-id>/
  assignment.md       Proposal and execution instructions
  report.md           Final findings and possible follow-up ideas
  result.json         Validated aggregate result
  run-1/metrics.json  Measurements from the first execution
  run-2/…             Further executions and their evidence
```

The Worker commits its report and result before completion. Failed runs and results from older implementations do not contribute to the final scores; successful repetitions of the final implementation are averaged. Ancestor reports remain under their own Worker IDs.

The framework keeps coordination records in `~/.pi/agent/evoresearch/state.sqlite` and conversations in Pi's native session files. Both follow `PI_CODING_AGENT_DIR` when set. Find the actual worktree and evidence paths through the TUI or dashboard. See [storage](docs/cn/STORAGE.md) and [context](docs/cn/CONTEXT.md).

## Update or develop locally

A local installation points to this checkout, so it only needs to be installed once. After source changes, run `pnpm build` and restart the owning Pi to load updated runtime code; `/reload` does not compile or replace an already running research coordinator. Restarting interrupts active work. For dashboard-only changes, run `pnpm build:web` and refresh the browser.

To try the dashboard with disposable demo data, without Pi or model calls:

```sh
pnpm dev:fixtures
```

This single command starts the demo API and Vite. Open its **complete printed URL**, including the authentication fragment. Frontend edits update automatically; Ctrl+C closes both services.

See [installation, rebuilding and debugging](docs/cn/DEVELOPMENT.md), [plugin compatibility](docs/cn/SUBAGENTS.md#如何与其他插件共存), and [test coverage](docs/cn/TESTING.md). For the standalone CLI, run `node dist/cli.js help` from the built checkout.
