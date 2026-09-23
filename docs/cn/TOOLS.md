# Agent 工具参考

[文档目录](README.md) · [人工命令](COMMANDS.md) · [调用关系](ARCHITECTURE.md)

本页说明暴露给模型的 tool call。Pi 的基础工具及 pi-subagents 的工具由相应插件提供；内部 `launch`、`review_result`、`close_worker` 等 Supervisor 方法不是模型可直接调用的工具。

## 工具与角色

| 工具                             | Researcher | Worker | Reviewer | 辅助 Subagent                 |
| -------------------------------- | ---------- | ------ | -------- | ----------------------------- |
| `launch_worker`                  | 可用       | —      | —        | —                             |
| `refresh_researcher`             | 可用       | —      | —        | —                             |
| `request_review`                 | —          | 可用   | —        | —                             |
| `complete_worker`                | —          | 可用   | —        | —                             |
| `bash` 的 `evaluation:true` 扩展 | —          | 可用   | —        | —                             |
| `list_completed_workers`         | 可用       | —      | 可用     | 随所属角色，Worker 助手不可用 |
| `get_worker`                     | 可用       | —      | 可用     | 随所属角色，Worker 助手不可用 |
| `get_result_frontier`            | 可用       | —      | 可用     | 随所属角色，Worker 助手不可用 |

普通 `bash` 仍可用于各角色允许的操作。Reviewer 的 Bash 仅供只读检查和低成本验证；正式实验只允许所属 Worker 执行。辅助 Agent 通过 nicobailon/pi-subagents 的 `subagent` 调用；查询工具还必须符合其定义中的工具列表，注册不代表自动启用。基础文件工具与委派权限见 [SUBAGENTS.md](SUBAGENTS.md)。

工具参数通过 Pi 的 schema 校验，业务层进一步检查身份、状态和证据。失败返回可修正的工具错误，不应把错误理解成成功接受。下面的 JSON 例子只说明接口形状；示例指标需替换为实际 spec 声明的字段。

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
| `parent_worker_id` | 同一 Research 的 completed Worker ID；`null` 使用冻结的 baseline                 |
| `description`      | 非空简短说明，最多 500 字符，独立存储用于列表展示                                |
| `assignment`       | 非空 Markdown 全文，最多 200000 字符；不是文件路径，也不是必须写到实现细节的计划 |

Researcher 说明研究方向、依据和必要约束，Worker 自己调查代码并实现。程序不从 Markdown 标题提取 description，不根据正文识别设备或执行规则。

成功返回：

```json
{ "worker_id": "abcdefghijkl", "status": "accepted" }
```

它表示已经接受，不表示 Worker 已完成。Supervisor 随后创建独立分支/worktree 并启动 Worker；Researcher 可继续工作。assignment 保存为该 Worker 实验目录中的 `assignment.md`。

父 Worker 必须完成并有最终会话；程序检查其分支当前内容仍与完成结果一致，才固定新 Worker 的 `parent_commit`。暂停、预算或容量限制、无效父代、父代证据变化都会返回具体错误。同一回复可包含多次派发；是否被接受逐项检查。

同时保存派发会话的引用，供后续 Reviewer 继承；不会在 launch 时预先运行审查或摘要模型。来源边界见 [CONTEXT.md](CONTEXT.md#reviewer继承派发意图)。

## refresh_researcher

```json
{ "handoff": "## 已知结论\n……\n\n## 后续方向\n……" }
```

`handoff` 是必填字符串，当前接口不设内容长度上限，也接受空字符串。函数覆盖写入一份 `researcher_handoff.md`，成功返回：

```json
{ "handoff_path": "researcher_handoff.md" }
```

路径相对于 Research 目录。调用前需结束本 Researcher 的辅助任务并完成结果交付。旧 Researcher 在当前完整工具批次后停止，新会话总结全部旧保留上下文，不继承旧对话尾部；summary 包含研究讨论摘要，并附文件引用和 SQLite 的在途 Worker 简表。其中 handoff 只保留路径和读取说明，不注入正文。Worker 和 Reviewer 继续运行，未交付通知留在 inbox。详见 [refresh](CONTEXT.md#refresh新会话只继承-summary)。

## request_review

参数为空对象：

```json
{}
```

冻结当前工作区的内容指纹，启动一个 Reviewer，并在同一次工具调用中等待反馈。可以审查未提交和新增文件，不要求先写报告。

工具返回 Reviewer 最终 Markdown **原文字符串**，不是带 verdict 的对象。没有 `submit_review` 工具，也没有程序化“通过/修复/需要决策”字段。Worker 根据反馈修复或再次请求审查；程序不根据反馈措辞禁止实验或关闭 Worker。

启动 Reviewer 前会检查 Worker 根目录的 `.gitignore` 是普通文件，且其规则仍忽略整个 `.evoresearch/` 目录；缺失、删除或否定规则会直接返回错误给 Worker，不启动 Reviewer。修复后可重新调用。

以下仍会返回错误：辅助任务未交付、已有审查/实验在进行、派发会话无法形成完整边界、Reviewer 运行失败、反馈为空、工作区在审查期间变化。最后一项用于确保反馈绑定的是实际检查的代码。修正问题后可重新调用。

## bash：新增 evaluation 参数

本框架复用 Pi Bash 工具，为 Worker 增加可选布尔参数 `evaluation`：

```json
{
  "command": "python evaluate.py --output-dir evo-abcdefghijkl/run-1",
  "evaluation": true,
  "timeout": 600
}
```

- 省略 `evaluation` 或设为 false：普通 shell，用于 setup、实现、调试和 Git。
- `evaluation:true`：正式实验，要求代码已提交、证据与工作区一致，且不在审查期间。
- `timeout`：本次调用的秒数限制；与任务 `evaluation_timeout_seconds` 同时存在时取较小值。

正式实验的执行顺序：

1. 等待本 Research 的实验名额。满额时保留同一次调用，不需要轮询或重试，也不占 LLM 请求槽。
2. 从 SQLite 最大 run 编号加一，登记 Evaluation。失败编号保留。
3. 核对已有 run 目录，发现与 SQLite 不一致只记 warning；不通过目录扫描修改编号。
4. 在 command 执行前创建分配的目录和 `execution.log`。若目标目录已存在则报错保留证据，不覆盖；该次登记的编号仍保留。
5. 执行 Worker 给出的命令，结束后读取该目录的 `metrics.json`，记录退出状态和测量。

Worker 必须自己把正确目录传给 evaluator；程序不改写 command、不推断输出参数，也不自动分配 GPU。Worker 根据自身先前工具结果和目录判断下次编号；每次正式 Bash 都在输出中报告已分配编号、目录和下次编号，失败也保留编号。SQLite 在目录不一致时仍是权威来源，不再要求 Worker 调用查询工具。评估脚本必须接受已存在的输出目录。

执行超时从命令实际开始算，不包含排队。取消运行先清理托管进程，再释放名额；状态未知的进程仍占名额。工具返回沿用 Bash 的文本输出/截断行为，完整记录可按工具提供的路径读取。失败 run 不会自动关闭 Worker。

## complete_worker

```json
{ "report": "# 实验报告\n\n实现、测量、选中运行、证据路径和结论……" }
```

`report` 是非空 Markdown 全文，最多 200000 字符。调用前 Worker 应完成实验，提交 `result.json`、运行指标和相应实现；辅助任务必须已交付。报告内容由程序写入并提交到 `evo-<worker-id>/report.md`。

程序核对 Schema、原始测量与已提交测量、最终代码、成功运行选择完整性和均值；不检查审查“通过”字段，也不重新执行实验。成功返回以下完成记录：

| 字段                               | 含义                                       |
| ---------------------------------- | ------------------------------------------ |
| `worker_id`、`branch`              | Worker 身份与分支                          |
| `worktree_path`、`experiment_path` | 绝对工作目录、实验记录目录                 |
| `final_commit`                     | 写入并提交报告后的最终提交                 |
| `report_path`、`result_path`       | 相对于 worktree 的记录文件路径             |
| `result`                           | 已校验的 primary、auxiliary、selected_runs |

成功工具结果正常保存，当前工具批次结束后不再请求模型生成回复；随后 runner 保存最终会话，程序再将 Worker 标为 completed 并通知 Researcher。只有 completed Worker 能作为父代；只登记结果而未收尾时，查询仍按未完成处理。

错误会明确指出字段、文件或状态，Worker 可修正后重试。结果校验失败发生在报告写入前；文件写入或提交之后失败则可能已留下文件、暂存内容或报告提交，不会自动回滚 Git。应根据错误修复，不能改写原始测量来迎合校验。

## list_completed_workers

用途是快速比较大量**已完成**方案，默认 30 项，`limit` 为 1–100。不列 baseline、在途或失败 Worker。

```json
{
  "filters": { "primary.loss": { "$lt": 0.2 } },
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

查询对象是 `result`，使用 UCAST 的 MongoDB 风格 JSON 条件，不是手写字符串表达式：

| 支持项    | 说明                                                          |
| --------- | ------------------------------------------------------------- |
| 字段      | `primary.*`、`auxiliary.*`、`selected_runs`；点号表示嵌套访问 |
| 比较      | `$eq`、`$ne`、`$lt`、`$lte`、`$gt`、`$gte`                    |
| 集合/数组 | `$in`、`$nin`、`$all`、`$size`                                |
| 存在性    | `$exists`                                                     |
| 组合      | `$and`、`$or`、`$nor`、`$not`；多个字段默认 AND               |

比较值须是 JSON 标量，数组条件元素也须是标量；不支持整对象相等、正则或执行代码。`{}` 表示所有完成结果。不支持按 parent、description、assignment 或 status 筛选。

例如 `{"$or":[{"primary.loss":{"$lt":0.2}},{"auxiliary.seconds":{"$lte":10}}]}`。条件只针对已确认 result，不能用它查询 latest run 的临时指标。

### sort 与 cursor

`sort.field` 为 `created_at`、`finished_at` 或 `primary`；primary 须给已声明的 `key`。`direction` 可为 asc/desc，默认 desc；默认按创建时间倒序，同值按 Worker ID 排序。

把返回的 `next_cursor` 原样作为下一次 `cursor`，保持 filters/sort 不变。null 表示结束。期间新增或变化的 Worker 不进入这组旧分页；需要最新结果时省略 cursor。

游标内部是 Base64URL 编码的 `{seq,offset,query}` 加 HMAC：seq 固定首次研究版本，offset 是下一页起点，query 绑定研究与查询条件。Agent 无需解码或构造。对象键顺序不影响查询身份，数组顺序保留。

## get_worker

```json
{ "worker_id": "abcdefghijkl" }
```

查询单个 Worker 的当前详情，接受任意状态，不分页：

```json
{
  "worker_id": "abcdefghijkl",
  "description": "探索重复计算的复用",
  "status": "completed",
  "ancestor_ids": ["bcdefghijklm"],
  "parent_commit": "父代提交",
  "current_commit": "查询时的 HEAD",
  "worktree": "/project/.evoresearch/researches/<research-id>/worktrees/abcdefghijkl",
  "experiment": "/project/.evoresearch/researches/<research-id>/worktrees/abcdefghijkl/evo-abcdefghijkl",
  "assignment": "/project/.evoresearch/researches/<research-id>/worktrees/abcdefghijkl/evo-abcdefghijkl/assignment.md",
  "report": "/project/.evoresearch/researches/<research-id>/worktrees/abcdefghijkl/evo-abcdefghijkl/report.md",
  "result": {
    "primary": { "loss": 0.15 },
    "auxiliary": {},
    "selected_runs": [1, 2]
  },
  "latest_run": { "run_number": 2, "status": "succeeded" },
  "last_error": null
}
```

- `ancestor_ids` 按最早祖先至直接父代排列，不含 baseline 和自身；baseline 子代返回空数组。
- `current_commit` 实际读取该 worktree 的 Git HEAD，不含未提交改动。目录不存在或无法读取时为 null，不用旧 candidate commit 替代。
- 四个文件/目录字段均是绝对路径；report 未登记时为 null。Markdown 正文不塞入这个 JSON。
- `result` 只对 completed Worker 返回，其余为 null；`latest_run` 独立描述最近一次登记运行，可能失败，也不一定在 selected_runs 中。
- `last_error` 带 source、operation、occurred_at、message，可能描述已经修复的问题，当前状态以 status 为准。

不返回内部会话、凭据、完整 runs/reviews 或历史游标。列表查询只读数据库；此详情查询另外读一次 Git HEAD。Dashboard 的历史页面使用专门的 snapshot、artifact 和 session 接口，不能拿此当前详情当作历史版本。

## get_result_frontier

参数为 `{}` 或 `{"cursor":"上次的 next_cursor"}`。比较 baseline 和 completed Worker，单目标返回全部并列最佳，多目标返回完整 Pareto 前沿；不替 Researcher 选择父代。

返回 `{items,total,as_of_seq,next_cursor}`，每页 30 项。每项为：

| 字段                    | 含义                                                    |
| ----------------------- | ------------------------------------------------------- |
| `id`、`source`          | baseline 的 id 为 `baseline`；source 为 baseline/worker |
| `worker_id`             | Worker ID；baseline 为 null                             |
| `result`                | primary、auxiliary、selected_runs                       |
| `commit`、`report_path` | 对应完成提交与绝对报告路径                              |
| `accepted_at`           | baseline 导入或 Worker 完成的时间，毫秒时间戳           |

方向来自 spec，计算只用 primary。被支配的 baseline 会离开前沿，但仍保存在 Research 记录中。cursor 固定同一历史版本；省略后重新查询当前前沿。

实现：[role tools](../../src/runner/tools.ts)、[query tools](../../src/roles/query-tools.ts)、[queries](../../src/store/queries.ts)、[result-filter](../../src/store/result-filter.ts)、[service](../../src/supervisor/service.ts)。
