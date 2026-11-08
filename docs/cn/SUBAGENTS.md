# Pi 与 pi-subagents 集成

[文档入口](README.md) · [三个角色的调用关系](ARCHITECTURE.md) · [上下文](CONTEXT.md)

本框架复用 Pi 中已安装并启用的 **nicobailon/pi-subagents**，npm 包名为 `pi-subagents`。Researcher、Worker、Reviewer 由框架直接创建；它们内部的局部调查和实施助手使用上游 `subagent` 工具。两者各自管理生命周期，普通助手不占 proposal 或正式 Worker 名额。

同一个已安装包在各角色独立进程中加载，插件模块变量、缓存和关闭清理互不影响。Pi SDK 解析到启动方已安装的同一套模块文件，但内存分别属于各进程。框架不复制或改写上游包文件，也不改变上游工具、通知和前后台助手的运行策略。

## 依赖边界

正式角色的创建、Supervisor、Worker 调度、审查和实验证据校验均由 EvoResearch 自己实现，使用 Pi SDK，不借用 pi-subagents 的 runner。当前启动检查仍要求启用 pi-subagents，因此辅助插件的加载或必需接口不满足时，研究会明确报错；独立进程不等于消除了接口依赖。

| 集成点 | 使用的上游接口 | 用途 |
| --- | --- | --- |
| 插件入口与发现 | Pi 包资源发现、pi-subagents 公开扩展入口 | 加载用户实际启用的安装，提供 `subagent` 等工具 |
| `research-explorer` | `pi-subagents/agents` 的 `registerAgentViaEvents` | 仅向 Researcher 的插件实例注册调查助手；注册协议由上游公开 helper 处理 |
| 子会话约束 | `required-child-extensions`、`capability-ceiling` | 传递请求调度、查询工具和角色权限；Reviewer 助手不能扩权 |
| 活动与关闭 | 生命周期事件、版本化 RPC、`subagent` 和等待工具的结构化结果 | 等待助手结果进入上下文，关闭时请求停止并等待退出证明 |
| 用量 | 原生会话引用、Pi 工具执行事件中的 usage | 汇总助手实际用量，扣除父工具结果中的重复统计 |

加载与注册集中在 [subagents.ts](../../src/delegation/subagents.ts)，生命周期协议集中在 [activity.ts](../../src/delegation/activity.ts)。公开接口类型来自上游导出；框架自身的 Reviewer 工具权限放在 [roles/tools.ts](../../src/roles/tools.ts)，不依赖插件加载器。会话桥接、数据库和正式角色进程均不导入上游私有实现。

仍需关注上游生命周期事件和工具结果中的 `notificationDeliveredAt`、`workflowChildren`、`processTerminal` 等结构。这些结构变化会影响等待与关闭；不能通过忽略解析失败、只看工具返回或放宽审查门槛来解耦。也不从通知正文猜测运行身份。升级后需执行真实前台／后台助手、通知、权限和退出测试。

现阶段 pi-subagents 是必装且必须启用的插件，不提供无助手运行模式，以保持角色能力和测试路径一致。解耦集中在公开接口和集成模块的边界，不通过增加另一套运行模式实现。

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

上游文件发现依次合并内置、安装包、用户和项目定义；同名时高优先级覆盖低优先级。调用 `subagent({action: "list", options: {capabilities: true}})` 可查看当前可执行助手与工具能力。定义不会全部变成父 Agent 的 system prompt。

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

该定义启用 `read`、`grep`、`find`、`ls`、`bash` 和三个研究查询。采用 `systemPromptMode: replace`、`defaultContext: fresh`，继承项目指令、不自动继承 skill 目录；不固定模型。`acceptanceRole: read-only` 说明验收用途，它不是操作系统权限边界；角色工具限制仍生效。定义不使用上游已移除的 `completionGuard` 字段。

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
- 调用中的 `options.context: "fresh" | "fork"` 控制对话历史；省略时可采用定义中的 `defaultContext`。`research-explorer` 默认 fresh。
- `inheritProjectContext`、`inheritGlobalContext`、`inheritSkills` 分别控制项目指令、全局指令和 skill 目录。
- `tools` 是严格的工具列表。扩展注册某工具，不代表该工具自动进入每个助手的可用工具集。

Researcher、Reviewer 的助手桥接可注册 `list_workers`、`get_worker`、`get_result_frontier`；助手定义还需要允许相应工具才能调用。`research-explorer` 显式列出三者。Worker 及其助手没有这三个查询，只处理自身任务和允许的本地材料。查询工具已有说明与 Schema，不再额外把它们的说明注入通用助手提示词。

前台助手是所属角色进程内的新 Pi 会话；后台助手由上游独立 runner 进程运行。这是 pi-subagents 自己的设计，本框架只把 Researcher、Worker、Reviewer 三类正式角色分到不同进程，不强制把角色内部每个助手再拆进程。前台不会自动加载父会话的全部扩展，后台默认按上游发现规则加载，Agent 也可以明确指定扩展列表。本框架通过公开 `required-child-extensions` 接口传递必需的研究桥接，所以 `extensions: []` 不能跳过所属角色的权限和请求调度。无需通过修改全局 cwd 或进程环境变量来临时选择角色。必需扩展的 `session_start` 初始化失败会阻止助手启动，避免模型在研究桥接未就绪时继续执行。

每个所属角色提供自己的经认证本机回环桥接；子会话的研究查询、权限检查和模型请求回到该角色处理，不另开一套可写研究数据库，也不把凭据或 provider 闭包复制进后台进程。虚拟模型通过公开 `registerVirtualModel` 注册子侧代理，每次路由回到所属角色解析，子会话由 Pi 保存自己的路由状态；实际请求继续经过所属角色的凭据与并发调度。一个角色关闭时，只清理自己进程内注册的助手。

持久会话旁保留固定的 `.evoresearch-bridge.mjs` 入口，使同一会话恢复后，上游保存的助手 resume 仍能找到原来的扩展路径。入口本身不含令牌；实际连接地址和令牌在旁边以 `0600` 权限保存为 `.connection.json`，角色结束时删除连接文件、关闭服务。重新打开同一会话会原子更新连接文件，旧入口无需改变。仅用于临时非持久运行的桥接目录则整体删除。这些文件不是安装到用户 Agent 目录的永久助手定义。

上游 workflow 自动恢复只对交互会话启用；框架创建的三个正式角色使用非交互会话，不会在启动时自动重跑旧 workflow。正式角色的恢复仍由 Supervisor 的暂停、恢复和加载流程决定。

## 助手会话存储

正式角色的 JSONL 默认位于 `~/.pi/agent/sessions/--<工作目录编码>--/`，不按 Researcher、Worker、Reviewer 名称分类。pi-subagents 默认在父会话旁创建去掉 `.jsonl` 后缀的同名目录，存放该会话派生的助手记录：

```text
--<工作目录编码>--/
  <父会话>.jsonl
  <父会话>/
    …运行 ID、run-*、async-* 或 forks 等子目录…/
      <助手会话>.jsonl
```

实际子目录由上游按执行方式组织，不保证每种调用具有相同层级。调用参数 `sessionDir` 或 pi-subagents 配置 `defaultSessionDir` 可以覆盖默认位置；没有父会话路径时才退回临时目录。框架使用上游记录的 `sessionFile` 追踪助手，不通过目录结构猜身份，也不把助手对话复制到 SQLite。用户级 Pi 目录可由 `PI_CODING_AGENT_DIR` 改变，正式角色的路径及备份边界见[文件与会话](STORAGE.md#原生会话引用)。

## 调用与结果交付

单个任务使用 `subagent({agent, task, async})`；`async: true` 启动后台任务并返回运行 ID，`async: false` 等到结果返回。并行或多步任务使用上游 `workflow`、`runs.run` 和 `runs.all`；`workflow: true` 执行同一回复中的唯一 `js workflow` 代码块，`workflow: "./path/to/script.js"` 执行文件，不再有 `Agent`、`get_subagent_result` 或 `SubagentWorkflow` 工具。

管理调用仍通过同一个工具，例如：

```js
subagent({ action: "status", id: "<run-id>" });
subagent({ action: "steer", id: "<run-id>", message: "补充范围" });
subagent({ action: "interrupt", id: "<run-id>" });
subagent({ action: "stop", id: "<run-id>" });
```

运行 ID 原样来自工具结果；不要把 Agent 名称、display label 或种群 Worker ID 当成运行 ID。

后台结束后，上游投递 `subagent-notify` custom message，相邻成功结果可短暂合并，失败或需要处理的结果及时投递。调用角色正忙时，通知按 Pi 默认 steer 排入；空闲时由通知本身通过 `triggerTurn` 启动新一轮，正常构建完整 system prompt，不额外追加一条用户唤醒消息。用户取消父会话后，后台助手继续运行，但其通知只保存到会话，等待下一次人工输入，不自动唤醒。框架保留上游投递语义，不修改整个角色的 `followUpMode`。模型输入中的自动通知由上游标注 `<pi_subagents_notice>` 来源，原生历史和界面保留原始内容。

**这与正式 Worker 通知不同。** 正式 Worker 先写 SQLite inbox，Researcher 在原生 `agent_before_settle` 阶段合并全部待交付报告；已空闲时则由 runner 唤醒。助手通知不写入这个 inbox，不重复投递一份正式报告，也不能据其完成就把种群 Worker 标成完成。正式流程见[上下文设计](CONTEXT.md#通知如何进入上下文)。

审查、正式实验、Worker 完成和 Researcher refresh 前，相关助手必须结束或停止，结果必须交回调用角色。只有后台进程结束、但结果尚未进入父会话时，不能越过这个边界。框架保留通知原文和投递方式，只在消息 details 中加入不透明交付标识，并保存内部 receipt；这些标识不进入模型正文。带 `notificationDeliveredAt` 的上游完成观察与消息已录入会话共同构成交付条件，不从自然语言报告猜测身份或成功状态。

workflow 的结构化 `workflowChildren` 终态清单用于确认由父 workflow 汇总交付、没有单独完成通知的子任务；仍需等父通知进入会话。已接受但尚未录入会话的通知，在同一会话恢复时按原文补交。框架在上游的会话启动处理之前补入原通知，沿用原交付标识，不另外启动模型轮次；上游随后扫描历史时能识别通知已交付，不再重发。角色关闭通过公开 RPC 停止后台任务或中断分离的前台任务，并等待退出证明；停止助手与中断父会话同时开始，避免 Pi 的非交互等待流程相互阻塞。

历史中因 `aborted`、`error` 或 `deferred` 而未执行的 assistant 工具调用，不计为正在运行的助手。已经实际启动的任务仍依据生命周期记录等待收尾。等待工具即使返回错误，只要其中包含已交付的终态结果，框架就会解除对应等待。

pi-subagents 的等待工具默认叫 `bg_wait`。如果用户在 Pi Agent 目录的 `extensions/subagent/config.json` 中通过 `waitTool.name` 改名，研究角色启动时会使用该插件实际注册的名称进行权限检查、结果跟踪和用量统计。等待 `background_bash` 任务请用 `bash_job`。

关闭时，即使助手停止流程报错，角色也会等待自己的模型请求和压缩取消结束后再释放会话资源。重复关闭同一会话共享同一次收尾，不会重复触发插件退出事件。

## 权限与运行边界

普通助手没有 `launch_worker`、`stop_worker`、`refresh_researcher`、`request_review` 或 `complete_worker` 等研究控制工具；`background_bash({evaluation: true})` 只属于正式 Worker。原生 Pi 助手的嵌套委派继续传递所属角色桥接。

Researcher 不修改候选代码；Worker 与助手在自己的 worktree 和任务明确许可范围工作；Reviewer 及其助手只读，可以作不改变 worktree 的低成本检查。Reviewer 完成时还会验证候选工作区没有变化，变化会导致此次反馈被拒绝，由 Worker 修复后重新请求审查。

框架不额外拦截上游的外部 CLI/job runner，也不扫描 workflow 脚本或按助手名称推断运行方式。`subagent` 的 workflow、远程和管理参数遵循上游支持范围；本地 required child extensions 与远程执行是否兼容，也由上游判断。Reviewer 的工具集合通过上游 capability ceiling 传给原生子任务。Worker 助手的工具调用仍检查执行目录位于所属 worktree。

Reviewer 可以通过 workflow 派发只读助手。pi-subagents 在启动子任务前用内部工具 `subagent_launch` 检查派发参数。Reviewer 的 workflow 只允许派发不带验证命令和输出文件的子任务，子任务的工具权限由同一套只读规则约束。

外部 CLI/job runner 不运行 Pi 子会话，上游明确不向它们注入 required child extensions；因此研究查询、Pi provider 调度和角色工具检查不自动适用于这些外部程序。正式 Worker worktree 仍由 `launch_worker` 创建，外部程序或普通助手不会成为种群 Worker。提示词要求助手遵循分配的任务范围。

角色和助手经受管理 Pi provider 发出的模型请求，共享所属 Research 的 LLM 限额，不额外占正式 Worker 名额。插件直接使用其他 SDK/HTTP 调模型，以及自行启动的外部程序，不会自动进入这一管理范围。

这些是工具和运行时边界，不是操作系统沙箱。Bash、第三方扩展或项目脚本是否遵循任务约束仍需要 Agent 和审查承担；不能据此承诺任意代码的文件或进程隔离。Windows 保持 best-effort 运行，进程强制清理边界见[存储与恢复](STORAGE.md)。

## 安装、用户资源与 UI

大多数提供工具、skill、prompt 模板、hook 或 provider 的 Pi 插件可以直接复用，前提是支持 Pi 无界面模式，并遵守所属角色的工具权限。后台角色各自加载插件实例；独立进程提供内存隔离，不代表所有交互功能都会转接到前台。

先通过 `pi install npm:pi-subagents` 安装插件；已有安装无需再装。研究角色通过 Pi 的 `DefaultPackageManager` 读取目标项目和用户配置，找到已启用安装的公开扩展入口。项目覆盖、资源过滤和禁用状态遵循 Pi；未安装或扩展被禁用时明确报错，不退回本包的开发依赖，也不自动修改用户配置。若显式启用了两个不同副本，启动会列出冲突入口，要求配置只保留一个。

`/evoresearch check` 与 `start` 复用上述发现逻辑，提前检查已安装、已启用且只有一个扩展入口。检查阶段不执行插件代码、不启动 Agent；这项检查不代替角色启动时的插件加载和公开接口校验。

以 `--no-approve` 启动 Pi 时，检查和后台角色都跳过 Pi 项目级扩展和设置。从 Git 根目录发出命令时，框架沿用该 Pi 会话的信任决定。从子目录发出命令时，Git 根目录的 Pi 资源按该目录的已保存决定和全局信任策略处理。Supervisor 会把启动时的决定用于本次运行中启动的角色。

发行包不携带 pi-subagents，不修改上游源码；package.json 的开发依赖用于编译检查公开接口类型和运行测试。各正式角色从同一磁盘安装加载自己的插件实例，隔离角色关闭和助手生命周期。加载时如 Pi 自身一样提供宿主 SDK 模块，独立插件无需在自己的目录安装这些可选 peer dependency。required-child-extensions、capability-ceiling 通过该安装的公开导出调用；`research-explorer` 使用公开 `registerAgentViaEvents`，由上游将定义注册到其实际持有的 Pi 实例。

正式角色通过 Pi ResourceLoader 加载用户实际启用的 extensions、skills、prompt 模板、themes 和 provider，不强制恢复被禁用的 pi-subagents skill 或模板。上游 skill 可按需读取，不把其全文额外注入 system prompt。资源发现根是启动时确定的项目 Git 根目录；执行 cwd 则是 Research 目录或对应 worktree。宿主临时 `-e`、`--skill` 参数不自动变成这些角色的资源配置。

用户插件能加载，不代表 Reviewer 或助手可以调用其所有工具。上游 Agent 定义和框架权限共同决定可用工具；第三方直接文件写入不受操作系统沙箱保护。

本机 TUI 复用 Pi 消息、工具输出、输入和滚动组件，显示原生会话历史和角色进程传来的运行信息。Researcher 输入经 Supervisor 交付，支持无需交互 UI 的插件命令、skill、模板、input hook 和 queue/steer。所有后台角色以无 UI 模式运行：select/confirm/input/custom、widget、插件快捷键和 header/footer/editor 不跨进程转发，也不会因打开 view 而重新初始化插件。工具与消息仍可查看，但插件的专用渲染函数不传给前台，回退到 Pi 标准参数/结果展示。Pi 内置 `/model`、`/reload`、`/quit` 等回普通输入框执行。

### 无界面模式与询问用户的工具

三个正式角色不绑定 UI context，当前 Pi SDK 向插件报告 `ctx.mode === "print"`、`ctx.hasUI === false`。即使打开 view 或 Dashboard，也不会改变后台角色的模式。使用原生 UI 接口时：

- `select`、`input`、`editor` 和 `custom` 立即返回 `undefined`，不等待用户。
- `confirm` 立即返回 `false`，不会自动批准。
- `custom` 的组件工厂，以及 widget/header/footer 等 UI 工厂不会执行；状态和通知 UI 方法不显示界面。

ask-user / ask-question 这类插件也可以兼容后台执行，需遵守以下约定：

1. 询问用户前检查 `ctx.hasUI`；创建终端组件前检查 `ctx.mode === "tui"`。
2. 无 UI 时立即返回明确的“UI 不可用”结果或错误。可以同时从模型工具列表中隐藏交互工具，但执行函数仍应保留检查。
3. 正确处理取消结果，不无限重试，不等待只有用户操作才会触发的回调，也不把未回答当作用户批准。

符合这些约定时，工具会结束并将结果交回 Agent，不会因为等不到用户而卡住。Pi 官方 `question` 示例也会在非 TUI 模式直接返回 UI 不可用。这里的兼容指能够在无人值守模式下正常结束调用，**不代表问题会自动转发到 EvoResearch 的 TUI 或 Dashboard**；插件支持其他 RPC/ACP 宿主的交互，也不等于已接入我们的界面。

这不等于自动禁用所有交互工具：当前工具定义没有通用的 `requiresUI` 标记，已注册工具仍可能出现在模型可用列表中；正式角色的工具权限检查照常生效。插件若另建一个只由按键回调结束的 Promise、不断重试已取消的弹窗，或自行等待外部输入，仍可能卡住。独立角色进程隔离内存，不保证任意插件都能无人值守运行；`llm.request_timeout_seconds` 也不是插件工具的执行超时。遇到具体不兼容插件，应核对其无界面处理，或用 Pi 的资源配置禁用对应扩展；当前没有单独的按角色扩展排除配置。

原生模式约定见 [Pi 扩展文档](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md#mode-behavior)。框架不通过工具名称或扫描插件源码猜测它是否需要 UI。

## 上游依据

- [Agent 定义与 frontmatter](https://github.com/nicobailon/pi-subagents/blob/main/docs/agents.md)
- [运行时注册、required child extensions、capability ceiling 与 RPC](https://github.com/nicobailon/pi-subagents/blob/main/docs/extension-api.md)
- [subagent 工具](https://github.com/nicobailon/pi-subagents/blob/main/docs/tool-reference.md)
- [后台通知与配置](https://github.com/nicobailon/pi-subagents/blob/main/docs/configuration.md)

测试范围见[集成测试](TESTING.md)。运行时复用用户实际启用的插件，需提供本文所用的公开接口。调整依赖后，应重新核对协议、权限、通知、调度和终止语义。

Pi 的嵌套工具调用 `ctx.executeTool()` 仍经过角色的 `tool_call` 检查；嵌套调用不扩大 Worker 或 Reviewer 的权限。Reviewer 允许 `subagents_enable` 按需启用上游助手工具；`contact_supervisor` 向上级提问，`subagent_supervisor` 查看和回复自己的子助手问题。该通信权限同样适用于获准继续委派的 Reviewer 子助手，不增加文件修改或正式评测权限。跨进程桥只转发框架查询和托管 Bash；其他插件的嵌套调用由所在子会话的原生 Pi 执行。

Reviewer 的助手可以使用上游只读 `watchdog_diff` 检查工作区差异；有 `outputSchema` 时，助手可用上游内部协议工具 `structured_output` 提交结果，该工具不扩大助手的文件或研究操作权限。

`complete_worker`、`refresh_researcher`、`approve_review` 和 `request_changes` 使用 Pi 原生 `exposure: "model-only"`：模型可以直接调用，其他工具不能通过 `ctx.executeTool()` 间接调用，避免在一个尚未返回的外层工具中结束角色或提交最终决定。原有角色、状态和证据校验继续生效。

Pi CLI 的内置 MCP、codemode 和 tool-search 不会自动加载到 SDK 角色会话，本框架目前未额外启用这些内置扩展。已安装第三方扩展仍按既有发现机制加载；不要把升级 SDK 版本等同于启用了全部 CLI 内置功能。
