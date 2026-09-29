# 三个 Agent 的上下文、compact 与 refresh

[文档目录](README.md) · [角色调用关系](ARCHITECTURE.md) · [工具](TOOLS.md)

三个角色分别持有 Pi 原生会话。这里区分三件事：system prompt 的规则、初始化带入的历史和任务信息、运行中新增的消息。数据库里存有某份数据，不代表程序会把它全部放进每个 Agent 的上下文。

## 公共基础

每个角色通过 Pi ResourceLoader 加载目标项目和用户启用的扩展、skills、模板和 provider。资源发现以任务仓库为根，执行 cwd 则按角色选择。Pi 构建基础 system prompt 和工具说明，框架追加对应的英文角色规则：

- [researcher.md](../../src/roles/instructions/researcher.md)
- [worker.md](../../src/roles/instructions/worker.md)
- [reviewer.md](../../src/roles/instructions/reviewer.md)

角色 Markdown 规则是静态文件，文件树使用默认文件名。真实绝对路径和自定义任务文件名通过消息或 summary 提供，不由程序拼入角色规则文件。Worker 和 Reviewer 的初始化消息给出本 Worker 工作区内的任务/spec 路径，避免沿用 Researcher 所在原仓库的路径。

原生会话中可见的 custom message 在发送给模型时转换为 user 消息；这并不是来自真人的新指令。其框架来源、Worker 身份和消息内容会明确说明。工具结果仍是与 tool call 对应的原生 tool result。

## 初始化一览

下表描述框架主动放入的上下文；Agent 后续自行读文件产生的工具结果不在此表内。

| 会话                            | 继承的历史                                                        | 当前任务信息                                                                                     | 自动附加数据库事实         |
| ------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | -------------------------- |
| 首次 Researcher                 | 无                                                                | 任务 Markdown/spec 路径及用途、仓库根、Research 目录                                             | 无 Worker 表、无任务全文   |
| 从 baseline 创建的 Worker       | 无父会话                                                          | 冻结 Markdown/spec 全文、assignment 全文、身份、父提交和工作/记录目录                            | 无全研究状态               |
| 从已完成 Worker 创建的子 Worker | 父 Worker 当前保留上下文的摘要；不保留父对话尾部                  | 与 baseline Worker 相同                                                                          | 无全研究状态               |
| Reviewer                        | 派发时 Researcher 的较早讨论摘要 + 近期原文，包含最后派发工具批次 | assignment 全文、Worker/工作区/提交信息、同一 candidate commit 的既有反馈；通过工具按需读取 diff 和文件 | 不附研究状态总表或 inbox   |
| refresh 后的 Researcher         | 全部旧保留上下文的摘要；不复制旧对话尾部                          | 路径说明在共享 summary 中                                                                        | 当前尚未结束的 Worker 简表 |

runner 还会发出开始或继续该角色工作的短指令。普通 Worker 会话继续时使用记录的原生会话，不重复做首次初始化；显式加载已停止研究时，Researcher 创建新会话，以旧对话摘要和退出说明初始化，不直接续接旧消息。

## Researcher 首次启动

首次会话没有历史摘要，也不自动展开 `research.md`、`research_spec.json` 或 baseline 全文。初始化消息形如：

```text
Research instructions: /project/research.md — 读取研究目标和约束
Research specification: /project/research_spec.json — 读取 Schema 和方向
Repository root: /project
Research directory: /project/.evoresearch/<research-id>
```

system prompt 要求 Researcher 先读任务 Markdown 和 spec，再开始研究。文件名可自定义；消息中的实际路径用于定位文件。baseline 和已完成 Worker 的证据通过文件或查询工具按需读取。

## Researcher 的共享 summary

Researcher 的 compact 与 refresh 使用同一个 `researcherSummary()`。结果包含：

1. **模型生成的研究讨论摘要**：保留假设、决策、实测观察、证据引用和未解决问题；精简重复日志、大量工具 JSON 和过时状态。
2. **程序附加的文件引用**：任务 Markdown、spec 的路径与用途，以及仓库根和 Research 目录；存在交接文件时附其路径与读取说明，不加载这些文件全文。
3. **程序根据当前 SQLite 状态生成的在途 Worker 数组**：

```json
[
  {
    "worker_id": "worker-a",
    "description": "探索重复计算的复用",
    "status": "running"
  },
  {
    "worker_id": "worker-b",
    "description": "比较另一种批处理策略",
    "status": "queued"
  }
]
```

包括 queued/running/reviewing/evaluating/cancelling；排除 completed/abandoned/cancelled/failed/interrupted。这里不附完整 assignment、结果、全部历史 Worker 或 inbox。数组在摘要生成后读取当前快照构造，不要求摘要模型重写 Worker 状态。

摘要可以保留历史实验中有意义的结论和证据引用；“不附结果总表”并不等于删除研究已经获得的知识。

### compact：同一会话保留近期对话

```text
角色 system prompt
共享 summary：较早讨论摘要 + 文件引用 + 在途 Worker
Pi 保留边界之后的近期原始对话及工具结果
后续新消息
```

手动 `/compact`、自动阈值触发和溢出压缩都走 Researcher 的 `session_before_compact` 扩展。Pi 决定保留边界；程序总结待压缩消息及跨边界的 turn prefix，并把已有 summary 一起提供给模型。原始 JSONL 历史不删除。

三个角色的压缩参数均继承 Pi 用户/项目设置，再合并各自的 `roles.<role>.compaction` 覆盖；按模型配置遵循 Pi 原生优先级。Researcher 不再强制开启自动压缩或固定 70% 阈值。覆盖只存在于角色内存设置，不写回用户配置。Researcher compact/refresh 的摘要输出预算从该角色解析后的 `reserveTokens` 按 Pi 普通历史摘要规则（80%）计算，并受模型输出与窗口上限约束。

面板输入 `/compact` 和管理命令触发的手动压缩共用入口：先等待会话空闲和辅助任务交付结束，再生成摘要，不用 compact 中断正在运行的工具。摘要为空、生成失败或附加内容与近期对话无法放入实际模型窗口时，本次定制压缩取消并记录诊断，不退回一个遗漏这些内容的通用摘要。

### refresh：新会话只继承 summary

```text
角色 system prompt
共享 summary：全部旧保留上下文摘要 + 文件引用 + 在途 Worker
后续正常消息
```

具体顺序：

1. Researcher 调用 `refresh_researcher({handoff})`，函数覆盖写入 Research 目录的 `researcher_handoff.md`，只保留这一份文件。
2. 旧会话在 Pi 的 `finishTurn` 回调中返回 `{ action: "end" }`，在本批全部工具结果返回后停止继续生成；runner 保存最终会话引用。
3. Supervisor 等旧角色清理完成，按本次 refresh 请求为新会话保留固定摘要来源；此时不增加计数。
4. 新 Researcher 使用全部旧保留上下文生成共享 summary。已经 compact 的历史以旧摘要参与；未压缩的旧消息全部参与。
5. 新 JSONL 会话记录摘要，不复制旧 assistant/user/tool 消息。handoff 只作为文件路径和说明附在 summary 中，不再把正文作为另一条 inbox 消息投递。

新上下文构建成功且运行实例登记后，`researcher_refresh_count` 才增加一次。该字段只用于统计，不用于会话校验；失败或未完成的 refresh 不增加。

refresh 不等待 Worker，也不重启它们。尚未交付的完成结果由新 Researcher 通过正常 inbox 流程接收。创建新会话没有额外的初始长度拒绝门槛；后续上下文压力仍交给 Pi 的压缩流程。

## Worker：继承实现背景

### 从 baseline 开始

没有父 Worker 会话。初始任务消息包含冻结 Markdown/spec 全文、assignment 全文、Worker ID、worktree/branch、`parent_commit` 和实验记录目录说明。

### 从已完成父 Worker 开始

以父 Worker 的固定 `SessionRef` 建立原生子会话，验证来源身份、分支内容和工具交互闭合。首次运行前执行一次专用继承 compact：总结父实现、实验、调试发现、证据路径和不确定性，明确当前是新 assignment；不保留父对话尾部。随后附当前任务消息。

Worker 不再附加种群列表、全研究状态或待处理 inbox。子 Worker 的继承摘要聚焦父实现、实验与本地证据，并要求省略无关 Worker 和研究收件箱内容。Worker 及其助手没有研究查询工具；正式 `background_bash` 结果与完成通知在分配后提供本次 run 编号和目录。

Worker 首次继承使用 `roles.worker.inheritance_summary_tokens`。此后使用 Pi 普通 compact，包括用户插件正常参与的流程；框架没有手动压缩指定 Worker 的命令。

## Reviewer：继承派发意图

### 固定派发会话

`launch_worker` 记录 `researcher_session_snapshot`。它指向发起本次派发的 assistant 消息；待这条消息的全部 tool call 都有真实返回后，程序将引用固定到该完整批次的结束位置。

因此 Reviewer 能看到“Researcher 为什么这样派发”和实际返回的 Worker ID，不会只继承到派发前。若同一回复派发多个 Worker，它们可以共享同一个完整工具批次边界。未形成完整边界时，创建 Reviewer 会等待；来源已经失败且缺少结果时明确报错，不伪造 tool result。

### 构造本次审查上下文

Worker 调用 `request_review()` 时创建或复用 Reviewer。传入 reviewer_id 时继续该 Reviewer 的原生会话并追加新一轮任务；只有新建时才进行以下继承。程序读取固定的 Researcher 会话，将更早讨论摘要化，保留近期原文，并强制保留最后派发 assistant 消息及其工具结果。然后追加本次审查任务：

- Worker ID、worktree、父提交、请求审查时的 HEAD。
- 当前 assignment 全文。
- 不预先注入完整 diff 或文件清单。Reviewer 根据明确的父提交与待审核提交，通过 Git 先查看变更摘要和路径，再按文件读取正文；同时检查工作区状态。这样已保存的大型运行日志不会撑爆启动缓冲区或上下文。
- 数据库中同一 HEAD 提交的已有审查反馈。每轮都要求明确作出批准或要求修改的结论，旧批准不自动批准新 commit。

同一 Worker 新建多个 Reviewer 时，共享背景只初始化一次。程序通过该 Worker 已有的 Review.session 引用，在原生 JSONL 中读取固定派发快照之后、Reviewer 开始对话之前的第一条 compaction。复用其中的摘要与近期原文保留起点，近期原文仍从原始派发快照取得。随后通过一条普通 user 消息提交完整的本轮任务并启动审查，不再另外写入任务 custom message 和重复的启动短指令。同一 HEAD 的已有反馈仍按上面的规则单独组成任务内容，不复制其他 Reviewer 的工具调用或后续判断。

初始化 compaction 只使用 Pi 原生字段，不写自定义 details 或 cache_key；不新增摘要文件、SQLite 字段或表。同一 Worker 的派发快照固定，后续新 Reviewer 沿用首次背景及保留边界，不按模型、配置或摘要指令重新计算缓存标识。后续上下文压力仍由 Pi 处理。没有已保存的初始化记录时生成背景；缓存文件缺失、损坏或分支校验不通过时从原始快照重新生成。原始快照本身校验失败仍报错，不能靠缓存绕过。命中缓存不再请求摘要模型，也不复制原先的摘要用量。

传已有 reviewer_id 则直接恢复其会话，沿用已有摘要和完整审查历史，不走新 Reviewer 初始化缓存。这是继续同一个审查对话。

Reviewer 不继承 Worker 的整段实现对话，也不读取 Researcher 派发之后的新对话。不会额外注入研究状态总表、待处理通知或冻结任务全文；任务规则来自其继承背景及按需读文件。构造审查任务所需的 assignment、身份和既有 Review 仍会从记录中取得，“不注入研究状态”不等于完全不用数据库。

首次整理使用 Reviewer 自己的 `compaction` 设置：摘要预算由 `reserveTokens` 的 80% 计算，近期原文由 `keepRecentTokens` 决定。最后派发批次完整性优先于近期 token 目标。之后的 Reviewer 压缩是 Pi 普通 compact，不再使用 Researcher 的定制摘要。

## 通知如何进入上下文

### Worker 结果与状态通知

`WorkerInbox` 使用 Pi 原生 `agent_before_settle`：Researcher 处理完当前工作、已有排队消息和自动恢复流程，准备进入空闲时，统一检查 Worker 通知。

1. Worker 完成、主动放弃、取消或出错后，Supervisor 将 `result`、`worker_abandoned`、`worker_cancelled` 或 `worker_problem` 消息写入 SQLite inbox，统一使用 queue 模式。Researcher 忙碌时不提前排入占位通知。
2. 正常结束前，`agent_before_settle` 读取所有尚未交付的 Worker 通知，固定本批 ID；不会等待其他 Worker 完成。
3. 对 completed/abandoned 从 `final_commit` 读取报告；失败通知包含简短原始错误及详细记录入口，未正常交付时附最后回复；取消通知包含 Researcher 的原因。合并为一条 `evoresearch-inbox` custom message。通过事件返回的 `entries` 交给 Pi 保存，并请求继续运行。模型看到一条 user 消息，包含批次说明及本批 Worker 的结果、报告或状态说明。
4. 如果报告在 Researcher 已经空闲后才到达，runner 的 inbox 轮询使用同一套批次构造逻辑，通过原生消息接口唤醒 Researcher。
5. 两个入口共用读取锁；读取结束后再次检查会话状态。读取期间发生 refresh、停止或空闲会话开始新工作时，不强行交付。批次确定后完成的 Worker 留给下一次检查。
6. 完整消息及其 ID 写入原生会话并持久化后，才逐条确认 inbox。仅构造或返回消息不算交付；其他插件撤销的事件提案仍可重试。未恢复的模型错误或取消不因待交付报告自动继续。

普通 follow-up 队列先处理，之后才执行结束前的报告检查；其他消息持续到来可能推迟报告处理。不会全局设置 `followUpMode: all`，人工 queue/steer 和其他插件保持 Pi 的正常行为。这里的确认表示“消息已持久写入会话”，不是证明模型已正确理解报告；不承诺模型层面的 exactly-once 执行。

### 其他消息与 Subagent

人工输入先由 Supervisor 写入 inbox，再由 Researcher 的原生 Pi 会话处理；queue 消息走 follow-up，steer 按 Pi 的边界进入当前工作，不会强杀 shell。输入派发前，会话写入 `evoresearch.input_delivery` 元数据并确认 inbox，避免 refresh 或进程退出后重复执行命令；这条元数据不会作为第二条用户消息进入模型上下文。该记录代表已开始派发，不证明模型完成处理；中途崩溃后的不确定输入不会自动重放。失败、预算等非 result 通知按其记录的 mode 单独投递，不自动混入完成报告批次。

nicobailon/pi-subagents 0.70.1 把后台结果格式化为 `subagent-notify` custom message，相邻成功结果可由上游短暂合并。它没有指定 `deliverAs`，因此在 Pi 0.87.0 中，父角色忙时使用默认 steer，空闲时触发新一轮；不是正式 Worker 的结束前汇总机制。框架保留这一上游机制，不解析报告文字来猜测运行身份。详见 [SUBAGENTS.md](SUBAGENTS.md)。

## 历史、恢复与查看

`SessionRef` 保存原生 JSONL 路径、session ID、leaf ID、branch hash；它是定位引用，不是完整对话副本。compact 改变后续选取的上下文，refresh 创建新会话，旧文件仍保留。

Pi 的 `context_edit` 可以排除或替换模型看到的消息，例如排除重试中废弃的回复。继承、refresh 摘要及“当前上下文”视图通过 Pi 原生投影读取这些调整后的内容；“历史”视图和分支 hash 仍使用原始记录。

TUI 浏览状态的 c 键和 Dashboard 的 Full History / Context 可分别查看原始历史和按 Pi 规则重建的保留上下文。基础 system prompt 另存为原生 custom entry；界面不是每次 API 请求的完整抓包，用户插件临时改写的最终 payload 没有全部记录。

refresh 是主动的正常交接。显式加载已停止研究复用这套 summary 机制，并追加退出原因、待决策 Worker 和不确定实验信息；旧对话中的未完成调用只作为摘要素材，不作为工具调用重放。加载不增加刷新计数。命令入口的状态核对不创建 Agent，详见 [STORAGE.md](STORAGE.md)。

正常 stop 或后台 Supervisor 收到退出信号时，角色先中断会话和辅助任务，等待当前工具与压缩请求收尾，再用独立的短超时提交最终会话引用。这样最后产生的工具结果也能进入已记录历史；收尾提交不会因为普通任务的取消信号而被立即拒绝。强制结束进程仍可能缺少这一最后提交。退出前台 Pi 不停止后台 Supervisor 或角色；新 Pi 可通过 `/evoresearch attach` 重新连接。

实现：[prompts.ts](../../src/roles/prompts.ts)、[context.ts](../../src/pi/context.ts)、[session.ts](../../src/pi/session.ts)、[runner](../../src/runner/main.ts)、[worker-inbox.ts](../../src/runner/worker-inbox.ts)。

## 程序构造的消息

初始化任务、审查材料、完成通知、摘要说明和控制通知由相应 TypeScript 代码直接组合。短消息与调用逻辑放在一起，条件由代码判断；不使用额外模板库，也不为每句话建立 Markdown 文件。assignment、报告和审查反馈作为原文插入，不作 HTML 转义，不解释正文中的 `$1`、`{{...}}` 等字符。

完整角色规则仍保存在 `src/roles/instructions/*.md`，`research-explorer` 定义仍保存在 `src/roles/agents/research-explorer.md`。它们承担独立的角色说明，和程序生成的短通知用途不同。

编写这些内容时，以接收它的 Agent 为准：角色规则解释职责、决策依据和约束，工具描述说明参数与操作效果，运行消息提供当前事实与可执行的下一步。不在普通提示中解释 SQLite、会话 leaf、工具结果持久化等存储细节。错误说明保留必要原因和证据入口，但不能要求 Researcher 修复 Git 分支，或要求 Worker 修复 Researcher 会话；这类问题应改为选择可用方案、报告阻碍或请用户处理。

摘要同样按接收角色取舍：Researcher 保留研究决策和待办；Worker 保留父实现与实验证据，不把父任务的收尾指令当成新任务；Reviewer 保留审查所需的目标、约束和提案背景，不继承调度职责。历史状态明确标注为摘要生成时的快照；同一提交的历史审查材料提供决定与反馈，不注入无操作用途的审查轮次 ID。

Pi 原生 prompt template 仍按 Pi 自己的机制加载，面向人工 `/模板名 参数`，使用 `$1`、`$2`、`$ARGUMENTS` 等参数。它不参与框架内部消息的构造。

`complete_worker` 成功和 `refresh_researcher` 成功都在当前工具批次完整返回后停止后续模型请求。结构化工具结果仍正常写入会话，保存、通知和关闭由程序处理；工具失败时则正常交还 Agent 修复。

## 后台命令完成消息

`background_bash` 使用独立的 `evoresearch-background-jobs` 自定义消息，按所属会话交付任务说明、状态、退出信息、必要错误原因和日志路径，不附带日志正文。它与 Worker 报告复用 `CompletionInbox` 的结束边界交付及正常空闲唤醒逻辑；工具已返回最终结果时不再重复通知。日志由 Agent 通过 `read`、`grep` 或允许的 `bash` 按需读取；通知送达与日志是否已读无关。普通后台命令与正式实验共用这套通知。默认等待自动完成通知；get 的正数 wait 用于主动观察进展，不额外安排周期提醒。后台命令投递由完成事件与 Agent 结束事件触发，仅在存在未交付完成结果时重试，不再为每个会话持续轮询。具体接口及中止行为见 [后台 Shell 任务](BACKGROUND.md)。

## 摘要用量记录

Researcher 定制 compact、refresh，以及 Worker / Reviewer 初始继承所调用的摘要模型，都会通过 Pi 的 `SessionManager.appendUsage()` 将 API 返回用量记录到所属原生会话。摘要内容仍按原设计写入 compaction；同一用量不同时写进 usage 和 compaction，避免重复计数。Worker / Reviewer 后续原生 compact 的用量继续由 Pi 记录。

usage 是统计元数据，不是 user/assistant 消息，不进入模型上下文。即使它早于新会话的首条回复，第一行也仍是 Pi 的 session 文件头。Pi 会先在角色进程内存中保留尚无 assistant 回复的新会话，首条回复落盘时将文件头及已有记录一起写入。当前跨进程研究总用量从持久会话文件汇总，尚未落盘的初始化摘要用量要等文件写入后才计入。如果进程在首次落盘前被强杀，这部分内存记录无法恢复，框架不为此创建第二份日志。

会话中的 `evoresearch.usage_scope` 元数据以当前 session ID 标明本会话新增工作的起点，排除继承的历史消耗；`evoresearch.helper_session` 只记录助手原生 session 路径，供汇总时读取原始用量，不复制用量或对话。统计复用 Pi 原生 JSONL 解析，并缓存未变动文件的合计；SQLite 仅复用已有会话路径索引。

模型请求取消、超时或并发槽释放失败时，若 provider 已返回响应，保留其内容和 API 用量，只将响应状态标记为失败或中断。不会用零值覆盖已返回的计费用量；provider 没有提供的用量仍无法恢复。
