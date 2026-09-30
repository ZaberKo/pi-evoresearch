# 测试与验证范围

[文档入口](README.md) · [开发](DEVELOPMENT.md) · [架构](ARCHITECTURE.md)

测试使用临时 Git 仓库、独立 Pi 目录、本地 HTTP 或确定性模型 provider，不要求付费 API。下面列出已有测试的职责及运行入口；测试存在或曾通过，不代表任意插件组合、平台和长期研究都已覆盖。

## 运行入口

```sh
pnpm check
pnpm test
pnpm test:ui
pnpm exec playwright install chromium  # 首次浏览器测试需要
pnpm test:browser
pnpm check:pack
```

| 命令           | 范围                                                                           |
| -------------- | ------------------------------------------------------------------------------ |
| `check`        | 运行时与网页 TypeScript                                                        |
| `test`         | 先构建完整项目，再运行核心单元与集成测试                                       |
| `test:ui`      | 网页数据模型、图表与 Markdown 等单元测试                                       |
| `test:browser` | 构建网页后运行 Chromium 交互、认证与重连测试                                   |
| `check:pack`   | 隔离安装发行包、Pi 宿主和 pi-subagents，验证宿主 SDK 复用、Pi 命令与前后台助手 |

针对单项修改可运行 `pnpm exec vitest run tests/result.test.ts`。真实 TUI 测试使用 TypeScript 和开发依赖 `node-pty`，通过 PTY 启动项目依赖中的 Pi CLI，不要求全局安装 Pi；可用 `EVORESEARCH_TEST_PI_CLI` 指定另一 CLI。安装时若需要编译 `node-pty`，仍需 Python 与 C/C++ 构建工具（由开发依赖 `node-gyp` 调用）；测试脚本本身不再调用 Python。

## 按功能查找测试

| 功能            | 主要验证内容                                                                      | 测试入口                                                                                                                                                                                                                                                                                        |
| --------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 任务和 baseline | 文件配对、YAML、两份 Schema、方向、时长、已提交证据及均值                         | [task](../../tests/task.test.ts)、[research-spec](../../tests/research-spec.test.ts)、[baseline](../../tests/baseline.test.ts)                                                                                                                                                                  |
| 派发与 Git      | 父代、独立 worktree、继承记录保护、候选代码与证据                                 | [service](../../tests/service.test.ts)、[git](../../tests/git.test.ts)                                                                                                                                                                                                                          |
| Reviewer        | commit 审核门槛、Reviewer 复用、反馈原文、代码变化检查                           | [review-contract](../../tests/review-contract.test.ts)、[reviewer-tool](../../tests/reviewer-tool.test.ts)                                                                                                                                                                                      |
| 正式实验与完成  | run 编号、预创建目录、日志、排队/超时、全部成功运行、原始指标和提交、工具错误修正 | [shell-lifecycle](../../tests/shell-lifecycle.test.ts)、[execution-logs](../../tests/execution-logs.test.ts)、[result](../../tests/result.test.ts)                                                                                                                                              |
| 上下文          | 派发批次完整性、角色继承来源、Researcher summary、compact/refresh                 | [pi-context](../../tests/pi-context.test.ts)、[protected-facts](../../tests/protected-facts.test.ts)、[audit-context](../../tests/audit-context.test.ts)                                                                                                                                        |
| Worker 通知     | 结束前合并、空闲唤醒、取消/错误不续跑、迟到结果下一批、持久确认和恢复去重                                    | [worker-inbox](../../tests/worker-inbox.test.ts)、[runner-lifecycle](../../tests/runner-lifecycle.test.ts)                                                                                                                                                                                      |
| 数据库与查询    | 当前完整行、递归增量、事务回滚、历史重建、result 筛选与游标、前沿                 | [store](../../tests/store.test.ts)、[changes](../../tests/changes.test.ts)、[queries-history](../../tests/queries-history.test.ts)、[frontier](../../tests/frontier.test.ts)                                                                                                                    |
| 配置与模型调度  | 冻结默认模型、显式覆盖、Research 独立并发、排队、超时与关闭                       | [config](../../tests/config.test.ts)、[pi-models](../../tests/pi-models.test.ts)、[llm](../../tests/llm.test.ts)、[llm-shutdown](../../tests/llm-shutdown.test.ts)                                                                                                                              |
| Subagent 与权限 | 真实 `subagent` 调用、辅助任务交付、角色隔离和资源继承                            | [pi-compatibility](../../tests/pi-compatibility.test.ts)、[delegation-activity](../../tests/delegation-activity.test.ts)、[pi-guards](../../tests/pi-guards.test.ts)                                                                                                                            |
| 恢复与进程      | owner 认领、请求去重、未闭合会话、取消、强杀后的处理                              | [audit-recovery](../../tests/audit-recovery.test.ts)、[process-guard](../../tests/process-guard.test.ts)、[audit-processes](../../tests/audit-processes.test.ts)                                                                                                                                |
| TUI 与网页      | 原生输入、按键优先级、历史与保留上下文、完整 Markdown、指标、认证及重连           | [native-pi-tui](../../tests/native-pi-tui.test.ts)、[panel-keybindings](../../tests/panel-keybindings.test.ts)、[MarkdownDocument](../../web/src/MarkdownDocument.test.tsx)、[browser-dashboard](../../tests/browser-dashboard.spec.ts)、[audit-dashboard](../../tests/audit-dashboard.spec.ts) |

更多测试位于 `tests/` 和 `web/src/`。浏览器配置为 [playwright.config.ts](../../web/playwright.config.ts)。依赖版本以 package.json 和 pnpm 锁文件为准，升级 Pi/pi-subagents 后需重新验证其原生接口集成。

`reviewer-background.test.ts` 检查固定派发边界、背景生成不复制 Researcher system、不修改源文件，以及来源损坏时拒绝生成，并验证长工具结果末尾完整保留、keepRecentTokens 只改变摘录范围、不改变覆盖完整快照的摘要输入。短对话即使全部作为近期摘录保留，也会生成整体摘要。`context-budget.test.ts` 检查超长历史分块摘要、取消、无法缩短时终止，以及 Reviewer 完整任务与近期背景超限时报错而不改写、没有额外固定余量。`reviewer-prompt.test.ts` 检查 Markdown、XML 闭合标签和 assignment 的引用边界；`pi-context.test.ts` 捕获首次、缓存命中和复用 Reviewer 的实际 provider 输入，确认只使用 Reviewer 自己的 system 与工具，历史派发只作为文字参考。`integration.test.ts` 的 `cache=true` 场景通过真实角色进程验证同一 Worker 两次新建 Reviewer 时只调用一次初始化摘要模型、首次输入正常持久化且不新增缓存元数据；`reuse=true` 继续覆盖复用同一 Reviewer 的完整会话。

`session-branches.test.ts` 检查缺失位置、断裂祖先、重复 ID 与循环引用，不允许原生投影误回退到其他对话。`server-http.test.ts` 覆盖压缩和多分支历史中 system prompt 的归属；`pi-context.test.ts` 覆盖连续压缩时不重复计算旧摘要；`research-usage.test.ts` 覆盖损坏或未写完的 JSONL 记录不被当成完整用量。

命令与解析边界回归包括：带引号、换行及末尾空格的仓库/worktree 路径，POSIX 文件名中的字面反斜杠，Git 非祖先与执行失败的区别，Bash stdin 传输中的多行文本和命令替换字符，异常 procfs 记录，非 ASCII 游标签名，以及 `/compact` 的空白分隔形式。

## 文档修改的检查

纯文档修改应核对工具参数、协议类型、状态顺序和可执行示例，检查相对链接、章节锚点及 Markdown 代码块。不要仅因文档曾描述某项功能，就把它当作代码已支持的证据。

任务/spec 的完整示例应能通过当前解析器；命令示例应与当前 Pi 注册接口一致。角色上下文以 prompts、session/context 和 runner 的实际构造为准，不能仅根据 system prompt 推测整个请求内容。

## 已知验证边界

- 进程测试主要运行于 Linux/WSL。macOS 有实现和平台分支测试，仍需真机验证；Windows 的 Job Object 注册、失败清理和 warning 有模拟测试。`windows-job-native.test.ts` 仅在 Windows 执行，检查原 shell 退出后的后代跟踪、单命令停止不影响其他命令、ProcessGuard 正常退出或强杀清理，以及后代自然结束；Linux 跳过这些测试，不能用模拟通过代替 Windows 内核验证。
- ProcessGuard 管理其启动且仍在管理范围内的程序；逃离进程组、第三方自行 spawn、看护自身被强杀不在完整保证内。
- 本地 provider/PTY 测试不代表付费模型长期运行，也不证明所有第三方 UI 插件兼容。
- 没有覆盖真实 GPU/checkpoint 续算、全部崩溃时刻、文件系统损坏、超大数据库/种群或所有外部 SDK 请求。
- baseline 的文件检查不能证明准备阶段历史命令的退出码；这些需要准备流程的实际验证和证据。

平台与退出边界见[存储与恢复](STORAGE.md)，插件边界见[Subagent 集成](SUBAGENTS.md)。

上下文拼接的 Markdown 原文保真见 [protected-facts.test.ts](../../tests/protected-facts.test.ts)；真实研究集成测试还检查 Worker 不获得种群查询工具，并在成功 complete 后不产生额外模型轮次。

[pi-resources](../../tests/pi-resources.test.ts) 验证已安装插件的发现、项目资源过滤、禁用状态和重复入口；[subagents-policy](../../tests/subagents-policy.test.ts) 验证原版外部 runner 不被额外拦截，包含 workflow 内实际启动外部 CLI。打包测试在独立目录安装不带 Pi peer dependency 的插件，再从发行包运行真实助手，避免开发目录依赖掩盖加载问题。

## Pi 核心依赖的测试边界

单元测试通过 [setup.ts](../../tests/setup.ts) 显式提供开发依赖中的宿主模块；这不等于验证发布安装。`check:pack` 另行确认发行包没有本地 Pi 核心依赖、包含后台 Supervisor/角色 bootstrap 入口，且直接创建的角色会话使用实际宿主的 `AgentSession`，防止本地 node_modules 掩盖加载错误。它还实际启动发行包的角色子进程，验证子进程能导入宿主 SDK 并报告预设的研究不存在错误；完整研究运行、IPC 断线和后台存活仍由进程集成测试验证。

[integration.test.ts](../../tests/integration.test.ts) 使用 [research-host.mjs](../../tests/fixtures/research-host.mjs) 建立真实 Pi 会话，经扩展命令系统执行 `/evoresearch start` 及其加载旧进度选择，覆盖模型默认值、Worker/Reviewer 流程、refresh 和中断恢复。这个无界面的宿主仅用于测试；真实 TUI 行为另由 PTY 测试覆盖，包括 start 后的界面操作与 stop 后继续使用 Pi。

近期回归还覆盖：check 补记与旧研究加载的并发、stop 超时继续保留项目占用、最终会话和日志收尾、Windows 命令路径、提交错误在面板刷新后仍可见、历史日志截短报错及有限极大指标值的图表渲染。它们各自覆盖构造出的失败场景，不构成任意崩溃或平台保证。

TUI 导航回归覆盖发送后恢复跟随且后续手动滚动不被异步投递覆盖、调整窗口与输入模式时保留原生滚动语义、短窗口长草稿光标可见、左右方向键与数字页签、输入时保留原生编辑行为、草稿保存、换行页签的鼠标命中、regular/fullscreen 下滚轮只滚动 Agent 会话，以及其他弹窗获得焦点和退出面板时鼠标捕获的恢复。PTY 测试分别在 regular/fullscreen 模式验证启动失败可见、鼠标切页、进入/退出输入、返回主 Pi 和停止研究。`session-status.test.ts` 检查状态栏使用选中角色的数据、未知值显示及 ANSI 字符宽度；`server-http.test.ts` 检查保存的模型不随分页或 history/context 切换改变，也不读取历史水位之后的模型变更。当前原生集成环境为 Pi 0.99.1 与 pi-subagents 0.73.1。

## 后台 Shell 回归

`background-jobs.test.ts` 覆盖短等待、同一进程继续运行、真实执行超时、查询取消与显式停止、完整日志落盘且状态查询不读取正文、会话隔离和历史读取。`background-render.test.ts` 覆盖带标签的文字输出、历史省略提示和详情范围。`background-notifications.test.ts` 使用原生 Pi 会话和模拟模型，覆盖完成消息、结束边界、工具结果去重、中止后不唤醒，以及日志不自动进入模型上下文、通过原生 `read` 分段读取及 `grep` 筛选内容。`shell-lifecycle.test.ts` 同时检查正式后台实验的排队取消、已有日志复用、退出码 0 后验证失败和数据库收尾。`pi-guards.test.ts` 检查排队实验的代码冻结与 Reviewer 权限。`integration.test.ts` 的 background 场景实际运行两个 Worker 的后台正式实验和 Reviewer 后台检查，验证自然空闲、通知唤醒和最终提交。

后台清理回归还覆盖 Supervisor 先传递停止原因再关闭共享进程管理器、失败任务查询仍为正常工具结果，以及 Windows taskkill 的失败和超时反馈。Windows 每命令 Job Object 的内核行为仍需原生测试环境验证。

独立 Supervisor 的真实进程回归覆盖运行原生 Researcher 和托管 Bash 命令时执行 stop 或强杀 Supervisor：随后调用 attach 使用的恢复流程，确认角色、ProcessGuard、命令均退出，补记退出原因、取消遗留请求，重复核对不重复写入。另有角色已退出但守护进程仍存活时阻止重新认领项目的测试，以及 macOS 僵尸进程和身份探测失败的模拟测试；这些不替代 macOS、Windows 真机验证。

Worker 实验证据的回归覆盖：同一获批 commit 多轮运行且中途不提交；checkpoint/LFS 与任意测量附件；审核 run_boundary 对旧 run 的保护；拒绝未分配的 run 目录；统一提交结果后直接完成；仅保存产物的新 commit 也必须重新审核才能运行；Git 原生属性宏和覆盖规则下的 LFS 指针验证。见 `service.test.ts`、`baseline.test.ts` 和 `result.test.ts`。插件加载测试保留 Pi 当前提供的 `@sinclair/typebox`、`@mariozechner/*` 导入别名检查；角色间状态隔离现在由独立进程提供，不能仅用同一测试进程中的 Jiti 模块加载结果代替真实角色进程验证。角色内部 pi-subagents 的助手策略保持上游语义。

Git 完整性检查显式关闭 rename detection，确保源码或旧证据移动到本轮 run 目录时仍检查原路径。提交历史检查批量读取逐提交路径，覆盖修改后回滚、空提交、合并拒绝及包含换行的文件名。Worker 证据符号链接在提交前后均拒绝，防止只保存链接而遗漏 checkpoint 内容。

结果校验覆盖成功运行的 execution.log 已提交、空日志合法，以及旧版本日志仍须保存。Reviewer 复用的原生集成场景提交超过 32 MiB 的运行日志后再次审核，验证启动不再读取或注入完整产物 diff。

attach 命令回归检查未连接时 view/dashboard 报错、单项研究仍显示选择器、显式 ID 非交互连接、取消或错误保留旧连接，以及退出前台 Pi 不调用研究停止。`integration.test.ts` 使用真实进程验证 Researcher/Worker/Supervisor PID 分开、实验期间退出前台后 Supervisor 继续运行、另一 Pi attach 到同一实例，以及预算暂停后人工输入仍能进入原会话；崩溃场景杀掉实际 Supervisor，检查角色/实验停止与显式加载。HTTP 回归检查第一客户端 stop 已接受、角色尚未收尾时，第二客户端不能再提交输入或 pause。

[role-process.test.ts](../../tests/role-process.test.ts) 检查真实角色子进程及启动错误、原生人工输入与命令派发、新研究等待旧会话写入进程退出，以及服务端事件缓冲上限和快照请求收尾。[remote-conversation.test.ts](../../tests/remote-conversation.test.ts) 检查事件序号、快照衔接、断线重连和取消订阅；只 mock API 的界面测试不能证明后端进程存活。历史与进行中回复的渲染衔接另见 [native-conversation.test.ts](../../tests/native-conversation.test.ts)。运行中已 attach 的 Pi 可以发送 Researcher 输入，Worker/Reviewer 和已停止研究仍只读。

[pi-compatibility.test.ts](../../tests/pi-compatibility.test.ts) 还分别验证三个角色的原生无 UI 会话：在启动 hook 和工具执行中直接调用对话接口，确认 `hasUI=false`、模式为 print、确认返回 false、其余输入返回 undefined，且 custom/widget 工厂不执行。这验证 SDK 的默认行为，不代表任意插件自行创建的等待逻辑都不会卡住。

Pi 0.99.1 升级回归还覆盖 `ctx.executeTool()` 的嵌套写入仍经过 Worker／Reviewer 权限检查、Reviewer 可调用 `subagents_enable`，以及 prompt 准备和自动压缩期间收到人工输入时不会同时启动两个模型请求。分别见 `pi-guards.test.ts` 和 `audit-context.test.ts`。

`role-scope.test.ts` 检查自有会话封装保留 Pi 原始方法与全局 console 方法，同时正确传递角色运行范围。`role-process.test.ts` 通过真实后台角色验证插件启动、异步回调、对话和退出日志进入角色日志文件，不进入会话 JSONL；输出重定向不依赖全局 console 拦截。

输入准备阶段的回归使用真实 Pi SDK 和本地确定性模型，验证异步 `before_agent_start` 尚未返回时，手动 compact 不会提前开始；abort／dispose 会取消排队输入与压缩，迟到钩子不会重新启动请求。`delegation-activity.test.ts` 验证历史中 aborted/error/deferred 回复里未执行的助手调用不造成永久等待，同时真实助手和错误 `bg_wait` 结果仍正确跟踪。

`worker-inbox.test.ts` 还覆盖输入准备中重复唤醒不会重复写入同一报告、异步接受失败后仍可重试，以及上一批唤醒尚未结束时新一批报告仍能在正常结束边界交付。后台 Shell 通知复用同一投递器，其取消和去重检查也一并运行。

Windows 模拟回归还检查后台进程的 `windowsHide`、冻结系统时间时 Job 清理仍按期限结束，以及已退出 PID 不启动 PowerShell、PID 复用和权限未知的处理。这些断言验证框架调用方式，不替代 Windows 真机上的控制台和内核 Job 行为验证。

本轮进程清理回归包括：Supervisor 存活时单独强杀 Researcher，确认失败状态、Guard 清理结果和命令退出；Worker 异常退出取消关联 Reviewer，保留 Researcher 并通过 queue 发送一次失败通知；终态 Worker 等待自己及 Reviewer 的清理后释放容量；恢复拒绝缺失或错误启动标识的清理结果并接受晚到的有效结果。Windows 模拟测试覆盖 Job 由外层持有、命令发出前完成加入、取消等待 Job 清空、查询失败及启动助手崩溃后的清理。原生 Windows 后代测试使用 detached 子进程，避免 Node 自身的父进程退出清理掩盖 Job 问题；这些原生测试仍需在 Windows 执行。

[pi-tool-orchestration.test.ts](../../tests/pi-tool-orchestration.test.ts) 通过原生 SDK 验证结束类工具只允许模型直接调用，以及多层嵌套工具用量与助手会话去重；TUI／网页会话测试覆盖嵌套记录归属、截断提示和实时完成与历史重放的一致性。
