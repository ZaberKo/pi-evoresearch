# 后台 Shell 任务

[文档目录](README.md) · [工具参考](TOOLS.md) · [上下文与通知](CONTEXT.md)

`background_bash` 和 `bash_job` 随 pi-evoresearch 一起加载，不需要启动 Research，也不需要另装插件。`bash` 保持原生参数和同步执行，只用于普通命令；正式实验统一通过 `background_bash({evaluation:true})` 执行，需要一直等待可设置 `wait: null`。

普通 Pi 会话和框架的 Researcher、Worker、Reviewer 都有这两个工具。Reviewer 使用后台命令仍须遵守只读、低成本检查的职责。

等待 `background_bash` 启动的任务时，向 `bash_job` 传入 `action: "get"`、返回的 `job_id` 和正数 `wait`。`subagent_wait` 只等待子 Agent 的消息或结果。

## 如何加载，Agent 从哪里了解用法

独立插件 `@zaberko/pi-background-bash` 提供两个工具。EvoResearch 为正式 Worker 接入实验调度和结果校验。

| 会话 | 加载方式 |
| --- | --- |
| 普通 Pi 会话 | 加载 pi-evoresearch 扩展时自动注册，无须 `/evoresearch start` |
| 正式 Researcher、Worker、Reviewer | 框架创建会话时自动加载同一套后台工具实现，每个会话独立管理自己的任务 |
| 子 Agent | 继承父会话允许的后台工具，每个会话独立管理任务，不能发起正式实验 |

Agent 可直接看到工具的 `description` 和参数 schema 中的说明，包括等待与执行超时的区别、默认值、如何查询或停止、按需读取日志、完成通知以及不要重复启动仍在运行的命令。三个正式角色的 system prompt 另外说明各自的职责约束；只有正式 Worker 的工具 schema 提供 `evaluation` 参数。使用这些工具不依赖 Agent 自己去阅读本页文档。

## Shell 配置和环境

`bash` 与 `background_bash`（包括正式实验）都使用 Pi 的 `shellPath` 和 `shellCommandPrefix`。这是 Pi 自身的设置：用户文件为 `~/.pi/agent/settings.json`（设置 `PI_CODING_AGENT_DIR` 时改用该目录），项目文件为 `<项目>/.pi/settings.json`，按 Pi 的项目信任规则加载覆盖项；不是 `.pi/config.json` 或 evoresearch 配置。

在 Windows 上原生运行 Pi 时，Pi 默认会查找 Git Bash。在 Pi 输入框执行 `!echo "$BASH_VERSION"`，应看到 Bash 版本号。如果 Pi 找不到 Bash，请将 `shellPath` 设为 `bash.exe` 的实际路径（例如 `C:/Program Files/Git/bin/bash.exe`）。不要将它设为 `pwsh.exe` 或 `powershell.exe`。在 WSL 中运行 Pi 时，使用 Linux 环境中的 Bash。

`shellCommandPrefix` 在每条命令前添加一次，例如 `source /path/to/env.sh`。后台任务和正式实验记录包含此前缀的实际执行命令。Shell 不自动读取交互式或登录启动文件；需要的环境初始化应通过前缀或命令显式指定。

后台任务在提交时继承进程环境，并与原生 `bash` 一样补充 Pi 的 bin 搜索路径及当前会话的 `PI_SESSION_ID`、`PI_SESSION_FILE`、`PI_PROVIDER`、`PI_MODEL`、`PI_REASONING_LEVEL`。环境变量值不会写入任务记录。为便于复现，实验依赖的初始化脚本应保存在项目中。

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
| `evaluation` | 仅正式 Worker 提供，声明一次正式实验，默认 false |

`wait` 到期只结束这次工具等待，原进程继续运行。如果在 `background_bash` 返回前主动取消这次调用，程序会请求停止任务。`timeout` 限制命令执行时间，转入后台不会重置它。不要在命令后加 `&` 或 `nohup` 来代替任务管理。

无论短等待期间是否已经结束，工具都只返回 `job_id`、当前状态、日志位置和必要的退出或错误信息，不附带命令输出。`queued`、`running`、`finishing` 都不代表成功完成，不应因此再次启动同一个命令。

## 默认交互方式

普通后台命令和正式实验共用以下规则：

- 任务仍在进行时，Agent 可做其他允许的工作，或结束当前回复等待完成通知，无需反复调用 `get`。
- 如果启动、查询详情或停止任务时已经收到了最终状态，Agent 应直接处理结果。程序不会再发一条完成通知。
- 需要中途判断是否继续：调用 get(wait: 60) 等待最多一分钟，提前完成则立即返回；否则按需阅读日志，再决定继续等待或 stop。60 秒只是例子，间隔由任务需要决定。
- 不提供固定周期的进度通知。Agent 结束回复后，只在任务完成时自动继续，不会定时检查仍在运行的任务。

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
- `stop` 取消排队或停止进程树。确认停止后返回 `stopped`。30 秒仍未收尾时返回 `stopping`，需要等待最终状态。任务已经结束时保留原结果。如果正式实验已经把退出结果交给 Supervisor 校验，停止请求不能撤销这次提交。工具按校验结果返回成功或失败。取消实验时若无法确认清理结果，工具返回 `failed` 并说明原因。

三个 action 都使用带字段名的文字，不向模型输出 JSON。`list` 每个任务一个短块，例如：

```text
Background tasks: 1 active, 0 finished shown.

Task: job_abcdefghijkl
Status: running
Description: 分析数据分布
Working directory: /project
Log: /absolute/path/output.log
```

未提供 `description` 时省略该字段。启动返回、完成通知和 `get` 都会按实际情况显示退出码、错误与停止原因。只有 `get` 额外显示完整命令、创建时间、结束时间（如有）和调用方指定的 `Requested timeout`。正式实验还可能受研究设置的更短时限约束。超时错误中的秒数表示实际生效的执行时限。

正式实验还在排队、未分配日志路径时显示 `Log: pending`。没有日志路径就结束的任务显示 `Log: none`。分配实验目录后会显示 `Experiment`、`Experiment directory` 和 `Code commit`。输出提交成功后还会显示 `Output commit`。若命令已经退出，状态仍为 `finishing`，需等校验和保存结束。即使退出码为 0，也要以最终状态判断实验是否成功。

有错误时，`Error` 放在返回内容的最后。框架生成的诊断和修复建议直接显示。来自 Git、文件系统或进程启动的原始异常用 `<raw_error>` 标明范围，保留原文与换行。命令本身的 stdout 和 stderr 仍只写入日志。

例如，评估脚本把结果写入其他实验的目录时，Supervisor 在实验结束后检查工作区，拒绝自动提交，并在错误中列出违规路径。Worker 会在 `background_bash` 的直接返回、异步完成通知或 `bash_job get` 的 `Error` 字段看到原因。Reviewer 的审查意见由 `request_review` 单独返回。

若只是输出参数写错，先读日志和输出，确认原因。要沿用原批准和测量结果，在原 Worker 分支和启动提交上撤销本次暂存的改动，把误改的已跟踪文件（含已归档的实验）恢复到 HEAD。只删除确认由本次实验新建且无需保留的文件和目录。工作区恢复干净后，可用下一个编号重试。若手动提交修复或保留失败输出，新提交需重新审查和测量。

启动记录缺失、分支或 HEAD 改变、无法核实工作区状态时，先保留现场并排查。框架不会自动执行清理。

任务失败和工具操作失败是两回事：`get` 成功查到 `failed` 任务仍是正常工具结果；任务状态继续显示失败。参数不合法、任务不存在才是查询错误。`stop` 遇到实际停止失败会返回明确错误；任务原本已经失败则只是无需停止。结构化任务数据仍保存在工具的 `details` 中供程序使用，不替代给模型的文字说明。

任务标识独立于操作系统 PID 和 Pi session ID。其他会话无法通过 `bash_job` 查询或停止它。任务结束后仍可查询。普通任务的完整输出保存在日志文件中，正式实验引用已有实验日志；查询状态不依赖日志是否可读。任务刚登记时日志可能尚未创建，正式实验排队时也可能尚未分配日志路径；不需要为获取路径而轮询；完成通知会携带已分配的日志路径。需要中途检查时才查询。

第一版使用普通管道，不提供 PTY 或交互 stdin；也不根据日志关键字或输出静默判断成功、就绪或失败。

## 按需读取日志

工具返回和自动通知都不附带日志正文，包括短等待内完成、失败和停止的任务。`bash_job` 不提供日志过滤或分页参数。Agent 根据任务需要，使用现有文件工具选择要进入上下文的内容：

```js
// 读取第 200 行起的 60 行
read({ path: "/absolute/path/output.log", offset: 200, limit: 60 })

// 会话启用了 grep 时，可搜索匹配行及其前后各 5 行，最多返回 20 个匹配
// 关键词由 Agent 根据实际任务选择，框架不据此判定任务状态。
grep({ path: "/absolute/path/output.log", pattern: "FAILED|Traceback", context: 5, limit: 20 })
```

角色允许时，还可通过普通 `bash` 使用 `tail`、`rg`、`awk` 等工具。正式实验从排队到收尾期间，Worker 的 `bash`、`background_bash`、`subagent_*` 和 `send_message` 均被禁用。此时用会话中已启用的只读文件工具查看日志，用 `bash_job` 查询或停止任务，确认任务结束后才能修改实现。直接读取返回的日志文件路径，避免依赖对项目目录的扫描，因为研究内部目录受 Git 忽略规则影响。读取和搜索的输出上限由对应工具处理，不在后台管理器中再实现一套查询或截断规则。

非零退出仍返回失败状态和退出码；超时、进程启动失败或实验校验失败会保留明确的框架错误原因。程序不从 stdout/stderr 自动挑选“报错行”，也不生成日志摘要。需要立即读取简短输出的命令仍可使用原生 `bash`。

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

图中的完成包含日志收尾；正式实验还包括指标校验与 SQLite 记录。主动中止或关闭的会话不会被完成通知自动唤醒；若最终结果已通过工具返回，也不会重复通知。

每个需要通知的任务单独发送一条 Pi 自定义消息，包含任务说明、状态、退出信息、必要的框架错误原因和日志路径，不附带日志正文或原始命令。同一批完成的任务各自记录任务 ID，整批进入会话后只触发一次模型请求。

忙碌会话在工具返回后的下次请求前，或当前轮次结束时，批量接收已完成的任务。正常空闲时，通过 Pi 的 follow-up 交付通知并继续对话。Agent 可以结束本轮等待任务，无须循环查询或 sleep。用户中断、模型错误或会话关闭后不自动唤醒。

任务完成或 Agent 收尾结束时会检查是否需要投递。空闲唤醒须等 Pi 报告当前轮次的最终状态。正常结束且还有待交付结果时，若会话暂时无法接收，则每隔 250 毫秒重试。结果送达或会话中断、报错、关闭后停止重试。

短等待已经直接返回最终结果，或 `get` / `stop` 已经返回最终结果时，不再补发相同完成通知。去重依据会话中持久化的工具结果及自定义消息；仅创建待发送消息不算送达。送达表示 Agent 已获知最终状态，不表示它读过日志；程序不跟踪读取行数，也不要求读完日志才确认通知。Worker 更新与后台任务通知复用同一个送达实现，但仍各自保留消息类型和内容。

正式角色的空闲唤醒与用户输入共用同一个入口，等输入准备和当前轮次的收尾结束后再判断是否需要唤醒。普通 Pi 会话用第一条通知请求唤醒，等 Pi 开始处理这条通知时，再通过 `before_agent_start` 把其余通知附到同一轮。这样，即使其他插件先唤醒 Pi，也不会提前收到半批结果。Pi 的扩展接口不报告其他插件的输入钩子是否还在准备用户消息。

研究暂停期间，任务继续运行并保存结果。Pi 能接收完成通知时，Dashboard 和 TUI 的实时对话可在恢复前看到通知。父会话如果已经在等待恢复，后到的通知可能要等到下一次请求前才写入对话。新的模型请求统一等到恢复后发出。用户主动中断 Agent 后，完成结果不会自行重启模型。如需停止后台命令，可用 `bash_job`。

Research stop 或所属角色退出会清理该角色任务，记录停止原因。研究角色在收到 Supervisor 的退出信号时，先同步记录停止意图和原因，再清理共享 ProcessGuard，避免用户 stop 被误记成普通失败。退出、reload 或切换前台 Pi 会话不影响独立后台研究；普通 Pi 会话自己的后台任务仍在该会话退出、reload、切换/新建时清理。`/evoresearch stop` 只停止已连接的研究。

Windows 的共享 ProcessGuard 为每条命令持有独立 Job Object。命令启动助手先加入 Job，随后才运行命令；shell 退出后仍等待 Job 中的后代。单任务取消直接终止对应 Job，并等待成员归零；其他命令继续运行。没有 Job Object 时允许 best-effort `taskkill`，不因原生依赖缺失而拒绝启动。`taskkill` 的启动失败、非零退出和超时均报告错误，原 PID 消失不能将这些错误变成成功。角色异常退出后，独立 Guard 通过 IPC 断连收尾；Supervisor 核对清理结果后才释放关联 Worker 的资源名额。强杀场景、清理结果文件及降级限制见[存储与进程清理](STORAGE.md)。

## 正式实验

Worker 可使用 `background_bash({command, evaluation:true})` 执行正式实验。排队、run 分配、目录创建、进程登记、执行、指标校验、输出提交和 SQLite 收尾由正式实验流程负责。code_commit 记录获批版本，重复实验共用这个值；输出提交接在本次启动 HEAD 之后，父提交由 Git 自身保存。进程结束、日志关闭且工作区检查通过后，程序自动提交该 run 目录并记录 output_commit，再向 Worker 交付最终状态。脚本或指标失败也保存输出，但测量不参与聚合。工作区违规时不自动提交，文件留给 Worker 处理。未启动的命令不自动提交目录，避免误保存已有文件。自动保存失败通过 archive_error 单独报告，运行标为 failed，并终止 Worker，不重试保存。

启动前同时检查工作区和暂存区，拒绝未提交修改及未忽略的新文件。结束时无论成功、失败或取消，都检查本次 run 目录外的新增、修改或删除并在结果中列出违规文件；正常忽略的缓存不在此列。发现工作区违规时不自动提交任何文件，保留现场让 Worker 自行处理。恢复原获批版本可以直接重试，手动提交新版本后需要重新审查。失败 run 不会因为后续修复而改记成功，也不会自动作废其他已验证的运行。修复实现后须提交、重新审查并测量新实现；旧实现的成功 runs 保留历史，但不混入新实现的聚合。工作区检查通过时，自动提交使用独立暂存区，只加入本次 run 目录。

`wait` 可以在排队时到期；真正分配 run 以后才返回对应实验编号和目录。执行超时不包含排队，取 `timeout` 与 Research 的 `evaluation_timeout_seconds` 中较短的已设置限制。

命令退出码 0 后，如果指标校验不通过，任务仍是 `failed`。后台任务只在日志和框架收尾结束后才宣布完成。失败或取消的记录也交给 Supervisor。Worker 向 Supervisor 提交一次收尾请求，等待指标校验和输出保存，不设置固定的确认等待期限；大文件归档期间任务保持 finishing，Worker 仍被冻结。所属角色退出可取消等待，Supervisor 仍会处理已收到的收尾请求。注册进程等请求同样等待确认；实际错误或所属角色取消会结束等待，不报告实验成功。

正式实验直接使用原有 `execution.log`，不再复制一份命令日志。SQLite 是实验状态的权威来源，后台任务记录只是执行与通知信息。

Worker 在实验排队、执行和输出保存期间保持代码冻结，仍可调用 `bash_job` 查询或停止。自然空闲且仍有后台任务或未交付完成结果时，Worker 不会被判定为异常结束，Reviewer 也不会提前提交最终反馈。请求审查、完成 Worker 或 refresh Researcher 前，需结束或停止所属后台任务，并接收最终结果（自动通知或 `bash_job get/stop`）；不会把未交付的 Shell 结果遗留在旧会话。

## 存储与实现

普通 Pi 会话的数据位于 Pi agent 目录的 `background-jobs/<session-id 的哈希>/<job-id>/`；研究角色使用运行时的 agent 目录，按其原生 session ID 隔离。每个任务包含 `job.json` 和普通命令的 `output.log`。正式实验的任务记录引用已有实验日志。

正常退出保留终态和停止原因。重新查询同一会话时，若历史记录仍处于未结束状态，会标记为 `interrupted`，说明上次未能记录最终结果；不会自动重新执行命令，也不会将它猜测为成功。

- `packages/background-bash/src/jobs.ts` 管理任务、日志、记录和等待。
- `packages/background-bash/src/extension.ts` 注册工具，按会话交付通知。
- `packages/background-bash/src/completion-inbox.ts` 处理空闲唤醒与完成通知去重。
- `src/background/` 接入研究角色的环境、实验执行器和实验结果展示。
- `src/runner/shell.ts` 处理正式实验的排队、输出保存和数据库操作。
