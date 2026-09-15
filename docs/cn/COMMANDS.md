# 研究工具与 Pi 命令

首次使用请先看[使用指南](USAGE.md)，其中包含准备项目、启动研究、TUI 快捷键及 dashboard 操作。本页列出完整命令与 Agent 工具协议。

## Agent 工具

角色身份、Research ID 和请求 ID 由运行层绑定。每个 Worker 对应一个 proposal、独立 worktree 和会话。

| 调用者 | 工具 | 作用 |
|---|---|---|
| Researcher | `launch_worker(parent_worker_id, assignment)` | 直接传 Markdown，包含 proposal 及执行安排；接受后固定内容，自动保存 assignment.md，返回新 worker_id/status，异步创建并启动 Worker |
| 研究角色及 Subagent | `list_workers(filters?, sort?, limit?, cursor?)` | 从 SQLite 返回简要 Worker 清单和 Git/实际执行信息 |
| 研究角色及 Subagent | `get_worker(worker_id, as_of?, cursor?)` | 详细状态、完整委派、指标、文件/会话引用，以及分页审查和运行历史 |
| 研究角色及 Subagent | `get_result_frontier(cursor?)` | 单目标全部并列最好结果，或多目标完整 PF；不替 Researcher 选父代 |
| Researcher | `refresh_researcher(handoff_path)` | 读取交接 Markdown 并重建 Researcher 上下文，不中断 Worker |
| Worker | `request_review()` | 审查实际工作区，包括未提交和新增文件；不要求事先 commit 或写报告 |
| Worker | `complete_worker()` | 读取已提交的 report.md 和 result.json，校验原始测量、实现版本和均值；成功返回报告路径，失败返回可修正的错误 |

parent_worker_id 指向同 Research 已完成 Worker；传 null 使用任务 base_commit。每次都创建独立 Worker/worktree，并在新 worktree 中检出新分支 evo-<worker-id>。assignment 是 Markdown 文本，不是文件路径；运行层保存唯一委派记录 evo-<worker-id>/assignment.md。proposal 描述方法，Execution 段可写具体资源及执行安排，框架不解析硬件配额。handoff_path 仍是交接文件路径，相对 Research 目录解析。

## 列表与详情

list_workers 默认包含全部状态，按创建时间倒序，每页30项；limit 范围1–100。filters 支持 status 数组、parent_worker_id、ancestor_worker_id、text 和 primary 数值条件，条件取交集。parent_worker_id 省略表示不限，null 表示从初始代码直接创建。ancestor_worker_id 查询全部后代，不含自身。text 查询委派文本和已登记错误，不扫描日志。sort 按 created_at、completed_at 或指定 primary key，支持 asc/desc，缺失值置后、ID稳定决胜。

每个列表项只有 worker_id、title、parent_worker_id、status 和三个 dict：

| 分组 | 字段 |
|---|---|
| git | worktree、branch、parent_commit |
| latest_run | number、status、commit；尚未执行为 null |
| result | commit、primary；尚未正式完成为 null |

外层返回 items、total、as_of_seq、next_cursor。信息来自固定版本的数据库记录，不逐个读取工作区 HEAD。按单个主指标排序并设置 limit 可取 top-k；多目标 PF 用前沿工具。

get_worker 返回 worker 和分页 items。worker 包含完整委派、代码引用、最终 primary/auxiliary、报告/结果/原生会话路径及详细状态；不返回内部认证、派发配置副本。items 是 review/evaluation 记录，每页30项。as_of 可使用列表的 as_of_seq；cursor 保持同一次查询的历史版本。Explore 按路径或 commit 读取报告、代码和日志，工具不内嵌完整日志或会话。

## 实现、审查、实验与完成

```text
实现 → request_review → 修复并重审 → 通过后 commit → 普通 Bash 实验
                                                   ↓ 失败
                                        查日志、修复；代码改变则重审
                                                   ↓ 有效测量完成
                             写 report.md、result.json → commit → complete_worker()
```

审查绑定工作区内容指纹，实验前核对已提交实现与审查内容一致。Reviewer 从 Researcher 派发时固定历史构建上下文，此时才进行首次特殊 compact；后续使用普通 compact。审查不评价最终分数，不依赖实验报告。

Bash 使用任务入口命令，或在命令前独立一行写 `# evoresearch: full`。代码分配 run-1、run-2 等目录并设置 EVORESEARCH_OUTPUT_DIR；项目脚本写每次 metrics.json，失败编号不回收。运行失败不会自动结束 Worker。

Worker 最后根据 run 数据生成 result.json，字段固定为 primary、auxiliary、selected_runs。只使用最后一次实现修改之后的全部成功正式运行；主指标与完整数值辅助观察取算术均值，其他观察可归纳。失败、中断、状态不明和旧实现成绩不能计入，代码改后再改回也不能复用更早测量。报告和记录提交不算实现修改。

complete_worker 检查文件已提交、选择的 run 完整且有效、原始指标未改变、代码与审查一致，并重新计算均值。误差只容许浮点计算舍入，不接受挑选最好成绩或伪造值。失败返回 Worker 修正，不改变完成状态。PF、top-k 和界面使用框架重新计算并保存的均值，避免各 Worker 的浮点舍入差异影响排序。

## 用户命令

check/start/attach及未连接时的config查看不要求当前研究；config reload --global作用于共享框架配置，其余操作作用于当前已连接的研究。带空格的任务路径使用引号；未连接时提示 attach，不猜测目标。

| 命令 | 行为 |
|---|---|
| `/evoresearch` | 已连接时打开 view，否则显示帮助 |
| `/evoresearch help` | 显示命令及当前研究 |
| `/evoresearch check <task.md>` | 只读检查任务、绝对仓库路径及固定 commit；不安装、不运行实验 |
| `/evoresearch start <task.md>` | 保存任务，使用指定 base_commit 创建并启动新研究 |
| `/evoresearch attach <research-id>` | 连接已有研究；需要时重建 Supervisor，保留原运行或暂停状态 |
| `/evoresearch detach` | 解除界面连接，后台继续 |
| `/evoresearch view` | 查看演化树、指标及Researcher/Worker/Reviewer会话，并与Researcher对话 |
| `/evoresearch dashboard` | 打开当前研究的本地网页 |
| `/evoresearch config` | 查看配置有效值、来源与待应用差异；未连接时查看当前项目预计值 |
| `/evoresearch config reload` | 重读当前研究的框架配置；LLM上限作用于后续领取，模型/context供新角色使用，不改任务预算 |
| `/evoresearch config reload --global` | 显式更新共享LLM上限及全局默认值，不替其他研究更换模型 |
| `/evoresearch compact [researcher]` | 只对Researcher请求特殊压缩，忙时等待完整操作结束；不接受Worker ID |
| `/evoresearch pause` | 通知Researcher停止提交新proposal并关闭接收入口；已接受Worker照常开始或继续并收尾 |
| `/evoresearch budget <task.md>` | 显式重读同一任务的限制；研究目标、proposal策略、seed、范围与评估协议必须保持一致，累计预算不清零 |
| `/evoresearch resume` | 恢复暂停中的或已暂停的调度；保留预算与首次启动时间，仍超总预算时不恢复新派发 |

pause后已有Worker收尾期间显示“正在暂停”，收尾后“已暂停”。已接受但还在排队的Worker也继续执行；暂停不冻结OS进程或取消实验。首版移除全研究stop命令及对应强制终止按钮。attach和故障恢复不擅自解除暂停。

max_walltime支持12h、43s、1h30min、2d、1month、1y；m为分钟，M为月。月按30.44天、年按365.25天换算，是固定经过时间。任务max_workers、max_proposals、max_walltime都可省略／null，已填写的限制按OR判断。Worker容量满时等空位；总proposal或时间到限时按pause处理，并给Researcher发消息，已有Worker继续。追加或移除耗尽预算必须显式记录，resume不能把已用预算清零。关闭view或浏览器只断开界面；退出持有研究的整个Pi会停止Agent和实验，保留中断记录。

## 在 view 中与 Researcher 对话

默认前台仍是普通 Pi 会话。start/attach只增加摘要；view默认看Population。Researcher与Worker拥有独立会话，和管理器一起运行在当前Pi进程；查看它们不新建Agent，也不迁移会话。

在 `/evoresearch view` 中按 **F2** 打开Researcher，**Enter** 发送，忙时走steer；Pi的follow-up快捷键发送queue（Linux/macOS默认Alt+Enter，Windows/WSL默认Ctrl+Q，遵循用户配置）。queue等当前工作结束，steer在Pi允许的边界交付，不强杀正在执行的shell。Ctrl+T用于显示／隐藏thinking。面板外的普通编辑器仍与原来的Pi会话对话。

Researcher页输入 `/compact [压缩提示]`，或在面板外执行 `/evoresearch compact`，均请求Researcher的定制压缩；它不受queue／steer模式影响，也不会刷新或重启Researcher。压缩期间的新输入等压缩完成后再交付。Worker和Reviewer不提供人工compact入口，后续超窗压缩仍由Pi自动处理。

本机Researcher页通过原生 `AgentSession.prompt()` 接收输入，支持queue/follow-up、steer、已加载插件命令、input hook、skill和模板展开，并提供文件路径补全。未适配的内置命令（如/model、/reload、/quit）明确报错，应回普通Pi编辑器执行，不会当作文本发送给模型。Worker和Reviewer页只读。

另一Pi进程连接时，普通文本经持久收件箱交付，/compact有明确适配；其他slash命令拒绝执行。本机直接输入由Pi保存原生对话，尚未进入额外的数据库接收/确认协议；不能宣称每条人工输入都有跨崩溃的独立投递确认。

本机视图可使用插件工具渲染及选中会话的对话框、widget；完整限制见[插件共存](SUBAGENTS.md#如何与其他插件共存)。关闭视图恢复宿主输入，不取消研究；暂停时聊天也不自动恢复派发。

## 准备任务

准备任务使用 `/skill:prepare-evoresearch` 或自然语言，可同时指定目标仓库和一份领域准备指南Markdown。skill默认先建准备分支，改造项目和实验脚本、验证并提交代码，再生成及提交research.md；准备完成不自动启动研究。实现协议见 [PLAN](PLAN.md)，界面见 [UI_PLAN](UI_PLAN.md)。

## 会话查看

TUI：F1选择Worker，Enter/F3查看Worker，F7查看该Worker的Reviewer，↑↓切换各次审查。F2查看Researcher。会话页F9切换完整历史／保留上下文，F8加载更早记录，PgUp/PgDn滚动，Ctrl+End追尾。Researcher需先按F10进入浏览状态，再次F10回到输入；输入时这些按键保留Pi编辑行为，Ctrl+←/→也不再用于切页。三个角色会话页均支持Pi配置的工具展开（默认Ctrl+O）及thinking显隐（默认Ctrl+T）。完整操作及按键优先级见[使用指南](USAGE.md#3-使用-tui)。Population页用↑↓切换Worker，顶部优先显示其完整主指标和辅助观测；PgUp/PgDn仅滚动详情，Ctrl+Home/End跳到首尾。窄窗口也保留选中位置附近的列表，不必穿过整棵树才能找到指标。

Dashboard：Researcher页、Worker的Session页、Review页每次审查下的Reviewer session均有Session history／Retained context切换及加载更早记录按钮。展开审查会话时才读取记录。

历史直接读取Pi原生JSONL；保留上下文通过Pi的compact规则还原摘要和保留消息。基础system prompt也保存为原生会话的custom entry并可查看，不另建会话副本。未记录的旧会话明确显示缺失，不用当前prompt冒充历史。这里不是逐次LLM请求抓包，不包含插件每次请求临时改写后的完整请求。历史时点限制同时作用于会话及审查记录。
