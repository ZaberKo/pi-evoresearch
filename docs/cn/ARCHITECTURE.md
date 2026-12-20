# 架构与角色协作

[文档目录](README.md) · [上下文](CONTEXT.md) · [工具](TOOLS.md) · [数据库](DATABASE.md)

pi-evoresearch 是 Pi 扩展。Supervisor 独立运行在后台，每个 Researcher、Worker、Reviewer 在自己的 Node.js 进程中运行 Pi `AgentSession`。前台 Pi 的 view 连接 Supervisor 的随机回环控制 API；Dashboard 网页服务按需运行在当前 Pi 中，将已认证的 API 请求和 SSE 转发给同一 Supervisor，负责展示和输入，不持有角色会话。网页服务随 stop、detach、切换 attachment 或退出 Pi 关闭，后台研究独立于前台生命周期。Supervisor 是 TypeScript 管理程序，不是第四个研究 Agent。

前台 Pi 和 Dashboard 服务直连本机 Supervisor，辅助 Agent 也直连所属角色的本机工具服务。这些内部请求不经过 HTTP 代理，无需为它们设置 `NO_PROXY`。模型和联网工具继续使用各自的代理配置。

后台进程使用启动方已安装的同一套 Pi SDK 文件，但不共享 JavaScript 模块缓存、插件内存或 `globalThis`。因此某个角色的插件初始化、关闭或修改全局 `fetch` 不会影响另外两个角色。各角色内部的 pi-subagents 助手仍按上游自己的方式运行，框架不改造它的前后台执行策略。

运行要求为 Node.js 安装的 Pi SDK；只有内存虚拟模块、没有可供子进程导入的 SDK 文件的 standalone Pi 不能用于启动研究。初始化参数通过本机父子进程 IPC 传递，不通过 shell 拼接命令或序列化插件函数。

## 角色职责与执行位置

| 角色       | 负责什么                                                              | 工作目录                | 如何结束一次工作                                             |
| ---------- | --------------------------------------------------------------------- | ----------------------- | ------------------------------------------------------------ |
| Researcher | 阅读任务、综合证据、选择父代、提出高层 proposal、分配任务中的资源安排 | Research 目录           | 可结束当前对话等待通知；也可主动 refresh                     |
| Worker     | 调查代码、自主选择技术实现、调试、请求审查、执行正式实验、整理结果    | 自己的 worktree         | `complete_worker({status, report})` 成功并保存最终会话后完成 |
| Reviewer   | 检查 proposal 实现、修改范围、评估完整性和可运行性                    | 被审 Worker 的 worktree | 明确批准或要求修改，再返回 Markdown 反馈                     |

Researcher 的 assignment 类似人给实现者的 prompt：说明方向、依据和必要约束，不要求预先完成代码调查或逐文件实现方案。Worker 自己解决实现细节。Reviewer 检查研究意图和明确要求，不预测最终指标。

各角色可通过 nicobailon/pi-subagents 的 `subagent` 使用辅助 Agent。正式 Worker 的父代、预算和持久生命周期由本框架管理，不能用普通助手调用替代；上游同名的 `worker`、`reviewer`、`researcher` 都不是种群角色。辅助任务的权限和交付边界见 [SUBAGENTS.md](SUBAGENTS.md)。

## 一次研究的调用关系

```mermaid
sequenceDiagram
    participant U as 用户
    participant S as Supervisor
    participant R as Researcher
    participant W as Worker
    participant V as Reviewer
    participant E as 评估命令
    U->>S: start
    S->>S: 检查并冻结 baseline、任务、配置
    S->>R: 创建独立会话
    R->>S: launch_worker(parent, description, assignment)
    S-->>R: worker_id / accepted
    S->>W: 创建 worktree 并启动会话
    Note over R,W: Researcher 与已接受的 Worker 并行工作
    W->>W: commit 实现与 assignment
    W->>S: request_review(reviewer_id?)
    S->>V: 创建或复用审查会话，固定待审 commit
    V-->>S: 明确结论与最终 Markdown 反馈
    S-->>W: request_review 返回 Reviewer ID、commit、decision 和 Markdown
    Note over W: 如需修改，重新 commit 并请求批准
    W->>S: background_bash(command, evaluation=true)
    S-->>W: 短等待未完成时返回任务 ID 和当前状态
    S->>S: 等待实验名额，登记 run 并创建目录
    S->>E: 执行命令
    E-->>S: 退出状态、metrics.json、日志
    S-->>W: 完成通知，或等待中的工具返回最终状态
    W->>S: complete_worker(status, report)
    S->>S: 校验原始证据，生成 result.json，与 report.md 一起提交
    S-->>W: 完成记录
    W->>S: 保存最终会话并收尾
    S->>S: 标记 completed，将结果写入 inbox
    S-->>R: 结束前汇总已完成结果；已空闲时唤醒
```

### 哪些调用会等待

| 调用                                 | 返回时已经完成什么                       | 调用者是否等整个任务                                                            |
| ------------------------------------ | ---------------------------------------- | ------------------------------------------------------------------------------- |
| `launch_worker`                      | proposal 已接受并登记，成功返回保存后才启动 | 不等 Worker 完成；Researcher 可以继续派发和研究                                 |
| `request_review`                     | Reviewer 已结束，反馈已经可用            | Worker 在该工具调用中等待                                                       |
| `background_bash`                    | 短等待到期或任务已结束                   | 返回任务标识后继续执行，完成结果通过通知交付；正式实验包含数据库收尾            |
| `background_bash({evaluation:true})` | 返回当前状态；最终完成包含实验校验和记录 | 未完成时后台继续，完成通知唤醒 Worker；也可设置 wait:null 等待最终结果          |
| `complete_worker`                    | 结果已登记，报告已写入并提交             | 等待校验和提交；当前工具批次结束后停止模型生成，由 runner 保存会话、关闭 Worker |
| `refresh_researcher`                 | handoff 文件已写入、刷新请求已接受       | 不等 Worker；原 Researcher 在当前工具批次结束后压缩上下文并继续                             |

一轮 Researcher 回复可以包含多次 `launch_worker` 调用；每个接受成功的 proposal 对应独立 Worker。实际同时运行多少个 Worker、模型请求和实验，分别受不同限制控制，不保证这些工具调用本身以某种 SDK 执行顺序并行。

## 代码继承与会话继承是两条关系

- `parent_worker_id=null` 表示从 start 时固定的 baseline commit 开始。
- 指定父 Worker 时，它必须已经 completed，且保有最终结果和会话。程序核对其分支当前 HEAD 的内容仍与完成结果一致，再以父 Worker 的固定 `final_commit` 作为新 Worker 的 `parent_commit`。
- 每个 Worker 创建自己的 `evo-<worker-id>` 分支及 worktree，继承父提交中的代码和已提交历史证据。
- 子 Worker 的背景来自父 Worker 的会话；Reviewer 的背景来自 Researcher 派发本 proposal 时的会话，但仅以摘要和近期对话文字传入独立的新会话，不复制其 system 或原生对话记录。二者不是同一个来源。

种群树只表达代码父代。引用其他 Worker 的报告、调用 Reviewer 或启动 Subagent，都不会增加代码父代边。

会话如何截取、摘要和保留工具交互见 [CONTEXT.md](CONTEXT.md)。

## 退出与恢复的职责

ProcessGuard 处理进程及其命令后代的终止；`supervisor/processes.ts` 只核对进程身份和清理回执。`supervisor/recovery.ts` 是整轮数据库收尾的唯一入口，正常退出和异常恢复共用原子记录过程。正常 stop 先走角色退出协议，强杀恢复只登记中断，不自动重启旧角色。界面按最后保存的记录提供尽力展示，实时占用和速度不参与历史恢复。

正常 stop 时 Supervisor 继续处理已收到的角色收尾请求；即使角色和 guard 已退出，排队中的最后会话提交也先处理，再关闭研究记录。RPC 中的参数或证据校验错误只返回给调用者；底层 SQLite 故障（包括查询错误的 cause）进入 Supervisor 致命故障收尾，不能在内部记录失败后继续派发。

所有新工作在最终接纳事务内共用关闭检查，异步文件或候选检查期间发生 stop 后，不能再接纳 Worker、审查、实验或 refresh；已有工作的结果与会话收尾继续提交。Supervisor 在内存中保留首次致命错误，只有持久化成功才标记已记录，记录暂时失败时在原退出期限内重试，留档前再做一次尽力记录；不延长退出期限。内部故障可升级正在进行的 stop，但后续普通退出不会覆盖它。

## Worker 完成后如何通知 Researcher

完成不是“工具返回一个成功 JSON”就结束。程序先登记结果，再保存 Worker 最终会话，最后在同一次状态变更中将 Worker 标为 completed 并写入 `kind=result` 的 inbox 消息。只有这时它才可作为父代。

Researcher 忙碌时，Worker 更新保留在 SQLite inbox。当前工作、已有消息队列和自动恢复处理完后，Pi 的 `agent_before_settle` 领取当时全部未交付的系统通知：Worker 更新合并在第一条，其他通知按原顺序各保留一条；整批进入上下文后再请求一次模型。若通知在 Researcher 已经空闲后才到达，runner 轮询通过原生消息接口唤醒它。两处共用批次读取与消息构造逻辑，不再提前排入占位通知。每条 Worker 通知都包含 Worker ID、状态、描述和分支。未交付时提供分配的 worktree 路径。完成和放弃通知提供最终提交和报告的 Git 引用，完成通知另附结果或超长结果的 Git 引用。Researcher 按需读取报告正文。批次确定后新完成的 Worker 留给下一批。

消息写入原生会话并持久化后才确认 inbox。refresh 在原进程、原 Agent 中替换上下文；刷新期间未交付消息保留，完成后继续投递。框架不把整个 Researcher 的 `followUpMode` 改为 `all`，人工 queue/steer 和其他插件继续使用各自的正常机制。完整的消息构成见[上下文的通知章节](CONTEXT.md#通知如何进入上下文)。

[ResearcherInbox](../../src/runner/researcher-inbox.ts) 管理人工输入、消息确认和输入错误反馈；[NotificationInbox](../../src/runner/notification-inbox.ts) 统一构造系统通知批次，在本轮收尾或空闲时投递。人工命令先保存并确认投递尝试，再通过 Pi 原生输入接口执行，避免角色重启后重复执行不确定的命令。

inbox 为空时不扫描会话。一次检查中已写入会话的消息共用一次持久化保存和一个确认请求，Supervisor 仍分别记录每条消息的确认事件；未写入会话的消息不提前确认。

会话位置由 [SessionPublisher](../../src/runner/session-publisher.ts) 在消息结束、原生 entry 追加、压缩完成和 Agent 完全结束等事件后上报，150ms 的 runner 主循环只检查跨进程命令、inbox 和角色收尾条件。上报延后到事件回调结束，发送端捕获原生记录引用并刷盘，Supervisor 异步读取文件、校验身份与分支内容后再登记；发送端不重复解析整份 JSONL。会话上报串行提交；连续变化合并，保存期间的新变化在当前上报结束后继续处理，相同位置不重复上报。逐 token 的文本更新不触发历史保存。Researcher 首次请求模型前先保存新会话引用，确保首轮中断后也能找到原会话。消息确认和角色完成前明确等待会话保存；失败或停止时取消普通上报，待原生会话收尾后使用独立于普通工作取消的信号保存最终对话。

## 程序校验与研究判断的边界

| 事项                                          | 当前由谁负责                                         |
| --------------------------------------------- | ---------------------------------------------------- |
| 研究目标、proposal 是否值得尝试、选择哪个父代 | Researcher                                           |
| 具体实现、调试和响应审查意见                  | Worker                                               |
| 修改范围、固定评估条件、proposal 忠实度       | Agent 遵循任务，Reviewer 检查                        |
| 审查意见如何影响后续实现                      | Reviewer 显式 decision；程序不解析 Markdown 推断结论 |
| 代码已提交、继承记录未改、测量对应当前实现    | 程序校验                                             |
| JSON Schema、run 选择完整性、指标算术         | 程序校验                                             |
| 并发、状态记录、消息交付、受管理进程清理      | Supervisor 与运行时                                  |
| GPU/CPU 设备及资源分配                        | 任务和 assignment 约定，Worker 在命令中落实          |

框架中改变执行阶段的工具声明 Pi 公开的 `executionMode: "sequential"`。同一回复只要包含这类工具，Pi 就逐项检查和执行整批调用，使完成、审查或后台任务启动后的新限制立即生效；普通独立读取仍可并行。

正式实验要求实现已经批准，运行中的审查阻止实验；审查进程失败不覆盖已有结论。程序保存 run 输出产生的提交可以沿用原批准：沿数据库登记的 output_commit 的 Git 父提交链逐步验证单一父提交及对应 run 目录内的改动，再选择链上最新有效审查结论；不跨过 Worker 自行创建的提交。准入写入前再次核对 HEAD 和审查记录未变化。每次实验结束、日志关闭且工作区检查通过后，程序校验并提交该 run 输出，再通知 Worker。干净回退可以移除当前分支上的后续 runs；数据库和固定 Git 引用保留这些运行的历史。聚合只纳入 output_commit 仍为交付 HEAD 祖先、且 code_commit 与当前适用批准一致的成功 runs。完成保存 result/report 后固定 final_commit。审查结束时核对工作区仍未变化。

正式结果来自最终实现的全部符合条件的成功运行，不能挑 best/last。主指标和完整数值型辅助观测由程序复算均值。单目标比较保留所有并列最佳；多目标按全部 primary 计算 Pareto 前沿，包括 baseline。任务正文中的额外接受条件由 Agent 判断。详见 [TASKS.md](TASKS.md)。

## 运行生命周期

每项研究同时只有一个前台 Pi attachment，由 [attachment.ts](../../src/attachment.ts) 在现有 SQLite metadata 中原子认领。占用记录包含 Pi PID、进程启动身份及进程内 nonce；reload 保留，stop 不释放，detach、退出或成功切换研究时释放。后续 attach 确认原 Pi 已退出后可接手；没有额外锁文件、心跳或后台服务。这与 Supervisor 对 Git 项目的运行占用分开：前台退出释放 attachment，但不停止研究。

Research 的 `status` 记录 running/paused/stopped，与 Agent 当前阶段分开。[ResearchLifecycle](../../src/supervisor/research-lifecycle.ts) 管理人工暂停、Researcher 错误和恢复。暂停立即阻止三个角色的新对话和摘要请求，已发出的请求、工具和后台实验可以完成，不等待 Worker 结束。预算和 Worker 并发上限只参与新 Worker 的准入判断，不触发全局暂停，也不新增研究完成状态。

Pi 原生重试结束后，模型请求失败进入 `api_error`，保留原角色和会话；内部故障进入 `failed` 并收尾。Researcher 的两类错误都会暂停研究，下游错误只报告。API 等待不属于终态，Worker 继续占位，Review 仍算未结束。实验结束正常归档，但不能覆盖 Agent 的 API 错误状态。

已暂停时重复 pause 跳过；resume 只接受暂停研究，在同一事务中恢复当前 API 等待角色并将研究设为 running，不等待 Researcher 初始化完成。恢复只选择当前 Supervisor 持有、尚未结束且处于 `api_error` 的角色，不扫描历史 Reviewer 重启旧审查。API 恢复继续原生模型流程，不新增 Continue、摘要或请求副本；故障 Researcher 确认旧角色收尾后设为 starting，重新打开原会话。文件完整性或身份校验失败时再次失败并暂停；缺失工具返回沿用 Pi 原生请求转换，不补写结果或回退到摘要。原本 starting 的初始化随解除暂停继续，不另建角色；原本 idle 的角色不被额外唤醒。running 状态拒绝重复 resume，恢复后可再次 pause。stop 完整收尾后记录 stopped；显式从旧研究派生仍是独立的上下文初始化流程。

首次交互式 start 成功后自动 attach 并打开研究面板，后续命令针对它。同一 Git 项目（含关联 worktree）同时只允许一项运行中的研究。新 Pi 使用 `attach [research_id]` 连接当前工作区的研究。指定 ID 也要求本地研究目录存在且数据库中的项目根目录匹配。`view` 和 `dashboard` 只使用当前连接，不隐式选择。关闭面板、浏览器或前台 Pi 不停止研究；`stop` 才取消角色、托管进程并收尾留档。后台化不意味着系统重启后自动恢复。重新 start 从旧研究派生的规则和平台限制见 [STORAGE.md](STORAGE.md)。

Researcher 的人工输入、queue/steer 和研究管理命令统一提交给 Supervisor。它检查研究状态并投递给所属角色，不替 Researcher 做研究决策；研究策略和 proposal 编排仍由 Researcher 承担。完成的对话以 Pi 原生 session 为准，运行中的会话信息从角色进程传回，前台断开不取消已接受的工作。进程意外退出后不自动重放未知结果的工具调用。

runner 的注册、会话发布、活动状态、消息确认和角色结束等请求统一等待原请求的结果，不设置固定等待期限，也不因等待较久重新提交。实验准入排队、等待审查和输出保存同样遵循所属角色的取消信号；退出阶段的失败报告和最终会话登记不另设短期限，由进程关闭流程统一约束。前台连接检查、查询和命令也不设置固定超时；Supervisor 启动等待就绪、实际错误、进程退出或 IPC 断开，不因启动较慢自动终止。模型对话及三类角色的摘要都沿用 Pi 的重试策略；最终模型请求错误进入同一 API 等待／恢复控制，不因初始化尚未返回会话而销毁角色。内部故障仍走角色收尾。初始化、继承背景和已经开始的 compact/refresh 摘要，恢复时只继续原模型操作，不重做其此前已完成的副作用。

Supervisor 首次调度时检查历史角色，之后只跟进退出后仍需确认进程清理或补记审查结果的角色。每次复查都从数据库读取该角色的当前记录。Worker 调度按状态查询 ID，按创建时间和 ID 排序，实际处理前再确认状态。

Supervisor 的 [coordinator.ts](../../src/llm/coordinator.ts) 把每次 Agent 启动绑定到一个独立的请求来源，[queue.ts](../../src/llm/queue.ts) 负责并发限制和排队顺序。Runner 的 [request.ts](../../src/llm/request.ts) 负责单次模型请求的超时、取消和名额归还。双方通过 [admission.ts](../../src/llm/admission.ts) 判断研究和角色的当前状态是否允许发起请求。Researcher、Worker 和 Reviewer 通过现有的 JSON-RPC 通道为对话和摘要申请名额。名额满时请求等待回复，空位优先给最久未获放行的角色实例，同一实例内按申请顺序放行。Pi 原生模型运行时负责模型路由和认证，插件自行发起的请求由插件管理。

暂停时，尚在排队的请求退回角色等待恢复，已经发出的请求可以继续。角色收到名额后会再次检查研究和角色状态。传输结束后角色归还名额，进程退出时 Supervisor 清除该实例的所有排队和占用记录。SQLite 保存研究和角色状态，排队顺序与名额占用只保留在内存中。

实验执行与最终确认分开：一次执行只提交一个最终结果；Supervisor 收到收尾请求后校验并保存实验结果，输出保存不设置固定等待期限。角色退出可中止等待，不追加相互冲突的失败结果。框架保存文件或 Git 提交失败时终止所属 Agent；数据库错误停止 Supervisor。强杀收尾只关闭未完成记录，不检查 Git 引用、补记提交或修复工作区。

## 实现入口

代码按职责分组。前台通过回环 HTTP 访问 Supervisor，浏览器 Dashboard 始终使用 HTTPS；角色通过 `vscode-jsonrpc` 在现有 Node IPC 通道上调用 Supervisor 的业务操作，Supervisor 通过同一通道向 Researcher 发送手动压缩请求。进程控制、实时会话和 Reviewer 背景仍使用各自的 IPC 消息。平台进程探测位于底层模块，不依赖 Supervisor 或数据库。

| 目录 / 入口                                                                                                             | 职责                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [host.ts](../../src/host.ts)、[client.ts](../../src/client.ts)                                                          | Pi 命令入口，以及 check/start/attach、服务连接和客户端请求                                                                                                                                                                                                                                                     |
| [protocol/](../../src/protocol/index.ts)、[domain/](../../src/domain/frontier.ts)                                       | 跨进程的数据类型、状态枚举，以及纯领域计算                                                                                                                                                                                                                                                                     |
| [task/](../../src/task/index.ts)、[config/](../../src/config/index.ts)                                                  | 任务与 spec 校验、配置合并、预算规则                                                                                                                                                                                                                                                                           |
| [supervisor/](../../src/supervisor/main.ts)                                                                             | 管理活跃角色、派发操作、退出与恢复；[service.ts](../../src/supervisor/service.ts) 负责持久化业务规则，[research-lifecycle.ts](../../src/supervisor/research-lifecycle.ts) 集中管理暂停和 Researcher 恢复，[fork-context.ts](../../src/supervisor/fork-context.ts) 准备派生会话的来源、方式和交接信息                                       |
| [runner/](../../src/runner/main.ts)                                                                                     | 单个角色的进程、会话、工具、消息投递和收尾；通过 JSON-RPC 提交业务操作                                                                                                                                                                                                                               |
| [pi/](../../src/pi/session.ts)                                                                                          | Pi SDK 资源与会话适配、上下文构造和用量；[session-input.ts](../../src/pi/session-input.ts) 单独管理输入准备、压缩、取消和关闭的顺序                                                                                                                                                                            |
| [roles/](../../src/roles/prompts.ts)                                                                                    | 三类角色的指令、初始消息和专属工具定义                                                                                                                                                                                                                                                                         |
| [delegation/](../../src/delegation/subagents.ts)                                                                        | pi-subagents 公开接口集成、助手活动和权限桥接                                                                                                                                                                                                                                                                  |
| [background/](../../src/background/jobs.ts)                                                                             | 后台命令任务、等待与完成通知                                                                                                                                                                                                                                                                                   |
| [process/](../../src/process/spawn.ts)                                                                                  | Node 子进程启动、Pi SDK bootstrap、PID 身份与存活探测；[windows.ts](../../src/process/windows.ts) 集中 PowerShell 身份查询和 taskkill 实现                                                                                                                                                                     |
| [resources/](../../src/resources/process-guard.ts)                                                                      | 命令进程的所有权与清理确认、ProcessGuard 和 Windows Job Object；底层进程查询复用 process 模块                                                                                                                                                                                                                  |
| [evaluation/](../../src/evaluation/result.ts)、[git.ts](../../src/git.ts)、[worker-paths.ts](../../src/worker-paths.ts) | baseline、候选版本、run 文件与最终结果校验，以及共享 Git 操作和路径规则                                                                                                                                                                                                                                                          |
| [store/](../../src/store/index.ts)、[llm/](../../src/llm/)                                                      | SQLite 事务、历史查询，以及模型请求调度                                                                                                                                                                                                                                                                        |
| [server/](../../src/server/index.ts)                                                                                    | Dashboard HTTPS / Supervisor 回环 HTTP 认证、路由和事件流；[dashboard.ts](../../src/server/dashboard.ts) 管理前台网页生命周期，[proxy.ts](../../src/server/proxy.ts) 转发后台 API 与 SSE，[assets.ts](../../src/server/assets.ts) 提供静态页面，[artifacts.ts](../../src/server/artifacts.ts) 读取历史实验工件 |
| [ui/](../../src/ui/panel.ts)、[web/](../../web/src/app/App.tsx)                                                         | TUI 与浏览器；TUI 面板管理导航和交互，Agents、Population、Settings 的页面展示各自独立                                                                                                                                                                                                                          |
| [dev/](../../src/dev/fixtures.ts)                                                                                       | 本地网页演示数据，不进入发行 runtime                                                                                                                                                                                                                                                                           |

[store/paths.ts](../../src/store/paths.ts) 在数据库记录和运行时对象之间转换路径。[store/event-paths.ts](../../src/store/event-paths.ts) 对历史事件中的框架字段执行相同转换。Agent、TUI 和 Dashboard 使用 Store 还原的路径，存储规则见[数据库设计](DATABASE.md#路径如何还原)。

`supervisor/main.ts` 管理正在运行的进程与角色权限，`supervisor/service.ts` 校验并变更持久状态，二者不互相代替。[operation-queue.ts](../../src/supervisor/operation-queue.ts) 单独管理 SQLite 邮箱的并发派发与实验入场顺序；角色所有权检查仍在 Supervisor。[store/snapshot.ts](../../src/store/snapshot.ts) 负责实时状态与历史快照的读取投影，统一通过 Store 的读事务调用。Worker 版本的具体检查由 [evaluation/validation.ts](../../src/evaluation/validation.ts) 组合：

- [worktree.ts](../../src/evaluation/worktree.ts) 检查分支、受保护路径与未提交文件；
- [run-files.ts](../../src/evaluation/run-files.ts) 判断 run 是否保留在当前分支，检查文件与自动保存的输出一致，以及完成时日志是否已提交；文件校验返回已确认保留的 runs，供后续检查复用；
- [run-archive.ts](../../src/evaluation/run-archive.ts) 单独提交本次 run 输出、保存 Git 引用并读取归档文件；
- [worker-records.ts](../../src/evaluation/worker-records.ts) 写入并限定提交最终报告与结果，验证保存内容和提交范围；Service 保留最终工作区/LFS 校验与数据库登记；
- [run-selection.ts](../../src/evaluation/run-selection.ts) 按固定 HEAD 筛选结果所用的成功 runs，检查适用的审查是否要求修改；不读取测量文件，也不访问数据库；
- [run-measurements.ts](../../src/evaluation/run-measurements.ts) 校验工作区或原始输出提交中的测量文件是否与记录一致；不负责选择 runs 或计算结果；
- [result.ts](../../src/evaluation/result.ts) 只负责测量聚合和结果结构校验，不访问 Git、文件系统或数据库。完成流程在 Supervisor 中依次组织文件校验、run 选择和聚合；
- `validation.ts` 组合实现、assignment、run 文件与审查准入检查。

这些模块接收任务、Worker、run 和审查记录，不访问 Store，也不修改数据库。Supervisor 负责读取记录、触发检查，并在接受操作时完成状态校验和事务写入。run 编号只表示分配顺序；`code_commit` 记录获批提交，`output_commit` 记录自动保存的输出。正式实验和结果选择共用批准解析；结果按获批 SHA 匹配 runs，并按 output_commit 的祖先关系过滤，不对每个 run 扫描中间提交。Git 的基础读写仍在 `git.ts`。

`resources/` 负责“谁拥有和清理进程”，`process/` 负责“怎样启动和探测进程”。通用 `util.ts` 仅保留 ID、文件、路径、定时器和错误等基础工具。

[pi/session-reader.ts](../../src/pi/session-reader.ts) 只读原生会话中的完整记录，供研究用量统计和异常退出后的最后活动时间查询使用，不修复或改写源文件。[server/research-usage.ts](../../src/server/research-usage.ts) 将会话内容提取为 `SessionUsageRecords` 用量记录并缓存，不把它当作完整对话。历史主角色用量从已有 events 还原各会话最后发布的 SessionRef，按原生记录 ID 读取，保留被替换会话的累计用量；helper 用量仍按时间尽力限定。会话正文由 [SessionLogReader](../../src/server/session-log.ts) 异步读取，缓存已验证的 history/context 投影；缓存按原生引用和文件版本失效，每个网页服务最多保留 8 项、源文件总大小 32 MiB。首次解析仍在当前线程执行，缓存不用于恢复或修改会话。

TUI 和浏览器共享的 Agent 列表模型位于 [ui/agents.ts](../../src/ui/agents.ts)，不导入 Pi 的渲染组件；原生终端展示位于 [ui/agents-view.ts](../../src/ui/agents-view.ts)。修改交互时在面板中处理，修改页面布局时在对应的展示模块中处理。

后台命令与角色等待、退出的配合见 [后台 Shell 任务](BACKGROUND.md)。任务管理仍在本插件内；进程执行与通知是共享模块，没有新增独立安装包。

Worker 可主动 abandoned 并保存证据报告；Researcher 可 stop_worker 单独取消。Supervisor 先记录 cancelling，停止所属角色并确认退出，再记录 cancelled；不覆盖已登记报告的收尾流程。成功、放弃、失败及取消通知共用收尾批量投递。

Reviewer 初始化背景按 Worker ID 缓存在 Supervisor 内存。首次生成后由角色进程通过 IPC 回传，之后新建 Reviewer 通过启动 IPC 接收。Worker 结束或 Supervisor 关闭即释放，重启后按需重新生成。复用同一 Reviewer 则继续自己的原生会话。
