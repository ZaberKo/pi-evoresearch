![EvoResearch — Evolutionary AutoResearch for Pi](docs/assets/evoresearch-banner.svg)

# pi-evoresearch

[English](README.md) · **简体中文** · [使用文档](docs/cn/README.md) · [MIT](LICENSE)

EvoResearch 是 [Pi](https://pi.dev/) 的**进化式自动研究**（Evolutionary AutoResearch）扩展。它将不同的代码版本视为一个种群，通过异步并行实验，按你设定的目标和评估方法寻找更好的实现。

**Researcher** 从基线或已有成果出发，提出改进方案。多个 **Worker** 在独立的 Git 分支和工作目录中并行实现各自的方案，经 **Reviewer** 审查通过后运行正式实验。每当一个 Worker 完成任务，Researcher 就能在它的代码基础上继续探索，无需等待其他 Worker。

## 安装

本机安装可以沿用已有的 Pi 环境，也可以用 Docker 运行预装好依赖的镜像。两种方式都需要先安装 Git 并克隆扩展仓库。

```sh
git clone https://github.com/ZaberKo/pi-evoresearch.git
cd pi-evoresearch
```

### 本机安装

Agent 会以当前用户的权限执行命令。请安装 **Node.js 22.19 或更高版本**、**pnpm**、**Git LFS** 和 **Bash**。从源码编译原生依赖还需要 Python 3 和 C++ 编译工具链。

在 Debian 或 Ubuntu 上，可以用以下命令安装系统依赖，以及推荐的文件搜索、日志查看和 SSH 会话管理工具。

```sh
sudo apt update
sudo apt install git git-lfs build-essential python3 curl ca-certificates \
  ripgrep jq fd-find less tmux
```

> [!IMPORTANT]
> **Windows 用户**请安装带有 Git Bash 的 Git for Windows。可以从 PowerShell 启动 Pi，研究中的 Agent 通过 Bash 执行命令。若 Windows Job Objects 不可用，强制停止后可能仍有子进程在运行。

请选择 **Node.js 版 Pi**，后台进程需要读取其中的 SDK 文件。尚未安装时，执行 `pnpm add -g @earendil-works/pi-coding-agent`。

**两个 Pi 插件都需要安装并启用**。`pi-subagents` 用于委派子任务，`pi-web-access` 用于搜索和阅读网页。在扩展仓库根目录执行以下命令，已启用的插件可跳过对应的安装步骤。

```sh
git lfs install
pi install npm:pi-subagents
pi install npm:pi-web-access
pnpm pi-sync
pi install .
```

安装后请保留这个目录，Pi 会直接从这里加载扩展和技能。

### 在 Linux 上用 Docker 运行

镜像已包含 Pi、两个必装插件和 EvoResearch，可以跳过本机安装步骤。

在扩展仓库根目录，以项目文件所属的非 root 用户构建镜像。

```sh
docker build -f docker/Dockerfile -t pi-evoresearch:dev \
  --build-arg USER_UID="$(id -u)" --build-arg USER_GID="$(id -g)" .
```

然后切换到**要优化的项目根目录**，执行下面的命令。容器内的 Agent 可以直接修改挂载的仓库。

```sh
docker run -it --init --name evoresearch \
  -v "$PWD:/workspace" -p 127.0.0.1:40233:40233 pi-evoresearch:dev
```

如需使用 NVIDIA GPU，先在宿主机配置 NVIDIA 驱动和 NVIDIA Container Toolkit，再在 `docker run` 后加上 `--gpus all`。

在容器中配置 Git 用户名和邮箱，安装项目依赖。研究期间请保持容器运行。容器退出后，可用 `docker start -ai evoresearch` 重新进入。

要在宿主机查看 Dashboard，启动研究前将项目 `.pi/evoresearch/config.jsonc` 中的 `dashboard.host` 设为 `"0.0.0.0"`。上面的命令只将端口映射到宿主机的 `127.0.0.1`。

## 第一次运行

### 1. 准备基线

确认 Git 可以提交代码，然后在**要优化的项目根目录**启动 `pi`。首次使用可通过 `/login` 登录模型服务。配置好模型后，执行 `/evoresearch help` 验证扩展是否加载成功。

把准备命令和任务要求放在同一条消息里发送。下面以单张 GPU 上的分类任务为例。

```text
/skill:prepare-evoresearch 提高验证集准确率，同时降低推理延迟。
允许修改模型和训练代码，保持数据集和评分方式不变。
最多尝试 32 个方案，同时最多有 4 个 Worker。
只用 GPU 0，每次只跑一个实验。
```

Pi 会创建 `evo-baseline-<commit>` 分支，运行基线实验，提交代码和结果。启动研究前，先核对以下文件。

| 文件                           | 重点检查                                                                                          |
| ------------------------------ | ------------------------------------------------------------------------------------------------- |
| `research.md`                  | 研究目标、允许修改的范围、评估命令、预算和并发上限                                                |
| `research_spec.json`           | 指标定义、优化方向（最大化或最小化）和结果格式                                                    |
| `.pi/evoresearch/config.jsonc` | 可选的[角色模型配置](examples/example_config.jsonc)。默认沿用启动研究时 Pi 选中的模型和思考深度。 |

`research.md` 中的 `max_concurrent_workers` 限制同时工作的 Worker 数量，默认是 **8**。实验并发上限默认与它相同。只有一张 GPU 时，建议单独设置 `max_parallel_evaluations: 1`。

[PyTorch NAS 示例](examples/nas-guide.md) 展示了如何指定可用的 GPU 和推理延迟上限。

### 2. 在 Pi 中启动研究

确认当前在基线分支上且工作区干净。可以先用 `/evoresearch check` 检查准备结果，这一步不会调用模型或运行实验。准备好后，在 Pi 中执行以下命令。

```text
/evoresearch start
```

检查通过后，Pi 会打开终端面板（TUI）。

- 在 **Agents** 中打开 Researcher 对话，按 Ctrl+N 输入指导意见。
- 按 **2** 切换到 **Population**，对照基线查看各方案的指标。选中 Worker 后按 Enter 查看详情。

![TUI 演示，三个 Worker 的实验结果与基线对比](docs/assets/tui-population.png)

按 Esc 返回 Pi。**即使退出 Pi，研究也会在后台继续。**

### 3. 在 Dashboard 中比较结果

执行 `/evoresearch dashboard`，在浏览器中打开完整的 HTTPS 链接。链接包含访问凭据，请勿分享。在 **Results** 中勾选要比较的指标。

![演示数据中，验证集准确率与推理延迟之间有四个帕累托最优方案](docs/assets/dashboard-results.png)

图中准确率最高的方案达到 **74.12%**，推理延迟为 **48.1 ms**。如果要求延迟不超过 **40 ms**，图中最优方案的准确率为 **73.32%**，延迟为 **37.1 ms**。点击右侧 **Research Frontier** 里的方案可查看对应的 Worker。

每个完成任务的 Worker 都会把代码、实验报告（`report.md`）和汇总结果（`result.json`）保存在自己的 Git 分支上。由你决定将哪些改动合并到项目里。

## 管理研究

| 命令                  | 作用                                                |
| --------------------- | --------------------------------------------------- |
| `/evoresearch view`   | 重新打开研究面板                                    |
| `/evoresearch detach` | 断开当前 Pi 的连接并关闭 Dashboard，研究继续运行    |
| `/evoresearch attach` | 在同一项目中重新连接，也可以只读查看已停止的研究    |
| `/evoresearch pause`  | 暂停 Agent 发起新的模型请求，已在运行的实验可以继续 |
| `/evoresearch resume` | 继续已暂停的研究                                    |
| `/evoresearch stop`   | 停止 Agent 和实验，保留结果                         |

每项研究同时只能连接一个 Pi。切换终端时，先在原 Pi 中断开连接或退出，再在同一工作区运行 `/evoresearch attach`。请保留本地的 `.evoresearch/<research_id>/` 目录。

想从已停止的研究继续探索，执行 `/evoresearch start` 并选择那项研究作为起点。新研究有独立的预算和历史记录，原研究保持停止状态。

> [!WARNING]
> 执行 `/evoresearch clean` 前，请先停止项目中的所有研究。确认清理后会永久删除所选研究的本地文件（包括未提交的改动和被 Git 忽略的文件）、Worker 分支、实验归档及研究独占的本地 Git LFS 对象。基线会保留。清理后无法再连接这项研究，也无法以它为起点启动新研究。

## 更新本机安装的扩展

1. 更新前用 `/evoresearch stop` 停止研究。若涉及数据库升级，先停止共用该库的所有研究，并退出其他使用该库的 Pi 实例。
2. 更新扩展仓库的代码并执行 `pnpm pi-sync`，无需重新安装扩展。
3. 重启 Pi。若收到升级提示，先执行 `/evoresearch migrate-db` 备份并升级数据库，再启动或连接研究。
