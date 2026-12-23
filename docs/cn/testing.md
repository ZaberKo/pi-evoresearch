# 测试与验证范围

[文档入口](README.md) · [开发](development.md) · [架构](architecture.md)

各插件的独立测试放在 `packages/<插件>/tests/`。EvoResearch 的单元与集成测试按模块放在 `tests/<模块>/`，网页组件单元测试放在 `web/src/`。使用临时 Git 仓库、独立 Pi 目录、本地 HTTPS Dashboard、回环 HTTP 控制 API 和确定性模型 provider，不需要付费 API。纯单元测试与真实 SDK、进程集成测试各自保留。

Vitest 为两个插件分别设置 `subagents` 和 `background-bash` project。EvoResearch 的 `core` 运行配置、任务、存储、领域及通用工具等不创建 Pi 宿主的测试；`runtime` 运行根目录下的其余测试，并加载 Pi SDK。`core` 也可以使用临时文件和 SQLite，并不要求所有测试都只操作内存。分组规则在 [vitest.config.ts](../../vitest.config.ts)。

## 运行入口

| 命令                | 范围                                                        |
| ------------------- | ----------------------------------------------------------- |
| `pnpm check`        | 运行时与网页 TypeScript，包括未使用的局部声明和参数         |
| `pnpm test`         | 构建完整项目，运行 EvoResearch 和两个插件的测试                 |
| `pnpm test:ui`      | 网页数据模型、图表和 Markdown 等单元测试                    |
| `pnpm test:browser` | 构建网页后运行 Chromium 页面、认证与重连测试                |
| `pnpm check:pack`   | 隔离安装三个发行包和 Pi 宿主，验证 SDK 与资源加载 |

按模块或单个文件运行：

```sh
pnpm --filter @zaberchann/pi-subagents test
pnpm --filter @zaberchann/pi-background-bash test
pnpm exec vitest run tests/process tests/resources
pnpm exec vitest run tests/pi/session-input.test.ts
pnpm exec vitest run --project core
pnpm exec vitest run --project runtime tests/supervisor
```

真实角色进程和 TUI 测试读取 `dist/`，修改源码后先运行 `pnpm build`。首次运行浏览器测试需要 `pnpm exec playwright install chromium`；配置见 [playwright.config.ts](../../web/playwright.config.ts)。

两份 TypeScript 配置都启用 `noUnusedLocals` 和 `noUnusedParameters`，普通类型检查即可发现重构后遗留的局部 helper、import 和参数；公开导出是否仍有调用需要另行审查。

## 按模块查找

| 目录                                                                  | 主要职责                                                                                |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| [task](../../tests/task/) / [config](../../tests/config/)             | Markdown/spec 配对、Schema、指标方向、配置覆盖及默认值                                  |
| [git](../../tests/git/) / [evaluation](../../tests/evaluation/)       | Git 路径与历史、工作区规则、LFS、baseline、run 文件及最终结果完整性                     |
| [domain](../../tests/domain/) / [store](../../tests/store/)           | 前沿、事务、递归增量、筛选游标和历史记录边界                                            |
| [llm](../../tests/llm/)                                               | 请求并发、排队、超时与关闭                                                              |
| [pi](../../tests/pi/)                                                 | 角色会话、继承、刷新、压缩、输入串行、用量和 SDK 扩展接口                               |
| [roles](../../tests/roles/) / [delegation](../../tests/delegation/)   | 审查契约与反馈、prompt 引用边界、助手授权、资源传递与交付                               |
| [runner](../../tests/runner/) / [background](../../tests/background/) | 角色 RPC、权限、实验执行、后台 Shell 与通知投递                                         |
| [process](../../tests/process/)                                       | PID 身份、存活状态、平台启动参数、PowerShell 和 taskkill                                |
| [resources](../../tests/resources/)                                   | 进程组、ProcessGuard IPC、Job Object 所有权及退出清理                                   |
| [supervisor](../../tests/supervisor/)                                 | 派发与项目占用、角色生命周期、独立后台进程、退出恢复和上下文刷新                        |
| [server](../../tests/server/) / [client](../../tests/client/)         | Dashboard HTTPS 与回环 HTTP 认证、SSE、历史会话、提交中的产物、静态资源、地址和服务连接 |
| [host](../../tests/host/) / [ui](../../tests/ui/)                     | 命令与 attach、TUI 导航、输入草稿、鼠标、视口和会话显示                                 |
| [integration](../../tests/integration/)                               | 真实 Pi 扩展研究流程，以及 regular/fullscreen、直接终端/tmux 的 PTY 操作                |
| [browser](../../tests/browser/)                                       | Dashboard 浏览器交互、历史边界、认证、重连与开发代理                                    |
| [util](../../tests/util/)                                             | ID 与超时工具                                                                           |

## Fixture 与新增测试约定

运行 `pnpm dev:pi` 可在同一 Pi 会话中查看[后台任务通知](../../packages/background-bash/tests/fixtures/notifications.ts)和子任务面板。附加 `--light` 使用亮色主题。[预览数据](../../packages/subagents/tests/fixtures/tasks.ts) 同时用于面板测试。预览在临时目录中生成并回放 Pi 会话，正常退出后删除。工具调用和回复均为模拟数据，不执行示例命令，也不连接模型。

[support](../../tests/support/) 存放共享的 baseline、Pi 会话、HTTPS / HTTP 服务和进程样本；[fixtures](../../tests/fixtures/) 存放需要独立进程执行的测试宿主。[setup-pi.ts](../../tests/setup-pi.ts) 仅为 `runtime` project 提供开发依赖中的宿主 SDK，不启动研究，也不共享可变业务状态。连接自签名 HTTPS 服务的测试显式调用 [useTestHttps](../../tests/support/https.ts)，在该文件的测试结束后恢复原 dispatcher 并关闭测试连接池。

[research.ts](../../tests/support/research.ts) 构造研究和 Worker 样本；[service.ts](../../tests/support/service.ts)、[baseline-project.ts](../../tests/support/baseline-project.ts) 和 [worker-project.ts](../../tests/support/worker-project.ts) 分别准备 service、已测量 baseline 和 Worker Git 工作区。每个测试拥有独立资源和清理；共享代码负责环境准备，具体的模型响应、异常注入和断言保留在对应测试中。

- 测试文件按一个模块或明确契约命名，不使用不断追加不同职责的 `audit-*` 文件。跨模块流程放在集成测试，或保留在负责该契约的模块中。
- Fixture 只共享重复的环境准备和清理；模型响应、配置覆盖、触发动作与预期结果应在测试中可见。
- 每个测试拥有自己的目录、服务和子进程。注册清理后再进行可能失败的初始化；mock、时钟和 TUI 按键设置必须恢复。
- 竞态测试用可控制的 promise 或事件建立先后顺序；退出等待用存活探测和有期限的轮询，避免依赖系统墙钟或固定长睡眠。
- 断言对外行为、持久化结果和权限边界。失败场景还需检查必要的清理、重试和去重行为。

## 按契约划分大文件

[migrate.test.ts](../../tests/store/migrate.test.ts) 使用临时数据库验证升级后的格式号、实验成绩、历史回放和旧格式备份，并检查派生研究能读取升级前的 Worker 成绩与运行记录。还覆盖缺少中间迁移、仍有研究或 Pi 连接、校验失败回滚等场景。

Supervisor 的 `*-service.test.ts` 直接验证 ResearchService：Worker 派发、审查批准、正式实验、完成提交和刷新各自成文件。`*-dispatch.test.ts` 验证角色通过 Supervisor 调度时的身份、反馈和失败处理；`evaluation-queue.test.ts` 专门检查实验准入 FIFO 和并发容量。两个层级验证不同入口，同一业务场景可能在两层各有断言。

进程生命周期分为 `failure-persistence.test.ts`（数据库错误与最终记录）、`ownership.test.ts`（进程身份、占用与启动回滚）和 `shutdown.test.ts`（停止、退出和清理）。已有的研究、角色及准入生命周期文件仍按各自契约保留。

准备阶段的仓库定位、项目授权和插件发现位于 [client/preflight.test.ts](../../tests/client/preflight.test.ts)；baseline 提交与测量完整性位于 [evaluation/baseline.test.ts](../../tests/evaluation/baseline.test.ts)，Git/LFS 环境要求位于 [evaluation/tooling.test.ts](../../tests/evaluation/tooling.test.ts)。Worker 工作区校验和继承 baseline 的保护位于 [evaluation/worktree.test.ts](../../tests/evaluation/worktree.test.ts)；[git/git.test.ts](../../tests/git/git.test.ts) 保留底层 Git 路径、历史和提交操作。

新增测试应进入负责该行为的文件；当一个文件开始混合多个契约时再按职责拆开。不要按修复轮次新增文件，也不要为了缩短文件而把不同测试的动作封装成统一流程。

## 重要集成边界

启动输入回归覆盖新建与加载的命令路由、任意引号/换行/反斜杠、首轮消息标签内的原始文本、空输入省略、跨进程保存、认领失败不覆盖旧输入、下次不传时清除，以及内部故障 resume 不重复追加。见 [commands](../../tests/host/commands.test.ts)、[initial-prompt](../../tests/roles/initial-prompt.test.ts)、[session-initial-input](../../tests/pi/session-initial-input.test.ts)、[daemon](../../tests/supervisor/daemon.test.ts) 和 [internal-recovery](../../tests/runner/internal-recovery.test.ts)。

[session-publisher](../../tests/runner/session-publisher.test.ts) 验证会话事件的延后捕获、连续变化合并、串行上报和重复位置去重，以及取消普通保存后使用独立信号保存最终对话。真实 Pi 会话测试把工具停在运行中，确认其 Assistant 消息已进入可验证的历史，无需等整轮 Agent 结束。[runner-lifecycle](../../tests/runner/runner-lifecycle.test.ts) 检查停止和模型失败后的最终原生会话。

[notification-inbox](../../tests/runner/notification-inbox.test.ts) 验证 Worker 汇总在前、其他通知逐条在后的完整模型输入批次，独立于 Pi 的 follow-up 模式，并覆盖投递期间的新通知和取消。[真实研究流程](../../tests/integration/research.test.ts) 验证异步实验在暂停期间结束后，完成通知可从 Worker 会话读取，后续模型请求等到 resume。还验证只有一个 Worker 名额时，Researcher 收到结果后可立即派发下一个 Worker。

[internal-recovery](../../tests/runner/internal-recovery.test.ts) 验证 Researcher 故障重启沿用原会话，积压通知先写入、唯一恢复输入最后追加，同一次模型请求接收全部内容；输入准备期间新到的 Worker 通知留到后续请求，不重复提醒重启或触发摘要。

[api-recovery](../../tests/runner/api-recovery.test.ts) 还验证首次模型请求前已保存 Researcher 会话引用，避免首次回复完成前进程退出后丢失原会话；API 恢复保留同一进程和会话。即使错误上报需要跨进程等待，也要先重试失败的请求，再处理排队的 follow-up。

[launch-delivery](../../tests/supervisor/launch-delivery.test.ts) 验证派发成功返回保存前不创建 Worker 进程/worktree；返回丢失或工具失败后，清理新建资源并以事务退还一次 proposal，保留失败原因、拒绝重放旧成功。同一批中已确认的派发不受其他失败调用影响；暂停/API 等待不会撤销进行中的调用。取消先完成、返回后丢失的派发仍正确退还次数；清理中的并发取消不打断事务收尾，已经确认成功的取消不退次数。返回已写入原生 JSONL、但尚未发布会话位置就退出时，仍按实际保存的成功或错误返回处理。

[inbox-acknowledgement](../../tests/runner/inbox-acknowledgement.test.ts) 验证空 inbox 不扫描会话、同批已记录消息共用一次保存及确认请求，以及保存失败或原生文件尚未创建时不确认消息。

[rpc](../../tests/runner/rpc.test.ts) 使用真实子进程验证双向 JSON-RPC、错误码传递和断线处理，并检查等待与取消行为。[operation-queue](../../tests/supervisor/operation-queue.test.ts) 验证实验排队顺序、重复请求和退出时的处理。[session-initialization](../../tests/pi/session-initialization.test.ts) 使用真实 Pi 会话验证初始化和 Researcher compact 摘要的临时错误重试、额度耗尽、重试关闭与耗尽，以及重试等待的取消；每个实际返回尝试的用量只记录一次。

[scheduler](../../tests/llm/scheduler.test.ts) 区分正常响应取消的传输与取消后仍未结束的传输；后者触发角色关闭但不提前释放请求槽，前者允许后续重试。还检查角色优先级、同级实例轮转、子 Agent 的创建顺序、同一会话先进先出、暂停、取消与放行同时发生，以及角色退出后的名额回收。

[shutdown](../../tests/llm/shutdown.test.ts) 通过真实 Pi 重试入口模拟向 Supervisor 申请和归还名额时的通信故障。归还失败后停止重试和后续准入，取消同一调度器的排队及在途请求，保留已返回的内容、原始 provider 错误和计费用量。正常 API 错误及调用者取消不会触发调度基础设施失败通知。

暂停／恢复回归应核对：正常 pause 阻止三个角色的新对话和摘要请求，并保留工具和实验收尾，重复 pause 不产生新事件；API 等待继续原会话，排队输入不能绕过暂停，恢复不重复执行成功工具或追加 Continue；原生重试预算在恢复后重新使用，三个角色已开始的自动压缩也能在 API 错误后继续原操作。状态回归还需覆盖当前运行角色筛选、旧审查不复活、实验结束不覆盖 api_error、API 审查取消和强杀收尾，以及输入禁用与清空。Researcher 内部故障恢复确认旧角色收尾并验证原会话；resume 原子放行全部当前可恢复角色，暂停中的初始化也能继续，running 时拒绝重复 resume，恢复后可再次 pause。预算只限制新增 Worker，不触发 pause；主动 refresh 仍在原实例完成且只增加一次计数。相关测试集中在 [research-lifecycle](../../tests/supervisor/research-lifecycle.test.ts)、[researcher-context](../../tests/supervisor/researcher-context.test.ts) 和 [role-lifecycle](../../tests/supervisor/role-lifecycle.test.ts)。

上下文测试分别验证完整历史摘要、近期对话原文、父 Worker 的只读摘要继承、Reviewer 背景缓存、角色独立 system prompt 与工具，以及损坏分支的拒绝行为。[session-input](../../tests/pi/session-input.test.ts) 单独验证输入准备、取消和压缩的调度；[session-lifecycle](../../tests/pi/session-lifecycle.test.ts) 保留真实 SDK 的异步 hook 与输入竞态，包括取消后旧钩子仍未返回时的新输入与活动状态。上下文及 Supervisor 测试还覆盖 JSONL 原生记录边界、切回旧分支后 Full History 与 Context 的区别、后续半行及文件换行格式变化不影响历史、只读检查不改写源文件，以及边界内损坏记录的拒绝。

[context-inheritance](../../tests/pi/context-inheritance.test.ts) 验证新 Worker 以原生 compaction 开始，首次任务使记录落盘，不复制父消息、祖先 compaction 或父会话引用；连续二十代各自只保留摘要和自身对话。父文件在初始化后移除也不影响子文件读取。来源分支固定、context edit、损坏与未闭合工具检查仍分别由 context-refresh / context-integrity 覆盖；session-virtual-models 确认摘要路由看到父材料，而子工作会话不包含父原文。

[session-log](../../tests/server/session-log.test.ts)、[conversation-lifecycle](../../tests/ui/conversation-lifecycle.test.ts) 和浏览器 [worker-history](../../tests/browser/worker-history.spec.ts) 贯通保存记录、TUI 和 Dashboard：Full History 显示子 Worker 自身的初始摘要与旧消息；后续 compact 后 Context 只显示最新摘要和保留消息；回放较早时点不包含后来摘要，两种模式均不访问父文件。

[session-initial-input](../../tests/pi/session-initial-input.test.ts) 检查首次启动、派生初始化和 refresh 时模型收到的消息。摘要只含历史，文件路径和 handoff 在摘要之外，start 输入只在启动时发送，派生说明只出现在派生后的首次任务消息里。session-compaction 验证普通压缩将程序信息另存为 user 消息、不混入摘要，且不额外触发模型请求；准备继续消息时取消仍保留旧上下文。

[daemon.test.ts](../../tests/supervisor/daemon.test.ts) 用固定的 Pi JSONL 样本验证两种派生方式。沿用原对话的用例实际强杀 Supervisor，再从启动流程收尾并派生，验证模型接收已保存分支的摘要、工具结果和本次启动消息。新会话使用自己的 ID、目录、系统提示、工具和用量范围。测试还检查源文件保留原样，以及未登记的尾部和旧扩展待发通知的隔离。

[summary](../../tests/pi/summary.test.ts) 核对真实 Pi 摘要请求：原生摘要 system、对话与旧摘要边界、原生输出格式、末尾的用途说明，以及 thinking 省略和工具输出截短。配合 [session-usage](../../tests/pi/session-usage.test.ts)、[model-control](../../tests/pi/model-control.test.ts) 和 [native-compaction](../../tests/pi/native-compaction.test.ts)，验证各角色实际入口、API 重试耗尽后的原地恢复、取消、无效输出不替换上下文，以及成功和失败尝试的用量不遗漏、不重复。

[summary-request](../../tests/pi/summary-request.test.ts) 验证独立摘要纠错模块：截断、空白及 thinking-only 输出追加第二轮反馈；多个工具调用逐个返回错误但不执行工具；不同无效输出共用三次纠错上限；输入溢出直接返回模型、窗口、服务原因和建议，完整成功摘要不因本地窗口设置被拒绝；API 重试及暂停／恢复保留当前纠错请求，stop 不再请求。临时对话不写入 JSONL 或正式上下文，每个尝试的用量正常记录，后续摘要不会带入上次纠错内容。普通文本中的 DSML 不作特殊处理。

[summary-recovery](../../tests/runner/summary-recovery.test.ts) 贯通真实 runner、LLM 调度器和 Supervisor，分别验证 Researcher 手动 compact 与 refresh：重试耗尽后等待且不占请求名额；两次 resume 均重新获得原生重试预算；原 Agent 和会话保持不变，首轮请求或追加反馈后的纠错请求在恢复时保持不变，不重复执行 refresh 工具，最终只保存一份摘要并记录全部尝试用量。

[compaction-errors](../../tests/pi/compaction-errors.test.ts) 验证三个角色的手动及自动压缩，以及有无 API 恢复控制器时的首轮及第三次纠错成功：摘要失败原因能通过框架调用和事件返回，不再泛化为主动取消；不触发默认摘要回退请求，不替换原上下文，后续压缩不携带旧错误。原生事件保持不变，真正取消的行为由 [native-compaction](../../tests/pi/native-compaction.test.ts) 同时覆盖。

实验测试覆盖自动保存 run 输出与批准复用、普通失败输出保存、工作区违规不提交、干净回退后的 run 选择、归档日志读取、输出保存失败的收尾、已保存文件防篡改，以及固定 final_commit 继承。Git 检查涵盖 LFS、rename、合并、修改后回滚、符号链接和特殊文件名；不靠产物名称推断任务规则。

LFS 回归还验证已提交的任务文件、baseline 的 metrics/result、Worker 完成后的 report/result 和 Dashboard 产物读取均返回实际内容；本地对象缺失时报错，不下载远程内容。完成回归覆盖项目忽略规则匹配 JSON、报告或整个实验目录时仍只保存框架拥有的最终文档。

[completion-service](../../tests/supervisor/completion-service.test.ts) 的完成回归验证：新实现 B 只有失败 run 时，报错包含当前 HEAD 和无法生成有效 result.json 的原因，不登记 final_commit；reset 到旧实现 A 的输出提交后可汇总 A 的成功 runs，不受后来对 B 的审查影响；工作区不干净时仍拒绝完成。

同组测试验证 code_commit 固定为获批 SHA、输出提交的父提交等于该次运行实际启动的 HEAD；同一 SHA 再次获批不拆分 runs，批准不同 SHA 后只汇总新版本的测量。回到 run-1 输出提交只选择 run-1，回到 run-2 输出提交可选择两次成功运行。完成记录已提交但数据库事务失败的重试仍保留原测量来源。

运行时冻结信息丢失后，不从现存文件补造成功测量或新的输出提交；已持久化输出引用仍由中断恢复流程核对并登记。

独立进程测试验证前台 Pi 退出后研究继续运行、另一 Pi attach、stop 与强杀后的角色和实验清理、重复恢复不重复写记录，以及 Supervisor 取得实例前的真实启动失败。恢复测试在最终退出记录写入前注入故障，核对实体、事件、请求、runtime 和 token 一起回滚；重试后整轮提交并撤销全部角色凭据，不自动重启遗留 Worker。快照、SSE 与会话状态测试验证停止或历史查看时清空实时占用、等待队列和 TPS；回复速度只保存在进程内存，不写入 JSONL，重新打开会话不会恢复旧速度。通知测试同时检查真实模型输入和会话历史，确保失败、放弃和成功结果都按队列交付。

[failure-persistence](../../tests/supervisor/failure-persistence.test.ts) 用真实 SQLite trigger 验证角色操作写入业务记录失败会保留原始数据库错误并停止 Supervisor，而普通参数错误不会；原生 SessionManager 回归确认角色和 guard 已退出后，仍先提交排队中的最后会话，再执行 stop 留档。

[shutdown](../../tests/supervisor/shutdown.test.ts) 验证 stop 时会话写入失败不会无限等待、普通退出不覆盖致命退出原因；首次错误写入暂时失败后保留原始故障的回归位于 failure-persistence。[admission-lifecycle](../../tests/supervisor/admission-lifecycle.test.ts) 对异步验证期间的关闭竞态检查最终事务准入，同时确认已有会话和实验收尾不会被该检查阻止。

[attachment 测试](../../tests/client/attachment.test.ts) 使用两个真实进程竞争同一 SQLite 占用，验证唯一认领、detach 后交接、被 kill 后接手、PID 复用与 reload 保留身份；Host 测试验证 stop 保留占用、退出释放和切换失败的回滚。

启动回归验证新研究在 Supervisor 取得所有权前保持 stopped，接管时原子发布 running/starting；确认启动失败后仍保存错误，重复收尾不会覆盖新实例。浏览器状态隔离回归验证向后拖动时较新事件的旧响应不能覆盖画面，以及待投递的人工输入与已保存用户消息一样按纯文本展示。

网页 API 与 TUI 分别验证角色输入、停止后的只读状态、历史记录边界、分页、用量和错误提示。回归还覆盖同批工具的状态限制、虚拟模型摘要与子会话路由、TUI 旧分页失效、未归档日志的历史隔离，以及代理断连后的自动恢复。浏览器回归覆盖历史错误恢复、回退到尚无结果时的详情页签，以及命令已接受但刷新失败时清空草稿。TUI 还覆盖短窗口、草稿、按键优先级、异步提交与刷新、嵌套弹窗、regular 模式不开启鼠标报告，以及 fullscreen 的点击与滚轮分发。快捷键回归验证原生摘要提示与实际展开动作共用按键表，包括自定义键和退出后的恢复。显示设置回归验证思考隐藏、输出边距、代码块缩进、工具渲染参数和编辑器配置，并检查保存的 shell 截断提示。PTY 测试使用 TypeScript 和 `node-pty`，默认启动依赖包 `bin.pi` 声明的实际命令入口；可通过 `EVORESEARCH_TEST_PI_CLI` 指定另一 CLI，不要求全局安装 Pi。安装时编译 `node-pty` 仍可能需要 Python 和 C/C++ 工具，测试脚本自身不调用 Python。

真实 Pi PTY 回归还检查宿主命令的 help、check、pause、resume、stop、detach、start/attach 选择窗口与错误提示，以及 Dashboard 首次打开、重复打开和重新 attach 后的完整链接及 HTTPS 页面访问。tmux 下另读取当前画面，确认 check 的已有研究与检查通过信息同时可见，而不只检查终端曾经输出过哪些字节。

[conversation-lifecycle](../../tests/ui/conversation-lifecycle.test.ts) 验证 TUI 的快照或实时会话请求失败时清空 TPS 和压缩状态，同时保留对话、模型及上下文。重连从新快照开始。已结束 Worker 和审查读取保存记录。打开审查时选中最新轮次，新增审查时保留正在阅读的轮次，切换到尚无会话的轮次会清空上一轮正文。

[浏览器状态隔离测试](../../tests/browser/state-isolation.spec.ts) 用受控请求顺序验证：旧历史请求失败不阻塞新游标；返回 Live 刷新期间控制禁用；全局回放和原生 session 更换能解除旧分页；回退时隐藏较晚对话和 system prompt；新候选计数不混入历史；同批重复提交只发送一次；Reviewer 新轮次尚无会话时不显示上一轮正文；旧快照响应不能覆盖 stop 通知。测试还检查实际连接标签与历史隔离、历史状态停用实时动画、图表选择在回放前后保留，以及向前加载同一产物时保留已验证内容。unknown run 日志允许尽力读取且不再轮询（包括研究重新运行后遗留的 unknown），早期历史不读取后来的日志。浏览器状态的范围与保留规则见 [UI 文档](ui.md#dashboard-浏览器状态边界)。

[会话分页浏览器测试](../../tests/browser/session-pagination.spec.ts) 验证上滚补页与重试、新消息到达时保持阅读位置，以及回放期间复用已加载对话、暂停补页。

[Results 浏览器测试](../../tests/browser/results-interactions.spec.ts) 验证图表缩放、平移、框选、Worker 悬停及 CSV 导出范围，也覆盖平行坐标折线穿过框选区域、逐条增减选择和回放保留缩放。万级用例通过 SQLite 和实际 Dashboard 接口回放，记录框选、缩放、平移、跳转及拖动进度条的耗时，并验证坐标范围不变。

[Worker 查询测试](../../tests/store/history.test.ts) 覆盖任务和报告正文查询、翻页期间固定结果、整页字符上限，以及超限后用较小 `limit` 重试同一页。[Dashboard Population](../../tests/browser/population-layout.spec.ts) 和 [TUI 导航测试](../../tests/ui/panel-navigation.test.ts) 验证提交搜索时重新加载快照，以及文本与数值筛选各自的匹配范围。

[Supervisor 所有权测试](../../tests/supervisor/ownership.test.ts) 覆盖仓库移走后在原路径启动研究、清理结果提交前保留凭据，以及凭据缺失后的人工确认。[Dashboard HTTPS 测试](../../tests/server/http.test.ts) 检查默认模式接受 SSH 转发所用的不同浏览器端口，以及严格模式下的主机名和端口校验。

[模型并发回归](../../tests/pi/session-extensions.test.ts) 检查模型请求限额和独立插件请求。[子 Agent 测试](../../packages/subagents/tests/) 检查委派、消息、停止与会话恢复。

[角色隔离测试](../../tests/pi/role-scope.test.ts) 检查并发角色的模型、工具和命令归属。

[后台 Bash 测试](../../packages/background-bash/tests/) 验证独立插件。[研究角色的后台命令测试](../../tests/background/) 覆盖实验适配和通知去重。

`check:pack` 另行验证发行包不安装本地 Pi 副本、后台入口完整，并使用实际宿主 SDK 分别验证随主包加载和独立加载两个插件，执行子任务与后台命令。它也会用已安装插件里的迁移 SQL 升级临时旧库。

## 已知验证边界

- Linux/WSL 有真实进程、清理与 PTY 测试。macOS 平台分支仍需真机验证。Windows 模拟测试检查 Job 所有权、先登记后执行、退出期限与 best-effort 回退。[命令传递测试](../../tests/runner/shell-process-windows.test.ts) 覆盖 Git Bash 的环境变量和旧式 WSL 启动器的 stdin。[windows-job-native](../../tests/resources/windows-job-native.test.ts) 只在 Windows 执行。
- ProcessGuard 管理其启动且仍在管理范围内的程序；逃离进程组、第三方自行 spawn、看护自身被强杀不在完整保证内。
- 本地模型、SDK 和 PTY 测试不代表付费模型长期运行，不证明所有第三方 UI 插件兼容，也未覆盖所有崩溃时刻、真实 GPU 续算和文件系统故障。
- 测试通过只证明构造出的场景。文档修改仍需核对协议、prompt、参数、可执行示例及链接，不能把文档描述视为支持证据。

平台与恢复边界见[存储与恢复](storage.md)，插件边界见[Subagent 集成](architecture.md#插件与研究角色)。

`pnpm dev:dashboard` 和 `pnpm dev:tui` 默认展示普通模拟数据。在 Population 中，第一个 Worker 有一次失败和两次成功的实验。成功的两次都在 Worker 提交结果前写入记录，供回放和结果展示使用。每次实验的日志文件可在当前视图查看。运行中的场景还包含一个尚未结束的实验。

[TUI 演示测试](../../tests/ui/tui-fixture.test.ts) 核对三种场景的消息权限、会话文件、历史分页和审查轮次。普通样本还覆盖各 Worker 和 Reviewer 的对话、压缩前后的上下文，以及历史帧中的待返回工具和已记录结果。示例数据通过正式的 baseline、工作区、run 归档和结果选择校验，并验证名称唯一、父代已完成、放弃报告可读、实验开始时尚无结果，以及局部 API 故障保留已完成测量。退出后检查临时目录已清理。

同一组测试在独立缓存目录检查重复启动、状态和收件箱隔离、时间线平移及缓存指纹失效。重建后仍在运行的预览可以读取原有会话。

[Dashboard 演示测试](../../tests/browser/development.spec.ts) 通过统一开发命令启动三种场景，检查端口占用时的启动、浏览器认证、暂停与停止时的输入权限，以及退出清理。

`pnpm dev:dashboard fixtures-10k` 和 `pnpm dev:tui fixtures-10k` 用于手动测试两个界面在大量历史下的表现。[TUI 演示测试](../../tests/ui/tui-fixture.test.ts) 在独立的准备阶段生成一次完整的 10k Git 和 SQLite 数据，再分别验证并发启动与回放、父代与指标、Git 产物与 Worker 查询、TUI 列表尾部。生成阶段有独立的防挂死上限。启动方式和可测试的界面见[开发指南](development.md#10000-个-worker-的界面预览)。

历史累计用量的回归测试见 [research-usage.test.ts](../../tests/server/research-usage.test.ts) 和 [usage-api.test.ts](../../tests/server/usage-api.test.ts)：覆盖跨 refresh、独立父子会话、摘要与 subagent 去重，以及后续记录不混入较早历史；主角色消息与 event 同毫秒、时钟回退、会话替换、初始化失败用量的历史归属，以及同一会话保留旧恢复来源时的统计连续性也有覆盖。强杀时长估算见 [interruption-recovery.test.ts](../../tests/supervisor/interruption-recovery.test.ts) 和 [research-timing.test.ts](../../tests/store/research-timing.test.ts)：覆盖完整原生记录、半行、缺失文件、恢复期间的取消输出、重复核对与重启隔离。

结果聚合回归覆盖数值均值（含整数均值为小数）、可选或可空数值声明的拒绝、数值测量缺失的拒绝、单 run 非数值列表、嵌套对象与数组原样保留、可选非数值缺失的 null 占位、prepare spec 示例验证，以及无需 Worker 构造 result.json 的完成提交。失败测试覆盖输出提交、分支和暂存区更新失败时终止 Worker，记录生成期间代码被修改再回退的拒绝，以及 Git 已提交但数据库事务回滚后不恢复完成。中断收尾不补记遗漏的输出提交。

动态对象覆盖同一字段的不同内部结构、空对象以及必填字段缺失/null 的拒绝。真实研究集成测试由评测脚本写出 metrics.json，验证 baseline 的空对象、Worker 的非空对象经过 Schema 校验、SQLite 测量记录和程序生成的已提交 result.json 后仍完整保留。

[session-log-cache.test.ts](../../tests/server/session-log-cache.test.ts) 检查正文与 Context 复用已验证投影、源文件变化后重新校验，以及新旧历史引用的隔离。[operation-queue.test.ts](../../tests/supervisor/operation-queue.test.ts) 检查实验入场 FIFO、待处理请求重试期间的会话发布，以及 Supervisor 退出后的迟到响应。
