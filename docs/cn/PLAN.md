<!-- Current tool and result contracts: COMMANDS.md and evaluation/result.ts. -->
# pi-evoresearch 实施计划

状态：首版已实现，研究运行在Pi进程内的独立AgentSession，Linux/macOS实验看护和统一退出已接入。本轮整理公开SDK复用、Subagent状态、TUI与模块边界。Windows允许best-effort运行：正常执行、取消与超时尽力清理进程树，强杀或后台后代逃离时可能残留；Job Objects仍为TODO，尚未在Windows真机验收。macOS尚待真实机器验收。当前本地SDK已升级到0.85.1，pi-subagents为0.19.0；实际测试范围见[TESTING](TESTING.md)，本轮完整结果以验证输出为准，不沿用旧版本测试计数。下文保留实现契约与扩展验收条件，不表示所有故障组合已实测。日期：2026-09-14。

本计划以引用对话最终结论及当前对话中用户后续明确修正为准；较晚的明确决定覆盖早期建议。本地pi-autoresearch v1.8.1、evo v0.8.0及pi-subagents v0.19.0均作为参考；pi-subagents用于三个研究角色内部的普通委派，取消专用Explorer runner。当前实现固定Pi 0.85.1，不保留旧版本适配代码。事实、工程选择和待验证项分开记录，详见 [参考基线与验证界限](#117-参考基线与验证界限)。界面审阅版见 [TUI 与 Dashboard](UI_PLAN.md)，实施细则集中在本计划§11。

当前职责的简明入口：[最终职责与界面控制边界](ARCHITECTURE_BOUNDARY.md)。研究主流程、状态与TUI/Dashboard由本框架掌握；Pi提供Agent底座，pi-subagents仅承担角色内部普通委派/局部workflow。局部workflow不进入population，也不承诺在研究界面完整控制其内部节点。

文档分工：docs/*.md是快速审阅版；本计划保留实施步骤、技术契约及故障验收，新增细节集中在§11。任务格式的唯一规范仍在skill内，不复制一份独立schema。

## 本轮维护整理（2026-09-14）

- 三类角色规则独立为英文Markdown，构建并随包发布；冻结任务/proposal等变量只进入初始化消息。压缩提示不并入角色规则。
- Session初始化复用Pi公开services接口：资源与provider加载、默认模型选择交由SDK；保留角色覆盖、宿主模型跟随、独立worktree和原生JSONL。配置通过原生SettingsManager的内存storage合并，避免角色保存设置时丢失项目覆盖。
- Subagent状态按所属Session的公开事件和原生结果跟踪；后台执行结束与结果送达分别记录。删除全局manager读取和固定500ms空闲推断，不重复发送插件已有答案。
- TUI拆分面板与会话渲染，复用原生消息/工具组件并增量更新；编辑器使用CustomEditor及原生快捷键。插件input hook先处理输入，再拒绝面板不支持的slash命令。
- Runner按运行、研究工具和会话持久化拆分；删除独立角色/Supervisor CLI入口和argv/env身份回退。删除旧独立进程记录恢复分支，不支持旧版本数据迁移。
- 普通bash与正式实验共用输出、取消和超时处理；正式实验仍先登记进程再释放启动门。Reviewer结果的模型解析、控制入口和持久化共用同一校验。
- 无研究异步上下文时不提供默认桥接，避免普通Pi或其他研究借用错误身份。Workflow gate维持已接受的原生执行边界。

此前维护整理已实施并经过两轮独立交叉review，修复了日志关闭、错误verdict类型、角色身份、失败resume及TUI切换/流式展示问题。最新测试结果及各轮验证范围见[TESTING](TESTING.md)。上述结果不代表任意第三方插件UI或所有崩溃时刻均已覆盖；上游UI停止queued Subagent的通知缺口保留在[SUBAGENTS](SUBAGENTS.md)中。

### 本次精简与Windows运行

- WorkerStatus从12种减为7种，不另建phase字段；Review/Evaluation承担证据记录，重新审查会撤销旧代码批准。
- 删除旧独立runner恢复、数据库ALTER迁移、旧Node兼容标志、会话hash缺失回退和结果时间戳排序回退；不提供旧版本数据转换。
- 删除Worker重复的runner_pid/runner_start/last_seen、Evaluation固定kind、未读取的initialPromptStored和仅供测试的nativeConversation包装。
- Windows沿用Pi shell配置/Git Bash，系统PowerShell核对进程身份，taskkill尝试取消进程树；正常中断先清理研究再调用宿主退出处理。Windows目录不做不受支持的fsync，但文件仍同步；Git报告校验遵守仓库换行转换。
- skill保留包内skills目录；发行验证通过Pi公开资源加载器实际发现skill及模板，不仅检查文件存在。

## 1. 已确定的产品模型

Researcher 持续决定“从哪个 experiment 继续、执行什么 proposal”；系统把决定转换为继承父代码及压缩父 Worker 上下文的独立 Worker。完成的结果通过持久 Inbox 回到 Researcher。Reviewer从派发时固定的Researcher历史生成，在全量实验前检查proposal是否实现正确；通过后Worker用普通shell跑实验并记录结果。

- **Proposal**：简短文字研究指示，可明确方法、关键 HP 和必要背景。无需填写完整实验计划或固定四段 brief。
- **Worker**：实现一个 proposal，可以调试、重试和修复；改变已确定方法、HP 或研究方向的想法作为 suggestion 回报 Researcher。
- **Population**：保留的、可继续继承的代码候选集合。历史实验数、正在执行的数量、执行槽位数是三个不同概念。
- **演化**：每个新Worker只有一个代码起点：research固定的seed commit，或一个已完成Worker的结果commit；任何合格历史父Worker均可再次展开，不限叶节点、最新结果、最优项或 PF。
- **异步**：一个实验先通过实现检查、再完成全量运行并记录结果后，Researcher 即可基于它或其他父实验继续派发，不等待同批其他实验。
- **任务与指标**：用户通过单个搜索任务Markdown定义项目、Goal、primary objectives、auxiliary observables、允许修改范围和明确限制。框架遵守这些声明并计算数值事实，不自行发明研究约束、novelty或指标合理性判定。
- **插件与探索**：研究角色保持普通Pi Agent的extensions/skills能力；通过原生Agent或SubagentWorkflow按需调查，Explorer只是用途。框架主要管理context、运行方式与研究业务状态。
- **停止**：用户停止、用户配置的 proposal / wall-time 预算；不默认使用连续未改善、代数或“科研已收敛”规则。
- **持久化**：实验事实独立于聊天；Researcher 必须能够以零旧会话上下文接管。

第一版不引入多父代自动 crossover、固定比例 explore/exploit、Filter Agent、Repair Agent、自动父代评分、强制逐轮 Scan、Top-K 选择接口。Worker 可以按照 Researcher 的 proposal 手动移植另一条路线的改动，并记录该路线为Markdown参考说明。

## 2. 总体实现结构

Pi package包含host extension、进程内Supervisor、独立Pi AgentSession、本地Dashboard和准备skill。三个正式角色异步运行在持有研究的Pi进程中；只有实验进程及其小看护程序在外部。

```text
当前 Pi 进程
  普通 Pi 会话 + /evoresearch 面板
  每 research 一个 Supervisor 管理对象 + HTTP/SSE
    Researcher Session
    Worker Sessions × N（各自 worktree）
    Reviewer Sessions（检查固定实现）
    角色内部普通 pi-subagents 助手
           │ IPC：shell启动、输出、取消
独立小看护进程
  实验 shell 进程组
  Pi 连接断开 → 杀掉所管进程组 → 看护退出

Git / worktree / Pi JSONL / 用户级 SQLite 保存持久事实
```

### 2.0 Pi原生能力与本框架的责任

结论：**Pi extension + 官方SDK适合当前需求，不计划fork或patch Pi源码**。Extension提供用户入口，SDK提供独立Agent会话；长期任务的调度和恢复由我们实现的Supervisor负责。官方README明确将sub-agent列为通过extension/package自行构建的功能，并未内置一套population/supervisor框架。[Pi官方说明](https://github.com/earendil-works/pi/blob/v0.84.2/packages/coding-agent/README.md#philosophy)。

| 能力 | 来源与边界 |
|---|---|
| 注册工具/命令、输入与生命周期hook、widget/custom TUI、自定义compact | Pi公开Extension API |
| 独立会话、prompt/follow-up、SessionManager、会话fork及runtime replacement | Pi公开SDK；组合后的cwd、资源绑定及消息边界需M0实测 |
| Population谱系、proposal调度、持久Inbox、预算、租约、恢复、Reviewer协议 | 本框架实现；不是Pi自带的Supervisor模式 |
| 进程内管理、实验看护、Git worktree、HTTP/SSE和Dashboard | 本框架的普通Node/OS/Git代码，随同一个Pi package发行 |
| 聊天会话存储 | Pi原生JSONL，保存在用户有效Pi会话目录；worker_id索引固定session/leaf，不另存项目快照 |
| 研究状态存储 | worktree/Git保存研究内容，Pi保存会话；本框架用户级SQLite保存恢复及协调状态 |

Supervisor是确定性管理对象，不是LLM角色；parent/proposal仍由Researcher决定。Pi队列解决单会话输入时机，SQLite Inbox保存自动结果、远端消息及业务动作的协调事实；Pi会话树不能代替实验代码继承树。

使用已导出的公开API；不复制或修改Pi源码。必要的公共方法包装负责异步角色绑定和模型调度，不依赖Pi私有字段。M0验证跨cwd继承、冻结会话边界、compact、host退出统一取消、SIGKILL看护清理及SDK独立加载；文档证据不是已运行保证。发现组合限制先调整公开API适配及原生fork方式，确需上游能力时单独提出，不把维护Pi fork作为默认实现路径。

### 2.0.1 pi-subagents的复用决定

已审阅@tintinweb/pi-subagents v0.19.0。它确实提供跨扩展spawn/stop/consume、会话保存/恢复、并发Agent、TUI、worktree和workflow；不能把“Pi核心未内置”误说成“生态没有现成能力”。

**Researcher、Worker、Reviewer使用共享Pi SDK研究runner；三个角色加载作为必需依赖随包锁定的pi-subagents，以原生Agent工具委派普通任务。取消专用Explorer角色、包装工具及SDK fallback。** Explorer只是查论文、读代码、调查历史等普通助手用途，不属于population。探索委派依赖该组件；缺失、加载失败或研究配置明确禁止加载时，预检报依赖不可用，不启动缺少探索能力的新研究角色，也不另建SDK助手机制。宿主日常是否单独启用该插件，不决定后台必需依赖的加载。插件公共接口不足以表达指定历史Worker checkpoint与Researcher固定历史来源，因此三个研究角色的创建仍由本框架负责。

普通助手的启动、并发、会话、结果、resume与取消复用pi-subagents。正式角色在同一进程内独立加载资源，research/role/attempt绑定通过异步上下文传递；不能依赖process.env、process.chdir或插件进程级单例来隔离归属。候选代码、执行状态、预算和持久Inbox仍由Supervisor管理；普通助手不建立population谱系边。详见[SUBAGENTS](SUBAGENTS.md)。

### 2.1 进程所有权

| 部分 | 所有权与退出范围 |
|---|---|
| 普通Pi会话 | 默认前台，研究面板关闭后恢复其输入 |
| Supervisor | 每research一个进程内对象，统一调度角色、执行生命周期、预算与持久请求 |
| Researcher/Worker/Reviewer | 同Pi进程的独立AgentSession；Researcher刷新不取消其他角色 |
| 普通助手 | 由角色使用pi-subagents创建，不属于population |
| 实验看护 | 每项研究一个独立小进程，只托管shell进程组，不运行LLM或研究调度 |
| Dashboard | 管理对象提供HTTP/SSE，关闭浏览器不停止研究 |

关闭view、detach、普通Pi的new/resume/fork/reload仅解除当前UI绑定；研究管理对象跨扩展reload保留。退出持有研究的整个Pi，则禁止新启动、并行取消全部研究Session/实验、限时清理并保存中断状态。补齐SIGINT/SIGQUIT入口，TERM/HUP沿原生退出路径处理；不改变TUI内Ctrl+C原语义。Linux/macOS看护通过IPC断开处理Pi被SIGKILL，不依赖退出回调。Windows允许best-effort运行：正常执行、取消与超时尽力清理进程树，强杀或后台后代逃离时可能残留；Job Objects仍为TODO，尚未在Windows真机验收。逃离进程组、绕过托管后端、看护本身强杀不属于该保证。

本机Researcher输入通过live AgentSession.prompt，复用插件命令、input hook、skill/模板及queue/steer；/compact使用研究策略。SDK回合预检接受后即可继续输入，不等整轮模型完成。Worker和Reviewer页只读。Pi内置InteractiveMode命令未全部适配，未知slash命令明确报错，回普通Pi执行。

本机从Session读取工具定义并复用Pi渲染。选中角色临时绑定UI，支持select/confirm/input/custom叠层、widget和状态；切换视图恢复原UI，不重新发session_start。启动widget重放、自定义消息renderer、完整FleetView和全局header/footer/editor替换未全面支持。远端连接使用持久日志、通用工具展示和文本Inbox；不传输JS渲染函数。

本机直接人工输入使用Pi原生会话持久化，尚无独立SQLite投递确认；自动研究结果及远端消息保留原Inbox协议，不能将两条路径的恢复保证混同。准备skill仍通过普通Pi调用，准备完成后显式start；角色/助手发现框架扩展时只注册获准工具，不递归建立新research。

### 2.2 第一版运行范围与技术栈

- Linux/macOS单机，macOS尚待真实机器验收；Windows允许best-effort运行：正常执行、取消与超时尽力清理进程树，强杀或后台后代逃离时可能残留；Job Objects仍为TODO，尚未在Windows真机验收。本地 Git 仓库及本地状态盘；多个 worktree 共用一台机器的 CPU/GPU。远程集群 runner 留接口，首版不承诺支持。
- TypeScript；开发使用本机Node 24.14.0，最低Node22.19+，CI验证22及24的明确版本。包管理统一使用已安装pnpm 10.32.1，packageManager和唯一pnpm-lock.yaml固定依赖；不用npm/npx，tmp不纳入workspace。
- Pi SDK固定0.85.1，pi-subagents固定0.19.0；模型与认证使用公开ModelRuntime。依赖升级后重新验证，不保留多版本适配分支。
- 持久化分工：Git/worktree保存Markdown及实际输出，Pi原生JSONL保存会话；getAgentDir()/evoresearch/state.sqlite保存全局运行状态。活进程和查询缓存在内存；每research一个Supervisor，SQLite短事务协调恢复。依赖和兼容性在M0验证，使用pnpm交付。
- Web使用React + @xyflow/react + d3-hierarchy；Vite负责开发HMR和静态build，发行由supervisor提供预编译web/API/SSE。运行方式概要见[WEB_STACK.md](WEB_STACK.md)，脚本、握手和发行细则见§11.6。
- 后台角色启动时通过公开 PackageManager 发现全局/项目扩展路径，在导入前排除非依赖版本的 pi-subagents，再由 ResourceLoader 加载全部其余已启用扩展及原生 skills/provider 资源。工具 cwd 与任务 repo 配置发现根分开。宿主临时 CLI 资源尚未自动传递，资源版本/hash 的持久清单也未实现；不把这些目标写成当前能力。未选中角色没有交互UI，插件须支持该模式，并遵守角色权限。

### 2.3 通用搜索任务与准备skill

**任务使用Markdown正文，YAML frontmatter保存repo、base_commit、Worker数量和停止预算；任务特定执行限制按需补充。** repo是实际仓库根目录的绝对路径；base_commit是该仓库内已存在的完整commit对象ID（按仓库对象格式验证SHA-1/SHA-256），不接受HEAD、分支、tag或缩写。使用固定commit的理由是任务文件本身就能说明代码起点，不随分支移动改变。skill默认先新建准备分支，实际改造项目、构建实验脚本并验证，再commit准备代码并使用其真实SHA。随后生成research.md并单独commit任务，base_commit继续指向前一个准备代码commit，不形成自引用；用户无关改动不混入提交。正文只表达研究意图、主目标和辅助观察、允许修改内容及评估方法。

- [任务编写模板](../../skills/prepare-evoresearch/assets/research_template.md)：四个正文组Research task、Objectives and observations、Modification scope、Evaluation。背景直接写在Research task，保留Goal，Proposal strategy说明广度/深度取舍、调研要求和proposal的依据/验证计划；Primary objectives与Auxiliary observables使用自然语言单层列表，不要求Name/Type/Definition/Unit等字段；主目标在句中说明优化方向，测量方法放Evaluation，辅助观察不限定为数值指标；任务的Modification scope和指南中的范围定义均按列表表达，不设Paths/Constraints子项；生成具体任务时直接写实际授权范围，不用全大写下划线占位符或预置研究限制。Evaluation保留Method/Outputs，环境、输入和任务专属资源按需补充；Outputs只写项目实际输出（metrics.json的键与证据），run目录分配、result.json与complete_worker等框架协议由角色prompt承担，不复制进每份任务。模板是给准备Agent读的写作指南，不是填空模版；准备skill检查未决内容和残留的模板指令句；parser检查结构与明确声明，不按正文中的词句判定任务未完成。准备过程与检查结果放skill交付回复及Pi会话，不增设Preparation组。
- [任务格式](../../skills/prepare-evoresearch/references/research-format.md)：只描述parser强制的任务文件契约——frontmatter字段与max_walltime语法、分组标题、目标/观察bullet规则、Modification scope的许可句式与路径规则、Evaluation中的标签声明（Full experiment command、Working directory、Setup commands、Pass environment、Input/Path/Fingerprint、Hypervolume reference）、metrics.json结构及check命令。运行时语义（Worker记录、run编号、result.json策略、预算暂停、冻结表示）见本计划与[COMMANDS](COMMANDS.md)、[STORAGE](STORAGE.md)。
- [prepare-evoresearch skill](../../skills/prepare-evoresearch/SKILL.md)：用户需求＋目标项目＋可选领域准备指南→新建准备分支→改造代码/实验脚本/观测采集→验证→提交准备代码→生成并提交具体任务。它负责把项目变得可运行，不止提供建议，不增加常驻研究角色。
- [领域准备指南模板](../../skills/prepare-evoresearch/assets/domain-preparation-guide_template.md)：只提示作者补充某类任务的领域背景、目标/观察选择及无法直接从代码判断的实验方法；指南用Define objectives and observations、Define the modification scope等标题指导人编写领域要求，不复刻最终任务标题；修改范围使用列表，不包含框架工具名或存储细节。通用代码检查、验证和任务生成由skill负责，不要求指南逐项重述；不绑定某个repo或commit。

必需信息为项目、Goal、指标、可改范围和评估方法；Worker数量及proposal／时间限制均可省略，资源和数据需求按任务补充。primary必须明确max/min；auxiliary可为任意JSON兼容观察，包括数值、文本、布尔、数组、对象和null；所有auxiliary均不自动参与PF。Task定义全局边界，单项proposal不能扩大它。

**范围检查**：工具编辑前校验路径；正式shell执行和complete_worker前校验相对seed/parent的完整代码变化及固定评估输入hash。违反allow/deny的候选先回Worker修复，不执行或发布；语义限制由Reviewer基于task+proposal和实际证据审查。检查不等于通用OS沙箱，用户提出的强隔离要求无法实现时，在普通对话说明缺口、保留明确TODO草稿并拒绝启动。

**初始化**：只读parse/check → 根据需要和授权进行smoke/baseline → /evoresearch start <task.md>保存任务副本和初始代码commit并创建research。初始代码版本称为seed；baseline不是启动必需步骤，没有基线结果时仍可从seed派发proposal，但不显示其分数或相对基线的改进幅度。check不自动安装或跑训练；smoke不进入正式PF。任务文件可位于目标仓库或外部，repo始终使用YAML中的绝对路径；所有child命令相对新worktree执行。

只保存启动时的原始task.md副本；解析结果、绝对路径、实际默认值、解析器及运行版本并入全局控制数据库的research_started记录，不另写解析配置文件。每个proposal/snapshot/receipt引用task及比较协议hash。运行中不热读外部task文件；goal/scope/metric/evaluation实质变化创建新research，预算修改走显式run事件。固定评估合同与被搜索代码分开hash，不能把正常candidate代码变化误判为成绩不可比较。

**准备skill的范围**：尽量沿用现有项目结构、评估逻辑和语言，只补需要的调用入口、指标输出和隔离；准备阶段可以添加之后禁止Worker改动的评估器，prepared seed包含它。缺少关键字段通过普通对话询问，其余工作继续；有缺口交付明确列出未决问题的草稿，未测量不填造假baseline。模板与协议内置于skill目录，随package发布，生成任务默认写进目标项目根目录research.md；独立任务或同名文件冲突使用根目录<task-name>_research.md，先读已有文件，不覆盖无关内容。不写进skill安装目录。


### 2.4 通用skill、领域准备指南与具体任务

三层按职责区分：通用skill掌握框架约定和准备流程；可选领域准备指南描述某类问题如何发现目标/观测、确定修改范围、构建实验；research.md只描述一个repo在准备后commit上的实际搜索任务。领域准备指南不新增Agent、插件或运行配置格式，也不是一份尚未填repo的具体任务。

输入通过普通Pi请求提供目标仓库、需求和可选指南文件路径/Markdown内容。例如“使用prepare-evoresearch，按照某份架构搜索指南准备这个项目”。不新增guide_path任务YAML字段、不假造CLI参数解析器，无指南时skill依据需求与项目完成相同交付。指南的相关资源按需读取，指南可存放在用户自选位置，无需安装成多个专项skill。

用户明确要求优先；所选指南中的适用方法和明确默认值可直接应用，不把示例自动当成用户选择。指南不能扩大用户允许范围或覆盖框架run目录、metrics结构、审查时机与独立worktree规则。有实质目标/边界/比较口径冲突时普通对话澄清，其他准备继续，不为常规建分支和commit重复索要授权。

准备流程默认：读取当前Git状态和起始revision → 新建`evo-prepare-<short-name>`分支 → 按指南检查实际项目并落实目标/范围 → 改造项目及普通shell实验脚本/观测采集 → 真实低成本验证 → 只提交本次准备代码得C → 生成根目录research.md（repo绝对路径、base_commit=C） → 单独提交任务得T。C即Worker代码起点，T记录任务交付；不要用T回填base_commit后无限amend。没有代码修改则使用已验证commit，不造空提交。无关暂存内容和用户改动保留，不能因git commit默认行为一并带入。

指南是准备Agent的领域方法，最终任务与代码是运行时依据。把所有影响研究的要求落实到具体任务/已提交项目说明/脚本；可以保留普通来源链接，但启动和Worker不能重新读取可变指南来决定scope或指标。准备验证用单独临时目录设置EVORESEARCH_OUTPUT_DIR，不虚构正式Worker/run结果；正式run-1等由研究运行层分配。

### 2.5 框架配置与任务参数

- 全局文件为getAgentDir()/evoresearch/config.json；项目文件为任务repo根目录的.pi/evoresearch.json。仅接受llm、roles和context组，普通项按内置→全局→项目合并。workers、review、evaluation、budget不属于此配置；拒绝未知键、重复键及非法类型，不能忽略旧字段。示例见[CONFIGURATION.md](CONFIGURATION.md)。
- 任务 frontmatter 保存数量、时间与可选执行限制；硬件资源规则放任务正文，由 Researcher 在 assignment 中安排。
- max_workers、max_proposals、max_walltime都可省略／null，不施加该项限制；只对已配置条件求OR，任一到限即不再接受新proposal。max_workers为暂时容量上限，proposal／时间总预算触发pause并通知Researcher。无独立Reviewer驻留限制；每Worker同时最多一个活动审查，所有模型请求共用LLM额度。
- 全局llm.max_concurrent_requests为共享总上限（初值4）；项目同名项限制每research，省略表示可竞争共享容量，项目不能提高全局上限。llm.request_timeout_seconds初值600，只从真正请求开始计时，不代表实验超时。
- roles.researcher/worker/reviewer分别设置完整provider/model和thinking；缺省跟随连接中的Pi当前选择，再回退Pi持久默认值。host通过公开model_select/thinking_level_select事件同步，attach也同步。已有请求正常结束，后续调用和摘要采用新选择；显式字段不覆盖，Pi选择与显式配置分开持久化。不可解析时报错，实际thinking调整需展示。认证保留Pi原机制。
- context.researcher包含compact_at=0.7、summary_tokens=12000、keep_recent_tokens=20000；用于Researcher的特殊compact及Reviewer初始化共享策略。context.worker_inheritance.summary_tokens=12000只作用于Worker首次继承；Worker后续compact采用普通Pi设置，不受Researcher阈值驱动。所有预算按真实模型窗口及输出余量收紧，实验事实与近期完整边界不能被无声丢弃。
- 不把上下文达到阈值实现成refresh；达到阈值执行特殊compact。refresh由明确工具调用重建，删除固定每20个proposal自动refresh的未确认初值。
- start把有效框架配置、来源/hash及任务参数分别持久化到SQLite，不另存resolved文件。launch固定Worker及未来Reviewer的角色/context版本。共享策略不存在时用全局文件初始化，否则沿用持久版本并展示文件差异。
- /evoresearch config查看框架配置；config reload只重读当前research框架配置，不能修改任务限制或共享上限；config reload --global明确更新共享LLM上限及未来research默认，不给其他research换模型。任务预算更新继续使用显式update_budget操作及持久记录。
- 降低并发上限只影响后续领取，不终止活请求。请求超时在每次请求开始时固定。config reload的显式模型/context更新供新角色使用；已派发Worker及其Reviewer保留显式配置，Researcher下次refresh采用。未配置字段跟随/model的新选择，attach同步当前Pi选择；进程恢复复用最后同步值，不重读文件改任务。

## 3. 基础设施与状态模型

### 3.1 核心实体

| 实体 | 必须持久化的信息 |
|---|---|
| Research | 自动生成的id、title、task_source_path、source/spec hash、repo identity、prepared seed commit、goal、scope/rules、metric schema、comparison spec、run state、budget、配置版本 |
| Worker | worker_id、parent_worker_id、parent_commit、worktree/branch、proposal、状态、运行及报告Git引用、Pi session引用；一个逻辑Worker对应一个proposal |
| Attempt | worker_id、attempt_id、类型 implementation/repair/infra_retry、状态、输入 revision、开始/结束、失败原因 |
| Evaluation | evaluation_id、attempt_id、执行 commit/tree hash、spec hash、实际命令/config/env 指纹、进程身份、日志、退出码、metrics、产物 hashes |
| Candidate | candidate_id、待检查代码commit/配置hash、创建序号；事前Review及后续Evaluation/报告/checkpoint分别引用它 |
| Review | candidate_id、代码/配置及proposal hash、Researcher固定历史引用、reviewer session、verdict/feedback、检查完成序号；pass必须早于对应全量shell执行 |
| Researcher历史来源 | 原生session id / leaf / 完整消息边界、Researcher epoch、state_seq、proposal hash、资源及prompt版本；仅存引用和校验信息 |
| Inbox event | event_id、event_seq、来源实体、payload ref、投递批次、处理状态 |
| Decision turn | turn_id、Researcher epoch、收到的 event_ids、允许的动作结果、可选Markdown引用版本、完成/中断状态 |
| Lease | owner/runner/attempt 身份、唯一 token、进程与启动身份、资源、心跳、释放状态 |

框架生成的research_id、worker_id、evaluation_id统一使用12字符小写随机ID（字母表abcdefghijklmnopqrstuvwxyz234567，60位随机量），由密码学随机源生成；它本身就是完整ID，不是UUID截断或另一套别名。数据库唯一约束与路径冲突检查共同保证不混用身份：接受前冲突则重新生成；接受后恢复保持原ID，路径归属不符报错，不能换ID掩盖。worker_id在同一全局库内唯一，跨research仍校验research_id归属；来自其他库的导入须额外检查冲突，不宣称跨独立库绝对唯一。Pi原生session ID、Git SHA和证据hash保持原格式。

统一使用worker_id，不另设experiment_id。它标识一个逻辑Worker及其proposal、分支和worktree，不是PID或某次SDK实例。修复/进程恢复不换worker_id，内部attempt_id区分执行尝试；一个Worker可有多次Evaluation和Candidate。

Proposal 派发后不可在原地改写。若 Researcher 要改变方法或明确 HP，创建新worker_id并记录新的Researcher历史会话位置；保留原实验及原因，避免“同一节点后来表示了另一项研究”。

### 3.1.1 Worker身份、代码与上下文继承

工具使用launch_worker(parent_worker_id, assignment)，parent_worker_id指向同research的已完成Worker。parent_worker_id为必填可空参数：首次或后续任意一次从初始代码派发都显式传null，不接受空字符串或伪Worker ID。null始终指向研究启动时固定的base_commit，不读取用户仓库最新HEAD，不重置Researcher、研究历史或预算；seed只是初始代码节点，不创建伪Worker。运行层分配新worker_id；它同时索引proposal、worktree、分支、报告、状态和Pi会话，不维护另一套实验ID。

parent_commit由运行层在派发时读取父Worker工作区的HEAD并解析为不可变SHA；须匹配其已完成代码、结果及对应会话。不是Researcher工作区的HEAD，也不能在稍后启动时重新读取变化后的HEAD。父工作区已合法清理时，用已保存的分支/ref完成版本恢复；若用户额外改动父分支导致代码/上下文不匹配，则拒绝静默继承。parent_worker_id=null时使用research固定的base_commit。

接受派发的同一数据库事务保存worker_id、parent_worker_id、parent_commit、parent_session_ref、proposal原文/hash、目标分支/路径、Researcher决策及会话位置、预算扣除。尚未创建worktree也能恢复原方案；不依赖可变草稿。

worker_id不是Pi session_id。全局索引保存session_path、session_id、leaf_entry_id、持久水位/内容校验和对应代码commit；进程重启时更新活动会话关联，并保留完成时的引用。Pi JSONL内可追加非prompt的自定义身份记录方便发现，但不另造上下文格式。

删除reference_ids和建议来源的独立关系表。借鉴其他Worker或论文就在proposal/report写Markdown引用；不影响parent_worker_id，不做自动来源虚线或建议采用图。parent_worker_id接受后不改，重跑不新增节点；换代码起点/新proposal创建新worker_id。

### 3.2 研究文件与全局运行状态

```text
<target-repo>/
  research.md
  .pi/evoresearch.json              # 可选项目配置，可跟踪Git
  .evoresearch/researches/<research-id>/
    task.md
    handoff-<researcher-epoch>.md     # 需要交接时才写
    worktrees/<worker-id>/
      项目代码…
      evo-<worker-id>/              # 根目录下本Worker的研究记录
        assignment.md                # Git跟踪
        report.md                  # 实验完成后才生成，Git跟踪
        run-1/…                   # 第一次执行，含metrics/logs/models
        run-2/…                   # 确有第二次执行时才创建

getAgentDir()/                      # 默认~/.pi/agent，尊重用户Pi配置
  sessions/…                       # Pi原生会话，遵循有效session目录
  evoresearch/
    config.json                    # 可选全局默认与共享LLM上限
    state.sqlite                   # 磁盘持久数据库，不用:memory:；可能有WAL/SHM文件
```

项目不再有runtime/、journal/、overview、中心experiments副本或sessions镜像。方案、报告和实测输出在worktree/用户选择的数据位置；代码和Markdown报告提交Git。数据库不保存第二份训练日志、模型或完整对话。

内存保存SDK对象、PID对应的活动句柄、连接、当前队列、订阅及查询缓存。SQLite保存重启不能丢失的身份索引、parent关系、固定代码/会话引用、预算与停止状态、派发请求、结果通知和确认、资源登记、幂等键，以及供回放使用的有序状态事件。SQLite是本扩展选择，不是Pi提供的内置全局KV或数据库；pi.appendEntry是单会话持久化，不代替跨进程协调。

Pi的getAgentDir()提供用户级目录入口，插件自行创建evoresearch/state.sqlite，不改用户认证。服务地址、owner PID/启动身份和instance保存在数据库，不另写owner.json或locks目录。跨Pi配置根须明确共用协调数据，否则不承诺共享资源。

每research由认领成功的管理对象串行处理业务状态；短事务原子更新状态、预算、确认和事件序号。SDK角色仍通过受限持久请求提交业务动作。大文件/Git与SQLite不能组成原子事务：先保存证据再提交引用，DB成功前不宣布完成。

Pi原生JSONL是上下文唯一持久来源。默认不创建额外Researcher快照文件：派发时记录固定session_path与leaf_entry_id、完整工具交互边界和水位，后续compact追加不会改变该旧分支。需要运行子Worker/Reviewer时，用Pi公共API从选定历史分支建立各自原生会话，这个新Agent会话不是额外备份。发生用户删除/重写或版本迁移导致引用不可验证时明确报错，不用最新会话替代。细则见§5。

旧journal所描述的“跨实验操作”实际是后台协调，如某Worker结果是否通知Researcher、另一个Worker是否已被接受但还未启动。它不是实验记录；现在保存在全局SQLite事件/请求表，不再在项目内一操作一文件。实验报告仍描述改了什么、如何运行和结果如何，Git/Pi不能单独推断协调状态。

记录在各Worker项目根目录的evo-<worker-id>/中：assignment.md、report.md与run-1/等执行输出同组。只增加一个按Worker组织的目录，不再叠加research/reports/research层级；父代已提交的evo-<parent-worker-id>/仍原样保留，当前Worker只写自己的目录。短随机ID兼顾辨认与重名检查，不使用两个不相关ID命名并列文件。run_number是Worker内从1递增的执行次序，不补零，依次为run-1、run-2，99之后继续run-100，不是Worker身份或新增Agent；Evaluation仍有内部evaluation_id并保存worker_id、run_number及精确输出路径，(worker_id,run_number)唯一。分配执行序号的事务与执行intent一起持久化；恢复不重编号，不回收失败序号，重发同一执行请求复用原序号，新执行才递增。报告按run-1等列出运行代码与输出，不能推测目录中最新一次就是有效结果。原子创建检查现有目录归属，不覆盖项目文件，不把任务允许写当前报告扩大成整个evo-*可写。task显式约定、scope及deny优先；默认不参与构建/评估输入，准备skill负责核实。每次正式执行的规范化结果固定写入evo-<worker-id>/run-<number>/metrics.json，日志同目录；普通shell的EVORESEARCH_OUTPUT_DIR由运行层绑定到本次目录的绝对路径，不能让Worker默认取run-1或任意latest目录。项目已有输出只能作为提取来源，不能覆盖规范化结果路径；大型产物若因项目要求存外部，report记录原路径，不另建中心归档。默认保留worktree；清理前保存仍被引用的非Git日志/模型、校验hash并在DB更新可解析的位置，再git worktree remove。备份需包含对应research的协调数据导出、Git、实际输出及引用的Pi会话；单独复制项目不能恢复原后台状态。

### 3.3 Git 和工作区

- seed严格使用任务base_commit。start核实对象存在并固定引用，不自动纳入未提交内容，也不要求用户当前HEAD等于该commit或整个工作区干净。准备skill负责把必要代码/脚本变更提交到独立准备分支，失败时明确说明未完成；start本身只核实任务指定commit，不替用户准备或提交。保留无关工作区/index改动，不stash/reset。任务文件在准备代码提交后生成并单独提交，自身不必存在于seed中。
- 每个新worker_id都从派发时固定的parent_commit创建新分支和独立新worktree；null父代同样执行此流程。分支使用evo-<worker-id>；禁止借用父代/兄弟/已结束的其他Worker工作区，目标已存在时校验归属，同一Worker恢复可复用自己的目录，不能force重置其他目录或分支。研究专用refs永久保留入选及未入选候选代码。默认放目标项目.evoresearch/researches/<research>/worktrees内，该布局已通过独立Git临时fixture验证；排除、路径解析、共享Git元数据和清理规则见[STORAGE.md](STORAGE.md#工作区保留清理与备份)。
- 默认保留父commit中已提交的proposal、报告、日志；它们是历史证据，不是新Worker的结果。当前proposal/report写入新worker_id路径，输出按Worker内执行序号隔离并持久映射evaluation_id；解析器只读本次执行登记的精确路径，不能递归扫描祖先指标来填本次结果。未提交父文件不自动复制；按证据引用查阅，历史文件不全部注入prompt。Git对象共享不代表检出文件零磁盘开销；首版不自动删除祖先记录或引入sparse checkout。
- 全量shell运行前，待运行代码/配置必须与已通过实现检查的candidate一致；修改相关代码使原pass失效。后续执行记录绑定实际代码，旧测量不得用于新candidate。
- Worker的edit/write/bash与检查/提交工具共享变更边界，不依赖Pi默认并行工具顺序。检查期间固定待审版本；全量shell执行期间收束会影响源码的并行写者，运行前后核对代码/配置。complete_worker不触发Reviewer；通过检查后若继续修改，必须重新检查。正常shell工具保留，适配只记录执行与落实已声明边界，不宣称能隔离框架外进程。
- 历史探索按固定 Git commit 查证；Reviewer检查当前工作区，审查前后核对内容指纹。相同父实验可同时产生多个 child。
- 所有有效结果都保留代码，即使指标退步；没有 pi-autoresearch 式“discard 就回滚并丢失候选”的语义。
- 环境 setup 独立：依赖安装、缓存、dataset、训练输出路径显式配置。只读共享数据，输出和临时目录按 worker/evaluation 隔离；Git worktree 本身不隔离端口、GPU 或环境。
- 默认不清理worktree。用户要求回收时，先验证其中未入Git的日志/产物已迁移到持久位置且控制数据库引用可解析，再移除已停止且无人使用的worktree；保留Git refs、Pi原生会话、控制数据库和结果。不按分数自动删除。

### 3.4 资源和执行名额

LLMScheduler 限制实际模型请求，覆盖三个角色、摘要和它们的 pi-subagents 请求。按 Research 和角色来源公平排队，不抢占已开始的请求。长 Bash 和等待 Subagent 不占 LLM 名额；Worker 容量和接受预算按任务限制独立计算。

硬件分配由自然语言任务管理：领域准备指南指导准备 skill 确认资源，写入 research.md；Researcher 在 assignment 中指定设备/线程等，Worker 通过 Bash 落实。删除 ResourceAllocator、CPU/GPU 发现与租约、自动 CUDA 注入。保留 max_parallel_evaluations、evaluation_timeout_seconds 的可选任务限制，不加入 CPU/GPU 字段。

运行层仍负责正式执行的编号、输出路径、PID/进程身份、退出状态和清理。不确定退出状态保留为 unknown，不以资源租约代替进程事实。

## 4. Agent 及工具契约

名称确定为Researcher / Worker / Reviewer。刷新工具用refresh_researcher(handoff_path)，而非refresh_research：它只更换Researcher上下文，不刷新整项研究、Worker或预算；保留handoff_path用于Markdown留痕。

面向用户的工具参数、返回语义及完整 slash command 清单见 [COMMANDS.md](COMMANDS.md)。首版统一注册 /evoresearch；check为只读预检，help显示用法；其余命令遵循该清单，不因界面连接隐式新建研究。Reviewer以结构化会话结果交回审查结论，由runner校验登记，不额外增加模型工具。

### 4.1 Researcher

自动输入：goal/metric schema、seed、当前 run state 和 budget、active experiments 的简短 proposal/parent/phase、未处理结果、当前决策已有动作、全局Worker状态索引、各实验worktree/Git引用及实际输出位置。

普通循环：读取这批反馈 → 有必要时委派普通调查助手 → 核对起始版本的相关实现 → 决定 parent 与 proposal → 派发可用名额 → 写简短观察/待查事项 → 结束本次决策。顺序属于 prompt 偏好；程序不要求先过一个固定分析阶段。

Researcher使用以下研究工具；只读查询也可提供给其他研究角色及调查助手，普通委派工具由pi-subagents提供：

| 工具 | 契约 |
|---|---|
| `launch_worker(parent_worker_id, assignment)` | 接收assignment Markdown文本并固定委派内容，保存父Worker/HEAD、会话位置及预算，返回新worker_id/status；实际准备/启动异步进行 |
| `list_workers(filters?, sort?, limit?, cursor?)` | 从SQLite分页筛选、排序历史及在途Worker，返回状态、父代、方案摘要和已接受指标 |
| `get_worker(worker_id, as_of?, cursor?)` | 查询单个Worker的方案、状态、指标、审查/执行记录及Git/文件引用 |
| `get_result_frontier(cursor?)` | 单目标最优并列集合，或多目标完整 PF 的分页；含 id/parent/proposal 摘要/primary/auxiliary，可返回全体 PF 的 HV |
| `refresh_researcher(handoff_path)` | 读取并固定交接Markdown（重启原因、结论、待办及证据引用），保存交接请求并撤销旧 Researcher 的新派发权；由外层在安全边界完成替换 |
| pi-subagents原生 `Agent` 及结果/继续对话工具 | 普通委派能力由插件提供；查论文、代码和历史均可，非本框架新增业务API |

Researcher通过SQLite查询工具定位历史实验，再用普通read/Git工具检查选中的代码、报告与输出。pi-subagents助手也可使用同一只读查询能力，不需要遍历所有worktree汇总清单。有实际交接或需要保留的想法时写Markdown，不要求每轮另写研究笔记；被采纳的文件引用保存版本/hash。

`launch` 的 `request_id/researcher_epoch/decision_turn_id` 由 adapter 自动附加，不作为模型需填写的参数。传输重试复用 request_id。确实想重复相同 proposal 可在新决策中再派发，幂等不是按文字相似度去重。

### 4.1.1 历史实验查询

list_workers(filters?, sort?, limit?, cursor?)：默认创建时间倒序，limit 默认30、范围1–100。filters 支持状态、直接父节点、全部后代、委派文本/已登记错误及主指标条件；sort 支持创建/完成时间、指定主指标。无效字段/类型应报错，模型工具 schema 明确列出字段。

每项只有 worker_id、title、parent_worker_id、status，以及 git:{worktree,branch,parent_commit}、latest_run:{number,status,commit}|null、result:{commit,primary}|null。数据来自 SQLite 固定事件版本，不扫描 worktree。外层 items 保留顺序，附 total/as_of_seq/next_cursor；尚未正式完成不返回可排名 result。

get_worker(worker_id, as_of?, cursor?)：返回 worker 详情与分页 review/evaluation 记录。包括委派正文、代码版本、辅助观察、报告/结果/会话路径，移除认证和派发配置副本。每页30条记录；Explore 通过文件或 Git 引用读取完整证据，不把日志、会话全文装进工具响应。

cursor 绑定 Research、查询条件、排序、固定事件序号及位置；无服务端查询会话或长期 SQLite 事务。分页不混入之后完成的 Worker 或运行记录。get_result_frontier 只从已完成且有效的最终指标计算，不替 Researcher 选父代。

### 4.2 Worker

Worker 实现 assignment 中的 proposal，可先调试和低成本测试，然后 request_review()。不要求审查前 commit；运行层计算工作区实际内容指纹，包含未提交与新增文件，检查修改范围及祖先记录保护。

审查失败按反馈修复并重审，通过后 commit assignment 与实现。正式实验前要求干净的实现内容，指纹须等于审查通过的内容。commit 本身不使审查失效，代码内容改变会使其失效。

普通 Bash 执行任务入口命令或带 # evoresearch: full 标记的命令。代码分配 run-1、run-2 等目录，EVORESEARCH_OUTPUT_DIR 由框架提供。失败保留编号、状态和日志，Worker 回到工作状态修复重试；实现变化重新审查，临时故障不改代码可直接重试。需要改 proposal 时交给 Researcher 决定。

执行结束后 Worker 根据 run 数据写 result.json 和 report.md，提交后调用 complete_worker()。校验错误返回 Worker 修正并重试，不结束 Worker。完整流程见[工具契约](COMMANDS.md)。

### 4.3 普通调查委派（原Explorer）

Researcher、Worker、Reviewer都可调用pi-subagents的原生Agent，输入自然语言问题及可选worker_id，获得结论、代码差异、论文出处及可检查的证据。Explorer是调查用途，不再对应独立SDK角色、执行后端或研究Task。先用只读查询工具定位历史实验，再按需要探索对应文件/Git/日志及已配置的文献工具，不强制固定检索管线。

助手不获得launch_worker、complete_worker等研究权限。子代理工具配置不会自动继承父角色限制；启动时检查实际profile及再次委派权限，避免Reviewer通过助手获得写权限。普通bash并非只读shell。Worker若委派代码工作，仍遵守同一task范围，正式shell执行、complete_worker及checkpoint冻结前必须收束所有可能写入的助手。

普通助手及局部SubagentWorkflow的回答按原生Pi消息机制回到调用角色；共享runner记录插件触发的回合，领域动作接受前持久化决策归属，不额外重复投递。研究正式结果的可靠Inbox协议不变。Researcher重启可以结束自己的调查，其他Worker及其助手继续。助手session保留Pi/插件原位置，research登记引用和调用身份，被采纳证据写入分支报告或实际交接文件；插件后台任务仅保证其自身恢复语义。详见[SUBAGENTS.md](SUBAGENTS.md)及[Workflow评估](SUBAGENTS.md#scripted-workflows)。

### 4.4 Reviewer

Reviewer在Worker实现完成后，才从派发时固定历史初始化并压缩上下文，在全量实验之前检查proposal是否被正确实现。它不判断指标好坏、不等待完整实验结果，也不负责运行全量实验。

输入：派发时Researcher的冻结上下文、task范围/语义要求、proposal原文、父commit、待运行candidate的代码diff与实际配置，以及可选的单元测试/调试证据。准备阶段的smoke test用于验证Eval API，不是Worker的必经步骤。完整实验的metrics/receipt不是其前置输入；Worker会话不是继承来源。

返回 `pass | repair_required | needs_decision`、逐项证据和反馈：

- pass：保存与proposal及candidate代码/配置版本绑定的检查记录，保存该candidate的pass证据，让Worker继续工作。Worker随后通过普通bash/shell执行全量实验。此时实验尚未完成，不产生有效指标、不进入PF，仍占在途Worker名额；实验执行名额在正式shell开始前另行领取。
- repair_required：原Worker按原proposal修复，再请求检查；先通过检查再做全量实验，不先花完整实验成本验证修复。
- Reviewer返回needs_decision：向Researcher报告阻碍，保留代码和证据；repair_required允许Worker继续修复并重新申请审查，不按修复次数自动结束Worker。
- Provider/网络失败：基础设施错误，有界重试，不等同实现失败。

通过后若修改相关源码/配置，原pass失效，需对新candidate重新检查。全量运行失败后若仅重试相同代码且检查依据未变，可复用pass；若需要改代码，回到repair→reviewing→shell全量运行。

正式结果完成由Worker运行后提交触发：检查此前pass早于本次全量执行、代码/配置对应、命令/输出证据及指标有效性，再记录completed并通知Researcher。这里只做程序记录/一致性检查，不在全量实验后新增一次默认LLM Reviewer。


### 4.5 Markdown参数与Git完成协议

launch_worker(parent_worker_id, assignment) 直接接收 Markdown 文本，包含 Proposal 和可选 Execution 指令。接受时在事务中固定内容、哈希、父代码/会话及预算；异步创建 worktree 后写 evo-<worker-id>/assignment.md，不要求 Researcher 先写另一个文件。控制接口不提供 assignment/path 双模式，不保留旧参数别名。

refresh_researcher(handoff_path) 仍从文件读取，固定交接内容后重建 Researcher。

complete_worker() 无模型参数：固定读取当前 Worker 的 report.md、result.json，二者必须已提交且工作区内容与 Git 相同。检查最终提交与测量代码一致，审查仍有效，全部执行已结束/确认。结果登记和最终原生会话关闭分两步持久化；不能仅凭报告文字把 Worker 标为完成。

result.json 字段为 primary、auxiliary、selected_runs，不添加 schema_version 或可切换汇总策略。主指标和完整数值辅助观察采用算术均值；文字等辅助观察允许归纳。报告解释失败、修复、测量来源与后续建议。

## 5. Pi 会话、快照和上下文生命周期

人类说明见[CONTEXT.md](CONTEXT.md)。特殊compact沿用Pi原生摘要＋近期消息格式，refresh是独立重建。实现共享事实构建函数，不因此混淆角色策略。

### 5.1 原生会话与固定历史分支

原文仅存Pi JSONL。数据库按worker_id/Researcher epoch索引session_path、session_id、leaf_entry_id、持久水位及代码/配置版本。旧引用不包括固定leaf后的新消息或compact；引用无法验证时报错，不改用最新历史。

使用公开SessionManager，在非运行中的manager上从指定leaf创建新分支，绑定目标cwd和原生session目录；M0验证open的cwdOverride与createBranchedSession组合。不能forkFrom完整文件后只隐藏未来消息，也不改源会话leaf。新角色会话是实际运行记录，不是额外快照。[SessionManager](https://github.com/earendil-works/pi/blob/v0.84.2/packages/coding-agent/src/core/session-manager.ts)

由Pi buildSessionContext/buildContextEntries处理原生摘要与保留区间，不另实现JSONL解析器。已存在摘要的历史按当时有效上下文处理，不展开所有祖先聊天再反复压缩。

### 5.2 Researcher：所有compact均为特殊compact

- 唯一策略为ResearchCompactor：手动/阈值/溢出均通过session_before_compact生成研究专用摘要，不存在普通Researcher compact。context.researcher.compact_at初值0.7；安全边界触发，并兼顾Pi reserveTokens、模型输出及工具结果空间。
- 输入分两路：ResearchFactsBuilder(state_seq)从持久记录生成受保护事实；模型压缩较早研究讨论，保留理由、观察、猜想、建议及来源。摘要模型不得自由重写worker_id、parent、commit、状态、已接受指标原值、证据引用和未处理结果。
- 冻结任务的目标、scope及指标定义作为任务依据持续提供，不交给摘要模型改变；事实选择覆盖当前决策所引用实验、在途Worker和Inbox；完整历史仍可通过SQL/Git查询。大规模时以必要身份/状态及精确查询引用替代全量日志或报告，不截断到失去未处理结果身份。序号与事实来源保存在原生compaction details中，不另存记忆文件。
- 模型上下文为受保护事实＋早期讨论摘要＋近期原文。近期原文遵守Pi合法工具交互及split-turn边界；不能把“保留近期”实现为再次转述。hook输入包含旧摘要、messagesToSummarize、turnPrefixMessages、branchEntries和customInstructions；返回summary、firstKeptEntryId、tokensBefore、usage/details，由Pi追加CompactionEntry。[Pi compact](https://github.com/earendil-works/pi/blob/v0.84.2/packages/coding-agent/docs/compaction.md)
- 运行中沿用Pi准备的firstKeptEntryId，ctx.sessionManager只读。创建Researcher时把有效context.researcher.keep_recent_tokens映射为该角色Pi compaction.keepRecentTokens；只改runner会话设置，不改用户全局Pi设置，不能只把数字写进摘要prompt。事实与摘要太大时先缩短可概括的旧讨论、收束到准确引用；仍放不下时明确失败，不丢当前任务或未处理证据。不能静默回退为普通聊天摘要。Pi会捕获扩展hook异常，缺少compaction结果时可能调用默认摘要；因此本hook必须捕获失败、记录原因并显式返回cancel:true，不能只throw。M0验证其他插件后置hook不会覆盖研究专用结果／取消状态，冲突应显示并停止本次压缩。[扩展事件分发](https://github.com/earendil-works/pi/blob/v0.84.2/packages/coding-agent/src/core/extensions/runner.ts)
- Researcher压缩取当时state_seq；后续输入追加该序号以后的状态变化，不能让旧摘要覆盖最新事实。其他插件的context注入照常组合；不覆盖其刚加入的消息。
- 普通和特殊摘要均经受管理provider计入LLM额度。session.compact()先abort，因此主动compact只在完整工具交互结束且runner空闲时执行；忙时手动请求排队，不打断长shell。Pi原生溢出恢复也必须使用同一特殊策略。[AgentSession](https://github.com/earendil-works/pi/blob/v0.84.2/packages/coding-agent/src/core/agent-session.ts)

### 5.3 Worker：首次继承特殊，后续普通

parent_worker_id=null没有父历史，直接由冻结task、seed代码起点及proposal初始化；不伪造父compact。非空时，在任何新proposal执行前强制调用一次InheritanceCompactor：

1. 从父最终commit及完成leaf建立独立会话，绑定新worktree。
2. 摘要包含父实现、调试、配置、结果和证据，明确父proposal已结束，不把父待办当成当前指令；摘要预算取context.worker_inheritance.summary_tokens并按模型窗口收紧。
3. runner用可写SessionManager追加当前任务CustomMessageEntry，再appendCompaction，firstKeptEntryId指向当前任务。首次输入为父任务摘要＋新proposal，父原文仍在原生会话历史。
4. 这是必须执行的特殊compact，不依赖session.compact是否触发hook：短历史、刚compact过、末项是compaction都要完成继承整理。只使用公共记录API，不import未公开的prepareCompaction。
5. 校验边界、prompt大小和落盘水位再调用Worker模型；失败保留原始引用，不能跳过继承。

此后本插件不返回Worker定制compaction；手动、自动、溢出压缩都走普通Pi流程，保留用户其他扩展的正常参与。不按Researcher配置阈值强制压缩Worker，也不把后续每次compact再次当成继承父任务。模型请求与普通摘要仍受共享LLM并发限制。

### 5.4 Reviewer：初次特殊compact保留Researcher近期原文

launch接受时只固定来源：Researcher在当前launch之前最后一个完整交互边界的session/leaf、task/proposal版本、state_seq及角色/context版本。当前proposal另行固定，不能继承未闭合launch调用。不做摘要、不创建Reviewer进程。

Worker实现完成、request_review()后绑定candidate_commit和实际配置，才创建Reviewer原生分支，并复用ResearchCompactor的事实保护／早期摘要／近期原文选择逻辑。事实取派发state_seq，近期原文止于固定leaf；不注入Researcher后来的结果、对话或Worker自述。新待审candidate及实际测试证据作为当前审查输入单独加入，不能混成派发时已经知道的事实。

Reviewer不能照搬§5.3的firstKeptEntryId：先在复制出的分支选定近期原文的合法起点，追加当前审查任务，再appendCompaction，firstKeptEntryId指向保留tail首条entry。首次prompt必须是受保护的派发事实＋早期摘要＋派发前近期原文＋当前proposal/待审代码/检查要求；没有历史tail时才指向新任务。

短历史也执行初始化特殊compact，但不能为制造摘要而删除全部近期对话；没有早期区间时，事实与简短背景保留在原生compaction中，原始tail照常保留。已有compaction、split turn及工具成对边界通过Pi公开树API处理，M0验证实际prompt而非只查文件存在。

延迟构建避免争抢派发时LLM额度和无效摘要。审查完成前不能跑全量实验；再次检查变更candidate仍固定同一Researcher来源，允许读取已有审查反馈。Reviewer初始化后的手动／自动／溢出压缩使用普通Pi流程，本插件不返回定制摘要；保留用户其他扩展的正常行为，普通摘要请求仍计入LLM并发。

### 5.5 refresh是重建，不属于compact

refresh_researcher(handoff_path)读取固定任务、最新SQLite事实、交接Markdown和证据，创建新Researcher，不带旧聊天尾部，不调用ResearchCompactor或Pi compact。可复用ResearchFactsBuilder，但这是重建输入流程，不是摘要后续对话。

先验证交接及事实能放入模型窗口；材料过大时返回具体原因，让旧Researcher整理交接再申请，不能在refresh内部偷偷做另一轮compact。没有交接时的崩溃恢复优先继续可验证的原生会话；原会话无法继续才根据持久事实重建并注明恢复方式。

接受refresh后封闭旧epoch新派发权，等完整工具交互落盘，再结束旧Researcher及其自己的助手并切换epoch；不等所有Worker，不停止其他Worker/Reviewer及助手，Inbox继续收结果。初始化失败保留交接和恢复状态，不同时开放两个Researcher。旧JSONL若被Reviewer引用须保留。

上下文阈值只触发特殊compact；主动refresh由Researcher明确请求。无新状态时等待事件，不以agent_end无限唤醒；连续两次无新增事实且无有效决策的refresh进入awaiting_direction，而不是宣称研究结束。配置、预算与旧Reviewer来源均不重置。

## 6. 调度、Inbox 与恢复协议

### 6.1 launch 接受与异步准备

Researcher 提供父 Worker 或 null，以及 assignment Markdown。工具调用 ID 作为幂等请求来源。事务接受时保存原文和哈希、增加预算计数并分配 worker_id。相同请求重试不能创建第二个 Worker，也不能替换内容。

Supervisor 之后创建独立 worktree、分支和 assignment.md，按固定父会话/Researcher 来源创建角色。接受后、建目录前退出时，恢复从同一已接受内容继续准备，不要求恢复临时参数文件。

### 6.2 检查、shell执行与结果记录

request_review 时冻结实际工作区指纹、角色身份和 Researcher 派发时来源；Reviewer 读取实际工作区和 diff，包含新增文件。审查返回时重新计算指纹，变化则拒收。通过后 Worker commit，begin_evaluation 核对同一实现指纹并登记正式执行。

Bash 运行层原子创建本次输出目录，登记进程后才放行命令，输出同步后确认退出并记录成功/失败。失败返回普通工具错误，Worker 可以修复或重试；run 编号由代码递增，不覆盖历史。

最后 Worker 用代码汇总最终实现的全部成功运行，写 report.md/result.json 并提交。完成校验重新读取原始 metrics.json、检查记录一致、计算均值，事件事务再次核对执行与审查身份。校验失败不登记结果或关闭角色；成功后提交最终会话位置，再标 completed、通知 Researcher、更新 PF。

### 6.3 Researcher Inbox 的处理保证

- 自动Worker/Reviewer结果先持久化；Researcher忙时只用follow-up，不自动steer。用户显式选择steer时走Pi原生steering时机，两种来源不能混为同一强制等待策略。runner await 完整 prompt 结束、非 retry/compact 中，再交付下一批。
- 每个 batch 默认最多 16 个语义事件、最多 12k tokens，超量只给索引与后续批次；原始日志不塞进 Inbox。
- 采用 **at-least-once 投递 + 幂等业务动作**，不声称 LLM 思考“恰好一次”。
- 创建 DecisionTurn 记录 input event_ids。Researcher 派发等副作用即时事务落盘；本次 run 正常结束、本轮实际写出的Markdown已保存后才 ack 此 batch。
- 中途崩溃不 ack。恢复时向新 Researcher 提供原反馈和“本批已经执行的动作清单”；同一派发请求复用幂等键。新 Researcher 重新判断后产生的新 proposal 是新决定，不能用传输幂等自动判断其语义是否重复。
- Researcher restart 请求提前封闭旧 epoch 的 launch 权限；重启后先 reconcile 旧 decision，再开始新决策。
- 主控看到 snapshot S 后，还要追读 events > S；重启期间新完成的实验不能被旧摘要覆盖。
- 空位变化与新反馈合并唤醒，一个 Researcher 同时只处理一个决策；UI 的高频日志事件不触发 Researcher。


### 6.3.1 用户对话、queue与steer

- 默认前台是普通Pi。view只改变显示/输入目标，不创建第二个写同一JSONL的Agent。选中Researcher才提交研究输入；Worker只读。
- 本机输入先syncModel，再调用AgentSession.prompt，streamingBehavior为steer或followUp；已加载的插件命令、input hook、skill与模板走Pi原生流程。/compact单独走compactWhenIdle；未适配内置命令拒绝，不降级成LLM文本。
- prompt的preflightResult成功表示已接受，不表示处理完成；此时恢复编辑器允许继续queue/steer。错误展示在对应会话，不能把模型错误当实验成功。
- 本机人工输入留在原生Pi会话，尚未提供额外SQLite消息ID确认。远端/浏览器文本和自动实验结果仍用持久Inbox；断线后按原请求ID核对，不能假设所有来源都有同等去重保证。
- steer遵循原生工具边界，不杀长shell、不撤销已有proposal。自动结果只follow-up。人工聊天不修改固定Task，不自动解除pause。
- 选中角色通过公共extensionRunner.setUIContext绑定UI；关闭时恢复原上下文并取消打开的叠层，不调用bindExtensions重发session_start。native工具定义用于自定义渲染；跨进程连接仍是通用JSONL展示。
- 验收：忙时queue/steer可连续提交，原生插件命令和skill不变成模型原文，未知内置命令拒绝，/compact保持角色策略；关闭/切换视图不取消Agent；普通宿主输入不误投。

### 6.4 恢复和故障边界

| 情况 | 行为 |
|---|---|
| view/detach/浏览器关闭 | 只关闭视图，研究继续 |
| 普通Pi会话new/resume/fork/reload | 解除旧UI；进程内研究owner继续 |
| Researcher会话失败或refresh | 保留原生记录，单独结束/重建该角色，不停止Worker |
| 整个Pi正常退出 | 禁止新启动，并行取消Session/实验，限时收尾 |
| Pi被SIGKILL | Agent随进程消失；独立看护收到断连，终止已管理的实验进程组 |
| 恢复研究 | 新Pi读取SQLite/Git/JSONL；中断Worker保留needs_decision，不接回独立Agent进程 |
| 实验状态不明 | unknown/reconciling并保留必要资源，核实前不重跑 |
| 已提交结果尚未处理 | 按原请求身份补处理，完成不以单个metrics文件存在为依据 |
| 磁盘/数据库失败 | 停止新业务接受，不宣称未提交结果成功 |

同一research只能被一个活Pi实例管理：先核对owner PID与启动身份，再在短事务中比较原owner/instance并认领。活owner不因心跳超时失去权利；身份未知时保守拒绝接管。无需flock、锁文件或后台Agent进程。研究代际、attempt token及数据库幂等仍保护迟到结果。

### 6.5 强制中断、看护与持久恢复契约

- SQLite使用WAL与synchronous=FULL；已确认动作必须先COMMIT。没有退出回调也保留已接受proposal、预算、证据引用和Inbox。
- 正常关闭先封闭调度，再同时abort角色并关闭看护，最后限时保存中断状态及释放服务。关闭超时不能证明进程已死亡；恢复仍核对实际进程组。
- 看护在同一事件循环步骤启动并登记shell，再处理后续断连；正式执行的stdin启动门确保PID与执行记录可先登记。输出经带背压的IPC转发，shell主进程退出后仍跟踪同组后代。
- Pi死亡使IPC断开，看护停止接受新启动、终止所有已登记进程组，然后退出；运行中的模型和Agent在Pi进程内自然停止。不依赖systemd/cgroup或每角色一个OS进程。
- Linux/macOS使用进程组及平台进程检查；Windows允许best-effort运行：正常执行、取消与超时尽力清理进程树，强杀或后台后代逃离时可能残留；Job Objects仍为TODO，尚未在Windows真机验收。macOS必须在真实Mac再验证。逃离进程组、未走托管后端的第三方进程、看护本身也被SIGKILL不作清理保证。
- 已接受的边界：pi-subagents Workflow 的 gate 通过原生 pi.exec 运行；Pi 在此期间被 SIGKILL 时，gate 可能继续运行。本版不为此增加 exec 包装或禁用 Workflow，仅保留代码注释和使用边界说明。
- /evoresearch attach认领无活owner的原research，核对Git/Pi引用、执行身份与结果后恢复协调；不新建research、不改worker_id、不重置pause/预算/起始时间。
- 既有Worker会话中断时进入needs_decision，保留工作区和JSONL，不自动重放可能有副作用的工具。已接收尚未开始的proposal依原状态继续；不确定shell仍按原Evaluation核验。
- 数据库不保存训练内存；训练中途续算仅在项目已有checkpoint机制时成立。恢复目标是保住事实并避免重复执行，不是接回已经随Pi结束的Worker进程。
- 覆盖所有spawn/COMMIT时刻的故障矩阵仍属于验收目标；实际已跑范围见docs/TESTING.md。

## 7. 评估、结果前沿与预算

### 7.1 评估契约

准备 skill 建立普通 shell 实验入口，每次把真实测量写到 EVORESEARCH_OUTPUT_DIR/metrics.json，字段仅 primary/auxiliary。失败进程不能被指标提取步骤改成成功。主指标必须是完整、有限的声明键；辅助观察可以是数值、文字、布尔、列表、对象或 null。

Worker 最后写 result.json，字段仅 primary/auxiliary/selected_runs。选择规则由代码固定：所有执行必须已结束且状态明确；只纳入最后一次实现修改之后的全部成功正式运行。排除失败、缺失测量、旧代码；代码改后恢复旧内容也不能复活早期成绩。代码版本之间只有自身记录变化时仍属于同一实现。

selected_runs 必须与代码计算的有效运行编号完整一致，不允许重复、漏选或加入失败编号。原始 metrics.json 必须与执行结束时登记值一致。主指标与每次都有数值的辅助项取算术均值；允许1e-12相对浮点舍入误差。非数值辅助观察允许 Worker 归纳，不能自动证明自然语言内容正确，证据保存在报告与各 run 中。

各 Worker 遵循任务固定的测量条件和重复次数要求；该要求由准备 skill 写入任务，由角色遵守。框架验证当前已有的全部有效测量及均值，不声称自动理解任意自然语言实验协议。PF/top-k 只用校验后保存的最终结果，失败记录可探索但不计分。

### 7.2 get_result_frontier

- 仅比较同一research comparison_spec_hash下的有效completed结果；固定评估合同与candidate代码分别记录，正常搜索改代码不会单独改变比较分组。
- 单 primary：按 max/min 返回全局最好，保留全部精确并列。
- 多 primary：A 在所有方向归一后的目标上不差于 B，且至少一个严格更好，才支配 B。全部非支配结果构成 PF；同点不同代码个体保留身份。
- 未指定的业务约束、辅助指标不参与自动过滤。结果前沿不决定父代资格。
- cursor 是稳定 snapshot_seq 下的分页，默认每页 30，按稳定 id 排序；返回 total、next_cursor、as_of_seq、primary、auxiliary 和证据路径。分页是传输，不是抽样选择。
- 多目标可配置固定 reference point 计算 HV；首版保证 2D/3D exact，更多目标仍返回完整 PF，HV 标 unavailable。没有 reference 不猜值；方向转换、reference 外点及其零贡献处理均明确返回。
- HV只给整体结果，不用contribution排序推荐父代。任务声明的HV reference和比较协议在research内固定，修改须创建新research；不把不兼容的HV时间序列直接连接。视图缩放、过滤等显示设置不改变这些定义。

### 7.3 可选限制、暂停与恢复

任务YAML的max_workers、max_proposals、max_walltime均可省略或为null，表示不施加该项限制；Worker／proposal数为正整数；max_walltime接受12h、43s、1h30min等时长，解析后以秒计。只对已配置的条件求OR：

```text
block_new_proposal =
  (max_workers已设置 && active_workers >= max_workers)
  OR (max_proposals已设置 && accepted_proposals >= max_proposals)
  OR (max_walltime已设置 && elapsed_seconds >= max_walltime)
```

max_workers限制同时在途数量，达到后返回capacity_full，空位释放即可继续，不把一次容量满锁成整项研究暂停。max_proposals／max_walltime是总预算，任一达到则持久化pause(reason=budget)，给Researcher发送“预算已到，不再提交新proposal；继续接收并整理已有结果”的通知。通知对象不是Reviewer，Reviewer没有派发权限。

| 控制／条件 | 行为 |
|---|---|
| /evoresearch pause | 关闭新proposal接收入口并通知Researcher；已经接受的Worker照常开始或继续，完成当前proposal |
| /evoresearch resume | 从pausing/paused恢复，重新检查所有已设置预算；仍超总预算时保留暂停并说明原因，预算／首次启动时间不重置 |
| max_proposals | 按接受新Worker计数，失败或取消不退回；baseline、repair、infra retry、reconnect不重复计。接受第N个时触发预算暂停，第N个仍正常运行 |
| max_walltime | 从首次start算经过时间，包含pause与离线；到期停止接收新proposal，已接受但尚未启动的Worker也仍可完成 |
| 关闭view／detach／断线 | 只解除交互连接；不隐式pause，也不取消后台执行 |
| Supervisor SIGTERM | 管理服务进入draining；已有授权执行继续，需新业务操作／资源者等待重连，恢复后保留原暂停与预算状态 |

研究状态为running→pausing→paused，resume可从pausing/paused返回running。暂停是停止新增proposal，不冻结OS进程或撤销已接受的任务。尚有非终态Worker时显示pausing，全部收尾后paused；needs_decision保留问题，允许Researcher处理原proposal或用户对话，但不得派发新proposal。Researcher可处理结果和整理事实，不因新反馈或refresh自动解除暂停。

pause与launch按同一SQLite事务顺序判断：pause提交前已接受的proposal继续，之后的请求拒绝；预算通知未送达或模型仍在返回tool call时也不能超额接收。暂停状态、原因及待确认通知持久化，恢复不丢通知且不重复暂停。max_workers只阻止新接受，不影响已接受Worker的审查／执行。

三个限制全不填时不加这三项限制，LLM请求并发和任务其他明确要求照常生效。单次实验超时或修复上限仅在任务另有声明时执行，不把总时间预算当成进程硬截止，也不默认按分数停滞结束研究。

首版不提供/evoresearch stop或同义全研究强制终止按钮／API，不引入stopping/stopped研究状态。底层仍需支持请求取消、实验超时、故障回收和Researcher替换时结束自身助手；这些不等于用户结束研究。暂停后的记录与会话继续可查看和恢复。

## 8. TUI 与 Dashboard 的交付边界

面向人类的界面说明见 [UI_PLAN.md](UI_PLAN.md)；布局参数、键盘、状态/回放协议、API与性能验收详见§11.3–11.6。

首版必须交付：

1. Pi 常驻紧凑状态组件、主动打开的全屏研究面板、谱系折叠树与节点详情。
2. Dashboard默认展示代码继承树，区分运行阶段、审查通过、PF和seed；想法来源在proposal/report的Markdown引用中查阅。
3. 选中节点联动 proposal、对父差异、实际 config、metrics、attempt/review、observations/suggestions。
4. LLM活动/排队、在途Worker、实验/资源、Inbox、Researcher生命周期、配置来源与控制/连接状态。
5. 按目标分面的进展图、可回放二维PF、三维以上平行坐标及单个Worker的多目标雷达图；时间/完成数轴可切换，树与图表使用同一状态序号。
6. 基于 event_seq 的历史回放与“回到实时”，不泄露未来状态。
7. 1000 节点可交互，10000 历史实验通过折叠和局部加载可用；不承诺一次渲染全部 10000 张 DOM 卡片。

## 9. 代码组织与实施顺序

计划目录：

```text
extensions/evoresearch.ts              # host commands/input/TUI bridge
extensions/evoresearch-query.ts        # scoped read-only query tools, also loaded by plugin assistants
skills/prepare-evoresearch/        # preparation skill + task/guide templates and task protocol
src/task/                          # Markdown parser、校验、scope与冻结DTO
src/protocol/                      # web/runtime共享协议，无Node依赖
src/domain/                        # schemas, states, identities, frontier
src/store/                         # global SQLite, Git/session references, queries
src/supervisor/                    # scheduling, budget, ownership, inbox, recovery
src/pi/                            # version adapter, native sessions, fixed leaf references, compact
src/config/                        # global/project merge, effective snapshots, explicit reload
src/llm/                           # public provider adapters, shared request permits, cancellation
src/roles/                         # researcher/worker/reviewer prompts + tools，共享SDK runner
src/delegation/                    # 插件资源配置、公开通知/usage桥接；不实现AgentManager
src/runner/                        # process groups, evaluation, metrics, resources, durable inbox
src/server/                        # local API, SSE, client sessions
src/tui/                           # widget, tree, details, activity
web/                               # private pnpm workspace, Vite, graph/inspector/replay
tests/                             # fixtures, integration, recovery, UI scenarios
```

| 阶段 | 交付内容 | 完成条件 |
|---|---|---|
| **M0：Pi与基础能力探针** | pnpm版本；跨cwd fork/compact、Researcher替换、Reviewer；显式资源/技能/pack；SQLite持久化与owner原子认领；三个角色原生Agent/Workflow、普通插件/context hook及宿主共存 | parent不变、cwd正确、Researcher重启不影响Worker及其助手；无重复插件加载或隐式安装；技能/模板/后台依赖可解析；前后台结果及resume正确进入队列，权限/usage/落盘经验证；不依赖私有API，无专用Explorer fallback |
| **M0b：任务合同** | 项目／Worker上限／预算YAML与Markdown列表/命令块解析、project.base_commit等DTO映射、冻结、scope检查；英文skill与跨语言fixture | repo/base_commit有效、可选限制类型合法且正文完整才可启动；缺字段、相对repo、移动ref、重复YAML键/冲突章节拒绝；准备skill检查未决内容；metric列表、deny优先、输出隔离正确，smoke与baseline分开 |
| **M1：持久运行骨架** | research/worker/attempt schema、SQLite事务、Git worktree、runner、持久inbox、可选预算和pause；先用 fake agents | 故障注入后不丢结果、不重复启动同一 attempt；停止/预算竞争下没有越权启动；可从历史 commit 重建worktree |
| **M2：真实研究闭环** | Researcher/Worker、事前Reviewer、普通shell全量运行、结果提交、launch/frontier及异步回报 | 检查失败不跑全量；pass后Worker直接shell执行；提交后不再启动Reviewer；短任务完成可产生child，长任务继续 |
| **M3：继承与检查完整性** | inheritance compact、固定历史来源的Reviewer、repair、shell记录与candidate关联、交接及状态重建 | 事前pass只允许对应代码；改代码重新检查；Researcher后续变化不影响该次检查；shell结果不会绑定到另一版本 |
| **M4：TUI** | 常驻widget、全屏树、详情/日志、Researcher对话页、助手活动、命令/状态联动 | 80×24和120×36可用，中英文宽度正确，不抢占输入；重连恢复选择和状态 |
| **M5：Dashboard** | 树、inspector、执行状态、frontier图、事件流、回放、控制 | 树/表/图同seq一致；断线补取无重复；过滤保留祖先；历史视图不出现未来验证和指标 |
| **M6：整体验收与打包** | 示例task、文档、版本检查、故障测试、性能样例、pnpm build/pack与assets握手 | 以下场景通过；Pi package含skill/template/web，进程内owner、退出看护与attach可验证；Vite/HMR退出不影响研究，版本不匹配不执行控制 |

M4/M5 可在 M1 事件契约稳定后并行开发，用同一组 fixtures；不能等界面完成才补后端事件。先做两条真实 proposal 的最小闭环，再扩充规模，不先搭完整分布式框架。

## 10. 验收场景

### 通用任务与项目准备

- skill默认生成目标项目根目录research.md，yaml包含repo绝对路径、base_commit完整对象ID、可选max_workers及proposal／时间停止预算；HEAD移动、启动cwd不同或task移出仓库均不改变seed；必要准备改动未入commit时不能宣称任务准备完成，任务md本身无需包含在seed。
- 用户只允许src/**但禁止src/fixed.py；直接编辑、重命名、符号链接及新增源码都不能绕过规则。
- 准备skill将目标/辅助项映射真实来源，普通项目命令经现有writer或薄adapter自动生成run-1/metrics.json；用真实小输入/已有原始证据核对全部值和聚合，两个目录/Worker隔离。日志-only来源也须归一化为同一JSON；缺主目标、失败退出、部分JSON和祖先文件不能被当成本次成功。新增执行递增run号，恢复不变号，smoke仅验证采集不进入PF。
- 准备skill在新准备分支实际改造/生成脚本并commit代码，然后生成引用该commit的research.md并单独commit；验证两次提交归属、起点不自引用、无关index/工作区改动未混入。已有代码满足要求时不造空commit；关键决定未知或验证失败如实交付未完成状态，不自动start。
- 同一领域准备指南应用到两个不同目录布局的项目，分别产出真实目标key、具体scope与可运行脚本；不硬编码指南示例路径。无指南也能准备，所选指南与用户要求冲突时不偷偷扩大scope。指南改变/移走后，已生成任务及运行不依赖它。
- metrics只有primary/auxiliary；数值、文字、布尔、数组、对象与null辅助观察均能读写展示，只有primary用于排名/PF。
- 外部task.md在运行中被编辑，既有Worker/Reviewer继续使用被冻结版本。
- pnpm打包后skill相对assets/references仍有效，前端运行不要求Vite。

### 配置、LLM并发与上下文

- 框架配置只合并llm/roles/context；workers、review、evaluation及budget旧配置组报错。任务YAML独立校验Worker及预算，模型与thinking实际解析、来源展示和reload正确；项目不能提高共享LLM上限，attach不重读文件，已派发Worker/Reviewer配置不漂移。
- 全局LLM上限为1，Worker进入长shell后Researcher或另一个Worker可发模型请求；父角色等待Reviewer/助手不占槽，避免嵌套死锁。多个research及compact/普通/嵌套/Workflow助手合计不越限。
- 验证模型切换、自定义provider、摘要调用、排队取消、流式终结、超时、内部重试、重复release、Supervisor被杀后活流对账；未受管理调用不得虚报受限。
- 空／短父历史、末项已compact和split turn均正确执行Worker首次特殊compact，之后普通Pi compact不被本插件覆盖。Reviewer首次prompt保留派发前近期原文，磁盘不含派发后消息；Researcher手动／阈值／溢出都保护事实，不走普通摘要；Reviewer后续压缩同Worker一样使用普通Pi策略。初始化不使用私有prepareCompaction或只读ctx写会话。
- 特殊hook摘要失败显式取消，不落入Pi普通摘要；其他插件hook顺序不覆盖角色策略。keep_recent_tokens实际改变角色保留边界，用户全局Pi设置不变。
- launch时无摘要请求和Reviewer进程；实现完成后request_review才构造candidate请求并压缩。长shell中收到手动compact只排队，不能abort实验；refresh Researcher独立从事实／交接重建，断言不会调用compact；重建不等在途Worker。

### 历史查询与依赖

- 用户未单独安装pi-subagents时，从pnpm pack产物启动三个角色仍具备普通委派；宿主另装其他版本时不重复注册、不改全局设置。缺包/不兼容/明确禁止研究依赖时预检失败，不降级成无探索研究。
- list_workers验证全部状态、父null/省略、后代、文字与主指标过滤、稳定排序及分页；中途完成新Worker不混入旧cursor。比较/排序不自动改变父代选择或完整PF。
- worktree已清理时仍能查到身份、方案、指标与历史记录，Git/产物引用有效；查询不扫描工作区，未登记的metrics文件不进入列表。
- Researcher直接调用与普通pi-subagents调查助手调用同一只读工具得到同seq结果；助手不能派发或完成正式实验，不获得任意SQL或跨research查询权限。

### 研究语义

- ID冲突在接受前重新分配；已有目录与归属冲突不覆盖。父代evo-<parent-worker-id>/与子代evo-<worker-id>/共存；每次输出可由所属目录直接归属Worker，run序号在恢复后保持、重试请求不重复分配。
- 两个独立进程连接同一本地SQLite库：持有写事务时其他写事务等待或返回BUSY，释放后重试成功；读可在WAL下继续。多个research和inbox写入竞争不丢请求，超时不给假成功。

- 首次与已有多个Worker后分别传null：都使用同一base_commit，即使用户仓库HEAD已前进；新建不同Worker/分支/worktree，无父会话且预算不重置。
- 同一父Worker并发派发两个新Worker：各自独立分支/worktree；恢复仅可复用同一Worker目录，拒绝占用其他Worker目录；请求重试仍返回原worker_id。
- 父commit含报告/日志时，子worktree保留原文件且新输出不覆盖它们；只有祖先指标而没有本次输出时，不能宣布本次实验成功。父未提交输出不会自动复制。

- root 同时展开 A/B；B先通过实现检查并完成shell实验/结果记录，Researcher 从 B 或历史 root 派发 C；A 尚未结束。
- 非 PF、指标较差的 completed A 仍然可作为 parent；已有 child 的 parent 仍然可再次被继承。
- Worker 提出建议，Researcher 在另一个 parent 使用它；树仍只有真实代码父边，建议依据通过proposal/report的Markdown引用查阅，不生成reference_ids或参考边。
- 同一 proposal 两次 repair：树只有一个节点，详情有多个 attempts/receipts/reviews；改变关键 HP 则必须新 proposal、新节点。
- 实现检查不通过时不启动全量实验；通过后由Worker用普通shell运行。修改相关代码/配置后重新检查；提交同版代码的实际结果即可完成，不再默认启动事后LLM Reviewer。

### 快照与上下文

- 父 Worker 经 repair 才完成；child 继承最终 commit 对应 checkpoint，父文件未被 compact 改写。
- 派发后 Researcher 收到新研究方向并重启；Reviewer 仍依据派发时固定历史和原 proposal，而不是最新 Researcher 或 Worker 自述。
- Researcher思考时两个自动结果到达：只排队、不steer；用户另选steer在Pi允许的边界交付。刷新期间两类消息都不丢，已完成派发不被用户消息回滚。
- 丢弃Researcher当前模型上下文并启动全新会话，仅用research事实/可选交接/Inbox接管；保留被Reviewer等引用的原生JSONL历史，已派发不重做。
- 验证父会话过长、seed没有父会话、普通父实验缺失checkpoint、工具交互尚未闭合及模型上下文窗口不同的处理；明确拒绝或初始化路径，不静默丢弃应继承的上下文。
- 同一Worker消息包含bash实验/edit或complete_worker/write时，实际执行受串行及冻结边界约束；不允许将一个commit的指标绑定到另一个候选。
- 三个研究角色可使用原生pi-subagents；session使用Pi原生目录、实际结果位于worktree任务输出路径，research保存身份及证据引用，原生插件通知不重复，插件触发的研究回合与领域动作具有持久归属。Researcher重启只收束自己的助手，日常Agent及其他Worker助手不受影响；普通inherit_context不冒充指定历史分支继承。

### 持久化和控制

- 分别在产物保存后DB提交前、SQLite COMMIT期间、提交后响应前、spawn后登记前、评估结束后登记前、审查通过后通知前、Inbox投递未ack时崩溃；按事务和请求ID恢复，不重复派发。
- 清空内存后，只凭SQLite、Git、Pi会话与登记输出重建事实；分别验证两个owner竞争、旧owner被SIGSTOP、PID复用与身份不可查。测试范围以tests/为准，不把验收目标当已通过证明。
- 验证无硬件发现/租约依赖也能运行；assignment 中的资源要求完整留档，Bash 不覆盖 Worker 自行设置的设备环境变量。
- 验证精简存储：没有overview/notes/中心experiments/项目sessions时仍能运行；接受派发后且worktree创建前崩溃可恢复原proposal；Pi目录会话缺失明确失败；删除worktree前迁移非Git日志且历史引用继续可读。
- 验证审查/报告时机：当前Worker已有未提交的assignment和实现、没有report时request_review()应正常启动；不得要求或生成报告占位；完整实验结束后才生成report，事实与后续建议分开。
- 验证报告提交协议：未提交报告拒绝；最终commit夹带未运行源码拒绝；只追加任务允许且不影响评估的当前报告/日志/指标可完成；清理worktree后按commit:path读取同一报告；报告路径与显式deny冲突或参与评估输入时预检失败。
- 同一个 launch/request 或 runner message 重传 10 次，只有一个对应业务动作。
- 强杀持有研究的Pi：检查所有受管理shell组由看护清理、记录不伪装完成，重新attach保留原身份/预算/pause，中断Worker需决定。不以接回活Worker作为验收。还需覆盖spawn登记前后、COMMIT与消息确认等完整故障矩阵；SIGSTOP时第二owner仍拒绝接管。
- 单独覆盖整机重启/runner死亡：已结束进程不伪装为活执行，checkpoint续算仅在任务项目支持时成立。
- 三个限制分别省略、全省略、null及任意组合均正确；只需一个已设条件达到就拒绝新接受。max_workers满后等待空位可继续；max_proposals=1接受的唯一Worker即使尚未启动也正常完成，并发第二个请求被拒绝。
- pause与launch同时到达，以事务顺序决定是否接受；pause／预算耗尽后已接受的排队Worker仍开始并收尾，新proposal拒绝。通知发给Researcher而非Reviewer；通知丢连后可恢复，refresh不解除暂停。resume保留预算并拒绝仍耗尽的总预算；无全研究stop命令／按钮／API。
- 项目提取脚本从完整原始日志处理早期METRIC、零值、负值及明确聚合；重复key、NaN、失败退出不能产生可接受的metrics.json，UI截断不影响采集。完成工具读取已提交result.json并校验登记的各run/metrics.json。

### 数值和界面

- 两个最大化目标 A=(10,0)、B=(0,10)、C=(6,6) 全部属于 PF；不能套用 per-task winners 只保留 A/B。
- 单目标 min/max、全部并列、缺失主指标、不同spec、reference外点有明确结果。
- 回放到实现检查前，不能显示后来的pass；回放到pass但全量运行未完成时，不能显示最终指标/PF。临时断线不把running误标failed。
- 1000节点交互、10000节点折叠/局部加载、深链和宽树都可定位实验并检查祖先；布局不随每条SSE全屏跳动。

当前已交付扩展、运行时、解析器、Dashboard、模板和准备 skill；已验证范围见 [TESTING](TESTING.md)。以下里程碑仍包含未覆盖的故障组合和后续交互要求，不能以“代码已实现”视作全部通过。tmp 中参考仓库不参与构建。

补充决策：Scripted workflows可表达循环、动态fan-out和无屏障pipeline，适合局部调查或轻量原型。当前正式角色使用SDK，选型依据是指定历史context及workflow对外控制/恢复的公开接口缺口；研究事务和Researcher独立生命周期是我们需实现的业务职责，本身不排除插件承载。内部WorkflowHost虽可注入，但不是本版依赖的稳定库接口；不为了复用它另加研究脚本语言。[Workflow取舍](SUBAGENTS.md#scripted-workflows)。


## 11. 实施细则

本节保留接口、配置、交互和故障处理的实施约束；部分已实现，部分是扩展验收目标。实际支持以代码和 [TESTING](TESTING.md) 为准，不能从本节推断全部完成或全部未实现。

### 11.1 插件配置、消息与发行

- 正式角色在同一个Pi进程中拥有独立SDK Session及工具/资源配置；助手身份由research、owner角色及epoch/attempt和plugin_agent_id共同确定。异步绑定隔离provider、权限及查询工具；不能因进程相同或插件ID相同合并助手。
- 当前启动阶段发现全局/项目资源并在导入前去重，原生 skill/provider 发现保留；用户通过其他插件接入的 MCP 取决于该插件自身支持。宿主临时 CLI 资源传播、来源/version/hash 持久清单为后续项。检查发现优先级与工具 cwd；历史会话和当前配置分开，context 处理不得覆盖其他插件刚注入的内容。
- 不复制插件内部child-context标记，不自行注入nested-tools。助手自己的profile和allowed_subagents必须符合任务/角色限制；普通bash并非只读。其他用户插件遵循启用设置；pi-subagents按本框架必需依赖加载，研究配置禁止时明确报冲突。纯TUI/私有宿主状态等差异明确展示。
- 保留用户有效Pi agent/session目录及资源发现根，不把PI_CODING_AGENT_DIR或PI_CODING_AGENT_SESSION_DIR重定向到research。角色cwd、工具和输出路径独立绑定；使用公开SettingsManager内存覆盖和显式资源加载表达必要差异，不复制整套配置或认证。正式角色必须持久化；助手沿用公开persist_session/session_dir设置，嵌套临时会话不承诺可resume。资源隔离及不重复加载经M0实测。
- .output写入尽力而为，不作可靠消息库；正式采用的回答/证据写Markdown，session引用记全局索引，不另存delegations。仅设置session_dir不足以迁移所有临时文件或插件个人memory。
- 保留sendMessage/followUp及原生工具结果。公开事件用于归档和Activity，不再consume后重复投递。插件触发的研究回合需关联持久DecisionTurn，领域动作执行前检查owner/epoch；高频日志不进入Researcher语义Inbox。
- M0覆盖通知触发新回合、已有回合follow-up、retry、compact及完整settled边界；不能只用agent_end判定空闲，不能假定before_agent_start覆盖每个续轮。正式Inbox仍按§6.3交付，不把插件异步任务冒充可无缝恢复。
- 用量从公开usage事件或tool-result中选唯一来源并去重，包括失败/取消/嵌套调用。v0.19.0的reportUsage默认关闭，后台角色的内存配置覆盖需显式启用。未知费用标unknown，不能写0；proposal/wall-time预算不等于硬费用上限。
- 普通顶层助手可通过owner代理公开stop；workflow内部/深层助手仅展示公开信息。首版不提供外部单独停止workflow或内部节点按钮。结束owner须显示整个角色的影响范围，不能假装只停止一个局部任务。
- Pi官方package协议支持依赖其他Pi package：本包在 dependencies 固定 @tintinweb/pi-subagents 0.19.0，由 pnpm 安装，干净消费项目验证依赖可用；不使用 bundledDependencies。扩展资源仍须由 Pi manifest 或 SDK ResourceLoader 显式加载，声明依赖不等于自动激活。[Pi package依赖](https://github.com/earendil-works/pi/blob/v0.84.2/packages/coding-agent/docs/packages.md#dependencies)
- 根Pi manifest暴露本框架host入口、只读查询扩展和skills；query扩展没有有效研究绑定时保持惰性，不创建research或开放控制工具。pi-subagents本身不在宿主自动加载两份：后台runner根据依赖包公开pi.extensions入口显式加载随包版本，在执行factory前排除同包的其他发现项；这不是deep import私有管理函数。宿主自己的pi-subagents版本及配置保持独立，用户无需单独安装它才能运行本研究。[SDK扩展加载](https://github.com/earendil-works/pi/blob/v0.84.2/packages/coding-agent/docs/sdk.md#extensions)
- 启动及恢复预检验证依赖版本、实际加载清单和Agent/结果查询/steer等必需能力。依赖不可用时不启动新的研究角色；已有独立实验进程保留身份与输出，按恢复协议处理，不用静默禁用探索掩盖故障。
- 历史查询实现为独立只读Pi扩展，调用Supervisor查询服务，research/owner绑定和只读凭据由运行层提供。正式角色加载它；pi-subagents的子会话会重新发现扩展，不能把父SDK customTools或临时additionalExtensionPaths当成自动继承。
- 普通调查助手优先通过实际资源发现加载查询入口；需要显式路径时使用插件公开Agent Markdown的extensions路径与tools扩展选择器。配置须位于插件真实支持的Agent发现目录，不只丢进本包任意assets目录；不覆盖用户同名Agent。ext选择器只能筛选工具、不能加载扩展，并会影响其他扩展工具的可见性，按实际配置保留用户能力。查询入口不注册launch/request_review/complete/refresh工具，也不依赖插件私有child-context标记。[Agent工具与扩展配置](https://github.com/tintinweb/pi-subagents/blob/v0.19.0/README.md#tool--extension-scoping)
- M0必须实测普通pi-subagents调查助手可调用list/get/frontier，读到当前research且没有研究写权限；扩展被排除、isolated或profile工具过滤导致查询不可用时明确报告，不能假称已继承父工具。调查与综合分析可选合适的普通Agent profile，仍由pi-subagents启动。
- 活跃research保存并保留runtime/plugin资源及hash。升级包不能移除仍被使用的构建或热替换依赖；恢复时不兼容则拒绝接管并报告。公开RPC protocol=2或ping成功不足以证明全部能力兼容。
- WorkflowHost可注入是内部实现事实，不是稳定独立库承诺；本版不deep import、vendoring或fork，不添加用户研究脚本语言。具体公开接口回归进入M0。

### 11.2 全局SQLite、worktree与资源

- 全局根使用getAgentDir()/evoresearch。state.sqlite包含researches、workers、attempts/evaluations/reviews、session_refs、requests/inbox、decisions和events等逻辑表；可以合并实现表，但不能混淆状态与原始证据。worker_id使用§3.1规定的12字符随机ID和全局库唯一约束，跨research查询仍校验research_id归属。
- SQLite本身通过跨进程锁串行化写事务：多个进程可连接同一本地库并发请求写入，但同一时刻整个数据库只有一个写事务，包括不同research；WAL只允许读与写并行，不允许多写事务并行。每个进程使用自己的连接，初始化并核验WAL、synchronous=FULL、foreign_keys与busy_timeout；busy_timeout是有界等待，不保证所有竞争自动成功。已知要写的状态事务用BEGIN IMMEDIATE尽早争取写锁，SQLITE_BUSY/BUSY_SNAPSHOT按驱动事务状态回滚后有界重试整笔业务事务；COMMIT响应不确定时先按持久request_id核对，不能重复外部副作用。Supervisor串行的是本research业务决策；各runner/client只写其受限inbox/认领记录，不等于全库只有一个数据库连接。读事务及时结束，不把模型、shell或文件复制放进数据库事务。[SQLite事务](https://sqlite.org/lang_transaction.html)
- SQLite驱动由pnpm安装并在M0验证Node版本、干净安装/发行及原生依赖需求。明确启用外键、WAL和synchronous=FULL，设置有界busy等待；跨research共享库只做短事务，不在事务中调用模型、执行shell或复制大文件。SQLite WAL要求本机文件系统，不用于NFS。[SQLite WAL](https://sqlite.org/wal.html)
- 业务事务先校验research owner epoch、Researcher epoch、版本及预算，原子更新当前状态、消息确认、预算和一条带完整effects的events记录。seq在research内连续分配；唯一请求键阻止传输重复。成功COMMIT后才通知或宣称接受。
- 文件/Git先持久，DB后引用。提交响应丢失按原请求ID查明结果；数据库不可用时暂停新业务动作，不将不确定响应当作失败重新创建Worker。已启动的实验可继续写项目输出；恢复连接后提交结果，若进程也退出则按原Evaluation记录和输出核实，不盲目重跑。
- SQLite inbox持久化请求和确认状态；所有业务派发仍由Supervisor处理。SDK对象、实时连接和可重建队列仅在内存。事件表支持历史回放，不复制聊天、大日志、模型或每个时点的视图文件。
- 同research通过SQLite原子owner认领、PID启动身份和instance比较保证单一活管理者，不创建flock锁文件。身份不明不抢占，SIGSTOP不会授权第二个管理者；不同cwd仍核对同一数据库身份和repo common-dir。
- 全局数据库保存执行状态与进程身份，不保存硬件容量或租约；不确定进程不能伪装成已成功或自动重跑。
- 源码检查和Git命令指定目标cwd，框架状态由Git本地exclude排除。worktree共享refs/config/objects，任务命令、构建与监视器需避免扫描兄弟worktree；允许修改范围仍由task决定。
- 默认保留worktree。清理前验证无活使用者、Git记录及原生Pi会话可查，并先迁移必要非Git证据、校验hash、事务更新位置映射；之后git worktree remove，不默认force。历史artifact ID继续解析到被验证的新位置。
- 备份使用SQLite一致备份/事务导出所需research和events，再保存同一逻辑序号的Git、已登记日志水位、模型及Pi会话；不得只复制运行中的主DB文件而漏掉WAL。新机器恢复先核实环境和进程，不复用旧PID/租约当作执行权。
- M0/M1验证事务原子性、消息重传、多Supervisor竞争、磁盘满、WAL恢复、并发research、worker_id会话索引以及旧leaf在compact后可恢复。已完成的Git临时仓库测试不代表SQLite或Pi组合已经验证。

### 11.3 TUI交互细则

Worker内部复用Pi消息/工具组件；本机视图取得live工具定义和临时UI，研究外层自行展示派发、状态、报告与population树。完整FleetView和插件自定义消息UI仍需验证；不能因为同进程就宣称自动兼容全部插件。浏览器采用独立数据可视化。


| 项目 | 实施约定 |
|---|---|
| 常驻摘要 | setWidget/setStatus使用evoresearch命名空间，最多4行；分开显示LLM活动/上限和排队、Worker/实验占用；窄宽度先隐藏辅助观察，保留研究状态与预算 |
| 宽终端 | 120×36约60%树、40%详情；底部状态和按键提示 |
| 窄终端 | 80×24单列树，Enter进入详情；低于70列退化为带parent_worker_id的列表，返回保留滚动/选择 |
| 页面 | view内Tree、Researcher/Workers会话、Activity、Inbox、Run；Researcher用Pi原生编辑器及queue/steer，Run分开展示任务YAML限制／预算与框架LLM／模型／compact配置、有效值／来源／待应用差异及实际插件加载结果 |
| 键盘 | ↑↓或j/k移动；←折叠/父节点，→展开/首子节点；Enter详情，Tab换区，/搜索，n/N命中跳转，f过滤，p祖先路径，g/G及PageUp/Down导航，q/Escape返回，?原位帮助 |
| 输入优先级 | Researcher文本编辑优先于导航键。全屏键不覆盖宿主，无全研究终止快捷键；原生编辑器的当前Agent中止操作按其目标处理，不扩展为停止整项研究或其他Worker |
| 命令路由 | /evoresearch view统一选择Researcher/Workers；Researcher页接Pi原生输入及queue/steer，离开恢复宿主输入；start/attach不暗中改收件人，detach/关闭面板不停止后台；无独立chat/say |
| 树 | creation_seq稳定顺序；All/Active paths/Frontier paths保留必要祖先；折叠显示后代、active、PF计数；选中被过滤时保留详情并解释 |
| 深链 | 连续无分叉链压缩后可展开指定范围，使用迭代遍历，避免递归栈溢出 |
| 日志 | 默认最近100行；可暂停追尾、搜索、加载旧段；新输出不抢历史阅读位置；不将大日志复制进Pi上下文 |
| 尝试详情 | 按实现→检查→修复→shell→记录展示；旧attempt固定“历史尝试”提示，无测量的candidate不造receipt |
| Inbox | received/delivered/processed可查；用户已读只影响本地视觉，不改变Researcher ack；关联公开决策和派发ID，不要求展示内部思考 |

Worker只保留queued/running/reviewing/evaluating/completed/failed/needs_decision七种状态。准备并入queued，修复、待运行和写报告并入running；不增设另一套phase字段。Research的暂停、Evaluation的unknown分别由各自记录表达。每种状态有文字和图形；选择框、指标方向、PF徽标使用独立视觉位置。未测不填0，分数下降不标执行失败；检查通过不标completed。

### 11.4 Dashboard交互、图表与回放

- 首页以树为主体，画布约70%，Inspector宽340–440px可关闭；980px以下用独立详情页。节点初值224×104px统一尺寸，标题取proposal首行/显式短标题，不调用LLM生成卡片标题。
- 节点展示ID、状态、proposal摘要、最多两个主指标及其他目标数量、可比较时的parent主指标差值、修复徽标。完整向量在详情；parent为0不显示百分比，仅同spec有效值可比较。
- 左到右分层树，X按继承深度；初布局d3-hierarchy，后续按稳定子树区间追加。首版不绘制建议来源虚线；指标变化不触发布局。
- 保留viewport/选中/锚点，新节点以数量提示。Fit all、Focus lineage/subtree、Go to seed均由用户主动触发。支持reduced motion；低缩放显示ID/状态/PF，再低显示聚合分支。
- 折叠、选择、过滤、显示目标、缩放存浏览器本地；改变显示不改变Researcher输入或候选资格。多目标不生成默认“最佳主干”。
- 详情页签：Proposal（parent、派发Researcher epoch/state_seq、snapshot/task hash、scope、起点和来源）；Metrics（单个Worker的多目标雷达图、primary的方向、已声明单位及可比较的parent/seed差值；auxiliary按原始JSON展示；spec/receipt）；Attempts（阶段/代码/日志/耗时）；Diff（默认parent→candidate，支持其他attempt/实验比较）；Review（要求、证据、反馈及来源）；Notes（报告中的事实/猜想/建议及Markdown引用）。
- “从这里继续”只预填带experiment引用的Researcher消息，提交后排队；可选两个节点预填比较问题。首版不拖线建parent、不在线改指标或已派发proposal，源码/diff只读，导出证据固定版本。
- 进展图默认经过时间，可切换有效completed Worker数；每个primary一个小图。二维PF、三维以上平行坐标及单个Worker的多目标雷达图共用历史游标，规则见§11.4.1；完整PF不按UI过滤裁剪。
- HV仅在固定reference且支持维度下显示；不可用注明原因，不填0。未完成值和smoke不进正式曲线。图表与树双向定位，无数据给出“尚无有效测量”及在途入口。
- Activity分开LLM活动/排队、在途Worker、Reviewer会话、实际实验及实验运行状态。长shell不占LLM槽；普通助手与compact请求同样显示归属。进度只有真实分母时画进度条，费用仅有可靠来源时显示。
- 控制仅Pause/Resume。Pause显示已接受proposal收尾及pausing/paused，不取消排队Worker；总预算耗尽走同一pause并显示原因，Researcher收到停止新增的通知。Resume保留已用预算与首次启动时间，仍超总预算时不能继续新派发。max_workers满显示等待空位，完成后可补位，不锁成暂停。
- 历史模式和断连禁用变更操作，保留最后时间/seq。请求接受不等于已停止，服务确认真实结果后才更新终态；读取Inbox不改变Researcher消费。
- 回放游标是完整事务seq，时间映射到不晚于该时间的最后seq，不停在事务effects之间。树、指标、candidate、review、预算/执行状态、Researcher epoch、已可用报告及其引用均按同一seq还原。
- 若14:00实现检查pass、14:01 shell启动、14:30结果完成，14:10不得显示最终指标/PF或后续建议。产物按availability_seq、日志按历史水位读取，禁止只冻树而读取最新record。
- 历史视图不自动追实时，显示新增事件数。Live原子切最新snapshot、保留可定位选择，再恢复订阅。首版历史状态按控制数据库重放，在内存中缓存查询结果；不定时写状态checkpoint，是否需要磁盘缓存由实测决定，不删除控制数据库。
- 规模初值：≤300可见卡完整渲染；1000历史默认折叠，10000按需subtree/children/ancestors及虚拟表格，不一次发送全部proposal/日志。宽树分页siblings，深链>1000压缩并迭代展开。
- 文本日志节流批量显示，phase/metric及时更新。React节点memoization、稳定callback及按ID订阅，避免每token刷新全图；onlyRenderVisibleElements是否启用实测决定。中英文显示宽度、色觉文字替代及canvas外键盘列表均验收。
- 待测预算：本地提交→UI可见p95≤1s；1000节点首次可交互≤2s；已加载节点详情框架响应≤100ms。记录机器/浏览器/可见数量，不把目标宣称现有性能。

### 11.4.1 Primary进展与多目标取舍

**两个问题分开展示。** Progress看各主目标随研究进度如何变化；Trade-offs看同一时刻的真实候选如何取舍。两者共享worker_id选择与历史游标，动画仅用于播放游标，不替代静态图。

- 首版x轴默认elapsed_seconds：从research第一次start算经过时间，包含pause、断连及恢复。tooltip可显示实际日期时间；日期时间只是同一轴的显示格式，不是另一种统计。可切换completed_workers：按接受completed结果的事务顺序累计有效Worker，每个worker_id只计一次，repair/run-2/恢复不重复计数。failed/needs_decision另报计数，不造指标点。完成数回放的k固定到第k个有效Worker完成事务的state_seq，k=0对应启动事务；同一计数之间新增的baseline等事件用时间游标查看，Live仍展示最新状态。
- 不用派发顺序作为结果进展轴，避免长任务晚完成却回填到早期位置；谱系深度表示继承关系，也不当全局进度轴。累计LLM tokens、费用或GPU时间是可选后续成本轴，仅在完整可靠采集后启用；没有可靠费用不填0，也不把并行执行耗时相加叫真实经过时间。
- 每个primary单独一个共享x轴的小图，原始测量点加历史最好阶梯线（min/max明确）；不把不同单位塞一根Y轴。多目标各自最好值可能来自不同Worker，显示来源并可定位树，不拼成实际存在的“综合最佳方案”。
- 基线不计Worker。启动时已有可信基线可在原点显示；后来才登记的基线按availability_seq出现，不回填早期历史或预先改变最好曲线。中间训练值不是最终结果点。
- 恰好两个primary时显示所有已完成实测点并突出当前全维PF；提供时间/完成数滑块、播放/暂停/逐步前进和固定两个时点比较。前沿可以画经验支配边界的阶梯线；点间连线只作导引，不平滑拟合未知可实现结果。[散点与高维投影](https://pymoo.org/visualization/scatter.html)
- 三个及以上primary默认平行坐标，轴是主目标，每条线是一个真实Worker；高亮/筛选PF并与树联动。保留可选两目标散点投影，PF始终按全维计算，不把投影连线称为完整PF。首版不要求3D旋转图或全部散点矩阵。
- 雷达图位于单个Worker详情的Metrics页，展示该个体的多个primary，每根轴对应一个目标，只绘制当前Worker。三个及以上目标可形成雷达图；一两个目标直接显示数值。图旁保留原始数值、单位及min/max方向，未取得有效结果时显示未测量，不填0。雷达图不用于多Worker叠加或PF演化，也不按面积评分；PF默认视图沿用平行坐标。
- 平行坐标/雷达可按min/max统一“越高/越外越好”显示，但保留原值与原方向。轴顺序和归一化范围在一次比较/回放中固定；未提供范围时，只用该回放起点前已经可见的值确定初始范围，零跨度轴居中并标明同值。超范围点提示越界、保留真实值，可显式重设整段显示范围，不逐帧悄悄缩放或用未来数据改变过去形状。没有可用范围时暂显示原值/表格。
- 当前静态PF、两个时点并排或叠加、可暂停回放均可查看变化；不宣称多目标只能用动画。历史视图的所有点/线/摘要都按同一as_of_seq，不用最新PF覆盖旧时刻。[动画与静态转换研究](https://idl.uw.edu/papers/animated-transitions)
- HV作为可选整体进展指标，沿用固定任务reference及2D/3D exact支持边界；更多维度仍能展示目标小图、平行坐标和完整PF，HV不可用不导致其他图不可用。
- 验收：异步晚完成不回填早期；相同Worker重跑不多计；各目标最佳来自不同Worker时不误标一项；二维投影不冒充全维PF；暂停/逐步回放、固定归一化、缺失/同值/越界、baseline晚到及非数值auxiliary均不泄露或伪造数据。

### 11.5 查询、事件与控制协议

TUI、Dashboard、CLI与只读Agent工具通过Supervisor共用DTO/query service，不由浏览器或模型直接访问SQLite。以下是计划API，不能全部暴露成Researcher模型工具：

| API | 契约 |
|---|---|
| GET /api/researches/:id/snapshot | 固定state_seq的summary、树种子、执行状态和计数 |
| GET /api/events?after=:seq | SSE批量变更通知，event: change，载荷仅research_id和最新seq；另发runtime占用通知 |
| GET /api/researches/:id/tree?root=&cursor=&as_of= | 子树/children/祖先路径及摘要 |
| GET /api/researches/:id/workers?filters=&sort=&cursor=&as_of= | list_workers共用的SQLite分页查询 |
| GET /api/researches/:id/workers/:worker?as_of=&cursor= | get_worker共用的固定revision详情与记录分页 |
| GET /api/researches/:id/results?as_of=&cursor= | 结果表/绘图数据，区分正式结果、在途输出和smoke |
| GET /api/researches/:id/frontier?as_of=&cursor= | 与Researcher共用计算服务，完整PF分页 |
| GET /api/researches/:id/evaluations/:eval/log?stream=&offset=&limit=&as_of= | 有界日志段；历史值截到已持久水位 |
| GET /api/researches/:id/config | 有效框架配置、角色固定版本、文件来源及待应用差异；任务限制另按冻结task/预算事件读取 |
| POST /api/researches/:id/commands | pause/resume/message(mode=queue|steer)/compact(target,instructions?)/reload_config/update_budget；命令ID幂等，返回commit_seq |
| POST /api/config/reload | 显式更新共享LLM上限与全局默认，返回全局策略版本及受影响research |

- 先取snapshot S，再订阅S之后的变更通知。SSE每批只发送最新seq，不传完整effects；客户端合并刷新请求，读取完整snapshot。重连重新读取snapshot后订阅，不要求逐条重放网络事件。
- SQLite完整事件供历史回放；每事件最多修改一个Worker、一个Review、一个Evaluation和一条消息。退出涉及多个实体时分别落事件，最后记录研究退出；HTTP关闭由finally保证。Dashboard以完整snapshot替换状态，不展示半个事务。
- 日志flush后登记字节长度和seq；执行结束时原子记录最终长度和结果，周期检查只查未结束执行，恢复时补缺失记录。采样与完成竞争时不得覆盖终态水位。最终采样失败记录failed，已确认进程退出仍正常收尾；as_of仅返回当时水位内文本，无水位不能假定全部可见。日志水位事件不唤醒Researcher。
- 每条命令服务端检查gate/epoch/幂等；成功返回commit_seq，客户端看到该seq后才结束“提交中”。实际执行尚未退出则显示“正在停止”，不乐观显示终态。
- 工件接口由artifact id映射允许路径；拒绝任意文件读取/路径穿越。HTML、Markdown和日志按不可信内容渲染，不执行其中脚本。
- 验收覆盖A/B异步分叉、修复无多余节点、退步可继承、跨parent采用建议、Researcher重启时新结果、阅读日志不抢焦点、未来证据隔离、断线补齐、窄屏操作及插件加载顺序。

### 11.6 pnpm工程、开发与发行

根package可发行，web为name=@pi-evoresearch/dashboard、private=true的单个workspace；pnpm-workspace仅含web，tmp不进入workspace/发行。根packageManager固定pnpm@10.32.1，唯一pnpm-lock.yaml；CI使用pnpm install --frozen-lockfile。只为必要依赖配置allowBuilds，不默认执行全部依赖构建脚本。

| 计划脚本 | 行为 |
|---|---|
| pnpm dev:fixtures | 隔离fixture API + Vite，开发不调用模型/训练 |
| pnpm dev:web | 仅启动Vite，通过EVORESEARCH_SERVER连接已有Supervisor；不支持--research参数 |
| pnpm build:web | pnpm --filter @pi-evoresearch/dashboard build |
| pnpm build | 构建dist/runtime及dist/web，组装Pi发行物 |
| pnpm check | 类型、协议、静态检查 |
| pnpm test / pnpm test:ui | 后端/界面相应测试 |
| pnpm pack | prepack构建并检查技能、模板、网页和运行依赖 |

- 共享src/protocol无Node依赖，浏览器不得间接import fs/store/Pi runner；发行不能遗留不可解析的private workspace:*运行依赖。
- 演示命令同时启动隔离API和Vite，API使用空闲端口；Vite默认尝试5173，占用时自动换端口。就绪后打印实际认证链接，只允许该端口的127.0.0.1/localhost来源，Ctrl+C关闭两个服务。组件仅用相对/api路径，代理覆盖查询/命令/SSE。
- Supervisor的research/instance/loopback地址和版本保存在全局数据库中，不另写descriptor文件。dev:web读后请求/api/meta，检查instance_id、research_id、server_version、protocol_version、event_schema_version、ui_build_id；不能仅以端口有响应作为连接成功。
- dev:web不创建Worker，不因React mount启动/resume研究。真实Supervisor不放入前端kill-others进程组；后端watch仅用于fixture。HMR dispose/组件cleanup关闭SSE，再从已应用seq恢复。
- /evoresearch dashboard或等价CLI只attach目标research；必要时ensure-supervisor，不重复start。Supervisor选可用loopback端口并登记，提供对应dist/web、API、SSE；关闭面板/网页不影响研究；退出持有研究的整个Pi会停止其研究Session与实验。
- 静态资源不依赖CDN或service worker。HTML校验缓存，hash JS/CSS长缓存；活Supervisor持有匹配ui_build_id的不可变asset目录，不随开发build替换。版本不匹配禁用控制，旧研究继续；升级需检查数据库schema并可恢复接管。
- 浏览器一次性token可经URL fragment交接，消费后清除并换取实例独立的HttpOnly/SameSite cookie；控制验证精确Origin和CSRF。长期密钥不写VITE_*或代理日志。dev bootstrap面向真实Vite origin，远程用显式SSH转发。
- EventSource使用cookie会话；一页一条研究变更通知流、命令POST。服务接受after/Last-Event-ID并通知更新后的最新seq，不补传完整事件。客户端失败后重读完整snapshot再订阅，不将仅收到通知视为状态已更新；保留heartbeat、身份校验和独立runtime通知。dev proxy和发行路径语义一致。
- 构建验收：干净目录可加载package；无Node代码/凭据进入前端；无重复插件/SSE激活；skill相对assets/references可读；Vite退出/刷新不影响研究；版本不匹配不执行控制。

### 11.7 参考基线与验证界限

| 仓库 | 静态审阅基线 |
|---|---|
| pi-autoresearch | v1.8.1 / 703a8f12ce80259d65bec41029c8136ce60686ff |
| evo | v0.8.0 / ab5fbd6c8210ed900157c8907a431bafc74c4215 |
| pi-subagents | v0.19.0 / 4f572eaa04c09d3dbc16e4a5f13a16b295e84e14 |

Pi M0候选为0.84.2，使用公开ModelRuntime/SessionManager，不复制旧内部shim。历史0.74.0资料不作为新接口保证。参考源码索引：pi-subagents的docs/rpc.md、docs/workflows.md、src/context.ts、src/index.ts、src/workflow/runtime.ts；evo的skills/optimize、skills/subagent、src/evo/dispatch.py、frontier_strategies.py；pi-autoresearch的extensions/pi-autoresearch/index.ts。均位于tmp参考仓库。

实际测试范围及尚未覆盖的故障场景见[测试说明](TESTING.md)。当前已实现并测试普通shell事前关联、固定版本Pi插件组合、原生会话与部分崩溃恢复；本节验收清单不能作为全部场景均已测试的证明。

影响当前方案的事实：

| 依据 | 对本框架的影响 |
|---|---|
| Pi 提供独立 Agent 会话和扩展 API；原生会话为 JSONL | 复用 SDK 和 extension，不 fork Pi；研究调度和持久消息由我们实现 |
| pi-subagents 提供普通委派及公开 RPC，但缺少任意历史 session/leaf 装载入口 | 正式角色用 SDK，内部普通助手复用插件 |
| Scripted workflows 支持动态并发，但外部控制和跨会话恢复接口不足 | 可作局部任务或原型，不作为当前研究外层 |
| pi-autoresearch 是单 Agent 的执行/记录循环 | 借鉴进程及界面处理，不直接把旧循环并行化 |
| evo 的执行 Agent 可在 brief 下连续做多项实验，默认按轮收集 | 我们保留 Researcher 具体 proposal、Worker 单项落实和异步回流 |
| evo 的 parent 可关联会话，但所查 dispatch 继承路径只支持 Claude Code | 不能把这条路径当作 Pi 已有实现 |
| evo 的 pareto_per_task 保留每个测试 task 的获胜者再去冗余/抽样 | 我们计算多个主目标的完整 PF，不用它推荐父代 |
| evo 的事后审查 是参考项目的事后审计 | 我们采用用户最终要求：实现完成后、实际实验前检查 |

pareto_per_task 与多目标 PF 不同：A=(10,0)、B=(0,10)、C=(6,6) 都在最大化问题的 PF 上，但 C 没有在任何单项拿第一，不能靠 per-task winner 策略保留。

关键来源：[Pi SDK](https://github.com/earendil-works/pi/blob/v0.84.2/packages/coding-agent/docs/sdk.md)、[Pi session 格式](https://github.com/earendil-works/pi/blob/v0.84.2/packages/coding-agent/docs/session-format.md)、[pi-subagents RPC](https://github.com/tintinweb/pi-subagents/blob/v0.19.0/docs/rpc.md)、[Workflow 文档](https://github.com/tintinweb/pi-subagents/blob/v0.19.0/docs/workflows.md)、[evo 协议](https://github.com/evo-hq/evo/blob/v0.8.0/plugins/evo/skills/optimize/SKILL.md)、[evo 选择策略](https://github.com/evo-hq/evo/blob/v0.8.0/plugins/evo/src/evo/frontier_strategies.py)。


Pi原生能力核查依据：[compact追加与上下文构建](https://github.com/earendil-works/pi/blob/v0.84.2/packages/coding-agent/docs/compaction.md)、[session_before_compact](https://github.com/earendil-works/pi/blob/v0.84.2/packages/coding-agent/docs/extensions.md#session_before_compact--session_compact)、[getAgentDir](https://github.com/earendil-works/pi/blob/v0.84.2/packages/coding-agent/src/config.ts)。上述链接是源码/文档依据；实际已运行的组合测试和未覆盖范围以docs/TESTING.md为准。

## 12. 尚待讨论的产品边界

预算耗尽已确定走pause并通知Researcher，Reviewer后续已确定普通compact。剩余用户入口是如何显式增加／移除运行中任务预算；内部已有update_budget及持久事件，但具体slash命令／文件输入形式尚未确定，不能借config reload修改任务限制。

### 会话查看与人工输入

- /evoresearch compact [researcher]、CLI及HTTP人工compact只允许Researcher；普通Worker/Reviewer自动compact保留。
- TUI F2 Researcher输入：Enter忙时steer，Pi配置的follow-up键queue；Ctrl+T恢复thinking显隐，F10切换输入／浏览，编辑键优先于面板功能键；compact独立调度，新输入等待compact完成后调用原生prompt。
- F3 Worker、F7各次Reviewer；F9在历史和Pi buildContextEntries得到的保留上下文之间切换。Dashboard提供同样视图。
- session-log按历史水位读取JSONL，每页100条，从最新页向前加载；按review_id绑定原会话文件，不能误读后来重审的会话。基础system prompt作为原生custom entry记录，不镜像JSONL，不承诺捕获逐请求插件转换。
