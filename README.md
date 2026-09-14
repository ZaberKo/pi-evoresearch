# pi-evoresearch

Population research as a Pi extension. A Researcher proposes changes; independent Workers implement, obtain an implementation review, run ordinary shell experiments, and return committed reports. Every Worker has its own Git worktree and native Pi session.

The task is one Markdown file in your project. Code and reports stay in Git; durable coordination lives in `~/.pi/agent/evoresearch/state.sqlite`. Research runs inside the owning Pi process. Closing its panel or browser leaves it running; exiting that Pi stops its Agents and managed experiments.

## Install and start

Supports Linux and macOS process management (macOS still needs validation on a real Mac). Windows runs in best-effort mode using Pi’s configured shell or Git Bash: normal execution and cancellation are supported, but forced termination or detached descendants may leave processes behind. Windows Job Objects remain TODO; native Windows validation is pending. Requires Node.js 22.19+ with `node:sqlite`, Git and a configured Pi model. This version pins Pi **0.85.1** and pi-subagents **0.19.0**.

```sh
pnpm install
pnpm build
pi install /absolute/path/to/pi-evoresearch
```

Restart Pi after installation. Install the package normally so pi-subagents can discover its query and model-scheduling bridge in child sessions; loading it only with a temporary `-e` flag is insufficient.

Use `/skill:prepare-evoresearch` to create an `evo-prepare-<short-name>` branch, adapt your project, verify its experiment entry point, and commit a root-level `research.md`. You can supply an optional domain preparation guide. The skill prepares and commits the project; starting research is a separate action. The [PyTorch training optimization guide](examples/domain-preparation-guide/pytorch-training-optimization.md) shows how to prepare architecture, preprocessing and hyperparameter search with a stable evaluation API.

```text
/evoresearch check /absolute/project/research.md
/evoresearch start /absolute/project/research.md
/evoresearch view
/evoresearch dashboard
```

From this checkout, use `node dist/cli.js help` for the standalone CLI. A CLI that starts or recovers a research owns it in the foreground; keep that process running. Installing a local package into Pi does not add its executable to your shell PATH.

## Research behavior

- `launch_worker(parent_worker_id, assignment)` accepts a completed parent, or `null` for the original commit. The assignment is Markdown text, archived as `assignment.md`. Each launch creates a new Worker and worktree on its own `evo-<worker-id>` branch, retaining ancestor reports.
- Worker calls `request_review()` on its implemented worktree, resolves findings, then commits before evaluation. Reviewer checks proposal fidelity **before** the full experiment.
- Worker runs the task's declared command with ordinary `bash`. A proposal-specific full invocation starts with `# evoresearch: full` on its own line. The runtime supplies `EVORESEARCH_OUTPUT_DIR`.
- The project writes `evo-<worker-id>/run-1/metrics.json` with `primary` numerical objectives and `auxiliary` JSON observations. Worker writes and commits `report.md` and `result.json` beside the run directories, then calls `complete_worker()`. The framework validates all successful final-code runs and their arithmetic means; failed and older-code runs never contribute scores.
- `pause` blocks new proposals while accepted Workers finish. `resume` preserves elapsed time and consumed budget. To change limits, edit the task and use `/evoresearch budget <task.md>`; it rejects changes to the underlying research task.
- `refresh_researcher(handoff_path)` builds a fresh Researcher from Markdown handoff and durable facts. Existing Workers continue.

LLM concurrency counts actual managed provider streams, including summaries and ordinary pi-subagents helpers. Shell execution and waiting for review release that capacity. Worker limits and research budgets belong in task YAML; model, thinking and compaction settings belong in framework configuration.

The dashboard shows the inheritance tree, objective progress, Pareto views and historical replay. The owning Pi's panel reads live AgentSessions and uses their native tool definitions, including custom tool renderers. Researcher accepts queue/steer input; Worker histories remain read-only. Connections from another process show persisted messages with generic tool rendering.

Your ordinary Pi session remains the foreground default. Start/attach adds a widget; `/evoresearch` opens Population, and Esc returns to ordinary Pi. Research roles have separate native sessions in this same process. Local Researcher input uses Pi's prompt pipeline for plugin commands, input hooks, skills and templates, with native file completion. Selected sessions support plugin dialogs, widgets and custom overlays. Built-in InteractiveMode commands such as `/model` and `/reload` still belong in the ordinary Pi editor; unsupported panel slash commands are rejected. Startup widgets, arbitrary header/footer/editor replacement and host-only CLI resources are not fully inherited. See the [compatibility matrix](docs/cn/SUBAGENTS.md#如何与其他插件共存).

## Configuration and evidence

Global settings: `getAgentDir()/evoresearch/config.json`. Project settings: `<repo>/.pi/evoresearch.json`. Pi's agent directory override is respected.

No separate API setup is required: roles use Pi credentials, custom models and discoverable providers. Omit role model/thinking fields to follow the attached Pi selection; `/model` changes apply to subsequent calls, including summaries. Explicit role overrides remain in effect. CLI starts use Pi's persisted defaults.

See [configuration](docs/cn/CONFIGURATION.md), [commands](docs/cn/COMMANDS.md), [storage](docs/cn/STORAGE.md), [context handling](docs/cn/CONTEXT.md), and the [task template](skills/prepare-evoresearch/assets/research_template.md).

The Supervisor is an in-process coordinator. A small independent helper owns experiment process groups: if Pi dies, its IPC connection closes and the helper kills those groups before exiting. This covers managed shell commands on Linux/macOS, including Pi being killed with SIGKILL; it does not cover escaped process groups, unrelated plugin-spawned processes or the helper itself being forcibly killed. Recovery reads SQLite, Git and native sessions; interrupted Workers require a decision and uncertain experiments are not blindly rerun. Training continuation requires project checkpoint support.

## Development

Follow the [local installation and debugging guide](docs/cn/DEVELOPMENT.md) for installing this checkout into Pi, verifying commands and skills, rebuilding updates, restarting and reattaching, Node breakpoints, and Vite debugging.

```sh
pnpm check
pnpm test
pnpm test:ui
pnpm test:browser
pnpm build
pnpm check:pack
```

The browser checks require `pnpm exec playwright install chromium` once.

Vite is used for dashboard development and building; production serves compiled assets from the Supervisor. For a disposable demonstration with no Agent/model calls, run `pnpm dev:fixtures` and open its complete printed URL. This one command starts the demo API and Vite, supports frontend hot updates, and stops both services on Ctrl+C. `tmp/` is excluded from the workspace and package.

[PLAN.md](docs/cn/PLAN.md) retains implementation contracts and acceptance criteria; [testing](docs/cn/TESTING.md) states actual coverage. Offline integration uses the real Pi SDK, deterministic providers, Git and shell processes without paid model calls. The native TUI fixture invokes the project-local CLI through a PTY, so a global Pi installation is not required for that test. See [local development](docs/cn/DEVELOPMENT.md) for installation, compilation and reload behavior.

See [test coverage and known gaps](docs/cn/TESTING.md) for the boundaries of these checks.
