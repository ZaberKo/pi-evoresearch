# 命令与 Agent 工具

本页说明参数、返回值和执行条件。首次使用与 TUI 按键见[使用指南](USAGE.md)，任务文件格式见[准备协议](../../skills/prepare-evoresearch/references/research-format.md)。

## Pi 命令

在普通 Pi 输入框使用。路径包含空格时加引号。`check`、`start`、`attach` 和未连接时的 `config` 查询不需要当前研究；其他操作针对已连接的 Research。

| 命令 | 行为 |
|---|---|
| `/evoresearch` | 已连接时打开研究面板，否则显示帮助 |
| `/evoresearch help` | 显示命令帮助 |
| `/evoresearch check <task.md>` | 只读检查两个任务文件、配置、当前 baseline 分支、干净工作区、已提交文件和结果算术 |
| `/evoresearch start <task.md>` | 自动执行检查，固定当前 baseline commit，保存任务和 baseline 结果，启动新研究 |
| `/evoresearch attach [research-id]` | 不带 ID 列出研究；带 ID 连接，必要时重建 Supervisor，保留暂停状态 |
| `/evoresearch detach` | 解除界面连接，研究仍由原 Pi 持有 |
| `/evoresearch view` | 打开 TUI：查看 Worker 树、指标、三类 Agent 会话并与 Researcher 对话 |
| `/evoresearch dashboard` | 打开当前研究的本地网页，或打印完整访问链接 |
| `/evoresearch pause` | 停止接受新 proposal，已接受的 Worker 继续执行 |
| `/evoresearch resume [task.md]` | 通常恢复派发；已失败时不带文件只重建 Researcher；带文件则应用新限制并恢复派发 |
| `/evoresearch compact [researcher]` | 请求 Researcher 定制压缩，忙时等待当前完整操作结束；不接受 Worker ID |
| `/evoresearch config` | 查看已应用配置、来源和角色模型；未连接时查看当前项目配置 |
| `/evoresearch config reload` | 重读当前研究的框架配置，不修改任务预算 |
| `/evoresearch config reload --global` | 同时显式更新共享 LLM 上限；其他研究采用新共享上限，保留其各自的角色配置 |

`check` 不调用 LLM、setup 或 evaluator，不创建数据库记录。它能检查 baseline 文件和聚合关系，不能证明准备阶段命令的退出状态、测量对应的代码或有没有遗漏成功重复；这些由 prepare 实际执行并核实。`start` 会再次确认检查期间 branch、HEAD 和工作区没有改变。

`pause` 不冻结或取消实验。已有 Worker 收尾期间状态为 `pausing`，结束后为 `paused`。总 proposal 或时间预算耗尽会阻止新派发并通知 Researcher；Worker 容量满时等待空位。`resume` 不清零已用预算或首次启动时间。

Researcher 明确失败后，不带文件的 `resume` 只重建该角色，即使预算耗尽也可使用。它等待旧角色收尾，再建立新 epoch 和会话，保留旧记录，不重放未闭合工具，不改其他 Worker、暂停状态或预算。已有暂停需等角色就绪后再次 `resume` 才解除；带任务文件则明确请求更新限制并恢复派发，仍检查预算。持续失败不会自动循环重试。

`resume <task.md>` 只允许修改 frontmatter 中的限制；正文、Research spec、repo 和 baseline 必须保持一致。它不重跑完整启动检查，不要求修改后的限制已提交或重新测量 baseline。限制变更与恢复一并记录。配置文件的生效时机见[配置说明](CONFIGURATION.md)。

研究运行在持有它的 Pi 内。关闭界面或 detach 不停止研究；退出持有它的 Pi 会停止角色与托管实验。没有全研究 `stop` 或单独 `budget` 命令。

## Researcher 工具

### `launch_worker(parent_worker_id, assignment)`

两个参数均必填：

- `parent_worker_id`：同一 Research 中已完成 Worker 的 ID；`null` 从 start 时冻结的 baseline commit 开始。
- `assignment`：非空 Markdown 文本，包含 proposal、依据和执行安排，不是文件路径。硬件安排也写在这里，框架不解析或预留设备。

有父 Worker 时，读取其分支最新 HEAD，并确认内容仍与完成结果一致，再固定为新 Worker 的 `parent_commit`。每次派发都建立独立的 `evo-<worker-id>` 分支与 worktree；委派保存为其中的 `evo-<worker-id>/assignment.md`。

返回 `{worker_id, status: "accepted"}` 表示已接受，Worker 随后异步启动。暂停、预算耗尽、容量满、父 Worker 未完成或分支内容不一致会返回原因；不要把“已接受”当作实现或实验已经完成。

### `refresh_researcher(handoff_path)`

先把结论、在途工作和下一步写成 Markdown，保存到 Research 目录内。`handoff_path` 可以是该目录内的绝对路径，或相对该目录的路径；文件须存在、非空且不超过 40,000 字符。

调用前先结束本 Researcher 的 Subagent 工作。返回 `{accepted: true}` 后，用交接内容、固定任务和当前研究事实重建 Researcher 会话；Worker 继续执行。这是重建，不是 compact。定制压缩和继承规则见[上下文设计](CONTEXT.md)。

## Worker 工具与执行顺序

```text
实现和调试 → request_review() → 修复并重审 → 通过后 commit
    → bash({command: "...", evaluation: true})，可运行多次
    → 写 result.json，提交选中测量 → complete_worker({report})
```

实验失败后可以查日志并修复；修改实现后必须重新审查、提交和测量。报告及记录的提交不算实现修改。审查、正式实验和完成前，须先结束相关 Subagent 工作，避免并发修改候选代码。

### `request_review()`

无参数。审查当前工作区，包括未提交及新增文件；不要求预先 commit，也不要求实验报告。工具等待 Reviewer 结束，返回审查记录，其中 `verdict` 为：

- `pass`：实现通过；正式实验前提交该实现。
- `repair_required`：按 `feedback` 修复并重新请求审查。
- `needs_decision`：存在需要 Researcher 决定的歧义或冲突，交回 Researcher。

`feedback` 是 Reviewer 的 Markdown 发现原文（Reviewer 最终回复首行为 `Verdict: <verdict>`，程序只解析这一行）。Reviewer 检查 proposal 是否正确实现、改动是否全部在 `Modification scope` 内、评估代码的指标计算与固定条件是否原样保留、候选是否仍可运行；不预测最终成绩，也不运行正式实验。重复审查、实验尚未结束或审查进程异常会返回相应错误；异常结束后可重新请求审查。

### `bash({command, evaluation?, timeout?})`

这是扩展给 Worker 的 Pi Bash 工具：复用 Pi 工具流程和显示，新增可选布尔参数 `evaluation`。原生 Pi Bash 没有此参数。

- 省略 `evaluation` 或设为 `false`：普通 shell，供 setup、实现和调试使用。
- `evaluation: true`：声明正式实验。框架检查审查结论与候选提交、要求当前目录位于 Worker worktree 内，等待实验容量，分配并预创建下一个 `evo-<worker-id>/run-n/`，记录实际进程结果。Worker 自己在命令里把该目录传给评估器的输出目录参数（n 为记录目录中已有最大 run 编号加一）；结束后程序从该目录读取 `metrics.json`，路径不符则该次运行失败并提示应使用的目录。
- `timeout`：本次 shell 的秒数限制；正式实验同时受任务的 `evaluation_timeout_seconds` 约束，取较小者。

命令仍由 Worker 调用准备好的 evaluator，可以按 assignment 设置设备。项目脚本将 `metrics.json` 写入输出目录；框架不通过命令相等或注释猜测实验类型。失败编号不回收，普通运行错误不会自动结束 Worker。正式实验只能由所属 Worker 发起，Researcher、Reviewer 和 Subagent 不能代跑。

### `complete_worker({report})`

`report` 为报告 Markdown 全文（实现与代码版本、选中的 run、更早的 run 及未计入原因、证据路径、结果、观察、附加测量、与已验证结论分开标注的后续想法）。调用顺序固定：所有正式实验跑完 → Worker 写好并提交 `result.json` → 最后调用 `complete_worker({report})`。程序先校验已提交的 `result.json` 和所选运行的 `metrics.json`，通过后才把报告写入并提交为 `evo-<worker-id>/report.md`；不执行实验。`result.json` 固定包含 `primary`、`auxiliary`、`selected_runs`，规则很简单：

1. run 编号只增不减：运行失败或修改实现后修好再跑，用下一个编号，不复用、不覆盖。之前的 run 留作历史，不计入结果。
2. 最终实现按任务的重复策略跑一轮或多轮：一轮就复制该轮的 `primary`、`auxiliary`，`selected_runs` 为 `[n]`；多轮则主指标取算术均值，每轮都是数值的辅助观测也取均值，其他辅助观测如实归纳，`selected_runs` 递增列出全部。
3. 最终实现的成功运行必须全部计入，不能按成绩挑 last、best 或 max。

检查包括 JSON Schema、选择完整性、记录的退出状态、原始测量、提交中的测量、代码与审查一致性和均值。成功返回完成记录：`worker_id`、`branch`、`worktree`、`record_directory`、`final_commit`、`report_path`、`result_path`、`selected_runs`、`metrics`；随后保存最终会话并完成 Worker。PF、排序和界面使用程序复算后保存的数值。

验证失败会返回具体字段、文件或状态错误，Worker 保持未完成，分支上不会留下报告提交。例如均值错误会给出期望值与所选 run；缺少提交会要求提交证据；代码变化会要求重新审查和测量。修复、提交后带同一份报告再次调用，不应修改原始测量来迎合校验。

## 查询工具

三类研究角色及集成的 Subagent 均可使用。查询来自 SQLite，不扫描所有 worktree；它们不替 Researcher 决定选哪个父代。baseline 不伪装成 Worker。

### `list_workers(filters?, sort?, limit?, cursor?)`

默认查询全部状态，按创建时间倒序，每页 30 项；`limit` 为 1–100。

- `filters.status`：状态数组，可用 `queued`、`running`、`reviewing`、`evaluating`、`completed`、`needs_decision`、`failed`。
- `filters.parent_worker_id`：省略表示不限；`null` 选直接从 baseline 创建的 Worker。
- `filters.ancestor_worker_id`：选择其全部后代，不包含自身。
- `filters.text`：搜索 assignment 与登记错误，不扫描文件或日志。
- `filters.primary`：`{key, op, value}` 数组；`op` 为 `lt/lte/eq/gte/gt`，条件取交集。
- `sort`：`{field, direction?, key?}`；`field` 为 `created_at`、`completed_at` 或 `primary`，后者须指定 objective `key`。方向为 `asc/desc`，默认 `desc`；缺失值置后，同值按 ID 排序。

返回 `{items, total, as_of_seq, next_cursor}`。每项仅包含身份、标题、父代、状态及三个对象：

- `git`：`worktree`、`branch`、`parent_commit`。
- `latest_run`：最新实际运行的 `number`、`status`、`commit`；没有运行时为 `null`。
- `result`：已完成结果的 `commit` 和 `primary`；尚未完成时为 `null`。

按一个主指标排序并指定 `limit` 可取 top-k，排序方向由调用者按该指标的 min/max 选择。

### `get_worker(worker_id, as_of?, cursor?)`

返回完整 `worker`，以及分页的 review/evaluation `items`、`total`、`as_of_seq`、`next_cursor`。`worker` 包括 assignment、Git 信息、最终 primary/auxiliary、报告/结果/会话引用和错误，不包含内部认证信息。记录每页 30 条；完整日志与会话按返回路径另行读取。

`as_of` 是研究操作序号，可传列表的 `as_of_seq`，使详情与列表对应同一历史时点。报告路径相对 Worker worktree；补充的 `assignment_path`、`result_path` 为完整路径。

### `get_result_frontier(cursor?)`

比较 baseline 与已完成 Worker。单目标返回全部并列最佳，多目标返回完整 PF；每页 30 项，带分页字段。

每项包括 `id`、`source`（`baseline/worker`）、`worker_id`（baseline 为 `null`）、`metrics`、`commit`、绝对 `report_path`、`accepted_at`、`accepted_seq`。baseline 被支配后会离开 PF，但仍保存在 Research 中。计算只使用 primary 数值和 Research spec `directions` 中的 min/max，不判断正文中的性能约束。

### 分页与错误

`cursor` 是可选、不透明的续页凭据，固定首次查询的历史序号。继续时原样传回 `next_cursor`，保留原 filters、sort、worker 和 as_of；要查看最新结果或更改条件，就省略 cursor 重新查询。无需维护服务器端查询会话。

无效 ID、未知指标、错误排序或不匹配 cursor 会明确报错，并说明有效字段或重新查询方式。查询失败不会创建 Worker、改变结果或消耗 proposal 预算。
