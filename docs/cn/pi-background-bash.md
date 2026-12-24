# pi-background-bash · 后台 Bash

[文档目录](README.md) · [研究角色的后台命令与正式实验](experiments.md)

用 `background_bash` 启动耗时命令，让 Pi 同时处理其他工作。用 `bash_job` 查询或停止命令。命令输出写入日志，任务结束后 Pi 收到状态和日志路径。

## 安装

需要 Node.js 22.19 或更高版本和 Pi 1.10 及以上的 1.x 版本。Windows 使用 Git Bash。EvoResearch 已包含此插件。如需单独使用，先停用提供同名工具的其他扩展，再执行以下命令。

```sh
pi install npm:@zaberchann/pi-background-bash
```

也可以从源码安装。在仓库根目录执行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm --filter @zaberchann/pi-background-bash build
pi install ./packages/background-bash
```

## 使用

可以直接告诉 Pi “在后台跑测试，同时检查最近改动中的 TODO。测试结束后读日志并总结失败原因。”

两个工具直接提供给模型。通过 `ctx.executeTool()` 嵌套调用无法记录最终结果是否送达，因此不支持这种调用方式。

## 预览完成通知

安装工作区依赖后，在仓库根目录运行 `pnpm dev:pi` 或 `pnpm dev:pi --light`。Pi 会显示真实的 `[Background jobs]` 消息块。输入 `/preview-job` 依次查看命令执行成功、非零退出、超时、手动停止和启动失败时的通知。示例命令和日志路径都是模拟数据。

输入 `/subagents` 全屏打开[子任务树](pi-subagents.md#本地预览)。按 ↑ ↓ 选择任务，Enter 查看对话，Esc 返回任务树，再按一次 Esc 返回主界面。输入 `/quit` 退出预览。

## 启动与短暂等待

```js
background_bash({
  command: "python -u analyze.py",
  description: "分析数据分布",
  wait: 3,
  timeout: 600
})
```

| 参数 | 含义 |
| --- | --- |
| `command` | 必填 Shell 命令 |
| `cwd` | 默认当前 Agent 的工作目录，相对路径基于该目录解析 |
| `description` | 可选的简短用途说明；未提供时省略 Description 行 |
| `wait` | 本次最多等待结果多少秒，默认 3，支持非负有限数（含小数），没有固定秒数上限；null 表示一直等待结束；0 表示登记后尽快返回 |
| `timeout` | 命令实际执行的秒数上限，必须大于 0；省略表示不额外限制执行时间 |

`wait` 到期只结束这次工具等待，原进程继续运行。如果在 `background_bash` 返回前主动取消这次调用，程序会请求停止任务。`timeout` 限制命令执行时间，转入后台不会重置它。不要在命令后加 `&` 或 `nohup` 来代替任务管理。

无论短等待期间是否已经结束，工具都只返回 `job_id`、当前状态、日志位置和必要的退出或错误信息，不附带命令输出。`queued`、`running`、`finishing` 都不代表成功完成，不应因此再次启动同一个命令。

## 查询与停止

```js
bash_job({ action: "list" })
bash_job({ action: "list", include_finished: true })
bash_job({ action: "get", job_id: "job_abcdefghijkl" })
bash_job({ action: "get", job_id: "job_abcdefghijkl", wait: 10 })
bash_job({ action: "stop", job_id: "job_abcdefghijkl" })
```

- `list` 默认展示当前会话所有未结束任务；`include_finished: true` 追加按结束时间倒序排列的最近 20 个已结束任务，另有历史记录时明确显示省略数量。列表不代表 Agent 已经处理了完成结果。
- `get` 返回命令、时间、状态、执行结果和日志路径，不读取日志正文。省略 `wait` 或传 `0` 会立即查询。传正数时，任务提前结束或等待到期都会返回当前状态。等待到期或取消这次 `get` 都不会停止后台任务。`wait` 必须是非负有限数，传 `null` 会报错。
- `stop` 取消排队或停止进程树。确认停止后返回 `stopped`。30 秒仍未收尾时返回 `stopping`，需要等待最终状态。任务已经结束时保留原结果。

`list` 返回 JSON 数组，无匹配任务时返回 `[]`。尚无日志路径时，`log` 为 `null`。若有更早的已结束任务被省略，数组末尾会附加一项，例如 `{"omitted_finished":3}`。已知任务 ID 时仍可用 `get` 查询。

```json
[{"job_id":"job_abcdefghijkl","status":"running","description":"分析数据分布","cwd":"/project","log":"/absolute/path/output.log"}]
```

`get` 和 `stop` 返回带字段名的文本。启动和停止任务时，回执省略任务描述和工作目录。列表、详情和完成通知保留工作目录和已填写的任务描述。启动返回、完成通知和 `get` 都会按实际情况显示退出码、错误与停止原因。只有 `get` 额外显示完整命令、创建时间、结束时间（如有）和调用方指定的 `Requested timeout`。超时错误中的秒数表示实际生效的执行时限。

有错误时，`Error` 放在返回内容的最后。框架生成的诊断和修复建议直接显示。来自 Git、文件系统或进程启动的原始异常用 `<raw_error>` 标明范围，保留原文与换行。命令本身的 stdout 和 stderr 仍只写入日志。

任务失败和工具操作失败是两回事：`get` 成功查到 `failed` 任务仍是正常工具结果；任务状态继续显示失败。参数不合法、任务不存在才是查询错误。`stop` 遇到实际停止失败会返回明确错误；任务原本已经失败则只是无需停止。结构化任务数据仍保存在工具的 `details` 中供程序使用，不替代给模型的文字说明。

任务 ID 独立于操作系统 PID 和 Pi Session ID。只有启动任务的会话能查询或停止它。后台命令使用管道，不提供 PTY 或交互式输入。

## 按需读取日志

工具返回和自动通知都不附带日志正文，包括短等待内完成、失败和停止的任务。`bash_job` 不提供日志过滤或分页参数。Agent 根据任务需要，使用现有文件工具选择要进入上下文的内容。

```js
// 读取第 200 行起的 60 行
read({ path: "/absolute/path/output.log", offset: 200, limit: 60 })

// 会话启用了 grep 时，可搜索匹配行及其前后各 5 行，最多返回 20 个匹配
// 关键词由 Agent 根据实际任务选择，框架不据此判定任务状态。
grep({ path: "/absolute/path/output.log", pattern: "FAILED|Traceback", context: 5, limit: 20 })
```

如已启用 `bash`，还可用 `tail`、`rg` 或 `awk` 检查日志。日志刚登记时可能尚未创建，查询状态不依赖日志文件。程序不会从输出中挑选错误行或生成摘要。需要立即读取简短输出的命令可用原生 `bash`。

## 完成通知

```mermaid
flowchart TD
    A[Agent 调用 background_bash] --> B{等待时间内完成?}
    B -->|是| C[返回最终状态和日志路径]
    B -->|否| D[返回 job_id 和日志位置，任务继续运行]
    D --> E[Agent 可继续工作或结束本轮]
    D -.-> F[bash_job 查询状态、等待或停止]
    C --> H[Agent 按需读取或搜索日志]
    G --> H
    E --> G[完成后通知状态和日志路径]
```

任务完成包括日志收尾。每个任务单独发送一条 `background_bash.completion`，包含任务说明、状态、退出信息、错误原因和日志路径。启动、查询详情或停止任务时已收到最终状态的，不再重复通知。仅列出任务不会取消通知。去重依据是会话里已保存的工具结果和通知，与日志是否已读无关。

忙碌会话在下次模型请求前或本轮结束时接收通知。空闲时第一条通知通过 Pi 的 follow-up 唤醒会话，其余通知在 `before_agent_start` 中加入同一轮。暂时无法投递时每隔 250 毫秒重试。用户中断、模型报错或会话关闭后不会自动唤醒。没有固定周期的进度通知，无需轮询。

## Shell 配置和环境

`bash` 与 `background_bash`都使用 Pi 的 `shellPath` 和 `shellCommandPrefix`。这是 Pi 自身的设置：用户文件为 `~/.pi/agent/settings.json`（设置 `PI_CODING_AGENT_DIR` 时改用该目录），项目文件为 `<项目>/.pi/settings.json`，按 Pi 的项目信任规则加载覆盖项。

在 Windows 上原生运行 Pi 时，Pi 默认会查找 Git Bash。在 Pi 输入框执行 `!echo "$BASH_VERSION"`，应看到 Bash 版本号。如果 Pi 找不到 Bash，请将 `shellPath` 设为 `bash.exe` 的实际路径（例如 `C:/Program Files/Git/bin/bash.exe`）。不要将它设为 `pwsh.exe` 或 `powershell.exe`。在 WSL 中运行 Pi 时，使用 Linux 环境中的 Bash。

`shellCommandPrefix` 在每条命令前添加一次，例如 `source /path/to/env.sh`。后台任务记录包含此前缀的实际执行命令。Shell 不自动读取交互式或登录启动文件；需要的环境初始化应通过前缀或命令显式指定。

后台任务在提交时继承进程环境，并与原生 `bash` 一样补充 Pi 的 bin 搜索路径及当前会话的 `PI_SESSION_ID`、`PI_SESSION_FILE`、`PI_PROVIDER`、`PI_MODEL`、`PI_REASONING_LEVEL`。环境变量值不会写入任务记录。

## 会话与存储

重新加载扩展、切换或关闭 Pi 会话时，插件会停止该会话的后台任务。Windows 优先使用 Job Objects，无法使用时尽力终止进程树，强制停止后可能仍有子进程存活。

普通任务保存在 Pi 的 agent 目录下，默认路径为 `~/.pi/agent/background-jobs/<会话 ID 的哈希>/<任务 ID>/`。每个目录包含 `job.json` 和合并 stdout、stderr 的 `output.log`。命令和日志可能含有敏感信息。

正常退出保留终态和停止原因。重新查询同一会话时，若历史记录仍处于未结束状态，会标记为 `interrupted`，说明上次未能记录最终结果；不会自动重新执行命令，也不会将它猜测为成功。

## 测试

安装工作区依赖后，在 `packages/background-bash/` 运行 `pnpm test` 构建并测试独立插件。
