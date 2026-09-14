# pi-subagents：复用范围与共存

pi-subagents是本框架探索委派的必需依赖。当前使用v0.19.0，项目Pi已升级到0.85.1；集成测试覆盖普通Subagent、查询扩展、共享provider和基本Workflow执行。

## 直接复用什么

Researcher、Worker、Reviewer 都可以用 pi-subagents 委派 Subagent。例如 Researcher 委派论文调查，Worker 委派局部实现，Reviewer 并行查证代码。探索使用上游 `Agent(subagent_type: "Explore", prompt: ...)`；不增加第四类正式角色。

| 插件能力 | 本框架的用法 |
|---|---|
| Agent、查询结果、steer、resume | 沿用原生工具，向助手补充要求或继续其会话 |
| 前后台执行、并发队列、嵌套委派 | 由插件管理辅助任务 |
| Agent Markdown、工具、扩展和 skills 配置 | 沿用用户启用的配置，同时落实任务与角色权限 |
| 会话、结果、公开状态和模型用量 | 保存辅助工作记录，在界面显示活动及开销 |
| Scripted workflows | 执行角色内部的多 Agent 工作，见下文 |
| /agents、@mention、FleetView | 日常 Pi 会话保留插件原有交互 |

助手不占正式Worker或实验名额，但每次模型请求都占共享LLM槽，用量计入研究开销。插件的任务并发队列与实际LLM请求限流分开。插件的自动 worktree、提交和日志功能不能代替我们记录实验代码版本、指标和派发状态。

## 为什么正式角色由 SDK 创建

新 Worker 需要从指定历史父实验的最终会话继续；Reviewer 需要从派发proposal时Researcher会话的固定消息位置继续。当前插件公开的启动接口没有“载入任意历史会话及其中指定消息位置”的参数；传递当前上下文或恢复插件已有助手，不能直接满足这两种继承要求。[公开 RPC](https://github.com/tintinweb/pi-subagents/blob/v0.19.0/docs/rpc.md)

因此，三个正式角色由 Pi SDK 创建，内部辅助任务由 pi-subagents 创建。研究工具、文件记录、Researcher 独立重启和 Dashboard 都可以与插件组合；选择 SDK 的依据是上述公开接口缺口。

## 如何与其他插件共存

正式研究角色使用同一Pi进程内的独立AgentSession；pi-subagents的普通助手也通常在同一进程内运行。研究绑定按异步调用上下文传递，不通过process.env或全局cwd选择角色。不同研究与日常助手的身份、工具权限、provider和资源归属必须隔离；同进程不意味着插件的全局单例天然隔离。

角色通过Pi ResourceLoader加载已启用的全局和目标项目资源；发现根是任务repo，工具cwd是角色自己的worktree。宿主临时`-e`、`--skill`资源尚未自动继承，需配置到全局或项目资源中。

| 能力 | 当前范围 |
|---|---|
| skills、扩展工具、生命周期事件 | 按角色加载；遵守任务权限和插件兼容要求 |
| 本机消息和工具渲染 | 使用Pi原生组件，保留工具增量输出、自定义消息renderer和Markdown transformer |
| 选中角色的select/confirm/input/custom | 在研究面板上显示叠层；关闭视图取消叠层并恢复原UI |
| 选中角色的widget、状态和编辑器文本 | 只作用于当前视图，不改普通Pi界面 |
| 本机Researcher输入 | CustomEditor提供原生编辑按键和文件补全；prompt处理插件命令、input hook、skill/模板、queue/steer |
| Pi内置/model、/reload、/quit等 | 在普通Pi编辑器执行；面板未适配者明确报错 |
| 跨进程查看 | JSONL通用展示与持久文本收件箱；不传输渲染函数 |
| 其他插件UI | 启动widget重放、完整FleetView、全局header/footer/editor替换未全面接通 |

未选中的角色仍可执行工具和skill，但没有用户交互UI。打开视图只临时绑定UI，不重新触发session_start。普通宿主保留原生完整交互；不能把局部适配说成任意插件都已完整兼容。

助手有自己的工具配置，不能假定它自动继承调用者的限制。框架必须检查委派权限，防止通过助手越过任务修改范围，或让 Reviewer 间接修改代码。仅给助手普通 bash，并不能保证只读。

插件回答按 Pi 原有机制返回调用角色；归档同一回答时不再额外发送一次，避免重复触发 Agent。

## 依赖和更新策略

插件可以调用依赖包明确公开的函数，或使用同进程内的公开事件接口。但“用户已经安装”不等于可以导入插件任意内部文件，也不代表可以跨进程调用其内存对象。

- 在 dependencies 声明精确版本，由 pnpm 安装；各角色通过 SDK 显式加载依赖公开的扩展入口。用户无需另外安装，日常 Pi 不重复加载第二份插件。
- 用户日常插件版本独立，不改写其全局配置。
- 运行中的研究保留原依赖版本，升级不能直接替换它正在使用的包。
- 不依赖内部管理对象或未公开函数，不fork插件。缺失、加载失败或研究配置禁止依赖时，阻止新角色启动并说明原因，不降级成无探索能力的研究。
- 公开接口变化仍可能需要适配，通过兼容测试决定是否升级。

会话使用Pi/插件原生目录，实验输出保留在worktree或任务指定位置；研究记录只保存对应引用，认证及个人配置仍在原位置。配置加载、消息、权限和取消行为的实现要求见 [PLAN](PLAN.md#11-实施细则)。

Pi官方支持这种package依赖方式；安装/打包与扩展激活是两步，仅写dependencies不等于工具已可用。宿主是否单独启用pi-subagents，不决定本框架后台依赖的加载。[Pi依赖说明](https://github.com/earendil-works/pi/blob/v0.84.2/packages/coding-agent/docs/packages.md#dependencies)

三角色模型/think由框架配置，普通助手沿用其Agent配置或继承调用角色。研究助手需加载受管理provider扩展，摘要、嵌套和Workflow请求也纳入共享额度；父角色等待助手时不占LLM槽。跨子会话接入是实现验收项，不依赖上游私有runtime转交行为。详见[配置与调度](CONFIGURATION.md)。

## 探索历史实验

Explore 使用 list_workers、get_worker 和 get_result_frontier 查 SQLite，再按引用读取代码、报告和日志。筛选由查询服务完成，Explore 负责分析证据。

定制内容在 `src/roles/instructions/explore.md`：按 Worker 查证、引用路径与 commit、区分实测结果和猜想、探索时不修改项目。通过 Pi 公开的 before_agent_start 事件补充到研究内的 Subagent 上下文；其他委派任务仍按自己的任务要求执行。三个正式角色不追加这份指引，日常 Pi 会话也不受影响。不导入上游私有函数，不覆盖用户的全局 Explore 定义。

Explore 的“只读”是行为要求，保留 Bash 和已加载插件能力，不宣称文件系统隔离。所属角色的限制仍生效，例如 Reviewer 的 Subagent 不能代替 Reviewer 修改实现。指引与查询工具也供嵌套 Subagent 使用，生命周期和展示继续由 pi-subagents 管理。

pi-subagents会为助手重新加载扩展，不能自动继承父SDK的customTools。我们提供独立只读查询扩展，通过实际资源发现或公开Agent配置加载；不会把研究控制工具一起开放。集成验证包含这条加载链路，工具契约见[COMMANDS](COMMANDS.md)。

## Scripted workflows

可以编排循环、分支、并发和多步骤任务。例如每篇论文读完后即可进入查证步骤，不必等所有论文都读完。结果返回调用角色，不自动变成演化树上的正式实验。[上游文档](https://github.com/tintinweb/pi-subagents/blob/v0.19.0/docs/workflows.md)

本版不把整个研究写成 workflow：除历史会话继承外，公开接口还不足以让独立 TUI/网页完整控制内部执行节点，并提供我们所需的研究状态与恢复协议。内部 WorkflowHost 虽可注入实现，但不是有稳定承诺的公开库接口。

Researcher和Worker可使用Workflow；Reviewer首版只使用受只读权限约束的普通Agent，暂不开放包含任意shell步骤的Workflow。框架从本会话原生工具结果的taskId及完成通知跟踪Workflow，并从本会话公开事件跟踪Subagent；所属角色还有未完成助手或Workflow时，不能冻结审查、运行全量实验、提交结果或refresh。

Workflow的调用、脚本引用和完成结果保存在所属角色的原生会话中，可在Session查看；首版Activity不单独复制一份Workflow节点列表。首版不提供内部步骤的暂停、跳过、重试或单独停止按钮。停止所属角色会同时影响其助手，界面必须说明这一范围。

辅助任务能恢复到哪一步取决于插件自身能力；正式实验的恢复由我们的研究记录负责，不能把二者视为同一保证。

## 已核对的执行边界（2026-09-14）

已核对tmp/pi-subagents与安装的0.19.0源码，以及Pi 0.85.1。普通Subagent的started/completed/failed事件是公开接口，用于跟踪所属Session的工作。后台任务结束后，仍等原生结果通知或已读取的终态工具结果，才允许该角色继续审查、正式实验或提交；不使用全局manager，也不靠固定延时推测结果已经送达。

一个上游接口缺口仍保留：在插件UI里停止“尚未开始”的后台Subagent，没有完成事件或结果通知。框架会继续等待，直到角色显式调用 `get_subagent_result` 读到其停止状态。当前公开RPC没有只读状态查询；框架不会自动调用会消费结果的工具，也不会读取私有manager来猜测完成。

Workflow 的 gate 是 pi-subagents 在 Subagent 完成后自动执行的检查命令，通过 pi.exec 启动，不经过本项目的 ProcessGuard（独立进程看护程序）。若 Pi 在 gate 运行时被 SIGKILL 强杀，检查命令可能继续运行、占用资源或写入其输出。当前接受这个边界，保留原生执行；不为此包装 pi.exec 或禁用 Workflow。

基本 Workflow 测试只证明执行与回报链路可用，不证明 gate 强杀清理或内部 Subagent profile 检查已经完整覆盖。
