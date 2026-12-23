![EvoResearch — Evolutionary AutoResearch for Pi](docs/assets/evoresearch-banner.svg)

# pi-evoresearch

**English** · [简体中文](README.zh-CN.md) · [Documentation (中文)](docs/cn/README.md)

EvoResearch brings **Evolutionary AutoResearch** to [Pi](https://pi.dev/). It uses asynchronous, population-based search to improve code against benchmarks you define.

The **Researcher** proposes changes to the baseline or to any completed implementation. **Workers** explore these variants in parallel, each in its own Git worktree. A **Reviewer** checks each implementation before benchmarking. As soon as one Worker finishes, the Researcher can build on its results while the others keep running.

## Install

### Local installation

Agents run commands with your user permissions. Install **Node.js 22.19+**, **Git**, **Git LFS** and **Bash**.

We recommend `ripgrep` and `fd` for searching code and files, `jq` for inspecting JSON and `less` for reading logs. On Debian or Ubuntu, you can install these tools alongside Git and Git LFS with the following commands.

```sh
sudo apt update
sudo apt install git git-lfs ripgrep fd-find jq less
```

> [!IMPORTANT]
> **Windows** — Install Git for Windows with Git Bash. You can launch Pi from PowerShell, but research agents require Bash and cannot use Pi’s `powershell` tool.

EvoResearch commits the baseline and Worker changes to Git. If needed, set your default Git name and email using your own details.

```sh
git config --global user.name "Your Name"
git config --global user.email "you@example.com"
```

To set these values for one project only, run the commands without `--global` in **the project you want to improve**.

Use the **Node.js edition of Pi** (1.10 or later in the 1.x series). Background agents need its SDK files. If you don't have it yet, run `pnpm add -g @earendil-works/pi-coding-agent`.

> [!IMPORTANT]
> EvoResearch automatically loads its own `@zaberchann/pi-subagents` and `@zaberchann/pi-background-bash` plugins. **Do not install them separately.** Disable any standalone copies, the third-party `npm:pi-subagents` plugin, or other plugins that register the same tools to avoid conflicts.

If switching from a source installation, find the checkout with `pi list` and unregister it with `pi remove <path>`. Install EvoResearch and `pi-web-access` for web research.

```sh
git lfs install
pi install npm:pi-web-access
pi install npm:@zaberchann/pi-evoresearch
```

<details>
<summary>Install from source</summary>

Install pnpm and replace the last command above with the steps below. If you already installed the npm package, run `pi remove npm:@zaberchann/pi-evoresearch` first to avoid loading both copies.

```sh
git clone https://github.com/ZaberKo/pi-evoresearch.git
cd pi-evoresearch
pnpm pi-sync
pi install .
```

`pnpm pi-sync` installs the locked dependencies, checks types and builds the runtime and dashboard. Keep the checkout in place. Pi loads the extension and skills directly from it.

</details>

> [!TIP]
> If you need a proxy to reach model APIs or search services, set `http_proxy`, `https_proxy` and `NODE_USE_ENV_PROXY=1` before starting Pi. See [proxy setup and Node.js compatibility (中文)](docs/cn/configuration.md#模型和联网工具的代理).

#### Update a local installation

1. Use `/evoresearch stop` to stop research before updating. For a database upgrade, stop all research sharing that database and close other Pi instances using it.
2. Run `pi update npm:@zaberchann/pi-evoresearch`. For a source installation, update the checkout and run `pnpm pi-sync`.
3. Restart Pi. If prompted, run `/evoresearch migrate-db` to back up and upgrade the database before starting or attaching.

### Docker

The image includes Pi, pi-web-access and EvoResearch. Skip the local installation steps.

Clone the repository and build as the non-root user who owns the project files.

```sh
git clone https://github.com/ZaberKo/pi-evoresearch.git
cd pi-evoresearch
docker build -f docker/Dockerfile -t pi-evoresearch:dev \
  --build-arg USER_UID="$(id -u)" --build-arg USER_GID="$(id -g)" .
```

Then run this from the root of the **project you want to improve**. The container can modify the mounted repository.

```sh
docker run -it --init --name evoresearch \
  -v "$PWD:/workspace" -p 127.0.0.1:40233:40233 pi-evoresearch:dev
```

For NVIDIA GPUs, add `--gpus all` after `docker run` on a host with the NVIDIA driver and NVIDIA Container Toolkit.

Inside the container, configure your Git name and email using the `git config` commands above and install your project dependencies. Keep the container running during research. Reopen it after shutdown with `docker start -ai evoresearch`.

To view the dashboard on the host, set `dashboard.host` to `"0.0.0.0"` in the project's `.pi/evoresearch/config.jsonc` before starting research. The port mapping above limits host access to localhost.

## Run your first experiments

> [!TIP]
> **OpenAI web search** — `pi-web-access` may select a model your account cannot use. Before starting Pi, you can set `"openaiSearchModel": "gpt-6-luna"` in `~/.pi/agent/web-search.json`. This changes only the [search model (中文)](docs/cn/configuration.md#openai-网页搜索).

### 1. Prepare a baseline

Start `pi` at the root of **the project you want to improve**. Use `/login` if needed, select a model and run `/evoresearch help` to verify the installation.

Send the skill command and task description as one message. Adapt this single-GPU example to your project.

```text
/skill:prepare-evoresearch Improve validation accuracy and reduce inference latency.
You may change the model and training code. Keep the dataset and scoring fixed.
Try up to 32 proposals with at most 4 Workers at a time.
Run only one experiment at a time on GPU 0.
```

Pi creates an `evo-baseline-<commit>` branch, measures the baseline, and commits the setup and results. Review these files before starting.

| File                           | What to check                                                                                                                                |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `research.md`                  | Goal, allowed changes, evaluation command, budget and concurrency limits                                                                     |
| `research_spec.json`           | Metrics, optimization directions and result format                                                                                           |
| `.pi/evoresearch/config.jsonc` | Optional [model settings](examples/example_config.jsonc) for each role. By default, agents inherit Pi’s model and thinking level at startup. |

In `research.md`, `max_concurrent_workers` defaults to **8**. The experiment limit follows the Worker limit unless set separately. For one GPU, try `max_parallel_evaluations: 1`.

#### Reuse domain expertise across projects (optional)

A **domain guide** captures how an expert approaches a class of tasks. For example, a PyTorch guide can explain which model changes to try first, how to measure GPU latency and what to keep fixed for a fair comparison.

Use `/skill:create-evoresearch-domain` to turn your experience into a guide. Pi asks about your methods and writes a directory with `PREPARE.md` as its entry point.

```text
/skill:create-evoresearch-domain Create a guide for PyTorch model optimization in ~/guides/pytorch.
Ask me how I choose architectures to try and measure inference latency.
```

When preparing each project, give `/skill:prepare-evoresearch` the same guide directory along with that project's goals and constraints.

```text
/skill:prepare-evoresearch Use the guide at ~/guides/pytorch for this image classifier.
Maximize validation accuracy with an inference latency target of 10 ms on GPU 0.
```

### 2. Start research in Pi

Start from a clean working tree on the baseline branch. To check the setup without starting agents or experiments, use `/evoresearch check`. When ready, run the following command in Pi.

```text
/evoresearch start
```

Pi checks the setup and opens the terminal interface (TUI).

- In **Agents**, open the Researcher conversation and press Ctrl+N to send guidance.
- Press **2** for **Population** to compare Workers with the baseline. Select a Worker and press Enter for details.

![TUI demo showing three Workers and their metrics alongside the baseline](docs/assets/tui-population.png)

Press Esc to return to Pi. **Research continues in the background even if you quit Pi.**

### 3. Compare results in the dashboard

Run `/evoresearch dashboard` and open the full HTTPS link in your browser. The link includes an access token, so keep it private. Select the metrics to compare in **Results**.

![Dashboard Results page with metric selection, the Pareto frontier and progress charts](docs/assets/dashboard-results.png)

Each completed Worker saves its code, report (`report.md`), and measurements (`result.json`) on its Git branch. You decide which changes to merge.

## Examples

[Neural architecture search (NAS) with PyTorch (中文)](examples/nas-guide.md) shows how to use the [PyTorch domain guide](examples/domain-preparation-guide/pytorch-training-optimization/PREPARE.md), assign GPUs and set an inference latency target.

## Commands

Enter these commands at the Pi prompt. Press Esc to leave the research panel first. Brackets mark optional arguments.

| Command                                   | What it does                                                                                             |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `/evoresearch`                            | Open the attached research panel or show help if disconnected.                                           |
| `/subagents` | Open the full-screen subagent tree to view conversations or stop tasks. |
| `/evoresearch help`                       | Show command help.                                                                                       |
| `/skill:prepare-evoresearch`              | Prepare the current project, measure the baseline and commit the results.                                |
| `/skill:create-evoresearch-domain`        | Create or update a reusable preparation guide for similar projects.                                      |
| `/evoresearch check`                      | Validate the project and baseline without starting research.                                             |
| `/evoresearch start [user_prompt]`        | Start fresh or fork stopped research. Optional text goes to the Researcher as initial guidance.          |
| `/evoresearch attach [research_id]`       | Select a local research run or connect by ID. Stopped runs open read-only.                               |
| `/evoresearch detach`                     | Disconnect this Pi and close its dashboard. Research continues.                                          |
| `/evoresearch view`                       | Reopen the attached research panel.                                                                      |
| `/evoresearch dashboard`                  | Start or reuse the dashboard and print its access link.                                                  |
| `/evoresearch pause`                      | Pause new model requests from agents. Running experiments can finish.                                    |
| `/evoresearch resume`                     | Resume paused research and apply updated limits from `research.md`.                                      |
| `/evoresearch stop`                       | Stop agents and experiments. Keep the results.                                                           |
| `/evoresearch clean`                      | Review and confirm cleanup of local files and Git data for one or all stopped runs.                      |
| `/evoresearch migrate-db`                 | Back up and upgrade the research database for all projects using it.                                     |
| `/evoresearch force-unlock <research_id>` | Unlock the project only when prompted and after verifying that all processes from that run have stopped. |

Only one Pi can attach to a research run at a time. To switch terminals, detach or quit the first Pi and run `/evoresearch attach` in the same checkout. Keep `.evoresearch/<research_id>/` in place.

A fork gets its own budget and history. The original run stays stopped.

> [!WARNING]
> Stop all research in the project before running `/evoresearch clean`. Confirming cleanup permanently deletes the selected research directories (including uncommitted and ignored files), Worker branches, archived experiment outputs and unshared local Git LFS objects. Baseline branches, SQLite records and Pi sessions remain. You can no longer attach to or fork a cleaned run.

## License

[MIT License](LICENSE)
