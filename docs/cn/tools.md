# Agent 工具参考

[文档目录](README.md) · [人工命令](commands.md) · [调用关系](architecture.md)

本页说明暴露给模型的 tool call。基础工具由 Pi 提供，委派和后台命令由随包安装的两个插件提供；内部 `launch`、`review_result`、`close_worker` 等 Supervisor 方法不是模型可直接调用的工具。

## 工具与角色

| 工具                             | Researcher | Worker | Reviewer | 辅助 Subagent                 |
| -------------------------------- | ---------- | ------ | -------- | ----------------------------- |
| `launch_worker`                  | 可用       | —      | —        | —                             |
| `refresh_researcher`             | 可用       | —      | —        | —                             |
| `request_review`                 | —          | 可用   | —        | —                             |
| `approve_review`、`request_changes` | — | — | 可用 | — |
| `stop_worker`                    | 可用       | —      | —        | —                             |
| `complete_worker`                | —          | 可用   | —        | —                             |
| `background_bash` / `bash_job` | 可用 | 可用 | 只读检查 | 按父级权限和 Agent 定义继承 |
| `background_bash` 的 `evaluation:true` | — | 可用 | — | — |
| `list_workers`         | 可用       | —      | 可用     | 随所属角色，Worker 助手不可用 |
| `get_worker`                     | 可用       | —      | 可用     | 随所属角色，Worker 助手不可用 |
| `get_result_frontier`            | 可用       | —      | 可用     | 随所属角色，Worker 助手不可用 |

研究角色和助手通过受 ProcessGuard 管理的 `bash` 执行命令，不使用 Pi 独立的 `powershell` 工具。普通 Pi 会话的工具设置不受影响。Reviewer 的 Bash 仅供只读检查和低成本验证；正式实验只允许所属 Worker 执行。辅助 Agent 通过 `subagent_spawn` 异步启动；查询工具还必须符合其定义中的工具列表，注册不代表自动启用。基础文件工具与委派权限见 [插件与研究角色](architecture.md#插件与研究角色)。

工具参数通过 Pi 的 schema 校验，业务层进一步检查身份、状态和证据。失败返回可修正的工具错误，不应把错误理解成成功接受。下面的 JSON 例子只说明接口形状；示例指标需替换为实际 spec 声明的字段。

`launch_worker`、`complete_worker`、`refresh_researcher`、`approve_review`、`request_changes` 仅允许所属角色的模型直接调用（Pi `model-only`）。其他工具不能通过 `ctx.executeTool()` 间接调用它们。

## launch_worker

```json
{
  "parent_worker_id": null,
  "description": "探索重复计算的复用",
  "assignment": "研究是否能复用重复计算以减少开销。保持任务规定的结果正确性与评估条件，依据现有证据决定实现方式。"
}
```

三个字段均必填：

| 字段               | 含义                                                                             |
| ------------------ | -------------------------------------------------------------------------------- |
| `parent_worker_id` | 必填。同一 Research 的 completed Worker ID；baseline 传 JSON `null`，也接受精确的字符串 `"null"`。工具入口将后者转换为真正的 null 后再提交，兼容模型提供方的文本序列化；不转换大小写、空白或其他字符串。不存在的 ID 返回 Worker 不存在的错误 |
| `description`      | 非空简短说明，最多 500 字符，独立存储用于列表展示                                |
| `assignment`       | 非空 Markdown 全文，最多 200000 字符；不是文件路径，也不是必须写到实现细节的计划 |

Researcher 说明研究方向、依据和必要约束，Worker 自己调查代码并实现。程序不从 Markdown 标题提取 description，不根据正文识别设备或执行规则。

成功返回：

```json
{ "worker_id": "abcdefghijkl", "status": "accepted" }
```

它表示已经接受，不表示 Worker 已完成。成功工具返回写入原生 JSONL 后，Supervisor 才创建独立分支/worktree 并启动 Worker；此前保留 queued。Researcher 可继续工作。最后一个 proposal 名额被接受时，工具同时提醒已达上限，之后调用返回预算错误；不会自动暂停研究。assignment 保存为该 Worker 实验目录中的 `assignment.md`。

父 Worker 必须完成并有最终会话；程序检查其分支当前内容仍与完成结果一致，才将其固定的 `final_commit` 用作新 Worker 的 `parent_commit`。预算或容量限制、无效父代、父代证据变化都会返回具体错误。同一回复可包含多次派发；是否被接受逐项检查。暂停阻止后续模型请求；暂停前已发出请求产生的派发工具仍可完成登记，新 Worker 在首次模型请求前等待恢复。

若工具报错，或 Researcher 已退出并完成收尾而仍未保存本次成功返回，则撤销这次未生效派发：确认所属进程退出，删除本次 worktree/分支；在一个事务中标记 failed、保留原因、退回 proposal 次数并使原请求返回失败。历史事件和接受回执保留用于审计，同一请求不能再次返回成功。暂停或 API 等待不触发撤销；正常启动后失败的 Worker 不退次数。其他工具沿用事务、去重和所属进程退出清理，不因返回缺失额外回滚文件或停止效果。

同时保存派发会话的引用，供后续 Reviewer 提取摘要及近期对话文字；不会在 launch 时预先运行审查或摘要模型。来源边界见 [context.md](context.md#reviewer继承派发意图)。

## refresh_researcher

```json
{ "handoff": "## 已知结论\n……\n\n## 后续方向\n……" }
```

`handoff` 是必填字符串，当前接口不设内容长度上限，也接受空字符串。函数覆盖写入一份 `researcher_handoff.md`，成功返回：

```json
{ "handoff_path": "researcher_handoff.md" }
```

路径相对于 Research 目录。调用前需结束本 Researcher 的辅助任务并完成结果交付，并结束或停止其后台 Shell 任务。当前完整工具批次结束后，原 Researcher 在同一进程、同一 Agent、同一会话文件中总结全部旧保留上下文，并用 Pi 的公开压缩记录和上下文重载接口继续。Full History 保留完整记录，Context 不保留旧对话尾部；summary 只包含历史研究讨论摘要；程序在后续继续消息中提供文件引用和 SQLite 的在途 Worker 简表，存在 handoff 时附上路径和读取说明，不注入正文。Worker 和 Reviewer 继续运行，未交付通知留在 inbox。详见 [refresh](context.md#refresh保留历史上下文只保留-summary)。

## request_review

唯一可选参数是 `reviewer_id`：省略、JSON `null` 或字符串 `"null"` 创建 Reviewer；传入本 Worker 的已有 Reviewer ID 时，必须有已完成审查的会话记录。如果后来有失败或中断的轮次，程序从最后一次完成的审查位置复制会话，跳过未完成轮次的对话。不能使用其他 Worker 的 Reviewer。新 Reviewer 使用独立会话，首次输入包含 XML 包裹的 Researcher 全部有效上下文摘要（包含近期对话）、另外附上的近期完整文字和当前任务；复用时只追加当前任务。不自动附带数据库中的既有审查反馈。

```json
{"reviewer_id": null}
```

必须先提交实现和 assignment，再请求审核。工具等待审核结束，返回普通文本：Reviewer ID、commit、decision，随后是 `<reviewer_feedback>` 包裹的完整 Markdown 反馈。`review_id` 是内部每轮审核 ID，不提供给 Worker；同一个 `reviewer_id` 可以有多轮记录。

Reviewer 调用无参数 `approve_review()` 或 `request_changes()` 表达结论，然后以普通 Markdown 回复。长反馈不放入工具 JSON 参数。运行状态 `completed` 和结论独立：只有 `completed` 且 `decision: approved` 才允许对该 commit 启动正式实验；程序自动保存输出产生的 commit 沿用批准；Worker 自行提交的新 commit 必须审核，回到先前获批的 commit 可以复用批准。同一 commit 以最新已完成的审查结论为准，审查进程失败不产生新的否决结论。

启动 Reviewer 前会检查 Worker 根目录的 `.gitignore` 是普通文件，且其规则仍忽略整个 `.evoresearch/` 目录；缺失、删除或否定规则会直接返回错误给 Worker，不启动 Reviewer。修复后可重新调用。

Reviewer 处于 api_error 时，原调用仍等待，不能另起审查或把它当成已结束的 Reviewer 复用；用户全局恢复后继续原审查。内部故障才结束调用并返回错误。以下仍会返回错误：辅助任务未交付、后台 Shell 任务未结束、已有审查/实验在进行、派发会话无法形成完整边界、Reviewer 内部故障、反馈为空、工作区在审查期间变化。最后一项用于确保反馈绑定的是实际检查的代码。修正问题后可重新调用。

## 正式实验：background_bash 的 evaluation 参数

正式实验只通过 Worker 的 `background_bash` 工具声明 `evaluation: true`。普通 `bash` 使用原生参数，仅用于普通命令，不提供实验入口。以下为 `background_bash` 的调用参数：

```json
{
  "command": "python evaluate.py --output-dir evo-abcdefghijkl/run-1",
  "evaluation": true,
  "timeout": 600
}
```

- 省略 `evaluation` 或设为 false：普通 shell，用于 setup、实现、调试和 Git。
- `evaluation:true`：正式实验，要求当前 commit 已由本 Worker 的 Reviewer 明确批准、实现已提交、证据与工作区一致，且不在审查期间。
- `timeout`：本次调用的秒数限制；与任务 `evaluation_timeout_seconds` 同时存在时取较小值。

正式实验的执行顺序：

1. 等待本 Research 的实验名额。满额时保留同一次调用，不需要轮询或重试，也不占 LLM 请求槽。
2. 从 SQLite 最大 run 编号加一，登记 Evaluation。失败编号保留。
3. 在 command 执行前创建分配的目录和 `execution.log`。若目标目录已存在则报错保留证据，不覆盖；该次登记的编号仍保留。
4. 执行 Worker 给出的命令，结束后读取该目录的 `metrics.json`，记录退出状态和测量。
5. 归档实验输出。若归档中缺少 `execution.log`，即使命令正常退出且指标有效，本次实验仍记为失败。保留已归档的其他文件，Worker 可以用下一个编号重试。

Worker 必须在评估命令中指定本次实验的输出目录。框架不会改写命令、推断输出参数或自动分配 GPU。Worker 根据自身先前工具结果和目录判断下次编号；获得执行名额后，工具结果和完成通知包含已分配编号和目录，失败也保留编号。SQLite 在目录不一致时仍是权威来源，不再要求 Worker 调用查询工具。评估脚本必须接受已存在的输出目录。

执行超时从命令实际开始算，不包含排队。取消运行先清理托管进程，再释放名额；状态未知的进程仍占名额。工具返回状态和日志路径，不返回日志正文；等待行为与普通后台命令一致，需要一直等待时使用 `wait: null`。失败 run 不会自动关闭 Worker。

## background_bash 与 bash_job

普通 Pi 和三个研究角色共用后台命令插件，原有 `bash` 保持可用。子 Agent 可在父级权限和自身工具列表允许的范围内运行普通后台命令。每个会话只管理自己启动的任务。只有正式 Worker 可以传入 `evaluation: true`。

用法写在模型可见的工具描述和参数 schema 中，三个正式角色的提示词另有职责说明。Agent 不必先阅读外部文档才能使用。

```js
background_bash({ command: "python -u analyze.py", description: "分析数据分布", wait: 3 })
bash_job({ action: "list" })
bash_job({ action: "get", job_id: "job_abcdefghijkl", wait: 10 })
bash_job({ action: "stop", job_id: "job_abcdefghijkl" })
```

| 参数或行为 | 说明 |
| --- | --- |
| `description` | 可选的简短用途说明，用于任务展示 |
| `background_bash.wait` | 默认 3 秒，非负有限数或 null（一直等待结束），无固定秒数上限；到期只返回，原命令继续运行 |
| `timeout` | 可选的实际执行秒数上限；省略时不额外限时，转入后台不会重置 |
| `bash_job` | `list` 返回带字段名的任务短块和日志位置；`get` 再补完整命令、时间和结果；`stop` 明确返回已停止、仍在停止或原本已结束。均为文字，任务归属当前会话 |
| `get.wait` | 默认 `0`，立即返回状态。接受非负有限数，传 `null` 会报错。等待到期后命令继续运行 |
| 日志读取 | 工具返回与完成通知只提供状态、必要错误原因和日志路径，不附日志正文。按会话可用工具分段读取或搜索日志，权限允许时也可用普通 `bash` 筛选 |
| 完成通知 | 任务仍在进行时，Agent 可继续工作或结束本轮等待通知。启动、查询详情或停止任务时已返回最终状态的，不再重复通知。确认送达不要求读取日志 |

`get` 查到失败任务仍然属于查询成功，失败状态保留在任务信息中；参数或任务标识错误才是查询失败。`include_finished: true` 展示最近 20 个已结束任务并提示被省略的历史数量。

默认等待完成通知，不为最终结果反复查询；只有要中途检查日志、决定继续或停止时才使用 get 的正数 wait。没有周期性进度通知。

正式 Worker 还可声明 `evaluation:true`。即使命令退出码为 0，也要等到最终状态为 `succeeded` 才能确认测量结果已通过校验并保存。实验排队、运行和收尾期间，Worker 可用会话中已启用的只读文件工具查看日志。`bash`、`background_bash`、`subagent_*` 和 `send_message` 在此期间被禁用，确认实验停止或结束后才能修改实现。Reviewer 仍只用于只读、低成本检查。普通命令的参数见[后台 Bash](pi-background-bash.md)，实验结果的校验与存储见[正式实验](experiments.md#正式实验)。

## stop_worker

Researcher 调用 `stop_worker({worker_id, reason})` 取消单个 Worker，reason 是非空说明。排队中的 Worker 不再启动；运行中的 Worker、其 Reviewer 和受管理任务收到停止信号。状态先记为 `cancelling`，直到角色、命令清理进程和已登记实验均确认退出后才记为 `cancelled`、释放名额并通知 Researcher。无法确认退出时保持 cancelling。保存分支、会话及取消原因，不要求模型生成最后报告。worktree 按[回收规则](storage.md#清理与备份)处理。重复请求不会重复取消；已经登记报告、正在收尾或已结束的 Worker 保持原结果。

## complete_worker

```json
{ "status": "completed", "report": "# Report\n实现、测量、运行记录、证据路径和结论……" }
```

`status` 必填，为 `completed` 或 `abandoned`。`report` 是非空 Markdown 全文，最多 200000 字符。两种状态都要求结束辅助任务和后台 Shell 工作、提交实现及已有实验输出文件；大文件通过 Git LFS 提交。程序写入并提交 `evo-<worker-id>/report.md`。

- `completed`：要求已提交正式实验记录，核对 Schema、原始与已提交测量、最终代码和成功运行完整性；程序计算均值、保留其他观测的原值列表，生成 result.json 并与 report.md 一起提交。不新增审查批准门槛，也不重新执行实验；结果比 baseline 差仍可正常完成。
- `abandoned`：Worker 根据已有证据或具体阻碍决定不再继续，报告说明原因、已做工作及未验证部分。不要求正式实验或 `result.json`，不伪造指标，保留已有实验记录；不进入结果排名或作为父代。

当前 HEAD 没有符合条件的成功 run 时，completed 请求在写入报告、结果和提交 Git 之前失败。报错包含 HEAD 的 SHA，说明无法生成有效 result.json，并提示对当前实现取得必要批准、成功运行并保存输出后重试；若交付旧版本，应先回到该版本保存实验输出的提交，不能直接用旧实现成绩完成新实现。

返回记录包含 `worker_id`、`status`、`branch`、`worktree_path`、`experiment_path`、`final_commit`、`report_path`、`result_path` 和 `result`；abandoned 的后两项为 null。返回内容超过 500,000 字符时省略内联的 `result`，保留 `result_path`。Git 和数据库仍保存完整结果。

工具成功后保存其结果，当前工具批次结束后不再请求模型；runner 保存最终会话，随后登记 completed/abandoned 并将通知写入 inbox。执行前条件校验失败会返回错误，Worker 可处理后重试；开始保存后发生文件、Git 或保存结果核验错误，会终止 Worker，不让模型修复保存流程；工具已经成功、但 runner 的最终会话保存或关闭登记失败时，不登记成功，而是记录失败并通知 Researcher，不自动重新执行 Worker。结果／报告保存失败可能留下文件或提交，不自动回滚 Git，也不跳过这些提交来重试完成。Researcher 交接文件及后台任务记录、日志的保存失败同样通知所属 Agent 退出。

Git 提交和 SQLite 事务分开完成：记录文件提交并复核后，数据库才保存结果。若数据库保存失败，Worker 终止，Git 提交保留，程序不会自动复用该提交重试。Worker 和相关 Reviewer 的进程清理得到确认后，框架释放 Worker 名额，再向 Researcher 投递结果。通知给出分支名。未交付时附分配的 worktree 路径，目录可能尚未创建或已回收。完成和放弃通知给出最终提交和报告的 Git 引用，Researcher 用 `git show` 读取正文。单条完成通知超过 500,000 字符时，用 `result.json` 的 Git 引用替代内联结果。多条合并超限时，优先省略最大的内联结果并提示按 Worker ID 查询，保留其余结果。

如果 Worker 在没有待完成任务时直接结束对话、没有记录完成或主动放弃，记为 failed。通知说明它未正常交付。最后回复有非空白内容时，通知在 `<last_response>` 内展示。错误原因和最后回复各预览至多 1,600 个原文字符，完整内容保存在 `last_error`。

## list_workers

列出当前研究和各级来源研究中所有状态的 Worker。默认按创建时间从新到旧返回 30 项，`limit` 为 1–100。不列 baseline。`get_worker` 和 `get_result_frontier` 使用相同的查询范围，来源研究中已完成的 Worker 也可作为 `launch_worker` 的父代。

整页紧凑 JSON（含 `total_workers` 和 `next_cursor`）最多 500,000 字符。超限时返回错误。重试同一个请求时只减小 `limit`。单条也超限时，错误会指出 Worker ID，可分段查看它保存的 `result.json`。

默认按 `created_at` 降序排列。按主指标排序使用 `field: "primary"` 和 spec 声明的 `key`（不带 `primary.` 前缀）；`direction` 省略时也是降序，不会根据指标优化方向自动改变。

```json
{
  "filters": { "status": "completed", "result.primary.loss": { "$lt": 0.2 } },
  "sort": { "field": "primary", "key": "loss", "direction": "asc" },
  "limit": 20
}
```

返回示例：

```json
{
  "workers": [
    {
      "worker_id": "abcdefghijkl",
      "parent_worker_id": null,
      "status": "completed",
      "created_at": 1793462400000,
      "finished_at": 1793462460000,
      "description": "探索重复计算的复用",
      "result": {
        "primary": { "loss": 0.15 },
        "auxiliary": {},
        "selected_runs": [1, 2]
      }
    }
  ],
  "total_workers": 1,
  "next_cursor": null
}
```

description 是入口说明，不能代替阅读 assignment/report。要了解一个方案的实现和证据，用 `get_worker` 取得路径再读文件。

### filters

查询对象是 Worker，使用 UCAST 的 MongoDB 风格 JSON 条件。允许字段为 `worker_id`、`parent_worker_id`、`description`、`assignment.content`、`report.content`、`status`、`created_at`、`finished_at`、`result.primary.*`、`result.auxiliary.*`、`result.selected_runs`。`assignment.content` 和 `report.content` 分别是入库的任务和报告 Markdown 正文。字段清单及含义也直接提供在工具说明和 filters 参数说明中，并与程序校验共用同一份定义。

指标名带点时可直接使用原名，例如 `result.primary.mAP@0.5`。辅助指标还支持访问嵌套字段。路径同时匹配完整指标名和嵌套字段时，优先使用完整指标名。

| 支持项    | 说明                                                          |
| --------- | ------------------------------------------------------------- |
| 比较      | `$eq`、`$ne`、`$lt`、`$lte`、`$gt`、`$gte`                    |
| 集合/数组 | `$in`、`$nin`、`$all`、`$size`                                |
| 存在性    | `$exists`                                                     |
| 正则      | `$regex` 匹配文本，`$options` 可选，例如 `"i"` 忽略大小写       |
| 组合      | `$and`、`$or`、`$nor`、`$not`；多个字段默认 AND               |

比较值须是 JSON 标量，数组条件元素也须是标量。`{}` 表示所有 Worker。时间字段为 Unix 毫秒，使用 `$gte`/`$lt` 等条件查询区间。`finished_at: null` 表示尚未记录结束时间。结果条件只读取正式结果，未完成 Worker 的 `result` 返回 `null`。缺失值和 `null` 不参与大小比较，数字与字符串也不隐式转换。

- `{"assignment.content":{"$regex":"cache","$options":"i"}}` 查任务正文里包含 `cache` 的 Worker。
- `{"report.content":{"$regex":"cache","$options":"i"}}` 查报告正文里包含 `cache` 的 Worker。

`description` 也支持同样的查法。`$regex` 使用 JavaScript 正则语法，做字面搜索时要转义关键词中的正则特殊字符。

例如 `{"status":"failed","created_at":{"$gte":1793462400000,"$lt":1793548800000}}` 查询指定创建时间区间内当前失败的 Worker。比较成绩时使用 `{"status":"completed","result.primary.loss":{"$lt":0.2}}`。

### sort 与 cursor

`sort.field` 为 `created_at`、`finished_at` 或 `primary`；primary 须给已声明的 `key`。`direction` 可为 asc/desc，默认 desc；默认按创建时间倒序，同值按 Worker ID 排序。

把上一页返回的 `next_cursor` 原样传为下一次的 `cursor`，保持 `filters` 和 `sort` 不变。每页可单独设置 `limit`。`next_cursor` 为 `null` 表示已到最后一页。每一页都从第一页保存的结果中取数据。要查询新增或更新的 Worker，省略 `cursor` 重新查第一页。

每个 Pi 会话在内存中最多保存一份分页结果。同一会话内不带 cursor 的新查询成功后，上一轮的 cursor 失效。助手的查询不会影响主会话的分页。工具会提示省略 cursor 重新查询。cursor 绑定保存的结果、下一页起点及查询条件。筛选对象的键顺序不影响校验。

## get_worker

```json
{ "worker_id": "abcdefghijkl" }
```

查询单个 Worker 的当前详情，接受任意状态，不分页。响应超过 500,000 字符时，用 `result_path` 替代内联结果，可分段读取文件。如果仍超限，工具只返回摘要，保留记录路径和 run 总数。

```json
{
  "worker_id": "abcdefghijkl",
  "description": "探索重复计算的复用",
  "status": "completed",
  "ancestor_ids": ["bcdefghijklm"],
  "parent_commit": "父代提交",
  "current_commit": "查询时的 HEAD",
  "final_commit": "完成时包含结果与报告的固定交付 commit",
  "branch": "evo-abcdefghijkl",
  "worktree": "/project/.evoresearch/<research-id>/worktrees/abcdefghijkl",
  "experiment": "/project/.evoresearch/<research-id>/worktrees/abcdefghijkl/evo-abcdefghijkl",
  "assignment": "<final_commit>:evo-abcdefghijkl/assignment.md",
  "report": "<final_commit>:evo-abcdefghijkl/report.md",
  "result": {
    "primary": { "loss": 0.15 },
    "auxiliary": {},
    "selected_runs": [1, 2]
  },
  "latest_run": { "run_number": 2, "status": "succeeded" },
  "runs": [
    { "run_number": 1, "status": "succeeded", "code_commit": "获批代码提交", "output_commit": "保存输出提交", "archive_error": null },
    { "run_number": 2, "status": "succeeded", "code_commit": "获批代码提交", "output_commit": "保存输出提交", "archive_error": null }
  ],
  "last_error": null
}
```

- `runs` 按 run 编号列出全部分配记录，包括干净回退移出当前分支的运行。`code_commit` 查看 Reviewer 批准的实现，`output_commit` 查看保存的输出；null 表示未登记输出提交；手动提交不补登记、不继承批准，`archive_error` 是自动保存失败原因。只读使用 Git 查看，无需切换 worktree。
- `ancestor_ids` 按最早祖先至直接父代排列，不含 baseline 和自身；baseline 子代返回空数组。
- `current_commit` 实际读取该 worktree 的 Git HEAD，不含未提交改动。目录不存在或无法读取时为 null，不以旧记录替代。
- `final_commit` 指向保存报告和结果文件（如有）的提交，未登记时为 null。Worker 收尾期间可能已经有 `final_commit`，但状态仍为 `running`，此时查询返回的 `result` 仍为 null。已结束的 worktree 可能随时回收。这些 worktree 只读，不可修改文件、切换 commit 或分支。查看历史用显式 commit 的 git show/diff。
- `worktree` 和 `experiment` 为本地绝对路径，无法读取该 checkout 时为 null。交付后，`assignment`、`report` 和超长结果的 `result_path` 使用 `<final_commit>:<仓库内路径>`，可直接传给 `git show`。交付前，`assignment` 为 worktree 内的路径（无 checkout 时为 null），`report` 为 null。
- `result` 只对 completed Worker 返回，其余为 null；`latest_run` 独立描述最近一次登记运行，可能失败，也不一定在 selected_runs 中。
- `last_error` 带 source、operation、occurred_at、message，可能描述已经修复的问题，当前状态以 status 为准。
- Researcher 请求取消后，还返回可选的 `cancellation`，包含 `reason` 和 `requested_at`；取消原因独立于运行错误。

不返回内部会话、凭据、完整 runs/reviews 或历史游标。列表查询只读数据库；此详情查询另外读一次 Git HEAD。Dashboard 的历史页面使用专门的 snapshot、artifact 和 session 接口，不能拿此当前详情当作历史版本。

## get_result_frontier

参数为 `{}` 或 `{"cursor":"上次的 next_cursor"}`。比较 baseline 和 completed Worker，单目标返回全部并列最佳，多目标返回完整 Pareto 前沿；不替 Researcher 选择父代。

首次查询只读取 baseline 和已完成 Worker 的排名所需字段。查询实例缓存最近一次计算的前沿及其事件序号。翻页时沿用第一页的事件序号，即使缓存已被替换，也会按该序号从历史记录重新计算。不带 cursor 则查询当前版本。

返回 `{items,total,as_of_seq,next_cursor}`，每页至多 30 项。整页超过 500,000 字符时，先省略 `auxiliary`，仍超限时再省略 `selected_runs`。若只保留主指标也超限，才省略整个 `result`。响应分别用 `auxiliary_omitted`、`primary_only` 或 `results_omitted` 标明省略范围。前沿成员、来源和分页信息保持不变。完整结果可用 `get_worker` 单独查询或查看 baseline 文件。正常返回的字段如下。

| 字段                    | 含义                                                    |
| ----------------------- | ------------------------------------------------------- |
| `id`、`source`          | baseline 的 id 为 `baseline`；source 为 baseline/worker |
| `worker_id`             | Worker ID；baseline 为 null                             |
| `result`                | primary、auxiliary、selected_runs                       |
| `commit`、`report_path` | 对应完成提交与报告的 Git 引用；baseline 的报告路径为 null  |
| `accepted_at`           | baseline 导入或 Worker 完成的时间，毫秒时间戳           |

方向来自 spec，计算只用 primary。被支配的 baseline 会离开前沿，但仍保存在 Research 记录中。cursor 固定同一历史版本；省略后重新查询当前前沿。

实现：[role tools](../../src/runner/tools.ts)、[query tools](../../src/roles/query-tools.ts)、[queries](../../src/store/queries.ts)、[worker-filter](../../src/store/worker-filter.ts)、[service](../../src/supervisor/service.ts)。

### 最终版本与重复测量

Worker 遵循任务或 assignment 明确指定的重复测量要求；未指定时，自行结合测量波动、结论所需证据和运行成本决定执行一次还是多次，并在报告中说明依据与不确定性。Prepare 为 baseline 选择的运行次数本身不构成所有 Worker 的固定次数要求。

Worker 回到已测量的旧实现时，以该实现最后一次自动保存 run 输出的提交作为检查点，同时恢复实现和累计实验文件；先结束后台任务、提交保存全部未提交工作，确认工作区与暂存区干净，再执行 reset。

结果以 complete_worker 调用时的 HEAD 对应的获批提交为准。程序复用实验准入的批准解析：沿已登记的自动输出提交回到审查记录，确认适用结论为 approved，再选择 code_commit 等于该 reviewed_commit 的成功 runs。每个 run 的 output_commit 必须是 HEAD 本身或其祖先；按 run_number 升序生成 selected_runs，并核对输出和测量完整性。不再逐个扫描各 run 到 HEAD 之间的所有提交。

自动保存输出不改变 code_commit，普通失败 run 不清除同一获批版本已有的成功测量。再次批准同一 SHA 不拆分测量；批准不同 SHA 后，只使用该获批版本的成功 runs。手动提交需要重新审查，不因只保存 run 文件而自动沿用旧测量。

例如获批 A 的 run-1、run-2 成功，之后获批 B 的 run-3 失败：停在 B 时不能完成；reset 到 A 保存 run-2 输出的提交可选择 [1, 2]，只回到 A 最初的代码提交则没有保留这些输出提交，仍不能完成。数值标量取均值，其他观测保留按 run 排列的原值列表。complete_worker 生成并提交结果与报告，并固定新的 HEAD 为 final_commit。

Git 直接检查提交与工作区，不保存自定义代码指纹。每轮结束且工作区检查通过后，程序只提交该 run 的输出目录并记录 output_commit，再报告最终状态；普通失败运行也保存输出；工作区违规时不自动提交，文件留给 Worker 处理。已保存的 run 文件不得改写，metrics 与数据库记录核对。当前实验只允许写本次输出目录，代码和配置必须在该目录之外。自动保存输出的提交沿用实现批准，不需要 Reviewer 再次审查。

Worker 可以在没有活动任务时干净回退分支和工作区，选择某次自动输出提交即可保留截至该次的 runs。回退到输出提交之前，则对应 run 不再参与当前交付；数据库中的运行编号与历史不撤销，各 output_commit 由 Git 引用保留。Worker 修改实现后仍须提交并审查。完成前工作区须干净，程序负责通过工作区检查的 run 输出及最终结果/报告提交，违规文件由 Worker 处理；checkpoint 等大文件的 LFS 规则须在实验前设置。
