# 架构与研究流程

pi-evoresearch 是 Pi 扩展，不需要 fork Pi。Researcher 决定研究方向；程序管理派发、证据检查、并发和恢复。三个角色使用独立的 Pi AgentSession，与 Supervisor 一起运行在持有研究的 Pi 进程中。

## 核心对象

- **Research**：一次 `start` 创建的研究，包含冻结任务、baseline、配置、预算和整个 Worker 种群。
- **Researcher**：读取全局结果、选择父代并提出 proposal 的 Agent。其会话刷新不会结束其他 Worker。
- **Worker**：一份 proposal 的实现者，有唯一 `worker_id`、分支、worktree 和会话。可以调试、修复和执行多次，不因重跑换 ID。
- **Review**：一次实现检查，记录代码内容指纹、Reviewer 会话、结论和 Markdown 发现。
- **Evaluation**：Worker 通过正式 Bash 调用启动的一次执行，记录 run 编号、commit、退出状态和实际指标。
- **Supervisor**：普通 TypeScript 管理程序，负责角色生命周期、状态转换、持久消息和本地 HTTP 服务；不作研究判断。
- **LLMScheduler**：模型请求排队器，限制实际 API 并发；实验进程运行时不占模型槽。

baseline 是准备阶段测得的起点，有结果和最终 commit，没有 Worker ID 或 Agent 会话，也不占 proposal 预算。

## 1. 准备并启动

通用 `prepare-evoresearch` skill 可结合一份领域准备指南，阅读用户项目并完成：

1. 从原 HEAD 新建 `evo-baseline-<commit>` 分支（`<commit>` 为原 HEAD commit ID 前 7 位）。
2. 整理可重复调用、接受输出目录的评估入口，并做 smoke test。
3. 生成 `research.md` 和 `research_spec.json`，跑完整 baseline，写报告与结果。
4. 将准备代码、任务文件和 baseline 证据一起提交；不要求测量前的中间 commit。

Markdown 说明目标、proposal 策略、修改范围、实验命令与固定条件、setup 和资源规则，由 Researcher、Worker、Reviewer 阅读执行；JSON 只声明 `directions`（主目标及有方向的数值型辅助观测各自的 min/max）和两份测量 Schema（`metrics_schema`、`result_schema`）；所有大小方向判断都以 `directions` 为准，spec 原文随 Research 存入 SQLite。程序只读 JSON，不从自然语言猜测规则，也不替 Agent 执行 Markdown 里的规则：路径权限由 Reviewer 把关，运行时只保护 `.evoresearch/` 和继承的 `evo-*` 记录目录。`.gitignore` 匹配的文件视为生成物而非候选代码。领域指南只用于准备，运行时以生成的任务文件和代码为准。

`check` 验证当前 baseline 分支、干净工作区、已提交文件、Schema 及结果均值。`start` 自动执行同样检查，固定最终 commit，在同一数据库事务中创建 Research 并导入 baseline。之后 baseline 分支的移动不会改变该研究的起点。

文件检查能复算 baseline 选中数据，不能证明准备时命令的退出码或是否漏选成功运行；准备 Agent 必须核实这些事实。Worker 的运行还会有程序登记的执行证据。

## 2. 派发与继承

Researcher 调用 `launch_worker(parent_worker_id, assignment)`，直接传入 proposal 和执行安排的 Markdown。程序保存为新 Worker 的 `assignment.md`。

- 父 ID 为 `null`：使用该 Research 已冻结的 baseline commit。
- 父 ID 为已完成 Worker：读取其分支 HEAD，确认代码和证据仍与完成结果一致，再固定 `parent_commit`；内容未变的空提交可接受。
- 每次创建自己的 `evo-<worker-id>` 分支和 worktree；不复用父代工作区。会话从父 Worker 的固定历史位置继承，开始新 proposal 前做一次特殊 compact。

树只表达代码继承关系。引用另一 Worker 的建议可写在 assignment/report 中，不增加第二个代码父代。普通 Subagent、Reviewer 和 run 都不成为树节点。

## 3. 实现、审查与执行

```text
实现和调试 → request_review() → Reviewer 检查
                  ↑                │
                  └── 修复 ← repair_required
                                   │ pass
                         commit 已审查实现
                                   ↓
                   bash({command, evaluation: true})
                                   ↓
                       测量、重试或修复后重审
                                   ↓
                  写 result.json，连同选中 run 的 metrics.json commit
                                   ↓
                      complete_worker({report})：程序写入并提交 report.md
```

审查允许未提交改动，不要求提前写实验报告。Reviewer 依次检查：实现是否忠实于 proposal；改动是否全部落在 `Modification scope` 内（范围外改动即使看似有益也不通过，这是防 reward hacking 的主要手段）；评估代码的指标计算、评分逻辑与固定条件是否原样保留（只允许不影响已声明指标数值的附加记录）；候选是否仍能按准备好的评估 API 运行。它不评判最终成绩。结论是首行为 `Verdict: pass|repair_required|needs_decision` 的 Markdown，其余部分是自由格式的发现与修改要求，程序只解析首行，其余原文返回 Worker（`needs_decision` 时转给 Researcher）。代码改变后需重新审查；代码未变的运行故障可以直接重试。超出当前 proposal 的新方法交回 Researcher 决定。

`evaluation: true` 是本扩展为 Pi Bash 增加的可选参数；底层仍复用 Pi 的 Bash 工具与渲染。正式调用检查审查证据与代码一致性，要求在 Worker worktree 内执行，分配下一个 `evo-<worker-id>/run-N` 并预先创建，托管进程并记录退出结果；Worker 需在命令里把该目录传给评估器的输出目录参数，结束后程序从该目录读取 `metrics.json`。普通命令不登记 Evaluation，不通过命令文字或注释猜用途。

正式实验共用每项 Research 的 FIFO 等待队列。满额时，同一次 Bash 调用保持等待，不启动 Shell、不分配 run 编号，也不占用 LLM 请求并发。队列保留在 SQLite 的原始请求记录中，Supervisor 从队首接纳；其他请求（包括执行结束和取消）继续处理。实际接纳时重新检查代码和审查证据，失败的请求返回错误，不阻塞后续请求。

原生 Bash 的 `timeout` 与任务的 `evaluation_timeout_seconds` 都从命令实际开始运行时计时；同时设置取较小值，都未设置则不限时。排队不受执行超时或内部控制请求的 30 秒超时限制。取消等待会移出队列；取消运行会先清理进程，确认结束后才释放名额。进程状态 unknown 仍占名额。Pi 重启后不会自动执行旧 Session 遗留的排队命令，应检查保留的会话再决定后续操作。

Worker 等待 Bash 完成后再检查输出或完整日志；没有运行中日志唤醒、后台任务接口或 GPU 分配。

Worker 状态只有 `queued`、`running`、`reviewing`、`evaluating`、`completed`、`failed`、`needs_decision`。修复、等待执行和写报告都属于 running；是否可继续由 Review/Evaluation 证据判断，不能仅看状态名称。

## 4. 结果与下一代

Worker 读取自己的 run 指标，生成 `result.json`。只计入最终实现的全部成功正式运行：一次成功保留原值，多次成功对 primary 取算术均值。每次都有数值的 auxiliary 也取均值；其他辅助观察保留或如实归纳。失败、中断和旧实现成绩排除，不能挑最好成绩。最后一次 run 失败不会抹掉同一最终实现此前的成功测量。

`complete_worker({report})` 在所有实验结束、`result.json` 已提交之后调用。程序先检查最终提交中的 `result.json` 和选中指标，核对执行记录、审查与代码并重算均值；错误通过工具返回 Worker 修正，此时分支不变。校验通过后才把报告 Markdown 写入并提交为 `evo-<worker-id>/report.md`，返回完成记录（Worker ID、分支、worktree、最终 commit、报告与结果路径、指标、选中 run），先登记结果，再保存会话闭合位置、将 Worker 标为 completed 并通知 Researcher；只有完成的 Worker 能作为父代。

`metrics.json` 与 `result.json` 只接受 spec 声明的键。Worker 若自行增加测量（例如分项耗时、内存曲线），只能写到 run 目录内的其他文件或日志，并在报告中与正式指标分开说明；这类附加记录是修改范围的唯一放宽，前提是不改变已声明指标的计算与固定条件，并随实现一起接受审查。

单目标返回全部并列最好结果；多目标按所有 primary 的 min/max 方向计算 Pareto 前沿。baseline 同样参与。PF 不自动解释 Markdown 的 latency 上限等条件，也不替 Researcher 选择父代；不在 PF 上的已完成 Worker 仍可继续展开。

## 5. 暂停、退出与恢复

`pause` 停止接收新 proposal，已接受 Worker 继续收尾。总 proposal 或时间预算耗尽也这样处理；Worker 容量满只等待空位。关闭面板、浏览器或 detach 不结束研究，退出持有研究的 Pi 才取消该进程内所有研究角色和托管实验。

Researcher 明确失败时保留错误，等待用户修正原因并调用不带文件的 `resume`。此时只重建该角色，不解除已有暂停，不清预算，预算耗尽也能重建以分析结果。旧角色实际收尾后才创建新 epoch 和会话，不重放未完成工具，其他 Worker 保持原样；恢复派发需再次 `resume`，或用带任务文件的 `resume` 明确调整限制后恢复。

Linux/macOS 使用独立 ProcessGuard 看护 shell 进程组。Pi 被强杀时，IPC 断开触发看护清理；主动逃离进程组的程序和看护自身同时被强杀不在保证内。Windows 使用 best-effort 进程树清理，Job Objects 尚未实现。macOS/Windows 尚需真机验证。

重新 attach 会认领无活 owner 的 Research，核对持久记录、保留暂停状态和累计预算。中断 Worker 进入 needs_decision，不自动重放未闭合工具或续跑训练；checkpoint 续算需要项目本身支持。

## 代码入口

- `src/task/`、`src/evaluation/`：任务、baseline、Schema 与结果证据校验。
- `src/supervisor/`、`src/runner/`：派发、角色运行、审查、执行和完成。
- `src/store/`、`src/llm/`、`src/resources/`：持久记录、请求调度和进程看护。
- `src/pi/`、`src/delegation/`：原生会话、资源加载、上下文和 pi-subagents 集成。
- `src/ui/`、`src/server/`、`web/`：TUI、本地 API 和网页。

进一步阅读：[工具协议](COMMANDS.md)、[存储](STORAGE.md)、[上下文](CONTEXT.md)、[插件集成](SUBAGENTS.md)、[界面](UI.md)、[配置](CONFIGURATION.md)。
