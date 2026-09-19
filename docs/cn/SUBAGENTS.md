# Pi 与 pi-subagents 集成

[文档入口](README.md) · [三个角色的调用关系](ARCHITECTURE.md) · [上下文](CONTEXT.md)

本框架直接使用 Pi SDK 创建 Researcher、Worker、Reviewer；角色内部的调查和局部委派使用依赖中的 pi-subagents。无需 fork 两个上游项目。

## 角色与 Subagent 分工

正式 Worker 对应 proposal、代码父代、独立 worktree、审查、结果和预算。它需要从任意已完成父 Worker 的固定会话位置继承；Reviewer 则需要派发时固定的 Researcher 历史。上游公开 Agent 启动接口没有覆盖这两种历史来源，所以这些角色由本框架管理。

角色可继续调用 pi-subagents 的 `Agent`、结果查询、steer、resume、前后台执行及嵌套委派。多个辅助任务可以并行在后台运行。Subagent 不占正式 Worker/proposal 名额，但经过受管理 Pi provider 的模型请求仍占所属 Research 的 LLM 槽。Subagent 的普通结果由上游返回给调用角色，不再重复投递一份。

后台完成通知可以积累多条 follow-up，由调用会话的 Pi 设置决定何时消费。本框架不为它设置 `followUpMode: all`，也不将这些通知合并为正式 Worker 报告。正式 Worker 的完成通知使用单独的 SQLite inbox，在唤醒真正被消费时合并；两条路径见[上下文设计](CONTEXT.md#通知如何进入上下文)。

研究内不支持定时派发、isolated Agent 或由 Subagent 自建独立 worktree；Agent profile 必须保留默认扩展继承，暂不接受自定扩展列表或 `exclude_extensions`。这些启动方式可能丢失所属角色与调度桥接，调用会返回错误。

`SubagentWorkflow` 是 pi-subagents 的多步编排工具，可表达循环、分支和并发。Researcher/Worker 可在内部使用，结果不自动变成种群节点。Reviewer 不开放 `SubagentWorkflow`，因为其 shell gate 无法纳入只读限制；它可使用受角色限制的普通 Agent。研究框架不提供 Workflow 内部节点的暂停、跳过或单独重试界面。

## 研究内 Subagent 的上下文

角色调用 `Agent(subagent_type: ..., prompt: ...)` 启动的每个 Subagent，都会在 pi-subagents 自带的 agent prompt 之后追加 `src/roles/instructions/subagent.md`（通过公开的 `before_agent_start` 事件，不覆盖用户的全局 agent 定义，也不影响普通 Pi 会话），并加载只读查询工具 `list_completed_workers`、`get_worker`、`get_result_frontier`。追加内容只包含研究事实：查询工具、Worker worktree 与记录目录的位置、随所属角色继承的运行时限制、汇报时引用 ID/commit/路径。

只读要求由 agent profile 自己负责：pi-subagents 内置的 Explore 自带只读 prompt 和只读工具集（Bash 仅用于只读命令），本框架不再重复。它不是操作系统沙箱；所属角色的权限继续生效，不能用 Subagent 绕过 Reviewer 的限制，研究控制工具也不会开放给 Subagent。

注意 Explore 的自述是"快速定位代码、读片段"，并声明不适合代码审查和开放式分析；需要通读多个 report 或对比 diff 时，Researcher 可以换用通用 profile 的 Subagent，运行时限制相同。

## 状态与结果交接

审查、正式实验、完成和 Researcher refresh 前，需要相关 Subagent/Workflow 已结束且结果已交付。仅“后台任务结束”不足以证明角色已收到结果。

框架使用公开生命周期事件、结构化 task ID、原生会话记录和公开 RPC 确认，不从英文输出猜状态。查询或恢复 Subagent 必须使用 `Agent` 返回的具体 ID；可能仍运行时，`get_subagent_result` 使用 `wait: true`。未知 ID/handle 会返回可修正错误。

上游 UI 取消尚未开始的后台任务时可能没有终态通知，角色需要显式取结果来确认。框架不会自动消费用户尚未读取的结果，也不读取上游私有 manager。结果交接确认保存在原生会话，迟到回复不能结束下一次执行。

## 用户插件、模型和 UI

角色通过 Pi ResourceLoader 加载目标项目和全局启用的扩展、skills、模板及 provider。资源发现根是任务 repo；Researcher 的 cwd 是 Research 目录，Worker/Reviewer 的 cwd 是相应 worktree；宿主临时 `-e`、`--skill` 参数不会自动传给后台角色，需要配置为项目或全局资源。

加载插件不代表所有角色都能调用其全部工具。Reviewer 及其 Subagent 仅允许内置文件读取/搜索、普通 `bash`（只读检查和 inline smoke test，不能改动 worktree，`evaluation: true` 被拒绝）、研究查询和普通 Agent 管理工具；写入、编辑、Workflow、研究生命周期工具以及未列入许可的第三方工具会被拒绝。Reviewer 用 shell 留下改动时，记录结论那一刻会因 "Candidate changed during review" 被拒，Worker 需清理后重新 `request_review()`。Researcher/Worker 仍可使用用户插件工具，但须遵循任务权限；直接文件写入的插件不等于受到系统沙箱约束。

角色间的身份通过异步调用上下文隔离，不用全局 cwd/environment 选择角色。三个角色优先使用显式角色配置，否则使用研究启动时冻结的 Pi 默认模型/thinking；宿主后来切换模型不会改变后台研究。普通 Subagent 按上游 Agent 配置选择或在创建时继承调用角色；已经运行的独立 Subagent 不强制切换模型。配置生效时机见[配置说明](CONFIGURATION.md)。

本机 TUI 复用 Pi 消息、工具输出和输入组件，可显示选中角色的 select/confirm/input/custom 叠层、widget 和状态。未选中角色没有交互 UI；关闭视图恢复宿主，不重新触发 session_start。

Researcher 输入支持原生 prompt 流程中的插件命令、skill、模板、input hook 和 queue/steer。Pi 内置 `/model`、`/reload`、`/quit` 等回普通输入框执行。跨进程连接使用持久记录和通用渲染，不传输插件函数。完整 FleetView、启动 widget 重放、全局 header/footer/editor 替换未全面接通。

## 依赖与边界

pi-subagents 是精确版本依赖，各研究角色显式加载其公开入口。仅在 package.json 声明依赖并不等于 Pi 已激活扩展；框架会检查桥接资源是否可发现，加载失败时阻止新角色启动并说明原因。本包当前需要用户级安装启用：仅项目根的 `pi install -l` 声明不会由 Researcher 子目录中的 Subagent 自动发现。用户无需为后台角色额外安装 pi-subagents，日常 Pi 的 pi-subagents 版本和配置保持独立。

集成使用公开扩展入口、事件和 RPC，不导入私有实现；公开接口更新仍可能需要适配，通过[集成测试](TESTING.md)决定升级。上游协议见 [RPC](https://github.com/tintinweb/pi-subagents/blob/v0.19.0/docs/rpc.md) 与 [Workflow](https://github.com/tintinweb/pi-subagents/blob/v0.19.0/docs/workflows.md)。

两项边界保留：

- 插件绕过 Pi provider、直接用其他 SDK/HTTP 请求模型，无法自动纳入 LLMScheduler；直接 spawn 外部进程也不能自动归入 ProcessGuard。
- Workflow 的 gate 检查由上游通过 `pi.exec()` 启动，不经过本项目的 ProcessGuard。Pi 恰好在 gate 运行时被 SIGKILL，命令可能继续运行；目前保留原生执行，不包装上游代码。

辅助任务的恢复取决于上游自身能力；不能把正式 Worker 的持久记录和恢复规则视作所有插件的保证。
