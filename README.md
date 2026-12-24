![EvoResearch — Evolutionary AutoResearch for Pi](docs/assets/evoresearch-banner.svg)

# pi-evoresearch

**English** · [简体中文](README.zh-CN.md) · [Documentation (中文)](docs/cn/README.md)

`pi-evoresearch` is a framework for **Evolutionary AutoResearch**, delivered as a [Pi](https://pi.dev/) extension.

- **Minimalist** — In keeping with the Zen of Pi, the framework provides only the essentials for evolutionary research.
- **Asynchronous, population-based search** — Evaluate code variants in parallel and build on any completed variant without waiting for the rest.

![The Researcher receives results from Worker 3 while Worker 1 implements a proposal and Reviewer 2 reviews Worker 2’s code.](docs/assets/agent-workflow.svg)

## Install

### Prerequisites

Install **Node.js 22.19+**, **Git**, **Git LFS** and **Bash**, then follow the [official Pi installation guide](https://docs.earendil.com/pi/latest/quickstart#1-install-pi). Agents run commands with your user permissions.

> [!IMPORTANT]
> **Windows** — Install Git for Windows and run `pi-evoresearch` in Git Bash. PowerShell is not supported.

We recommend `ripgrep` and `fd` for searching code and files, `jq` for inspecting JSON and `less` for reading logs. On Debian or Ubuntu, install them alongside Git and Git LFS with the following commands.

```sh
sudo apt update
sudo apt install git git-lfs ripgrep fd-find jq less
```

Git needs your name and email for baseline and Worker commits. If you haven't configured them yet, use your own details below.

```sh
git config --global user.name "Your Name"
git config --global user.email "you@example.com"
```

To set these values for one project only, run the commands without `--global` in **the project you want to improve**.

### Install from npm

```sh
git lfs install
pi install npm:@zaberchann/pi-evoresearch
pi install npm:pi-web-access  # Optional, for web search
```

This project's [**Subagents**](packages/subagents/README.md) and [**Background Bash**](packages/background-bash/README.md) plugins are installed automatically with `pi-evoresearch`. To avoid conflicts, disable any standalone copies or other plugins that provide the same functionality.

You can also install either plugin independently in Pi without `pi-evoresearch`.

```sh
# Delegate tasks to subagents and track their progress.
pi install npm:@zaberchann/pi-subagents

# Run commands in the background and notify Pi when they finish.
pi install npm:@zaberchann/pi-background-bash
```

### Install from source

Enable Git LFS with `git lfs install`. Then use pnpm to build and install the extension from the repository.

```sh
git clone https://github.com/ZaberKo/pi-evoresearch.git
cd pi-evoresearch
pnpm pi-sync
pi install .
```

`pnpm pi-sync` installs the locked dependencies, checks types and builds the runtime and dashboard. Keep the checkout in place. Pi loads the extension and skills directly from it.

### Update `pi-evoresearch`

1. Stop active runs with `/evoresearch stop`. If the update requires a database migration, stop all runs sharing that database and close other Pi instances using it.
2. Run only the commands for your installation method.

   ```sh
   # Installed from npm
   pi update npm:@zaberchann/pi-evoresearch

   # Installed from source — run in the pi-evoresearch repository
   git pull --ff-only
   pnpm pi-sync
   ```

3. Restart Pi. If prompted, run `/evoresearch migrate-db` to back up and upgrade the database before starting or attaching.

### Docker

The image includes Pi, `pi-web-access` and `pi-evoresearch`. You can skip the installation steps above.

Clone the repository and build as the non-root user who owns the project files.

```sh
git clone https://github.com/ZaberKo/pi-evoresearch.git
cd pi-evoresearch
docker build -f docker/Dockerfile -t pi-evoresearch:dev \
  --build-arg USER_UID="$(id -u)" --build-arg USER_GID="$(id -g)" .
```

Switch to the root of the **project you want to improve** and start the container. Agents can modify the mounted repository.

```sh
docker run -it --init --name evoresearch \
  -v "$PWD:/workspace" -p 127.0.0.1:40233:40233 pi-evoresearch:dev
```

For NVIDIA GPUs, add `--gpus all` after `docker run` on a host with the NVIDIA driver and NVIDIA Container Toolkit.

Inside the container, configure your Git name and email using the `git config` commands above and install your project dependencies. Keep the container running during research. Reopen it after shutdown with `docker start -ai evoresearch`.

To view the dashboard on the host, set `dashboard.host` to `"0.0.0.0"` in the project's `.pi/evoresearch/config.jsonc` before starting research. The port mapping above limits host access to localhost.

## Run your first experiments

> [!TIP]
> **OpenAI web search** — If `pi-web-access` selects a model your account cannot use, set `openaiSearchModel` in `~/.pi/agent/web-search.json` to a supported model, such as `"gpt-6-luna"`, before starting Pi. This only changes the [search model (中文)](docs/cn/configuration.md#openai-网页搜索).
> If you need a proxy to reach model APIs or search services, set `http_proxy`, `https_proxy` and `NODE_USE_ENV_PROXY=1` before starting Pi. See [proxy setup and Node.js compatibility (中文)](docs/cn/configuration.md#模型和联网工具的代理).

### 1. Prepare a baseline

Start `pi` at the root of **the Git repository you want to improve**. Use `/login` if needed, select a model and run `/evoresearch help` to verify the installation.

Send the skill command and task description as one message. Adapt this single-GPU example to your project.

```text
/skill:prepare-evoresearch Improve validation accuracy and reduce inference latency.
You may change the model and training code. Keep the dataset and scoring fixed.
Try up to 32 proposals with at most 4 Workers at a time.
Run only one experiment at a time on GPU 0.
```

Pi creates an `evo-baseline-<commit>` branch, measures the baseline and commits the setup and results. Review these files before starting research.

| File                           | What to check                                                                                                                                |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `research.md`                  | Goal, allowed changes, evaluation command, budget and concurrency limits                                                                     |
| `research_spec.json`           | Metrics, optimization directions and result format                                                                                           |
| `.pi/evoresearch/config.jsonc` | Optional [model settings](examples/example_config.jsonc) for each role. By default, agents inherit Pi’s model and thinking level at startup. |

In `research.md`, `max_concurrent_workers` defaults to **8**. By default, the same limit applies to concurrent experiments. On a single GPU, set `max_parallel_evaluations: 1` to run one experiment at a time while other Workers continue coding.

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

Make sure the baseline branch is checked out and the working tree is clean. You can run `/evoresearch check` in Pi to validate the setup without starting agents or experiments. When ready, start research.

```text
/evoresearch start
```

If this checkout has stopped runs, choose whether to start fresh or fork one of them. A fork has its own budget and history. The original run stays stopped.

Pi opens the research panel (TUI) when the run starts.

- In **Agents**, select the Researcher and press Enter to open the conversation. Press Ctrl+N to type a message and Enter to send it.
- From the agent tree, press **2** to open **Population** and compare Workers with the baseline. Select a Worker and press Enter for details.

![TUI demo showing three Workers and their metrics alongside the baseline](docs/assets/tui-population.png)

Press Esc until you return to the Pi prompt. **Research continues in the background even if you quit Pi.** After restarting Pi in the same checkout, run `/evoresearch attach` to reconnect, then `/evoresearch view` to reopen the panel.

### 3. Compare results in the dashboard

While connected to a run, enter `/evoresearch dashboard` in Pi. Open the full HTTPS link in your browser. Keep it private because it contains an access token.

In **Population**, trace each Worker's code back to the baseline. Select **Frontier branches** to show only Workers on the Pareto frontier and their ancestors.

![Population showing the ancestry of Workers on the Pareto frontier](docs/assets/dashboard-population.png)

In **Results**, select the metrics to compare.

![Dashboard Results page with metric selection, the Pareto frontier and progress charts](docs/assets/dashboard-results.png)

Each completed Worker saves its code, report (`report.md`) and results (`result.json`) on its `evo-<worker-id>` branch. You decide which changes to merge.

## Examples

[Neural architecture search (NAS) with PyTorch (中文)](examples/nas-guide.md) shows how to use the [PyTorch domain guide](examples/domain-preparation-guide/pytorch-training-optimization/PREPARE.md), assign GPUs and set an inference latency target.

## Commands

Enter these commands at the Pi prompt. Brackets mark optional arguments.

| Command                                   | What it does                                                                                             |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `/evoresearch`                            | Open the attached research panel or show help if disconnected.                                           |
| `/evoresearch help`                       | Show command help.                                                                                       |
| `/skill:prepare-evoresearch`              | Prepare the current project, measure the baseline and commit the results.                                |
| `/skill:create-evoresearch-domain`        | Create or update a reusable preparation guide for similar projects.                                      |
| `/evoresearch check`                      | Validate the task, baseline and Git LFS setup without starting research.                                 |
| `/evoresearch start [user_prompt]`        | Start fresh or fork stopped research. Optional text goes to the Researcher as initial guidance.          |
| `/evoresearch attach [research_id]`       | Select a local research run or connect by ID. Stopped runs open read-only.                               |
| `/evoresearch detach`                     | Disconnect this Pi and close its dashboard. Research continues.                                          |
| `/evoresearch view`                       | Reopen the attached research panel.                                                                      |
| `/evoresearch dashboard`                  | Start or reuse the dashboard and print its access link.                                                  |
| `/evoresearch pause`                      | Pause new model requests from agents. Running experiments can finish.                                    |
| `/evoresearch resume`                     | Resume research, retry failed API requests and apply updated limits from `research.md`.                  |
| `/evoresearch stop`                       | Stop agents and experiments. The run stays open for read-only inspection.                                |
| `/evoresearch clean`                      | Review and confirm cleanup of local files and Git data for one or all stopped runs.                      |
| `/evoresearch migrate-db`                 | Back up and upgrade the research database for all projects using it.                                     |
| `/evoresearch force-unlock <research_id>` | Unlock the project only when prompted and after verifying that all processes from that run have stopped. |
| `/subagents`                              | Open the full-screen subagent tree to view conversations or stop tasks.                                  |

Only one Pi instance can connect to a run at a time. To switch terminals, detach or quit the first instance before connecting from another. Keep `.evoresearch/<research_id>/` in place.

> [!WARNING]
> Stop all research in the project before running `/evoresearch clean`. Confirming cleanup permanently deletes the selected research directories (including uncommitted and ignored files), Worker branches, archived experiment outputs and unshared local Git LFS objects. Baseline branches, SQLite records and Pi sessions remain. You can no longer attach to or fork a cleaned run.

## License

[MIT License](LICENSE)
