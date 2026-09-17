# 上下文、compact 与刷新

三个角色使用 Pi 原生 JSONL。compact 追加摘要记录并改变后续上下文选择，不删除先前历史；框架无需另建会话镜像。

## Prompt 来源

英文角色规则在 `src/roles/instructions/researcher.md`、`worker.md`、`reviewer.md`，构建时复制到 `dist`，追加到 Pi 基础 system prompt（Pi 内置工具、pi-subagents `Agent` 工具的说明和使用指引仍由 Pi 自身注入，角色规则只描述本扩展新增或改变的工具）。Explore 指引在同目录的 `explore.md`，用于研究内的 Subagent。任务原文、spec、目录路径（Researcher 的仓库根、baseline 记录、Worker worktree 布局；Worker/Reviewer 的 worktree 与记录目录）作为首条消息进入对话，见 `src/roles/prompts.ts`。

初始化消息提供冻结的 `research.md` 与 `research_spec.json` 原文，以及当前 proposal、代码位置和证据引用。task 与 spec 冲突时 Agent 应报告，不自行改写契约。压缩提示由上下文实现管理，不与角色职责混在一起。

## Researcher

Researcher 的阈值触发、手动 `/compact` 和上下文溢出都使用同一特殊策略：

1. 保留近期原始消息及完整工具交互。
2. 对较早的研究讨论生成摘要，区分实测观察、判断和未验证建议。
3. 直接附上冻结的任务文件及程序生成的研究事实，避免让摘要模型重新编造 Schema、方向、指标或 Worker 身份。

事实来自一次固定 `state_seq` 的快照，包含 baseline、全部在途 Worker、最近创建的 30 个已完成 Worker，以及待处理消息。Worker 条目保留父代、状态、指标、commit 与报告引用；更早或其他终态的记录通过查询工具查阅，完整日志不全部塞入上下文。

实现通过 Pi `session_before_compact` 返回摘要，沿用原生保留边界和 CompactionEntry。主动压缩等当前工具操作完成，不通过 `session.compact()` 中断长 shell。模型请求和摘要都受 LLMScheduler 限制；预算配置见[配置](CONFIGURATION.md)。

## Worker

子 Worker 从已完成父 Worker 的固定 session/leaf 建立自己的原生会话，执行新 proposal 前必须做一次继承专用 compact。它保留父实现和结果证据，说明父 proposal 已结束，再加入当前任务。

从 baseline 开始时没有父会话，直接使用任务与 assignment 初始化。此后 Worker 使用普通 Pi compact，包括用户插件正常参与的压缩流程；不暴露手动 `/evoresearch compact <worker-id>`。

## Reviewer

`launch_worker` 只固定 Researcher 的历史位置、proposal、状态序号和配置，不提前调用摘要模型。Worker 实现后调用 `request_review()`，此时才创建 Reviewer。

Reviewer 从派发前最后一个完整交互边界构建上下文，首次整理复用 Researcher 的事实保护与近期原文保留策略，再加入当前审查任务。它不读取 Researcher 后来的聊天，也不把 Worker 的自述当成正确性证明。待审工作区可以尚未提交；Review 绑定实际内容指纹。

Reviewer 后续使用普通 Pi compact。它的会话是本次审查的运行记录，不是派发时的备份。

## Refresh 与恢复

`refresh_researcher(handoff_path)` 从冻结任务、最新持久状态和交接 Markdown 创建新 Researcher。它不携带旧聊天尾部，也不算 compact；材料超出输入预算时返回错误，要求整理交接文件。Worker 和 Reviewer 继续运行。

Researcher 失联且没有完成或失败记录时，Supervisor 从持久状态建立新 epoch，保留旧会话可查，不重放未闭合工具。已明确记录为 failed 的 Researcher 不会自动循环重试。用户修正原因后用 `resume` 请求重建：等待旧角色收尾才更换 epoch，旧会话保留供查阅，迟到回调不能覆盖新角色。失败时不带文件的 `resume` 只重建角色，预算耗尽也可用，不解除已有暂停；角色就绪后再次 `resume` 才恢复派发。带任务文件时则明确应用限制并恢复派发，继续执行预算检查。整个 Pi 退出后的恢复见[存储](STORAGE.md#退出与恢复)。

## 查看记录

TUI 的 F9、Dashboard 的 Session history / Retained context 可切换原始历史和压缩后保留的上下文，支持分页。基础 system prompt 也可查看；缺失记录会明确显示，不拿当前 prompt 代替历史。

该视图不包含每次请求前插件临时变换后的完整 API payload。人工操作与 queue/steer 的用法见[使用指南](USAGE.md#3-使用-tui)。
