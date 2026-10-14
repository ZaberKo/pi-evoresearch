# pi-evoresearch

Population research inside [Pi](https://github.com/earendil-works/pi). A **Researcher** proposes improvements to your project; each **Worker** implements one proposal in its own Git branch and worktree; a **Reviewer** checks the implementation before full experiments run.

Describe the goal, research method, modification scope and evaluation procedure in `research.md`, and define the measurement schemas and optimization directions in `research_spec.json`. Follow the population in Pi's TUI or its inheritance tree in a local dashboard, inspect Agent conversations, and guide the Researcher while it works.

[中文使用指南](docs/cn/USAGE.md) · [PyTorch + Docker 快速上手](examples/nas-guide.md) · [Architecture](docs/cn/ARCHITECTURE.md) · [Commands and tools](docs/cn/COMMANDS.md) · [Configuration](docs/cn/CONFIGURATION.md)

## Install

Requirements: Node.js **22.19+**, pnpm, Git, and Pi with a working model. Research starts inside the Pi TUI with `/evoresearch start`; the extension uses the host Pi SDK (tested with **1.2.0**) and reuses your enabled [nicobailon/pi-subagents](https://github.com/nicobailon/pi-subagents) Pi plugin (tested with **0.78.0**). It does not bundle or patch that plugin.

Only the current Pi/plugin versions are supported; no compatibility layer is maintained for older releases.

In this checkout:

```sh
pnpm install
pnpm build
pi install npm:pi-subagents   # Skip if already up to date and enabled
pi install npm:pi-web-access # Web search and webpage reading for research Agents
pi install /absolute/path/to/pi-evoresearch
```

Then start a new Pi session in the project you want to improve:

```sh
cd /absolute/path/to/your-project
pi
```

Run `/evoresearch help` to confirm loading. Install the whole package so Pi discovers both the extension and preparation skill. User-level and project-level (`pi install -l`) installation are supported; the runtime explicitly supplies its required bridge to research assistants. See [installation and debugging](docs/cn/DEVELOPMENT.md) for details and troubleshooting.

## Prepare and start

Use `/skill:prepare-evoresearch` with your goal, allowed changes and evaluation requirements. You may first use `/skill:create-evoresearch-domain` to create a reusable domain directory with `PREPARE.md` and linked documents and scripts, then supply that directory to preparation. See the [PREPARE.md template](skills/create-evoresearch-domain/assets/PREPARE_template.md) and the [PyTorch](examples/domain-preparation-guide/pytorch-training-optimization/PREPARE.md) and [JAX/NVIDIA GPU](examples/domain-preparation-guide/jax-training-optimization/PREPARE.md) reference domains, which also supply latency-measurement modules.

The skill creates an `evo-baseline-<commit>` branch (`<commit>` is the abbreviated original HEAD), prepares and verifies an evaluation API/command, writes `research.md` and `research_spec.json`, and runs a full baseline evaluation. It commits the prepared code, task files and baseline evidence together. It does not start research automatically.

Review the generated files, then run:

```text
/evoresearch start
```

`start` reads `research.md` in the current directory and automatically checks the baseline branch, clean worktree, committed evidence, schemas and result arithmetic before starting model calls. `/evoresearch check` runs those checks separately without an LLM or experiment. Both also verify that the required pi-subagents plugin is installed and enabled for this project, with no conflicting copies. Plugin code and API validation run when role sessions load. The starting commit and baseline results are frozen for this Research.

Each accepted proposal creates a separate Worker. It commits the implementation and the original assignment, requests review, and can run formal `background_bash` experiments only after the Reviewer approves that exact commit. Several repetitions may run without intermediate commits; all artifacts stay in their allocated `run-<n>/` directories. Before revising an unsatisfactory implementation, the Worker preserves its runs in a separate evidence commit. Any new commit requires fresh approval before another experiment, including an evidence-only commit. The Worker commits all final artifacts (large files through Git LFS), then passes its report to `complete_worker`, which validates the measurements, generates `result.json` and commits it together with `report.md`; completion does not add another approval gate. The Researcher can build on completed Workers while others continue working. Workers may close an unpromising direction with `complete_worker({status: "abandoned", report})` without formal results. Measured completions use `status: "completed"`. The Researcher can cancel a single Worker with `stop_worker({worker_id, reason})`; capacity is released only after shutdown is confirmed. All Worker outcome notifications are batched after the Researcher finishes its current work.

Each new Reviewer starts an independent Pi session. Its first input contains an XML-delimited summary of the entire effective Researcher context at the fixed launch snapshot (including recent dialogue), plus a recent conversation excerpt selected using Pi’s `keepRecentTokens` boundary, followed by the current commit and assignment. Retained text, including tool results, is not shortened during serialization; if the complete input exceeds the model window minus `reserveTokens`, initialization reports the capacity problem instead of summarizing away recent dialogue. Researcher messages are reference text, not the Reviewer's own assistant/tool history; initialization does not use compaction. Shared background is cached per Worker in Supervisor memory and passed to role processes over IPC; no extra files, JSONL cache entries or database fields are created. It is released when the Worker finishes or the Supervisor exits. Reusing a Reviewer continues its own review history and adds only the current task; earlier review feedback is not automatically appended. Subsequent context compaction uses native Pi behavior.

## Watch and guide research

```text
/evoresearch attach    # Choose a research, or add its research_id
/evoresearch view
/evoresearch dashboard
```

- **TUI:** Three full-terminal pages: **Agents** shows the Researcher, active Workers and their current Reviewers; **Population** shows baseline and all Workers; **Settings** groups read-only configuration. Use ←/→ or 1–3. Enter opens a selected Agent; in Population, Enter opens details, **c** opens its conversation and **r** opens review history. Status colors follow the Pi theme, and the footer lists the keys available on the current page. The mouse follows Pi's TUI mode: Pi 1.0 defaults to fullscreen, where Pi delivers clicks and wheel scrolling to the panel, and drags use Pi's native selection and copy. With `tuiMode: "regular"` (or `pi --tui-mode regular`), the mouse stays with the terminal for text selection, copying and scrollback.
- **Researcher chat:** Select Researcher in Agents and press Enter to browse its conversation, then Enter to enable input or Ctrl+N to toggle it. In fullscreen mode, clicking the grey input box also enables it and clicking its top border returns to browsing. Enter sends or steers when busy; Pi's configured follow-up key queues a message. Esc leaves editing, then returns from the conversation to the tree. Worker and Reviewer conversations are read-only. Native Pi components display subagent tools and messages inside the owning conversation.
- **Ordinary Pi:** Esc from a top-level page closes the panel. Use built-in commands such as `/model` and `/reload` there. The Researcher input is delivered to its background session through the Supervisor; the panel does not embed every Pi command or plugin UI.
- **Dashboard:** open the command's complete authenticated HTTPS URL. No Vite command or second terminal is needed. The default certificate is self-signed, so the browser warns until you provide a trusted certificate through `dashboard.tls` in the [framework configuration](docs/cn/CONFIGURATION.md). Agents is the default page, with a delegation canvas and role conversations; Population holds candidate evidence and links to saved sessions. Results supports metric selection and hover cards; Activity lists Workers, experiments and reviews. The event timeline applies across pages and restores recorded states, elapsed time and native token totals, while clearing live request counts, queues and TPS. Keep the link private.

Interactive start automatically attaches and opens Agents. Use `/evoresearch attach` to choose from the current Git project's researches, or `/evoresearch attach <research_id>` to connect directly. Each research allows one attached Pi, including read-only viewing: detach or quit the current Pi before connecting from another. If that Pi was killed, the next attachment reclaims its ownership after verifying the process has exited. Running researches remain controllable; stopped researches open read-only. `/evoresearch stop` keeps the attachment for read-only viewing. `/evoresearch detach` releases it without stopping the research and closes this Pi's local viewers. `/reload` preserves the attachment. `view` and `dashboard` require an attachment and do not choose a research themselves. Press Esc from a top-level page to return to ordinary Pi; use `/evoresearch view` to reopen it.

The browser server starts on demand with `/evoresearch dashboard` in the current Pi process. Stop, detach, switching attachments or quitting Pi closes its listener and invalidates its browser token; no cookie is shared across ports. The background Supervisor has only a separate loopback control API. After stopping, run `dashboard` again to open a read-only browser server. Quitting Pi still leaves an active research running in the background.

See [TUI controls](docs/cn/USAGE.md#3-使用-tui) and [chart/context semantics](docs/cn/UI.md). The Supervisor runs independently in the background, and each role has its own Pi session process. Closing a panel, browser or frontend Pi leaves the research running. Use `stop` to end it; use `attach` from a new Pi to reconnect.

Useful commands:

```text
/evoresearch                         # Open the attached research's panel, or show help
/evoresearch help                    # Show command help
/evoresearch check                   # Validate research.md and required plugins
/evoresearch start                   # Start new research or choose stopped progress
/evoresearch attach [research_id]    # Choose a research, or connect by ID
/evoresearch detach                  # Disconnect this Pi; background research continues
/evoresearch view                    # Open the attached research's TUI
/evoresearch dashboard               # Open the attached research's dashboard
/evoresearch pause                   # Stop new proposals; accepted and queued Workers continue
/evoresearch resume                  # Resume paused research; rebuild the Researcher if needed
/evoresearch stop                    # Stop roles and managed processes; keep Pi open
```

Changing limits in `research.md` does not reset spent budget or change the task's objectives, evaluation or baseline. `resume` applies those limit changes and requires an available budget. Repeated `pause` does not add notifications or overwrite its reason. If the Researcher fails, research pauses while the Supervisor and accepted Workers continue. Fix the cause and use `resume`: it waits for the old Researcher to finish cleanup, creates a fresh session from its saved context, then resumes dispatch after successful initialization and another budget check. A further initialization failure leaves research paused; a user `pause` during rebuilding also keeps it paused. Failed Workers retain their code, sessions and evidence but are not restarted, and unfinished tool calls are not replayed. Supervisor failure ends the runtime; continue through `start` and load the stopped progress.

## Plugin compatibility

Most Pi plugins providing tools, skills, prompt templates, hooks or providers can be reused in research Agents, subject to each role's tool permissions. Each role loads plugins in its own process and runs without a UI (`ctx.hasUI === false`, `ctx.mode === "print"`).

Interactive plugins such as ask-user tools are compatible with unattended execution when they:

- Check `ctx.hasUI` before asking for input, and `ctx.mode === "tui"` before constructing terminal components.
- Return a clear UI-unavailable result or error when interaction is unavailable. They may also hide their interactive tools, but should keep this check in the tool handler.
- Handle cancellation without retrying indefinitely or waiting for a callback that requires a user interface.

This allows the Agent to continue without a dialog; it does **not** forward questions to EvoResearch's TUI or Dashboard. Custom dialogs, widgets and plugin renderers are not forwarded across processes. See [plugin integration and headless behavior](docs/cn/SUBAGENTS.md#无界面模式与询问用户的工具).

## Models and limits

Research Agents use Pi's credentials and providers. Without a role override, they use the Pi model and thinking defaults frozen at research start; later `/model` changes do not affect the background research. User extensions and skills load for each role, within the [documented integration boundaries](docs/cn/SUBAGENTS.md).

The native `subagent` tool handles ordinary assistants. Only the Researcher receives the bundled `research-explorer`, which investigates implementations and experimental evidence across Workers without editing. Upstream assistants named `worker`, `reviewer` and `researcher` are separate from the framework's population roles; they do not create proposals or formal experiments.

- Global settings: `~/.pi/agent/evoresearch/config.jsonc` or `config.json`.
- Project settings: `<your-project>/.pi/evoresearch/config.jsonc` or `.pi/evoresearch/config.json`.
- Keep one file at each location. Comments and trailing commas belong in `.jsonc`. Annotated fields: [examples/example_config.jsonc](examples/example_config.jsonc).
- Research limits: `max_concurrent_workers` defaults to 8 when omitted; `max_parallel_evaluations` defaults to that Worker limit when omitted or null. `max_proposals`, `max_walltime` and `evaluation_timeout_seconds` are optional task YAML limits.

For example, user-level config containing `{"llm":{"max_concurrent_requests":4}}` gives each Research a default limit of four concurrent managed model requests. Set `max_concurrent_requests` to `null` for unlimited concurrency; zero and negative values are invalid. Project config can override it; Researches do not share a combined limit. Long shell experiments release model slots; unfinished Workers still count toward `max_concurrent_workers`. CPU/GPU arrangements belong in the task and assignments, not a framework resource allocator. Formal experiments wait in submission order when their concurrency limit is full; the queued task starts automatically, and execution timeouts start only when the command runs.

`PI_CODING_AGENT_DIR` replaces `~/.pi/agent` when set. The database keeps the configuration snapshot and source-file hashes captured at research start, excluding Dashboard login credentials; role and LLM settings stay fixed for that research. The `dashboard` settings are read from current files when Pi attaches. Repeated dashboard commands reuse the server; detach, attach and open dashboard again to apply changes without stopping research. TUI Settings shows this attachment’s Dashboard settings; web Settings also shows the actual server address. Optional `dashboard.basic_auth` adds a username/password login while keeping the URL token required. See [configuration](docs/cn/CONFIGURATION.md) for role overrides and when changes take effect.

## Results and storage

Baseline evidence is in `evo-baseline-<commit>/`. Each Worker's evidence and completion records are in `evo-<worker-id>/` inside its own worktree:

```text
assignment.md        Proposal and execution instructions
report.md            Findings, evidence and optional follow-up ideas
result.json          primary, auxiliary and selected_runs
run-1/metrics.json   First formal execution's measurements
run-2/…              Further runs, including failed attempts
```

The framework generates results from all successful runs of the final implementation. Primary values and declared numeric auxiliary observations are required in every run and use arithmetic means. Other observations preserve their original values in run order as lists, including for a single run; missing fields use null slots, and nested objects are not averaged. Failed runs and older implementations are excluded. Original measurements and committed evidence are validated before results are recorded.

Pareto comparison uses every primary objective's explicit `min`/`max` direction, including the baseline. It does not infer extra acceptance constraints from prose. Baseline file checks validate selected evidence but cannot prove historical exit status; the preparation Agent must verify successful, complete measurement.

Coordination records live in `~/.pi/agent/evoresearch/state.sqlite`; conversations use Pi's native sessions. Reports, selected measurements and run artifacts are committed to Git, with large artifacts stored through Git LFS (`/evoresearch check` verifies Git and Git LFS are installed and configured, and validates committed LFS pointers using Git LFS). See [storage and recovery](docs/cn/STORAGE.md) and [context handling](docs/cn/CONTEXT.md).

## Develop and update

Local installation references this checkout, so source updates do not require another `pi install`. Restart Pi after upgrading Pi itself or pi-subagents; `/reload` cannot replace modules already loaded by the running process.

Update runtime code in this order:

1. Optional. When non-UI changes should take effect, stop the running research with `/evoresearch stop`.
2. In this checkout, run `pnpm pi-sync`.
3. Restart Pi in the research project and run `/evoresearch start` to load the stopped progress.

`pnpm pi-sync` runs:

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm build
```

- Use plain `pnpm install` when dependency changes should update the lockfile.
- Restarting or reloading only the frontend Pi leaves an active background Supervisor unchanged.
- For dashboard-only changes, run `pnpm build:web` and refresh the browser.

For dashboard development without Pi, model calls or training:

```sh
pnpm dev:fixtures
```

One command starts disposable demo data and Vite. Open its complete printed URL; frontend edits update automatically, and Ctrl+C closes both services.

See [development commands](docs/cn/DEVELOPMENT.md) and [tests](docs/cn/TESTING.md). Linux/WSL has real process/TUI coverage; macOS needs real-device validation. Windows automatically uses a Job Object for ProcessGuard descendants when available, falling back to best-effort cleanup with a warning. Windows kernel behavior still needs real-device validation.

### Delete old SQLite data

During development, a database upgrade may require discarding old SQLite data. For a non-Docker installation, stop all research and exit Pi before deleting it:

```sh
evo_agent_dir="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
rm -f -- "$evo_agent_dir/evoresearch/state.sqlite" \
  "$evo_agent_dir/evoresearch/state.sqlite-wal" \
  "$evo_agent_dir/evoresearch/state.sqlite-shm"
```

This clears research records for all projects in that Pi agent directory; project files, Git branches and native Pi sessions remain.
