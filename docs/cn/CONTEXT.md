# 上下文、compact 与 Researcher 刷新

当前实现采用以下上下文策略。沿用 Pi 原生 JSONL 和 CompactionEntry；不另建会话镜像。角色名称保持 Researcher / Worker / Reviewer，后者即讨论中的 verifier。

## 角色 prompt

三个角色的规则分别写在英文 Markdown 中：`src/roles/instructions/researcher.md`、`worker.md`、`reviewer.md`。构建时复制到发布包，作为各角色的 system prompt 补充；Pi 的基础指令和用户资源仍然加载。

冻结任务、proposal、代码版本和报告路径在初始化消息中提供，不再重复写进 system prompt。上下文压缩提示仍属于压缩实现，与角色规则分开。

## 各阶段使用什么策略

| 角色／阶段 | 行为 |
|---|---|
| Researcher 的所有 compact | 特殊 compact：保护实验信息，压缩较早讨论，保留近期完整对话 |
| 子 Worker 继承父节点 | 在开始执行新 proposal 前，强制一次继承专用 compact |
| Worker 后续 compact | 普通 Pi compact；本插件不再覆盖其摘要策略 |
| Reviewer 初始化 | 从派发时固定的 Researcher 历史做特殊 compact，复用 Researcher 的事实保护和近期对话保留逻辑 |
| Reviewer 后续 compact | 普通 Pi compact，保留其他插件的正常扩展行为 |
| Researcher refresh | 从任务、持久状态和交接文件重建新会话，不属于 compact |

Researcher 达到配置的 context.researcher.compact_at 后，在安全边界执行特殊 compact；手动 /compact 和窗口溢出也走特殊策略，不存在另一条普通 compact 路径。Worker 和 Reviewer 后续都保留 Pi 及用户其他扩展的普通压缩行为。

## Researcher：保护什么，保留什么

下一次输入由三部分组成：**受保护的实验事实＋较早讨论摘要＋近期对话原文**。

冻结任务的目标、修改范围及指标定义持续作为依据。实验事实由程序从固定 state_seq 的记录构建：当前决策相关的 worker_id、父代、代码版本、proposal 与证据引用、状态、指标原值，以及在途任务和未处理结果。模型只压缩研究判断、理由和经验，区分观察、猜想与建议，不能改写事实。完整实验历史仍在 SQLite、Git 和文件中，通过查询工具取得，不把所有日志塞进摘要。

近期消息保持原文和完整工具交互。研究事实过多时保留必要身份、状态及可查询引用，不默默删掉未处理结果或捏造指标。Researcher 后续读取新事件更新状态；Reviewer 使用派发时的状态，不能混入未来事实。

实现使用 session_before_compact 返回定制摘要，沿用 Pi 的有效保留边界并追加原生 CompactionEntry。摘要输入包含旧摘要、早期消息和被截开的回合前缀。[Pi compact](https://github.com/earendil-works/pi/blob/v0.84.2/packages/coding-agent/docs/compaction.md)

## Worker：首次特殊，之后普通

子 Worker 从父 Worker 固定 leaf 创建独立原生会话和 worktree，先做一次特殊 compact：保留父实现、调试和结果证据，将父 proposal 标为已结束，加入当前 proposal。首次输入为“父任务摘要＋当前任务”。

这次整理必须执行，即使父历史很短或刚压缩过；由 runner 调用继承整理函数并写入原生压缩记录，不依赖 Pi 是否自动触发 hook。从 seed 开始没有父历史，直接用任务、代码起点和 proposal 初始化。

此后 Worker 像普通 coding agent 一样工作，后续手动／自动压缩使用普通 Pi 流程。本插件不再返回研究专用摘要，也不禁用其他插件的正常压缩扩展。

## Reviewer：在实现完成后构建

launch_worker 时仅固定 Researcher 的历史位置、proposal、state_seq 和配置，不调用摘要模型。取 launch 之前最后一个完整工具交互边界；当前 proposal 单独固定。

Worker 实现完成并调用 request_review 后，才从该固定分支创建 Reviewer 会话，执行特殊 compact。首次输入是：**派发时的受保护事实＋较早讨论摘要＋派发前近期对话原文＋当前审查任务及待审代码**。近期对话必须实际保留，不能只把一段摘要传过去。审查通过后 Worker 才运行完整实验。

Researcher 后来的聊天、压缩或刷新不改变该来源。原历史已可读取，延迟构建避免提前占用 LLM 额度，也避免为取消的 Worker 白做摘要。Reviewer 自己的会话是运行记录，不是额外备份；初始化之后再超窗时，使用普通Pi compact。

## refresh 与执行边界

refresh_researcher(handoff_path) 从冻结任务、最新 SQLite 状态、交接 Markdown 和证据重建新 Researcher；不携带旧聊天尾部，也不调用 compact。交接超出输入预算时报告并要求整理材料，不把 refresh 隐式变成压缩操作。Supervisor与研究角色在同一 Pi 进程；整个 Pi 退出会中断它们，恢复时核对持久记录，不接回独立 Worker 进程。Researcher单个会话失败时，从持久状态建立新epoch和新会话，并保留旧JSONL引用；不把未闭合的工具交互直接重放，也不称为compact。

Pi 的 session.compact() 会先 abort 当前操作；框架主动压缩只在会话空闲、工具交互完整时调用。忙时排队，不中断长 shell。[Pi 会话实现](https://github.com/earendil-works/pi/blob/v0.84.2/packages/coding-agent/src/core/agent-session.ts)

Researcher 视图中的 /compact 发往该 Researcher；宿主普通会话保持原义。/evoresearch compact [researcher] 只提供Researcher的人工压缩入口；Worker和Reviewer继续使用Pi自动压缩，已完成历史不改写。普通和特殊摘要都计入 LLM 并发。

实现细节见 [PLAN](PLAN.md#5-pi-会话快照和上下文生命周期)，阈值见 [CONFIGURATION.md](CONFIGURATION.md)。

Proposal strategy保存在任务原文的Research task组中，Researcher按其中的探索取舍和调研要求提出proposal。它是研究方法说明，不是LLM thinking level；内容随任务冻结，不能借budget更新更换。

## 界面查看

TUI和Dashboard均能查看Researcher、Worker及各次Reviewer的原生会话历史，以及按Pi compact规则还原的保留上下文；两者是不同视图。会话分页可加载完整历史，不再只截取末尾1 MB。基础system prompt写入该会话的custom entry供查看，不进入LLM消息，也不复制整个会话。插件临时改写后的逐次API请求不在此记录范围。操作见[COMMANDS.md](COMMANDS.md#会话查看)。
