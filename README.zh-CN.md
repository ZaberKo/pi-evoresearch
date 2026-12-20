![evoresearch — Population research inside Pi](docs/assets/evoresearch-banner.svg)

# pi-evoresearch

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)](tsconfig.json)

[English](README.md) | **简体中文**

在 [Pi](https://github.com/earendil-works/pi) 中开展种群式研究。**Researcher** 为项目提出改进方向；每个 **Worker** 在独立的 Git 分支和 worktree 中实现一项 proposal；**Reviewer** 在正式实验前审查实现。

在 `research.md` 中描述目标、研究方法、修改范围和评估流程，在 `research_spec.json` 中定义测量 Schema 和优化方向。通过 Pi TUI 或本地 Dashboard 跟踪种群、查看 Agent 对话，并在研究过程中向 Researcher 提供指导。

[使用指南](docs/cn/USAGE.md) · [PyTorch + Docker 快速上手](examples/nas-guide.md) · [架构](docs/cn/ARCHITECTURE.md) · [命令与工具](docs/cn/COMMANDS.md) · [配置](docs/cn/CONFIGURATION.md)

## 安装

安装扩展前，先安装 Node.js、pnpm、Git 与 Git LFS，以及已配置可用模型的 [Pi](https://pi.dev/)。

> [!IMPORTANT]
> **Windows 用户** — EvoResearch 需要 Bash 来执行研究命令和运行实验。[Git for Windows](https://gitforwindows.org/) 自带 Git Bash。你可以从 PowerShell 启动 Pi，但研究 Agent 无法使用 Pi 的 `powershell` 工具。普通 Pi 会话不受影响。

安装系统依赖和推荐的命令行工具，让 Agent 充分发挥能力。例如，在 Debian/Ubuntu 上：

```sh
sudo apt update
sudo apt install git git-lfs build-essential python3 curl ca-certificates \
    ripgrep jq fd-find less tmux
git lfs install
```

`ripgrep`、`jq`、`fd-find` 和 `less` 方便 Agent 搜索文件、处理 JSON 和查看日志；`tmux` 适合保持 SSH 终端会话。Debian/Ubuntu 中 `fd` 的可执行文件名为 `fdfind`。

扩展使用你已启用的 [nicobailon/pi-subagents](https://github.com/nicobailon/pi-subagents) 插件。

在本仓库中执行：

```sh
pnpm install
pnpm build
pi install npm:pi-subagents   # 已更新并启用时可跳过
pi install npm:pi-web-access # 可选：网页搜索与读取
pi install /absolute/path/to/pi-evoresearch
```

然后在要改进的项目中启动 Pi：

```sh
cd /absolute/path/to/your-project
pi
```

执行 `/evoresearch help` 确认加载成功。安装完整包，让 Pi 同时发现扩展和准备技能。项目级安装、依赖说明与排错方法见[安装与调试](docs/cn/DEVELOPMENT.md)。

## 准备与启动

使用 `/skill:prepare-evoresearch`，提供目标、允许的修改范围和评估要求。它会创建 `evo-baseline-<commit>` 分支，准备并验证评估接口，编写 `research.md` 和 `research_spec.json`，运行完整的 baseline 评估，并提交准备好的项目与证据。

如需复用领域准备指南，可先用 `/skill:create-evoresearch-domain` 创建领域目录，再将其提供给准备技能。参考 [PREPARE.md 模板](skills/create-evoresearch-domain/assets/PREPARE_template.md)、[PyTorch](examples/domain-preparation-guide/pytorch-training-optimization/PREPARE.md) 和 [JAX/NVIDIA GPU](examples/domain-preparation-guide/jax-training-optimization/PREPARE.md) 领域示例。

检查生成的文件后执行：

```text
/evoresearch start
```

`check` 和 `start` 根据 Pi 当前工作目录确定 Git 仓库，读取其根目录的 `research.md`。`start` 在启动研究前检查 baseline、工作区是否干净、已提交证据、测量 Schema 和必需插件。也可使用 `/evoresearch check` 单独验证准备结果，不调用模型或执行实验。本次研究的起始提交和 baseline 结果在启动时固定。

每项被接受的 proposal 创建一个 Worker。Worker 提交实现与 assignment，然后请求审查。正式实验必须基于已获批准的实现；每轮结束且工作区检查通过后，框架自动提交实验输出，重复测量沿用实现的批准。Worker 自行创建的提交需要重新审查。完成时，框架验证测量数据、生成 `result.json`，并与 `report.md` 一起提交。Researcher 可在其他 Worker 仍运行时，以已完成的 Worker 为父代继续研究；Worker 也可提交报告，放弃不值得继续的方向。详见[角色协作](docs/cn/ARCHITECTURE.md)与[证据规则](docs/cn/TASKS.md)。

## 查看与指导研究

交互式 `start` 会连接到研究并打开 TUI。使用 `/evoresearch view` 重新打开，或用 `/evoresearch dashboard` 打开浏览器界面。

- **TUI：** Agents 展示角色活动和对话；Population 展示 baseline 与 Worker；Settings 展示配置。用 ←/→ 或 1–3 切换页面，Enter 打开选中项，Esc 逐级返回普通 Pi。
- **Researcher 对话：** 打开 Researcher 会话后，按 Enter 或 Ctrl+N 启用输入，在研究运行期间发送指导。Worker 和 Reviewer 的会话只读。
- **Dashboard：** 打开命令提供的完整 HTTPS 认证链接。在 Agents、Population、Results 和 Activity 中比较指标、检查证据、查看已记录的历史。默认自签名证书会触发浏览器警告。请妥善保管访问链接。

Supervisor 在后台独立运行。关闭面板、浏览器或前台 Pi 不会停止研究。在同一个 Git 工作区内打开另一个 Pi，用 `attach` 重新连接。即使指定 ID，也需要本地的 `.evoresearch/<research_id>/` 目录。每项研究只允许一个 Pi 连接，因此应先在原 Pi 中 detach 或退出。已停止的研究以只读方式打开。

```text
/evoresearch help                   # 显示命令帮助
/evoresearch check                  # 验证准备结果与必需插件
/evoresearch migrate-db                # 备份并升级研究数据库
/evoresearch start [user_prompt]    # 新建研究或从已停止的研究派生
/evoresearch attach [research_id]   # 选择研究，或按 ID 连接
/evoresearch detach                 # 断开连接，后台研究继续运行
/evoresearch view                   # 打开已连接研究的 TUI
/evoresearch dashboard              # 打开已连接研究的 Dashboard
/evoresearch pause                  # 暂停三个角色的新对话和摘要请求
/evoresearch resume                 # 恢复研究并应用任务限制变更
/evoresearch stop                   # 停止角色与托管进程，保留 Pi
/evoresearch clean                  # 选择已停止的研究，永久清理其本地文件和 Git 数据
```

停止项目里的研究后，运行 `/evoresearch clean`，选择一项或全部，再核对删除清单。只有一项时直接进入确认。若选中了当前连接的研究，清理会先断开连接并关闭 Dashboard。若其他 Pi 正在查看选中的研究，需先在那个 Pi 中执行 `/evoresearch detach`。

**`clean` 会删除选中目录里的未提交修改和被 Git 忽略的文件**，同时清理 Worker 分支、实验归档引用和研究独占的本地 Git LFS 对象。保留 baseline、SQLite 记录和 Pi 会话。清理后的研究无法再连接或派生。

**异常恢复**　仅在报错明确提示执行 `/evoresearch force-unlock <research_id>` 时使用。先核实该研究遗留的 Git、shell 和实验进程都已退出，再在交互式 Pi 中执行提示的命令，确认解锁后重试原命令。此操作不会终止进程或删除文件。

`pause` 阻止 Researcher、Worker 和 Reviewer 发起新的对话和摘要请求。已发出的请求、工具和后台实验可以完成。插件自行发起的请求由插件管理。`resume` 继续原会话，包括因 API 错误等待恢复的当前 Agent，并可应用 `research.md` 的限制变更，不重置已用预算。Researcher 出错会暂停研究，排除原因后再恢复。proposal 和时间预算只限制新 Worker。继续已停止的研究时，用 `start` 并选择它作为派生来源。派生研究有独立的预算和事件历史，仍可查看来源研究的 Worker 与实验记录。

可在 `start` 后附一段用户输入，作为新建或派生研究中 Researcher 的首条消息的一部分。

详见 [TUI 操作与使用指南](docs/cn/USAGE.md)、[命令行为](docs/cn/COMMANDS.md)和 [Dashboard 界面](docs/cn/UI.md)。

## 插件兼容性

研究角色在各自独立进程中加载 Pi 工具、技能、hooks 和 providers，并受角色权限约束。角色没有交互式 UI：需要用户输入的插件必须处理 UI 不可用和取消的情况。对话框与 widgets 不会转发到 TUI 或 Dashboard。

角色可通过 pi-subagents 使用普通助手，这些助手与种群中的 Worker 分别管理。Researcher 还可使用内置的只读 `research-explorer`，调查实现与实验证据。详见[插件集成与无界面模式](docs/cn/SUBAGENTS.md)。

## 模型与限制

研究 Agent 沿用 Pi 的凭据和 providers。默认继承研究启动时的 Pi 模型与 thinking 设置；之后执行 `/model` 不影响后台研究。

用户级默认配置放在 `~/.pi/agent/evoresearch/config.jsonc`，项目覆盖配置放在 `<your-project>/.pi/evoresearch/config.jsonc`。两个位置也支持 `config.json`，同一位置只保留一个文件。设置 `PI_CODING_AGENT_DIR` 后，它会替代 `~/.pi/agent`。

以下是含可选角色覆盖的简化配置；将模型占位符替换为 Pi 中可用的模型，或省略 `roles` 以继承 Pi 默认设置：

```jsonc
{
  "worktree_gc": { "enabled": true, "keep_last": 50 },
  "llm": {
    "max_concurrent_requests": 4, // 三个正式角色的对话和摘要共享此限额，null 表示不限
    "request_timeout_seconds": 600, // 不含排队时间
  },
  "roles": {
    "researcher": { "model": "provider/research-model", "thinkingLevel": "high" },
    "worker": { "model": "provider/coding-model", "thinkingLevel": "high" },
    "reviewer": { "model": "provider/review-model", "thinkingLevel": "high" },
  },
}
```

每次 `start` 都读取当前角色、LLM 和 worktree 回收配置，包括从旧研究派生时。暂停和恢复沿用本次启动时保存的配置。

Worker 和实验限制写在 `research.md` 的 YAML 中，与模型配置分开：

- `max_concurrent_workers`：未结束的 Worker 数量上限，默认 8。
- `max_parallel_evaluations`：正式实验的并行数量上限，默认沿用 Worker 上限。
- `max_proposals`、`max_walltime`、`evaluation_timeout_seconds`：可选的 proposal 数量、研究时长与实验超时限制。

长时间 Shell 实验不占用模型请求槽。各项研究独立使用自己的限额；CPU/GPU 安排写在任务与 assignment 中。详见[带注释的配置示例](examples/example_config.jsonc)、[配置指南](docs/cn/CONFIGURATION.md)和[任务限制](docs/cn/TASKS.md)。

## 结果与存储

baseline 证据位于 `evo-baseline-<commit>/`。每个 Worker 的记录位于其 worktree 内的 `evo-<worker-id>/`：

```text
assignment.md       proposal 与执行要求
report.md           研究结论与支持证据
result.json         汇总结果与选中的 runs
run-1/metrics.json  第一轮正式实验的测量值
run-2/…             后续运行，包括失败尝试
```

每项研究默认保留最近结束的 50 个符合条件的 Worker worktree。有未提交改动或未归档实验文件的目录额外保留。回收时，Git 会随目录删除被忽略的缓存等文件，保留 Worker 分支和实验归档引用。使用 `git show <final_commit>:evo-<worker-id>/report.md` 查看报告。设置 `worktree_gc.enabled` 为 `false` 可关闭自动回收。

结果汇总最终实现中符合条件的成功 runs，其已保存输出必须仍在当前 Git 历史中。主指标和声明的数值型辅助观测使用算术平均值，其他观测按列表保留原值。Pareto 比较包含 baseline，按每个主目标显式声明的 `min`/`max` 方向计算。详见[测量与聚合规则](docs/cn/TASKS.md)。

协调记录保存在 `~/.pi/agent/evoresearch/state.sqlite`，对话使用 Pi 原生会话。报告、测量数据和实验产物提交到 Git，大文件通过 Git LFS 保存。详见[存储与恢复](docs/cn/STORAGE.md)。

## 开发与更新

本地安装直接引用当前仓库，更新源码不需要再次 `pi install`。应用运行时代码更新时：

1. 用 `/evoresearch stop` 停止研究。如果需要升级数据库，先用旧版停止共用该库的所有研究，并退出其他使用该库的 Pi。
2. 在本仓库执行 `pnpm pi-sync`，按锁文件安装依赖、检查类型并构建。
3. 重启 Pi。若提示升级数据库，先执行 `/evoresearch migrate-db`，再连接或开始研究。升级成功后会显示备份路径。[数据库迁移](docs/cn/DATABASE.md#数据库迁移)

只重启或重载前台 Pi 不会更新仍在运行的后台 Supervisor。仅修改 Dashboard 时，执行 `pnpm build:web` 并刷新浏览器。使用演示数据开发 Dashboard 时，运行 `pnpm dev:fixtures`，打开它打印的链接。

运行 `pnpm dev:fixtures tui` 可在终端预览。`pnpm dev:fixtures dashboard` 和 `pnpm dev:fixtures tui` 都可以在末尾指定 `running`、`paused` 或 `stopped`，按 Ctrl+C 退出。

调试、依赖和平台覆盖见[开发指南](docs/cn/DEVELOPMENT.md)与[测试说明](docs/cn/TESTING.md)。Windows 在 Job Objects 不可用时继续以 best-effort 模式清理进程；强制终止可能遗留后代进程。详见[进程清理限制](docs/cn/STORAGE.md)。

### 删除旧 SQLite 数据

如果程序提示没有迁移路径，并且决定从空库开始，非 Docker 安装可以在停止共用该库的研究、退出 Pi 并备份后删除这些文件：

```sh
pi_agent_dir="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
rm -f -- "$pi_agent_dir/evoresearch/state.sqlite" \
  "$pi_agent_dir/evoresearch/state.sqlite-wal" \
  "$pi_agent_dir/evoresearch/state.sqlite-shm"
```

这会清除该 Pi agent 目录下所有项目的研究记录；项目文件、Git 分支和 Pi 原生会话仍然保留。
