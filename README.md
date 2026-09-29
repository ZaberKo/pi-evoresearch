# pi-evoresearch

Population research inside [Pi](https://github.com/earendil-works/pi). A **Researcher** proposes improvements to your project; each **Worker** implements one proposal in its own Git branch and worktree; a **Reviewer** checks the implementation before full experiments run.

Describe the goal, research method, modification scope and evaluation procedure in `research.md`, and define the measurement schemas and optimization directions in `research_spec.json`. Follow the population in Pi's TUI or its inheritance tree in a local dashboard, inspect Agent conversations, and guide the Researcher while it works.

[中文使用指南](docs/cn/USAGE.md) · [Architecture](docs/cn/ARCHITECTURE.md) · [Commands and tools](docs/cn/COMMANDS.md) · [Configuration](docs/cn/CONFIGURATION.md)

## Install

Requirements: Node.js **22.19+**, pnpm, Git, and Pi with a working model. Research starts inside the Pi TUI with `/evoresearch start`; the extension uses the host Pi SDK (tested with **0.87.0**) and reuses your enabled [nicobailon/pi-subagents](https://github.com/nicobailon/pi-subagents) Pi plugin (tested with **0.70.1**). It does not bundle or patch that plugin.

In this checkout:

```sh
pnpm install
pnpm build
pi install npm:pi-subagents   # Skip if already installed and enabled
pi install /absolute/path/to/pi-evoresearch
```

Then start a new Pi session in the project you want to improve:

```sh
cd /absolute/path/to/your-project
pi
```

Run `/evoresearch help` to confirm loading. Install the whole package so Pi discovers both the extension and preparation skill. User-level and project-level (`pi install -l`) installation are supported; the runtime explicitly supplies its required bridge to research assistants. See [installation and debugging](docs/cn/DEVELOPMENT.md) for details and troubleshooting.

## Prepare and start

Use `/skill:prepare-evoresearch` with your goal, allowed changes and evaluation requirements. You may first use `/skill:create-evoresearch-domain` to create a reusable domain directory with `PREPARE.md` and linked documents and scripts, then supply that directory to preparation. See the [PREPARE.md template](skills/create-evoresearch-domain/assets/PREPARE_template.md) and the [PyTorch reference domain](examples/domain-preparation-guide/pytorch-training-optimization/PREPARE.md), which also supplies a latency-measurement module.

The skill creates an `evo-baseline-<commit>` branch (`<commit>` is the abbreviated original HEAD), prepares and verifies an evaluation API/command, writes `research.md` and `research_spec.json`, and runs a full baseline evaluation. It commits the prepared code, task files and baseline evidence together. It does not start research automatically.

Review the generated files, then run:

```text
/evoresearch start
```

`start` reads `research.md` in the current directory and automatically checks the baseline branch, clean worktree, committed evidence, schemas and result arithmetic before starting model calls. `/evoresearch check` runs those checks separately without an LLM or experiment. The starting commit and baseline results are frozen for this Research.

Each accepted proposal creates a separate Worker. It commits the implementation and the original assignment, requests review, and can run formal `background_bash` experiments only after the Reviewer approves that exact commit. Several repetitions may run without intermediate commits; all artifacts stay in their allocated `run-<n>/` directories. Before revising an unsatisfactory implementation, the Worker preserves its runs in a separate evidence commit. Any new commit requires fresh approval before another experiment, including an evidence-only commit. The Worker commits all final artifacts (large files through Git LFS) and `result.json`, then passes its report to `complete_worker`, which validates results and writes and commits `report.md`; completion does not add another approval gate. The Researcher can build on completed Workers while others continue working.

## Watch and guide research

```text
/evoresearch view
/evoresearch dashboard
```

- **TUI:** Three full-terminal pages: **Agents** shows the Researcher, active Workers and their current Reviewers; **Population** shows baseline and all Workers; **Settings** groups read-only configuration. Use ←/→ or 1–3. Enter opens a selected Agent; in Population, Enter opens details, **c** opens its conversation and **r** opens review history. Status colors follow the Pi theme. Mouse clicks and wheel scrolling work inside the panel in both Pi modes; leaving the panel restores host mouse behavior.
- **Researcher chat:** Select Researcher in Agents and press Enter to browse its conversation, then Enter to enable input or Ctrl+N to toggle it. Clicking the grey input box also enables it; clicking its top border returns to browsing. Enter sends or steers when busy; Pi's configured follow-up key queues a message. Esc leaves editing, then returns from the conversation to the tree. Worker and Reviewer conversations are read-only. Native Pi components display subagent tools and messages inside the owning conversation.
- **Ordinary Pi:** Esc from a top-level page closes the panel. Use built-in commands such as `/model` and `/reload` there. The Researcher panel supports loaded plugin commands, skills and file completion, but does not embed every built-in command.
- **Dashboard:** open the command's complete authenticated URL. No Vite command or second terminal is needed. Agents is the default page, with a delegation canvas and role conversations; Population holds candidate evidence and links to saved sessions. Results supports metric selection and hover cards. Activity includes recorded-state history, which is not a complete live-execution replay. Keep the link private.

Interactive start opens Agents automatically. Press Esc from a top-level page to return to ordinary Pi while research continues; use `/evoresearch view` to reopen it.

See [TUI controls](docs/cn/USAGE.md#3-使用-tui) and [chart/context semantics](docs/cn/UI.md). Closing a panel or browser leaves research running inside its owning Pi process. **Keep that Pi running.** Exiting it stops its Agents and managed experiments.

Useful commands:

```text
/evoresearch pause     # Stop new proposals; accepted Workers finish
/evoresearch resume    # Read research.md; resume dispatch, or retry a failed Researcher when limits are unchanged
/evoresearch compact   # Custom Researcher compaction at a safe boundary
/evoresearch check     # Read research.md; validate and reconcile this project; warn about interrupted research
/evoresearch start     # Read research.md; choose new / load saved progress; reject an already-running project
/evoresearch stop      # Stop roles and managed processes safely; keep Pi open
```

Changing limits in `research.md` does not reset spent budget or change the task's objectives, evaluation or baseline. `resume` applies those limit changes. If the Researcher fails, fix the reported cause and use `resume` without changing limits to create a fresh Researcher after the old one finishes cleanup. Its prior session stays available; Workers keep running. A failed Researcher can be retried even with exhausted budgets; existing pauses stay in effect. Once it is ready, use `resume` again to resume dispatch, or edit limits in `research.md` and `resume` to apply them and resume. Recovery preserves records and marks interrupted Workers for a Researcher decision; it does not automatically resume training.

## Models and limits

Research Agents use Pi's credentials and providers. Without a role override, they use the Pi model and thinking defaults frozen at research start; later `/model` changes do not affect the background research. User extensions and skills load for each role, within the [documented integration boundaries](docs/cn/SUBAGENTS.md).

The native `subagent` tool handles ordinary assistants. Only the Researcher receives the bundled `research-explorer`, which investigates implementations and experimental evidence across Workers without editing. Upstream assistants named `worker`, `reviewer` and `researcher` are separate from the framework's population roles; they do not create proposals or formal experiments.

- Global settings: `~/.pi/agent/evoresearch/config.jsonc` or `config.json`.
- Project settings: `<your-project>/.pi/evoresearch/config.jsonc` or `.pi/evoresearch/config.json`.
- Keep one file at each location. Comments and trailing commas belong in `.jsonc`. Annotated fields: [examples/example_config.jsonc](examples/example_config.jsonc).
- Research limits: `max_concurrent_workers` defaults to 8 when omitted; `max_parallel_evaluations` defaults to that Worker limit when omitted or null. `max_proposals`, `max_walltime` and `evaluation_timeout_seconds` are optional task YAML limits.

For example, user-level config containing `{"llm":{"max_concurrent_requests":4}}` gives each Research a default limit of four concurrent managed model requests. Project config can override it; Researches do not share a combined limit. Long shell experiments release model slots; unfinished Workers still count toward `max_concurrent_workers`. CPU/GPU arrangements belong in the task and assignments, not a framework resource allocator. Formal experiments wait in submission order when their concurrency limit is full; the queued task starts automatically, and execution timeouts start only when the command runs.

`PI_CODING_AGENT_DIR` replaces `~/.pi/agent` when set. `/evoresearch config` shows applied settings; configuration is fixed when a research is created. File edits apply only to new researches. See [configuration](docs/cn/CONFIGURATION.md) for role overrides and when changes take effect.

## Results and storage

Baseline evidence is in `evo-baseline-<commit>/`. Each Worker writes to `evo-<worker-id>/` inside its own worktree:

```text
assignment.md        Proposal and execution instructions
report.md            Findings, evidence and optional follow-up ideas
result.json          primary, auxiliary and selected_runs
run-1/metrics.json   First formal execution's measurements
run-2/…              Further runs, including failed attempts
```

Results use all successful runs of the final implementation: one run keeps its values; repeated successes use arithmetic means for primary and complete numeric auxiliary observations. Other observations retain their JSON/text evidence. Failed runs and older implementations are excluded. The framework validates selected measurements and recomputes numeric aggregates before ranking.

Pareto comparison uses every primary objective's explicit `min`/`max` direction, including the baseline. It does not infer extra acceptance constraints from prose. Baseline file checks validate selected evidence but cannot prove historical exit status; the preparation Agent must verify successful, complete measurement.

Coordination records live in `~/.pi/agent/evoresearch/state.sqlite`; conversations use Pi's native sessions. Reports, selected measurements and run artifacts are committed to Git, with large artifacts stored through Git LFS (`evoresearch check` verifies Git and Git LFS are installed and configured, and validates committed LFS pointers using Git LFS). See [storage and recovery](docs/cn/STORAGE.md) and [context handling](docs/cn/CONTEXT.md).

## Develop and update

Local installation references this checkout. After runtime changes, build and restart the owning Pi; `/reload` does not compile or upgrade a running research coordinator. For dashboard-only changes, `pnpm build:web` followed by a browser refresh is enough.

For dashboard development without Pi, model calls or training:

```sh
pnpm dev:fixtures
```

One command starts disposable demo data and Vite. Open its complete printed URL; frontend edits update automatically, and Ctrl+C closes both services.

See [development commands](docs/cn/DEVELOPMENT.md) and [tests](docs/cn/TESTING.md). Linux/WSL has real process/TUI coverage; macOS needs real-device validation. Windows automatically uses a Job Object for ProcessGuard descendants when available, falling back to best-effort cleanup with a warning. Windows kernel behavior still needs real-device validation.
