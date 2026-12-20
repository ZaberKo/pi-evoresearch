![evoresearch — Population research inside Pi](docs/assets/evoresearch-banner.svg)

# pi-evoresearch

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)](tsconfig.json)

**English** | [简体中文](README.zh-CN.md)

Population research inside [Pi](https://github.com/earendil-works/pi). A **Researcher** proposes improvements to your project; each **Worker** implements one proposal in its own Git branch and worktree; a **Reviewer** checks the implementation before full experiments run.

Describe the goal, research method, modification scope and evaluation procedure in `research.md`, and define the measurement schemas and optimization directions in `research_spec.json`. Follow the population in Pi's TUI or a local dashboard, inspect Agent conversations, and guide the Researcher while it works.

[中文使用指南](docs/cn/USAGE.md) · [PyTorch + Docker 快速上手](examples/nas-guide.md) · [Architecture](docs/cn/ARCHITECTURE.md) · [Commands and tools](docs/cn/COMMANDS.md) · [Configuration](docs/cn/CONFIGURATION.md)

## Install

Install Node.js, pnpm, Git with Git LFS, and [Pi](https://pi.dev/) with a working model before installing this extension.

> [!IMPORTANT]
> **Windows** — EvoResearch requires Bash to run research commands and experiments. [Git for Windows](https://gitforwindows.org/) includes Git Bash. You can start Pi from PowerShell, but research agents cannot use Pi’s `powershell` tool. Regular Pi sessions are unaffected.

Install the system prerequisites and recommended command-line tools to help Agents work effectively. For example, on Debian/Ubuntu:

```sh
sudo apt update
sudo apt install git git-lfs build-essential python3 curl ca-certificates \
    ripgrep jq fd-find less tmux
git lfs install
```

`ripgrep`, `jq`, `fd-find` and `less` help Agents search files, process JSON and inspect logs; `tmux` is useful for persistent SSH sessions. Debian/Ubuntu names the `fd` executable `fdfind`.

The extension uses your enabled [nicobailon/pi-subagents](https://github.com/nicobailon/pi-subagents) plugin.

In this checkout:

```sh
pnpm install
pnpm build
pi install npm:pi-subagents   # Skip if already up to date and enabled
pi install npm:pi-web-access # Optional: web search and webpage reading
pi install /absolute/path/to/pi-evoresearch
```

Then start Pi in the project you want to improve:

```sh
cd /absolute/path/to/your-project
pi
```

Run `/evoresearch help` to confirm loading. Install the whole package so Pi discovers both the extension and preparation skills. See [installation and troubleshooting](docs/cn/DEVELOPMENT.md) for project-level installation and dependency details.

## Prepare and start

Use `/skill:prepare-evoresearch` with your goal, allowed changes and evaluation requirements. It creates an `evo-baseline-<commit>` branch, prepares and verifies the evaluation interface, writes `research.md` and `research_spec.json`, runs a full baseline evaluation, and commits the prepared project and evidence.

For reusable preparation guidance, use `/skill:create-evoresearch-domain` to create a domain directory, then supply it to preparation. See the [PREPARE.md template](skills/create-evoresearch-domain/assets/PREPARE_template.md) and the [PyTorch](examples/domain-preparation-guide/pytorch-training-optimization/PREPARE.md) and [JAX/NVIDIA GPU](examples/domain-preparation-guide/jax-training-optimization/PREPARE.md) reference domains.

Review the generated files, then run:

```text
/evoresearch start
```

`check` and `start` locate the Git repository from Pi’s current working directory and read `research.md` at its root. `start` checks the baseline, clean worktree, committed evidence, measurement schemas and required plugins before starting research. Use `/evoresearch check` to validate preparation separately without model calls or experiments. The starting commit and baseline results are frozen for this research.

Each accepted proposal creates a Worker. It commits its implementation and assignment, then requests review. Formal experiments require approval of the implementation; the framework automatically commits each run's outputs when worktree checks pass, preserving that approval for repeated measurements. Worker-created commits require fresh review. On completion, the framework validates measurements, generates `result.json` and commits it with `report.md`. The Researcher can build on completed Workers while others continue working; Workers may abandon unpromising directions with a report. See [role collaboration](docs/cn/ARCHITECTURE.md) and [evidence rules](docs/cn/TASKS.md).

## Watch and guide research

Interactive `start` attaches to the research and opens its TUI. Use `/evoresearch view` to reopen it or `/evoresearch dashboard` to print the dashboard URL, then open that link in your browser.

- **TUI:** Agents shows role activity and conversations; Population shows the baseline and Workers; Settings shows configuration. Switch pages with ←/→ or 1–3. Enter opens the selection; Esc returns to ordinary Pi.
- **Researcher chat:** Open the Researcher conversation, then press Enter or Ctrl+N to enable input. Send guidance while research runs. Worker and Reviewer conversations are read-only.
- **Dashboard:** Open the command's complete authenticated HTTPS link. Browse Agents, Population, Results and Activity, compare metrics, inspect evidence and view recorded history. The default self-signed certificate causes a browser warning. Keep the link private.

The Supervisor runs independently in the background. Closing the panel, browser or frontend Pi leaves research running. To reconnect from another Pi, run `attach` in the same Git checkout. The local `.evoresearch/<research_id>/` directory must exist even when you supply the ID. Each research allows one attached Pi, so detach or quit the previous Pi first. Stopped research opens read-only.

```text
/evoresearch help                   # Show command help
/evoresearch check                  # Validate preparation and required plugins
/evoresearch migrate-db                # Back up and upgrade the saved SQLite database
/evoresearch start [user_prompt]    # Start fresh or fork a stopped research
/evoresearch attach [research_id]   # Choose a research, or connect by ID
/evoresearch detach                 # Disconnect; background research continues
/evoresearch view                   # Open the attached research's TUI
/evoresearch dashboard              # Open the attached research's dashboard
/evoresearch pause                  # Pause new role dialogue and summary requests
/evoresearch resume                 # Resume and apply task limit changes
/evoresearch stop                   # Stop roles and managed processes; keep Pi open
/evoresearch clean                  # Choose stopped research and permanently remove its local files and Git data
```

Run `/evoresearch clean` after stopping all research in the project. Choose one run or all runs, then review the deletion summary. With one run, Pi goes straight to confirmation. If this Pi is attached to a selected run, cleanup detaches it and closes its dashboard before deleting files. If another Pi is attached, run `/evoresearch detach` there first.

**`clean` deletes uncommitted and ignored files in the selected directories**, Worker branches, archived run refs and exclusive local Git LFS objects. Baselines, SQLite records and Pi sessions remain. After cleanup, you can no longer attach to the research or fork it.

**Recovery only.** If an error explicitly requests `/evoresearch force-unlock <research_id>`, first verify that all Git, shell and experiment processes from that research have stopped. Run the suggested command in interactive Pi to confirm, then retry the blocked command. This does not stop processes or delete files.

`pause` blocks new dialogue and summary requests from Researcher, Worker and Reviewer. Requests already sent, tools and background experiments can finish. Plugins handle their own model requests. `resume` continues the current sessions, including active Agents waiting after an API error, and can apply changed limits in `research.md` without resetting spent budget. Researcher errors pause the research; fix the cause before resuming. Proposal and time budgets only limit new Workers. To continue a stopped research, use `start` and choose it as the source of a fork. The fork has its own budget and event history and can inspect the source's saved Workers and runs. The source stays stopped.

When the source has a saved Researcher conversation, choose **Continue from summary** (the default) or **Continue with original conversation**. The latter copies the saved history into the new session and continues at the recorded conversation position without a startup summary.

Append optional text after `start`, for example `/evoresearch start First investigate caching, then compare iteration depths.` It becomes part of the Researcher's first user message for a new research or fork. Quotes, backslashes and line breaks are preserved; extra quoting is unnecessary. Omit it to start without an additional message.

See [TUI controls and usage](docs/cn/USAGE.md), [command behavior](docs/cn/COMMANDS.md) and [dashboard views](docs/cn/UI.md).

## Plugin compatibility

Research roles load Pi tools, skills, hooks and providers in separate processes, subject to role permissions. They run without an interactive UI: plugins that ask for input must handle UI unavailability and cancellation. Dialogs and widgets are not forwarded to the TUI or Dashboard.

Roles can use pi-subagents for ordinary assistants; these are separate from population Workers. The Researcher also has a bundled read-only `research-explorer` for investigating implementations and experimental evidence. See [plugin integration and headless behavior](docs/cn/SUBAGENTS.md).

## Models and limits

Research Agents use Pi's credentials and providers. By default, they inherit the Pi model and thinking settings captured at research start; later `/model` changes do not affect background research.

Set global defaults in `~/.pi/agent/evoresearch/config.jsonc` and project overrides in `<your-project>/.pi/evoresearch/config.jsonc`. Either location also accepts `config.json`; keep only one file per location. `PI_CODING_AGENT_DIR` replaces `~/.pi/agent` when set.

A minimal configuration with optional role overrides (replace model placeholders with models available in Pi, or omit `roles` to inherit Pi defaults):

```jsonc
{
  "worktree_gc": { "enabled": true, "keep_last": 50 },
  "llm": {
    "max_concurrent_requests": 4, // Per research; null means unlimited
    "request_timeout_seconds": 600, // Excludes queue time
  },
  "roles": {
    "researcher": { "model": "provider/research-model", "thinkingLevel": "high" },
    "worker": { "model": "provider/coding-model", "thinkingLevel": "high" },
    "reviewer": { "model": "provider/review-model", "thinkingLevel": "high" },
  },
}
```

The LLM concurrency limit covers dialogue and summaries from Researcher, Worker and Reviewer. Each `start` reads the current role, LLM and worktree cleanup settings, including when starting a fork. Pause and resume use the settings captured at start.

Worker and experiment limits belong in `research.md` YAML, separately from model settings:

- `max_concurrent_workers`: unfinished Workers; defaults to 8.
- `max_parallel_evaluations`: simultaneous formal experiments; defaults to the Worker limit.
- `max_proposals`, `max_walltime`, `evaluation_timeout_seconds`: optional proposal, time and experiment limits.

Long shell experiments do not occupy model request slots. Limits apply independently to each research; CPU/GPU arrangements belong in the task and assignments. See the [annotated configuration](examples/example_config.jsonc), [configuration guide](docs/cn/CONFIGURATION.md) and [task limits](docs/cn/TASKS.md).

## Results and storage

Baseline evidence is in `evo-baseline-<commit>/`. Each Worker's records are in `evo-<worker-id>/` inside its own worktree:

```text
assignment.md       Proposal and execution instructions
report.md           Findings and supporting evidence
result.json         Aggregated results and selected runs
run-1/metrics.json  First formal run's measurements
run-2/…             Further runs, including failed attempts
```

By default, each research keeps the 50 most recently finished eligible Worker worktrees. Cleanup skips uncommitted work and unarchived outputs. Git removes ignored files such as caches with the checkout. Worker branches and run references remain available. Read a report with `git show <final_commit>:evo-<worker-id>/report.md`. Set `worktree_gc.enabled` to `false` to keep all checkouts.

Results aggregate eligible successful runs of the final implementation whose saved outputs remain in its Git history. Primary metrics and declared numeric auxiliary observations use arithmetic means; other observations retain their original values as lists. Pareto comparison includes the baseline and uses each primary objective's explicit `min`/`max` direction. See [measurement and aggregation rules](docs/cn/TASKS.md).

Coordination records live in `~/.pi/agent/evoresearch/state.sqlite`; conversations use Pi's native sessions. Reports, measurements and experiment artifacts are committed to Git, with large artifacts stored through Git LFS. See [storage and recovery](docs/cn/STORAGE.md).

## Develop and update

Local installation references this checkout; source updates do not require another `pi install`. To apply runtime updates:

1. Stop the research with `/evoresearch stop`. For a database upgrade, use the previous EvoResearch release to stop all research sharing that database and close the other Pi instances using it.
2. Run `pnpm pi-sync` in this checkout to install locked dependencies, check types and build.
3. Restart Pi. If prompted to upgrade the database, run `/evoresearch migrate-db` before attaching or starting research. The command prints the backup path on success. [Database upgrades](docs/cn/DATABASE.md#数据库迁移)

Restarting or reloading only the frontend Pi leaves an active background Supervisor unchanged. For dashboard-only changes, run `pnpm build:web` and refresh the browser. For dashboard development with demo data, use `pnpm dev:fixtures` and open its printed URL.

Use `pnpm dev:fixtures tui` for the terminal preview. Append `running`, `paused`, or `stopped` after `tui` or `dashboard` to choose a scene. Press Ctrl+C outside Researcher input to exit the preview.

Use `pnpm dev:fixtures-10k dashboard` or `pnpm dev:fixtures-10k tui` to preview the same scenes with 10,000 Workers. Each preview gets its own disposable database.

Standard and 10k previews reuse generated data from the Git-ignored `.evoresearch-fixtures/cache/` directory. Changes to fixture inputs rebuild the cache automatically. Append `--refresh-cache` to rebuild it on demand.

See [development](docs/cn/DEVELOPMENT.md) and [tests](docs/cn/TESTING.md) for debugging, dependencies and platform coverage. Windows runs with best-effort cleanup when Job Objects are unavailable; forced termination may leave descendant processes running. See [process cleanup limits](docs/cn/STORAGE.md).

### Delete old SQLite data

If EvoResearch reports that the database has no migration path, you can create a fresh database. Stop all research using it, exit Pi, and back up the database before deleting these files on a non-Docker installation:

```sh
pi_agent_dir="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
rm -f -- "$pi_agent_dir/evoresearch/state.sqlite" \
  "$pi_agent_dir/evoresearch/state.sqlite-wal" \
  "$pi_agent_dir/evoresearch/state.sqlite-shm"
```

This clears research records for all projects in that Pi agent directory; project files, Git branches and native Pi sessions remain.
