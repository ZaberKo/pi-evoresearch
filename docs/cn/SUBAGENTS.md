# Pi 与 pi-subagents 集成

[文档入口](README.md) · [三个角色的调用关系](ARCHITECTURE.md) · [上下文](CONTEXT.md)

本框架复用 Pi 中已安装并启用的 **nicobailon/pi-subagents**，npm 包名为 `pi-subagents`；当前集成测试使用原版 **0.70.1**。Researcher、Worker、Reviewer 由框架直接创建；它们内部的局部调查和实施助手使用上游 `subagent` 工具。两者各自管理生命周期，普通助手不占 proposal 或正式 Worker 名额。

同一个已安装包会为各角色建立独立的内存模块实例，避免某个角色关闭时，上游清理逻辑误停其他角色的助手。加载器使用 Node 的模块解析接口，为该包内部的 ESM 导入加上角色标识；Pi SDK 仍解析到宿主安装。角色退出后注销解析钩子。不会复制或改写上游包文件，也不改变上游工具和通知行为。

## 正式角色与普通助手

| 对象          | 由谁创建         | 用途                                                        |
| ------------- | ---------------- | ----------------------------------------------------------- |
| Researcher    | 研究运行时       | 决定研究方向、选择父代、派发正式 Worker、比较实验           |
| Worker        | `launch_worker`  | 一项 proposal、独立 Git 分支与 worktree、正式实验、结果归档 |
| Reviewer      | `request_review` | 按派发时的研究背景审查指定候选实现，反馈回原 Worker         |
| 普通 Subagent | `subagent`       | 调用角色交给它的局部任务，不建立种群节点                    |

上游也有名为 `researcher`、`worker` 和 `reviewer` 的内置助手。这些只是上游角色名称，不会启动本框架的 Researcher、接受 proposal、请求正式审查或运行正式实验。正式角色需要框架持久身份、固定历史位置和证据校验，不能由普通助手替代。

三个正式角色均可在职责内委派助手；角色提示词明确这一授权。Researcher 委派调查，Worker 委派本 worktree 内的实施与调试，Reviewer 委派只读检查。上游工具和 skill 要求的“先获得委派授权”不会要求每项研究辅助任务再向用户确认。

## 定义如何加载，模型看到什么

Pi 加载已安装插件的公开扩展入口后，上游注册 `subagent` 工具及其参数 Schema。Agent 定义采用 Markdown：YAML frontmatter 是名称、工具和上下文配置，正文是子 Agent 的提示词。

上游文件发现依次合并内置、安装包、用户和项目定义；同名时高优先级覆盖低优先级。调用 `subagent({action: "list", capabilities: true})` 可查看当前可执行助手与工具能力。定义不会全部变成父 Agent 的 system prompt。

文件定义可用 `advertise: true` 把名称和 description 加入父 Agent 的目录；正文仍只用于子 Agent。运行时注册没有这个 advertisement 开关。本框架在 Researcher 提示词中直接说明 `research-explorer` 的用途，同时使用上游运行时注册接口把定义加入 Researcher 的插件实例。Worker、Reviewer 和其他普通 Pi 会话不执行这次注册，也不安装一份全局 Agent 文件。

框架不为所有助手追加通用 `subagent.md`。助手执行职责来自自己的定义，本次目标、范围、任务约束和证据路径由调用者通过 `task` 提供。

## 为什么保留 research-explorer

| 助手                | 上游或框架定位               | 与实验证据调查的区别                                                                               |
| ------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------- |
| `scout`             | 快速定位代码和压缩交接背景   | 优先检索与选择性阅读，不负责完整实验报告与跨 Worker 证据核对；定义还带 `write`、输出文件和进度记录 |
| `oracle`            | 复核决策与继承上下文的一致性 | 默认 fork，重点是决策和约束漂移，不是收集与比较实验材料                                            |
| `delegate`          | 通用局部委派                 | 带写工具，没有研究查询，也没有区分代码版本、run 和实测结果的专门职责                               |
| `research-explorer` | 只读调查研究实现和实验记录   | 完整阅读相关材料、跨 Worker 比较、引用 commit/run/路径、区分实测与假设                             |

因此保留 [research-explorer.md](../../src/roles/agents/research-explorer.md)，仅 Researcher 注册并使用，不覆盖任何内置定义。

该定义启用 `read`、`grep`、`find`、`ls`、`bash` 和三个研究查询。采用 `systemPromptMode: replace`、`defaultContext: fresh`，继承项目指令、不自动继承 skill 目录；不固定模型。`acceptanceRole: read-only` 说明验收用途，它不是操作系统权限边界；角色工具限制仍生效。上游 0.70.1 已删除 `completionGuard`，定义中不再传入该字段。

调用示例：

```json
{
  "agent": "research-explorer",
  "task": "比较 Worker a 与 b 的实现和正式测量。通过 get_worker 获取证据位置，核对报告与对应提交、run；给出差异与缺失证据，保持文件不变。",
  "async": true
}
```

具体问题与 task 文件的约束仍需由 Researcher 补充。助手返回证据与分析，Researcher 负责决策和 proposal。

## 上下文、工具与扩展

上游将几个独立问题分开配置：

- `systemPromptMode` 控制自己的 Markdown 正文替换还是追加 **Pi 基础提示词**，不是自动继承父角色整篇提示词。
- `context: "fresh" | "fork"` 控制对话历史；省略时可采用定义中的 `defaultContext`。`research-explorer` 默认 fresh。
- `inheritProjectContext`、`inheritGlobalContext`、`inheritSkills` 分别控制项目指令、全局指令和 skill 目录。
- `tools` 是严格的工具列表。扩展注册某工具，不代表该工具自动进入每个助手的可用工具集。

Researcher、Reviewer 的助手桥接可注册 `list_completed_workers`、`get_worker`、`get_result_frontier`；助手定义还需要允许相应工具才能调用。`research-explorer` 显式列出三者。Worker 及其助手没有这三个查询，只处理自身任务和允许的本地材料。查询工具已有说明与 Schema，不再额外把它们的说明注入通用助手提示词。

前台助手是同一进程内的新 Pi 会话；后台助手由上游独立 runner 进程运行。前台不会自动加载父会话的全部扩展，后台默认按上游发现规则加载，Agent 也可以明确指定扩展列表。本框架通过公开 `required-child-extensions` 接口传递必需的研究桥接，所以 `extensions: []` 不能跳过所属角色的权限和请求调度。无需通过修改全局 cwd 或进程环境变量来临时选择角色。

每个所属角色提供自己的经认证本机回环桥接；子会话的研究查询、权限检查和模型请求回到该角色处理，不另开一套可写研究数据库，也不把凭据或 provider 闭包复制进后台进程。各角色还独立加载上游模块实例，避免一个角色关闭时清理其他角色仍在运行的助手。

持久会话旁保留固定的 `.evoresearch-bridge.mjs` 入口，使同一会话恢复后，上游保存的助手 resume 仍能找到原来的扩展路径。入口本身不含令牌；实际连接地址和令牌在旁边以 `0600` 权限保存为 `.connection.json`，角色结束时删除连接文件、关闭服务。重新打开同一会话会原子更新连接文件，旧入口无需改变。仅用于临时非持久运行的桥接目录则整体删除。这些文件不是安装到用户 Agent 目录的永久助手定义。

## 调用与结果交付

单个任务使用 `subagent({agent, task, async})`；`async: true` 启动后台任务并返回运行 ID，`async: false` 等到结果返回。并行或多步任务使用上游 `workflowScript`、`runs.run` 和 `runs.all`，不再有 `Agent`、`get_subagent_result` 或 `SubagentWorkflow` 工具。

管理调用仍通过同一个工具，例如：

```js
subagent({ action: "status", id: "<run-id>" });
subagent({ action: "steer", id: "<run-id>", message: "补充范围" });
subagent({ action: "interrupt", id: "<run-id>" });
subagent({ action: "stop", id: "<run-id>" });
```

运行 ID 原样来自工具结果；不要把 Agent 名称、display label 或种群 Worker ID 当成运行 ID。

后台结束后，上游投递 `subagent-notify` custom message。0.70.1 默认短暂合并相邻成功结果，失败或需要处理的结果及时投递。通知没有设置 `deliverAs`，在 Pi 0.87.0 中，调用角色正忙时按默认 steer 排入，空闲时触发新一轮。这里保留上游语义，不修改整个角色的 `followUpMode`。

**这与正式 Worker 通知不同。** 正式 Worker 先写 SQLite inbox，Researcher 在原生 `agent_before_settle` 阶段合并全部待交付报告；已空闲时则由 runner 唤醒。助手通知不写入这个 inbox，不重复投递一份正式报告，也不能据其完成就把种群 Worker 标成完成。正式流程见[上下文设计](CONTEXT.md#通知如何进入上下文)。

审查、正式实验、Worker 完成和 Researcher refresh 前，相关助手必须结束或停止，结果必须交回调用角色。只有后台进程结束、但结果尚未进入父会话时，不能越过这个边界。框架保留通知原文和投递方式，只在消息 details 中加入不透明交付标识，并保存内部 receipt；这些标识不进入模型正文。带 `notificationDeliveredAt` 的上游完成观察与消息已录入会话共同构成交付条件，不从自然语言报告猜测身份或成功状态。

workflow 的结构化 `workflowChildren` 终态清单用于确认由父 workflow 汇总交付、没有单独完成通知的子任务；仍需等父通知进入会话。已接受但尚未录入会话的通知，在同一会话恢复时按原文补交；已录入同一标识的消息不重复追加。角色关闭通过公开 RPC 停止后台任务或中断分离的前台任务，并等待退出证明；停止助手与中断父会话同时开始，避免 Pi 的非交互等待流程相互阻塞。

关闭时，即使助手停止流程报错，角色也会等待自己的模型请求和压缩取消结束后再释放会话资源。重复关闭同一会话共享同一次收尾，不会重复触发插件退出事件。

## 权限与运行边界

普通助手没有 `launch_worker`、`refresh_researcher`、`request_review` 或 `complete_worker` 等研究控制工具；`background_bash({evaluation: true})` 只属于正式 Worker。原生 Pi 助手的嵌套委派继续传递所属角色桥接。

Researcher 不修改候选代码；Worker 与助手在自己的 worktree 和任务明确许可范围工作；Reviewer 及其助手只读，可以作不改变 worktree 的低成本检查。Reviewer 完成时还会验证候选工作区没有变化，变化会导致此次反馈被拒绝，由 Worker 修复后重新请求审查。

框架不额外拦截上游的外部 CLI/job runner，也不扫描 workflow 脚本或按助手名称推断运行方式。`subagent` 的 workflow、远程和管理参数遵循上游支持范围；本地 required child extensions 与远程执行是否兼容，也由上游判断。Reviewer 的工具集合通过上游 capability ceiling 传给原生子任务。Worker 助手的工具调用仍检查执行目录位于所属 worktree。

外部 CLI/job runner 不运行 Pi 子会话，上游明确不向它们注入 required child extensions；因此研究查询、Pi provider 调度和角色工具检查不自动适用于这些外部程序。正式 Worker worktree 仍由 `launch_worker` 创建，外部程序或普通助手不会成为种群 Worker。提示词要求助手遵循分配的任务范围。

角色和助手经受管理 Pi provider 发出的模型请求，共享所属 Research 的 LLM 限额，不额外占正式 Worker 名额。插件直接使用其他 SDK/HTTP 调模型，以及自行启动的外部程序，不会自动进入这一管理范围。

这些是工具和运行时边界，不是操作系统沙箱。Bash、第三方扩展或项目脚本是否遵循任务约束仍需要 Agent 和审查承担；不能据此承诺任意代码的文件或进程隔离。Windows 保持 best-effort 运行，进程强制清理边界见[存储与恢复](STORAGE.md)。

## 安装、用户资源与 UI

先通过 `pi install npm:pi-subagents` 安装插件；已有安装无需再装。研究角色通过 Pi 的 `DefaultPackageManager` 读取目标项目和用户配置，找到已启用安装的公开扩展入口。项目覆盖、资源过滤和禁用状态遵循 Pi；未安装或扩展被禁用时明确报错，不退回本包的开发依赖，也不自动修改用户配置。若显式启用了两个不同副本，启动会列出冲突入口，要求配置只保留一个。

发行包不携带 pi-subagents，不修改上游源码；package.json 的开发依赖仅用于测试。各正式角色从同一磁盘安装加载自己的插件实例，隔离角色关闭和助手生命周期。加载时如 Pi 自身一样提供宿主 SDK 模块，独立插件无需在自己的目录安装这些可选 peer dependency。required-child-extensions、capability-ceiling 通过该安装的公开导出调用；`research-explorer` 通过官方 `pi.events` 注册协议加入 Researcher 会话。

正式角色通过 Pi ResourceLoader 加载用户实际启用的 extensions、skills、prompt 模板、themes 和 provider，不强制恢复被禁用的 pi-subagents skill 或模板。上游 skill 可按需读取，不把其全文额外注入 system prompt。资源发现根是任务 repo；执行 cwd 则是 Research 目录或对应 worktree。宿主临时 `-e`、`--skill` 参数不自动变成这些角色的资源配置。

用户插件能加载，不代表 Reviewer 或助手可以调用其所有工具。上游 Agent 定义和框架权限共同决定可用工具；第三方直接文件写入不受操作系统沙箱保护。

本机 TUI 复用 Pi 消息、工具输出和输入组件，可显示选中角色的 select/confirm/input/custom 叠层、widget 和状态；未选中角色没有交互 UI。Researcher 输入支持插件命令、skill、模板、input hook 和 queue/steer。Pi 内置 `/model`、`/reload`、`/quit` 等回普通输入框执行。完整 FleetView、启动 widget 重放和全局 header/footer/editor 替换不作全面兼容承诺。

## 上游依据

- [Agent 定义与 frontmatter](https://github.com/nicobailon/pi-subagents/blob/main/docs/agents.md)
- [运行时注册、required child extensions、capability ceiling 与 RPC](https://github.com/nicobailon/pi-subagents/blob/main/docs/extension-api.md)
- [subagent 工具](https://github.com/nicobailon/pi-subagents/blob/main/docs/tool-reference.md)
- [后台通知与配置](https://github.com/nicobailon/pi-subagents/blob/main/docs/configuration.md)

这些链接指向上游当前文档；当前已验证的是 npm 发布包 0.70.1，验证范围见[集成测试](TESTING.md)。运行时使用用户实际启用的版本，因此需保有本文所用的公开接口。升级时需要重新核对协议、权限、通知、调度和终止语义，不能只更新版本号。
