![EvoResearch — Evolutionary AutoResearch for Pi](docs/assets/evoresearch-banner.svg)

# pi-evoresearch

**English** · [简体中文](README.zh-CN.md) · [Documentation (中文)](docs/cn/README.md) · [MIT](LICENSE)

EvoResearch brings **Evolutionary AutoResearch** to [Pi](https://pi.dev/). It uses asynchronous, population-based search to improve code against benchmarks you define.

The **Researcher** proposes changes to the baseline or to any completed implementation. **Workers** explore these variants in parallel, each in its own Git worktree. A **Reviewer** checks each implementation before benchmarking. As soon as one Worker finishes, the Researcher can build on its results while the others keep running.

## Install

Choose **local installation** to use your existing Pi setup or **Docker** for a preconfigured environment. For either option, install Git and clone this repository.

```sh
git clone https://github.com/ZaberKo/pi-evoresearch.git
cd pi-evoresearch
```

### Local installation

Agents run commands with your user permissions. Install **Node.js 22.19+**, **pnpm**, **Git LFS** and **Bash**. Building native dependencies from source also requires Python 3 and a C++ toolchain.

On Debian or Ubuntu, install the system dependencies and recommended tools for searching files, reading logs and working over SSH.

```sh
sudo apt update
sudo apt install git git-lfs build-essential python3 curl ca-certificates \
  ripgrep jq fd-find less tmux
```

> [!IMPORTANT]
> **Windows** — Install Git for Windows with Git Bash. You can launch Pi from PowerShell. Research agents run commands through Bash. Without Windows Job Objects, forced stops may leave child processes running.

Use the **Node.js version of Pi**. Background agents need its SDK files. If you don't have it yet, run `pnpm add -g @earendil-works/pi-coding-agent`.

Install and enable **both Pi plugins** — `pi-subagents` for delegated tasks and `pi-web-access` for web search and reading. Run the following commands in the extension checkout. Skip the install command for any plugin already enabled.

```sh
git lfs install
pi install npm:pi-subagents
pi install npm:pi-web-access
pnpm pi-sync
pi install .
```

Keep this directory in place. Pi loads the extension and its skills directly from it.

### Docker on Linux

The image includes Pi, both plugins and EvoResearch. Skip the local installation steps.

Build from the extension checkout as the non-root user who owns the project files.

```sh
docker build -f docker/Dockerfile -t pi-evoresearch:dev \
  --build-arg USER_UID="$(id -u)" --build-arg USER_GID="$(id -g)" .
```

Then run this from the root of the **project you want to improve**. The container can modify the mounted repository.

```sh
docker run -it --init --name evoresearch \
  -v "$PWD:/workspace" -p 127.0.0.1:40233:40233 pi-evoresearch:dev
```

For NVIDIA GPUs, add `--gpus all` after `docker run` on a host with the NVIDIA driver and NVIDIA Container Toolkit.

Inside the container, configure your Git name and email and install your project dependencies. Keep the container running during research. Reopen it after shutdown with `docker start -ai evoresearch`.

To view the dashboard on the host, set `dashboard.host` to `"0.0.0.0"` in the project's `.pi/evoresearch/config.jsonc` before starting research. The port mapping above limits host access to localhost.

## Run your first experiments

### 1. Prepare a baseline

Start `pi` at the root of **the project you want to improve**. Make sure Git can create commits and Pi has a working model. Use `/login` if needed, then run `/evoresearch help` to verify the installation.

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

The [PyTorch NAS example (中文)](examples/nas-guide.md) shows how to specify GPU assignments and a latency target.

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

![Demo results comparing validation accuracy and inference latency across four Pareto-optimal implementations](docs/assets/dashboard-results.png)

In this demo, the most accurate model scores **74.12%** at **48.1 ms**. Under a **40 ms** limit, the best accuracy is **73.32%** at **37.1 ms**. Select either entry in **Research Frontier** to inspect the Worker.

Each completed Worker saves its code, report (`report.md`), and measurements (`result.json`) on its Git branch. You decide which changes to merge.

## Pause, stop and reconnect

| Command               | Effect                                                             |
| --------------------- | ------------------------------------------------------------------ |
| `/evoresearch view`   | Reopen the research panel.                                         |
| `/evoresearch detach` | Disconnect this Pi and close its dashboard. Research continues.    |
| `/evoresearch attach` | Reconnect from the same project. Stopped research opens read-only. |
| `/evoresearch pause`  | Pause new agent model requests. Running experiments can finish.    |
| `/evoresearch resume` | Continue paused research.                                          |
| `/evoresearch stop`   | Stop the agents and experiments. Keep the results.                 |

Only one Pi can attach at a time. To switch terminals, detach or quit the first Pi and run `/evoresearch attach` in the same checkout. Keep `.evoresearch/<research_id>/` in place.

To continue after stopping, run `/evoresearch start` and choose the previous research as the starting point. This creates a fork with its own budget and history. The original stays stopped.

> [!WARNING]
> Stop all research in the project before running `/evoresearch clean`. Confirming cleanup permanently deletes the selected research directories (including uncommitted and ignored files), Worker branches, archived experiment outputs and unshared local Git LFS objects. The baseline remains. You can no longer attach to or fork the deleted research.

## Update a local installation

1. Use `/evoresearch stop` to stop research before updating. For a database upgrade, stop all research sharing that database and close other Pi instances using it.
2. Update the extension checkout and run `pnpm pi-sync`. Pi already knows the installation path.
3. Restart Pi. If prompted, run `/evoresearch migrate-db` to back up and upgrade the database before starting or attaching.
