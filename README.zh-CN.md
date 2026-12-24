![EvoResearch — Evolutionary AutoResearch for Pi](docs/assets/evoresearch-banner.svg)

# pi-evoresearch

[English](README.md) · **简体中文** · [使用文档](docs/cn/README.md)

`pi-evoresearch` 是一个以 [Pi](https://pi.dev/) 插件形式提供的**进化式自动研究**（Evolutionary AutoResearch）框架。

- **极简设计** — 遵循 Zen of Pi，只保留进化式研究的核心组件。
- **异步并行的种群搜索** — 并行评估种群中的多个代码方案。任一方案完成后，即可在其基础上继续演化，无需等待其他方案。

![Worker 1 正在实现方案，Reviewer 2 正在审查 Worker 2 的代码，Worker 3 已完成实验并向 Researcher 回报结果。](docs/assets/agent-workflow.svg)

## 安装

### 环境准备

请安装 **Node.js 22.19 或更高版本**、**Git**、**Git LFS** 和 **Bash**，再按照 [Pi 官方指南](https://docs.earendil.com/pi/latest/quickstart#1-install-pi) 安装 Pi。Agent 会以当前用户的权限执行命令。

> [!IMPORTANT]
> **Windows 用户**请安装 Git for Windows，并在 Git Bash 中运行 `pi-evoresearch`。不支持 PowerShell。

推荐安装 `ripgrep` 和 `fd` 搜索代码和文件，用 `jq` 查看 JSON，用 `less` 阅读日志。在 Debian 或 Ubuntu 上，可以用以下命令将这些工具与 Git、Git LFS 一起安装。

```sh
sudo apt update
sudo apt install git git-lfs ripgrep fd-find jq less
```

提交基线和 Worker 的改动时，Git 会使用你的姓名和邮箱。如果尚未配置，请替换示例中的个人信息后执行以下命令。

```sh
git config --global user.name "Your Name"
git config --global user.email "you@example.com"
```

如果只想为当前项目配置，请在**要优化的项目**中执行以上命令，并去掉 `--global`。

### 从 npm 安装

```sh
git lfs install
pi install npm:@zaberchann/pi-evoresearch
pi install npm:pi-web-access  # 可选，启用网页搜索
```

本项目的 [**Subagents**](packages/subagents/README.md) 和 [**Background Bash**](packages/background-bash/README.md) 插件会随 `pi-evoresearch` 自动安装。为避免冲突，请停用之前单独安装的版本或其他功能相同的插件。

不使用 `pi-evoresearch` 时，也可以在 Pi 中单独安装其中任一插件。

```sh
# 将任务委派给子 Agent 并跟踪进度
pi install npm:@zaberchann/pi-subagents

# 在后台运行命令，完成后通知 Pi
pi install npm:@zaberchann/pi-background-bash
```

### 从源码安装

先执行 `git lfs install` 启用 Git LFS。安装 pnpm 后，在终端执行以下命令。

```sh
git clone https://github.com/ZaberKo/pi-evoresearch.git
cd pi-evoresearch
pnpm pi-sync
pi install .
```

`pnpm pi-sync` 按锁文件安装依赖、检查类型并构建运行时和 Dashboard。请保留仓库目录，Pi 会直接从这里加载扩展和技能。

### 更新 `pi-evoresearch`

1. 更新前用 `/evoresearch stop` 停止研究。若涉及数据库升级，先停止共用该库的所有研究，并退出其他使用该库的 Pi 实例。
2. 根据安装方式，只执行对应的一组命令。

   ```sh
   # npm 版
   pi update npm:@zaberchann/pi-evoresearch

   # 源码版，在 pi-evoresearch 仓库根目录执行
   git pull --ff-only
   pnpm pi-sync
   ```

3. 重启 Pi。若收到升级提示，先执行 `/evoresearch migrate-db` 备份并升级数据库，再启动或连接研究。

### Docker

镜像已包含 Pi、`pi-web-access` 和 `pi-evoresearch`，可以跳过上面的安装步骤。

以项目文件所属的非 root 用户克隆仓库并构建镜像。

```sh
git clone https://github.com/ZaberKo/pi-evoresearch.git
cd pi-evoresearch
docker build -f docker/Dockerfile -t pi-evoresearch:dev \
  --build-arg USER_UID="$(id -u)" --build-arg USER_GID="$(id -g)" .
```

然后切换到**要优化的项目根目录**，执行下面的命令。容器内的 Agent 可以直接修改挂载的仓库。

```sh
docker run -it --init --name evoresearch \
  -v "$PWD:/workspace" -p 127.0.0.1:40233:40233 pi-evoresearch:dev
```

如需使用 NVIDIA GPU，先在宿主机配置 NVIDIA 驱动和 NVIDIA Container Toolkit，再在 `docker run` 后加上 `--gpus all`。

在容器中用上面的 `git config` 命令配置 Git 提交者姓名和邮箱，再安装项目依赖。研究期间请保持容器运行。容器退出后，可用 `docker start -ai evoresearch` 重新进入。

要在宿主机查看 Dashboard，启动研究前将项目 `.pi/evoresearch/config.jsonc` 中的 `dashboard.host` 设为 `"0.0.0.0"`。上面的命令只将端口映射到宿主机的 `127.0.0.1`。

## 第一次运行

> [!TIP]
> **OpenAI 网页搜索** — 如果 `pi-web-access` 选中了账号无权使用的模型，请在启动 Pi 前，将 `~/.pi/agent/web-search.json` 中的 `openaiSearchModel` 设为账号可用且支持搜索的模型，例如 `"gpt-6-luna"`。此设置只影响[搜索模型](docs/cn/configuration.md#openai-网页搜索)。

### 1. 准备基线

> [!TIP]
> 如果访问模型 API 或搜索服务需要代理，请在启动 Pi 前设置 `http_proxy`、`https_proxy` 和 `NODE_USE_ENV_PROXY=1`。详见[代理配置与 Node.js 版本兼容性](docs/cn/configuration.md#模型和联网工具的代理)。

在**要优化的 Git 仓库根目录**启动 `pi`。首次使用可通过 `/login` 登录模型服务。选好模型后，执行 `/evoresearch help` 验证扩展是否加载成功。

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

`research.md` 中的 `max_concurrent_workers` 限制同时工作的 Worker 数量，默认是 **8**。实验并发上限默认与它相同。只有一张 GPU 时，建议设置 `max_parallel_evaluations: 1`，让实验依次运行，其他 Worker 仍可并行编写代码。

#### 在同类项目中复用专家经验（可选）

**领域指南**记录了专家解决一类问题时的经验。以 PyTorch 模型优化为例，哪些架构改动值得优先尝试、如何测量 GPU 推理延迟、比较不同模型时要固定哪些条件，都可以写进同一份指南。

用 `/skill:create-evoresearch-domain` 创建指南。Pi 会通过对话了解你的做法，整理成一个以 `PREPARE.md` 为入口的目录。

```text
/skill:create-evoresearch-domain 在 ~/guides/pytorch 创建一份 PyTorch 模型优化指南。
先问我平时如何挑选候选架构、测量推理延迟。
```

以后准备同类项目时，把同一个指南目录交给 `/skill:prepare-evoresearch`，再说明当前项目的目标和限制。

```text
/skill:prepare-evoresearch 用 ~/guides/pytorch 中的指南准备这个图像分类项目。
尽量提高验证集准确率，推理延迟目标是在 GPU 0 上不超过 10 毫秒。
```

### 2. 在 Pi 中启动研究

确认当前在基线分支上且工作区干净。可以先在 Pi 中用 `/evoresearch check` 检查准备结果，这一步不会调用模型或运行实验。准备好后，执行以下命令。

```text
/evoresearch start
```

如果当前工作区有已停止的研究，可以选择从头开始或从中派生一项新研究。新研究有独立的预算和历史记录，原研究保持停止状态。

研究启动后，Pi 会打开终端面板（TUI）。

- 在 **Agents** 中选中 Researcher，按 Enter 打开对话。按 Ctrl+N 开始输入，按 Enter 发送消息。
- 在 Agent 列表中按 **2** 切换到 **Population**，对照基线查看各方案的指标。选中 Worker 后按 Enter 查看详情。

![TUI 演示，三个 Worker 的实验结果与基线对比](docs/assets/tui-population.png)

按 Esc 逐层返回 Pi 输入框。**即使退出 Pi，研究也会在后台继续。** 在同一工作区重新启动 Pi 后，先用 `/evoresearch attach` 连接研究，再用 `/evoresearch view` 打开面板。

### 3. 在 Dashboard 中比较结果

连接研究后，在 Pi 中执行 `/evoresearch dashboard`，用浏览器打开完整的 HTTPS 链接。链接包含访问凭据，请勿分享。

在 **Population** 中查看各个 Worker 的代码继承关系。选择 **Frontier branches**，只显示帕累托前沿上的 Worker 及其祖先。

![Population 页面中的 Worker 谱系树](docs/assets/dashboard-population.png)

在 **Results** 中勾选要比较的指标。

![Dashboard 的 Results 页面，包含指标选择、帕累托前沿和指标进度图](docs/assets/dashboard-results.png)

每个完成任务的 Worker 都会把代码、实验报告（`report.md`）和汇总结果（`result.json`）保存在自己的 `evo-<worker-id>` 分支上。由你决定将哪些改动合并到项目里。

## 示例

[用 PyTorch 搜索神经网络架构（NAS）](examples/nas-guide.md) 展示了如何使用 [PyTorch 领域指南](examples/domain-preparation-guide/pytorch-training-optimization/PREPARE.md)、指定可用的 GPU 并设置推理延迟上限。

## 命令速查

在 Pi 的输入框中执行以下命令。方括号内的参数可省略。

| 命令                                      | 作用                                                                   |
| ----------------------------------------- | ---------------------------------------------------------------------- |
| `/evoresearch`                            | 已连接时打开研究面板，未连接时显示帮助                                 |
| `/evoresearch help`                       | 显示命令帮助                                                           |
| `/skill:prepare-evoresearch`              | 准备当前项目，运行基线实验并提交结果                                   |
| `/skill:create-evoresearch-domain`        | 为同类项目创建或更新可复用的领域准备指南                               |
| `/evoresearch check`                      | 检查任务、基线和 Git LFS 配置，不启动研究                              |
| `/evoresearch start [user_prompt]`        | 新建研究或从已停止的研究派生。可在命令后附上给 Researcher 的初始指导   |
| `/evoresearch attach [research_id]`       | 从本地列表选择研究或按 ID 连接。已停止的研究以只读方式打开             |
| `/evoresearch detach`                     | 断开当前 Pi 的连接并关闭 Dashboard，研究继续运行                       |
| `/evoresearch view`                       | 重新打开已连接研究的面板                                               |
| `/evoresearch dashboard`                  | 启动或复用 Dashboard，显示访问链接                                     |
| `/evoresearch pause`                      | 暂停 Agent 发起新的模型请求，已在运行的实验可以继续                    |
| `/evoresearch resume`                     | 继续研究，重试失败的 API 请求，并应用 `research.md` 中更新的任务限制   |
| `/evoresearch stop`                       | 停止 Agent 和实验，保留结果，当前连接转为只读                          |
| `/evoresearch clean`                      | 选择一项或全部已停止的研究，确认后清理本地文件和 Git 数据              |
| `/evoresearch migrate-db`                 | 备份并升级研究数据库，涉及共用该库的所有项目                           |
| `/evoresearch force-unlock <research_id>` | 仅在报错明确提示、且已核实该研究的所有进程均已退出后，手动解除项目锁定 |
| `/subagents`                              | 全屏打开子 Agent 任务树，查看对话或停止任务                            |

一项研究同一时间只能由一个 Pi 实例连接。切换终端时，请先在原 Pi 中断开连接或退出，再从新终端连接。请保留本地的 `.evoresearch/<research_id>/` 目录。

> [!WARNING]
> 执行 `/evoresearch clean` 前，请先停止项目中的所有研究。确认清理后会永久删除所选研究的本地文件（包括未提交的改动和被 Git 忽略的文件）、Worker 分支、实验归档及研究独占的本地 Git LFS 对象。基线分支、SQLite 记录和 Pi 会话会保留。清理后无法再连接这项研究，也无法以它为起点启动新研究。

## 许可证

[MIT 许可证](LICENSE)
