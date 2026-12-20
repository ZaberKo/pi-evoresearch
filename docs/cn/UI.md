# TUI 与 Dashboard 架构

[文档入口](README.md) · [数据设计](DATABASE.md) · [上下文与历史](CONTEXT.md)

操作步骤和按键见[使用指南](USAGE.md)。本页说明界面数据的含义、实现方式和边界。

## TUI 页面结构

Agents 页显示当前角色委派，Researcher 下方列出未结束的 Worker。Worker 正在请求审查或有活跃的审查时，其下方显示 Reviewer。所有 Worker 同层显示，结束后移出树，已打开的会话可以继续阅读。Population 和 Agents 均在同一行显示 Worker ID 与状态，提案说明另起一行。fullscreen 下也可点击描述行打开会话。

Enter（fullscreen 下也可点击）打开 Agent 的全屏会话，Esc 返回原页面。Population 也可打开历史 Worker 和审查会话，因此不再设置独立 Worker、Reviewer、Activity 或 Inbox 页。会话复用 Pi 的消息和工具输出组件，pi-subagents 的信息在所属会话中显示。面板直接复用 Pi 原生工具名、参数显示、结果预览与折叠，不改写发送给模型的工具结果，也不在前台加载插件的自定义 renderer 或 widget。

工具结果以 Pi 插件处理后写入会话的最终内容为准；实时显示会更新同一工具组件，使其与重新打开的历史记录一致。

面板通过 Pi 的 `Focusable` 接口将焦点传给当前输入组件；只有正在编辑的 Researcher 输入框或 Population 筛选框显示输入光标。失去焦点、进入浏览或关闭面板时取消输入光标，恢复焦点时保留草稿和筛选内容。编辑按键与插件快捷键由原生 `CustomEditor` 分发。

Settings 只读展示任务限制、启动时的 Pi 模型默认值、角色覆盖、模型请求并发、当前 attachment 的 Dashboard 设置以及启动时的配置来源。

## Population 与代码继承

TUI Population 将 baseline 和全部 Worker 平铺显示，Worker 按创建时间排序。列表右侧按条目显示可见范围，Baseline 计为一个条目。Baseline 后的 `commit` 是基线代码的 Git 提交哈希缩写，详情显示完整值。Worker 详情顶部固定显示 ID 和状态。正文超出可见区域时，右侧显示当前行范围。

代码继承树只在 Dashboard 展示：根节点是已测 baseline；其他节点各对应一个 Worker。连线按 `parent_worker_id` 表示代码继承，null 连向 baseline。Researcher 的派发、Reviewer 和 Subagent 调用不形成代码父代。

Dashboard 树从左到右按代码继承代数排列。Baseline 是第 0 代，直接继承它的 Worker 是第 1 代。同代 Worker 可以在不同时间运行和完成。文本搜索、**Active branches** 和 **Frontier branches** 保留匹配 Worker 及其祖先，各列按创建顺序向上排紧。**All workers** 下手动折叠会保留各节点的布局位置，方便展开后继续浏览。Worker 修复或增加 run 不新增节点。选择一个节点不会改变 Researcher 的派发策略。

- **Text** 只在 Worker 条目显示的提案描述中查找文本，忽略大小写。按 `Enter` 提交搜索，Dashboard 也可点 **Search**。TUI 用 `Ctrl+F` 打开输入，提交成功后关闭输入，按 `Esc` 清除文本筛选。
- **Metrics** 支持 `loss <= 0.2 && (latency_ms <= 30 || !(memory_mb > 500))` 这样的条件。用 `==` 判断相等，含标点的指标名加双引号，例如 `"mAP@0.5" >= 0.8`。只读取已完成 Worker 的正式结果，支持数值主目标和数值辅助观测。Dashboard 按当前回放时点计算，只展示匹配的 Worker 并保留它们的代数。Baseline 始终作为参照显示。
- Dashboard 点击 **Metrics**，输入指标名时可从提示中选择，也可用 `↓` 浏览、`Tab` 补全。TUI 按 `Ctrl+F` 后用 `Shift+Tab` 切换到 **Metrics**，按 `Tab` 补全。按 `Enter` 应用条件，语法有误时保留上一次已应用的筛选。`Esc` 先关闭补全，再放弃草稿。清空条件后按 `Enter` 即可移除筛选，Dashboard 也可用输入框中的清除按钮。
- 每次提交 **Text** 或 **Metrics** 搜索都先重新读取研究快照，再由界面用 JavaScript 在快照中的 Worker 列表上筛选。实时模式读取最新快照，Dashboard 回放时加载当前选中的历史时点。修改输入文字只更新草稿。快照随实时更新或回放位置变化时，界面用已提交的条件重新筛选。

Worker 状态与结果优劣分开：审查反馈供 Worker 判断和修复，completed 表示结果已正式接受。未完成结果不参加排名；baseline 参与比较但不增加已完成 Worker 数。分数变差仍可完成并作为父代。

实时视图用 “Waiting for experiment”（TUI：waiting for experiment）区分等待执行与正在运行实验，不额外增加 Worker 生命周期状态。等待队列属于实时信息，不混入历史时点。

## 指标展示

TUI Population 使用全宽列表，↑/↓（fullscreen 下也可单击）选择 Baseline 或 Worker，Enter 打开详情，Esc 返回并保留列表位置。列表与详情都占满页面可用高度，标题和分隔线固定，长内容可换行滚动。Ctrl+Home 跳到并选中 Baseline，Ctrl+End 跳到并选中筛选后的最后一个条目。列表按完整条目排版，选中项会完整显示在屏幕里。PgUp/PgDn 翻到相邻一屏并选中第一项。fullscreen 下也可用滚轮逐项选择。放不进一屏的条目在列表中显示简要信息，按 Enter 查看完整详情。详情中 ↑/↓ 逐行滚动，PgUp/PgDn 翻屏，Ctrl+Home 和 Ctrl+End 跳到正文开头和结尾。当前应用的筛选条件显示在标题中。Worker 详情按 `c` 打开其会话，按 `r` 打开审查历史；退出会话返回详情。详情先列 Primary objectives 及 ↑ maximize / ↓ minimize，再列 Auxiliary observables（声明了方向的数值观测同样标注）。文本换行、JSON 缩进；零、false 和 null 保留实际含义，缺失值表示未测量。列表摘要可能舍入并标 `≈`，详情使用完整值。

Dashboard 的 Baseline 与 Worker 详情共用指标列表：每行一个指标，名称在左、完整值在右；主目标和辅助指标使用各自的主题颜色，均用 `↑ maximize / ↓ minimize` 表示已声明方向，未声明方向时不推断。点击数值指标整行或用键盘切换选择，选中背景覆盖整行，雷达图显示在列表下方。选择在当前 Dashboard 中保留，切换候选、关闭详情或切换页面后继续使用；不影响 Results 页的独立选择。当前候选缺少某项数值时，仍可保留该轴，图中留空，不当作零。对象和数组默认折叠，可展开查看完整数据；缺失值、null、false 和零保持各自含义。

Dashboard 侧栏依次为 **Agents → Population → Results → Activity → Settings**，默认进入 Agents。完整研究 Markdown 和运行统计只放在 Agents，其他页直接显示各自内容。已送达的通知直接显示在 Researcher 原生会话中，不再另列 Notification history。尚未送达的消息显示在对话末尾，以 Pending delivery 标明它们尚未进入上下文；查看网页不会确认或消费通知。压缩掉的原文可切换 Full History 查看。

Agents 使用与 Population 相同的 React Flow 画板，支持缩放、平移和缩略图。默认显示当前委派：Researcher → 未结束的 Worker → 正在审查的 Reviewer；Worker 同层排列，不按代码继承关系嵌套。勾选 **Show finished Workers** 可加入最近保存的 100 个已结束 Worker 及其审查节点。画板右上角显示省略的 Worker 数，窄屏在列表上方显示同一数字；从其他页面打开更早的会话时，临时加入对应分支。两种画板都支持聚焦节点后按 Enter／Space 打开会话或详情，节点内的后代折叠按钮保持独立键盘操作。节点结构变化时重新适配画板视野，普通状态或消息更新不重置视野。

Researcher 节点直接显示其状态：`starting` 初始化，`running` 处理输入（包括输入准备、模型推理、工具执行和压缩），`idle` 等待输入或通知，`api_error` 因模型请求错误等待恢复，`failed` 内部故障，`stopped` 已停止。主动 refresh 在原实例中执行。全局 pause 不覆盖角色原阶段，只阻止新模型请求；通知进入 inbox 也不会唤醒暂停或 API 等待的角色。Worker 的 API 错误优先于实验排队标签，实验当前状态由 Evaluation 单独显示。Reviewer 的 `api_error` 仍是未结束审查，`completed` 才表示审查结束，通过与否由独立结论表示。

TUI 和 Dashboard 的 **Research time** 累计当前派生路径上的各段研究时长，略过 stop 到下次 start 之间的空档。每段从其创建时开始，正常 stop 以 SQLite 的 `supervisor_runtimes.data.exit.recorded_at` 为结束时间，包含资源收尾。强杀恢复时，使用最后一个业务事件或原生会话（含 subagent）中较晚的可信活动来估算结束时间，保存到该实例的 `supervisor_runtimes.data.last_activity_at`。取证在等待旧进程收尾前完成，不将后来检测、取消或修复记录的时间算进估算。会话不可读时使用最后的业务事件。回放到一段研究的起始事件时只显示此前各段的累计时长。该段开始运行后计到选中事件，停止后计到记录的结束时间。回放强杀后补记的事件时，时长以最后可信活动为上限。**walltime 预算**始终按当前阶段计算，暂停时间计入该预算。每次实验的实际耗时另在 Runs 查看。

宽且足够高的桌面窗口中，Agents 的统计卡片采用紧凑排版，画板使用剩余高度，默认收起研究说明时无需滚动即可看到整个画板；较小窗口或展开研究说明时允许页面滚动。Agents 和 Population 在宽屏下使用主栏可用宽度，画板与底部回放条沿同一页边距对齐。Population 画板按窗口剩余高度伸缩，给标题、筛选、图例和回放条留出空间。窗口太矮时页面可纵向滚动。两页的节点宽度一致，首次适配及“适配全部”均不超过 1 倍缩放。展开较多已保存的 Worker 时，Agents 先展示顶部的委派，仍可通过缩略图浏览或适配全部。

Population 当前筛选后至少有 500 个可见 Worker 时，桌面画板启用大图绘制。缩放低于 0.12 倍时用简化方块显示整棵树，绿色方块表示 Baseline、前沿节点或当前选中的节点。放大后只绘制视野内及附近的完整卡片。图例中的普通线表示代码继承，强调线表示选中节点的祖先路径。

点击节点在侧边打开会话，默认查看 **Context**，可切换 **Full History** 并分页。前者是 Pi 压缩后保留的消息，后者包含压缩前的原生会话记录；都不代表逐次 API 请求的完整输入。只有 Researcher 提供输入，通过 `/compact [说明]` 调用压缩；停止、历史查询、断线等只读条件下输入和发送控件置灰。研究暂停或 Researcher 不可用时清空未发送文本。Worker、Reviewer 只读；Reviewer 可按审查轮次切换会话，并展开相应反馈。每次真正开始的 `request_review()` 对应一轮；复用同一 Reviewer 也会新建一轮，轮询结果不增加轮次。侧边栏标题显示真正的 Reviewer ID；审查信息区提供关联 Worker 的会话入口、被审查的 commit，以及完成后的批准或要求修改结论。轮次选择器只列轮次与时间，反馈独立折叠；切换轮次后重新收起，避免误认上一轮反馈。打开默认节点时显示最新一轮。复用 Reviewer 保留之前的上下文，继续使用所有角色共用的最近消息分页，不按审查轮次另作折叠；查看历史轮次时，内容截止到该轮保存的会话位置，不显示后续轮次。

Population 的 Baseline 与 Worker 详情和 Agents 会话使用相同的窗口右侧抽屉，覆盖页面，不挤压画板；窄屏占满窗口。标题、页签及底部操作固定，中间内容独立滚动，Esc 或关闭按钮收起详情。Worker 的 Code parent、Parent commit 和 Final commit（尚未交付时显示 Not delivered）固定在页签上方；最终提交保存提交的报告与结果，run 卡片的 Code commit 是该次实验使用的代码版本，Output commit 是程序保存该次输出的提交。Runs 从各 run 的输出提交读取已保存日志，干净回退后仍可查看；没有输出提交的失败 run 只能读取仍在磁盘上的日志，删除后显示不可用。Worker 详情保留 Metrics、Assignment、Report、Result、Runs；不再放 Diff、Review、Session 页签或 Reviewer history 按钮。**View Worker conversation** 跳到 Agents 打开该 Worker，审查记录从其会话或 Agents、Activity 进入；即使 Worker 已结束，也会把所选历史分支临时加入画板。关闭会话后恢复当前委派显示。代码继承关系只在 Population 的演化树展示。

Runs 按 run 编号依次显示独立卡片，包含状态、耗时、代码提交、输出提交、命令和输出目录；结果采用的 run 标记为 Selected。每张卡片自带默认折叠的 Execution log，展开时才加载对应 evaluation 的日志，多个日志可以同时展开。Result 页签顶部显示该 Worker 的 selected_runs 累计耗时及全部 runs 累计耗时（包括失败 run）。耗时按 finished_at − created_at 计算，包含启动，不含排队等待和输出归档；未结束或缺失记录的耗时明确标注且不计入合计。合计是各 run 时长之和，不是研究经过的墙钟时间。

Activity 展示当前选中事件已有的 Worker、实验和审查记录。**Experiment runs** 和 **Reviews** 各自从最新记录开始，每页 15 条。每条记录以提案描述为标题，下方显示 Worker ID 和实验状态或审查结论。当天的记录只显示时间。审查条目链接到 Agents 的对应 Reviewer。

### 页面地址

使用 React Router 的浏览器路由：`/agents`、`/population`、`/results`、`/activity`、`/settings`。根地址跳到 Agents。打开会话使用 `/agents?agent=<target>`（Researcher 为 `researcher`，Worker 为 ID，Reviewer 为 `reviewer:<worker-id>`，具体审查为 `review:<review-id>`）；打开候选详情使用 `/population?worker=<worker-id>`，baseline 使用 `worker=baseline`。浏览器前进、后退与刷新保留这些选择。认证 fragment 保存到当前标签页的 sessionStorage 后移除，不写入后续页面地址。

### 记录历史的范围

历史游标作用于所有页面，因此 **Recorded history** 是固定在主栏底部、贯穿整栏的全局栏，不属于某个页面，提供非 Live 状态下的播放／暂停。回放按实际经过的时间推进目标序号，默认 50 events/s，速度图标可展开 1–100 events/s 的整数滑条，播放中也可调整。该单位表示时间轴推进速度；加载跟不上时跳过中间画面，不保证每个事件都展示。历史请求最多一个在途，返回后显示快照并请求最新目标，不积压逐事件请求；加载期间保留已有画面。暂停或拖动会停止自动推进，并加载所选序号；加载失败会停止回放。播放终点固定为点击播放时的最新序号，到达终点后等待终点快照显示完成，仍保持历史只读模式。拖动滑块或返回 Live 会停止回放。底栏始终保持单行、相同高度和轨道尺寸。左侧等宽位置在 Live 时显示状态标记，在历史模式变为 **Back to live** 按钮（无障碍名称为 Return to current state）。中性色的播放／暂停和速度表图标始终可见，Live 时两者均置灰禁用。悬停速度图标可查看当前速度，点击后在浮层中显示数值和滑条，底栏不再显示速度文字。右侧始终标注 Event，历史轨道使用琥珀色。Population 画板高度会扣除底栏高度，桌面尺寸下画板不会被底栏遮住。

拖动滑块时，客户端同一时间只保留一个历史快照请求，完成后直接读取最新的游标位置，不会每步中止上一个请求而导致拖动全程拿不到结果。新快照返回前，页面继续显示上一份快照，不隐藏内容，也不设为 `inert`；序号旁的小转圈表示仍在加载。候选产物与会话向前更新时可保留已验证的较早内容；向后查看时清除晚于当前事件的内容及 System prompt，不把未来资料显示为过去。切换 Worker、分区、run 或会话时也不借用其他对象的正文。

事件能重建 Research、Worker、审查、实验与通知的持久化状态。会话依据原生记录 ID 读取，实验日志展示该时点已经结束运行的日志，停止后中断的实验则尽力提供仍存在的日志，报告和结果依赖已提交的证据；文件仍需可读。LLM 实时占用、实验等待队列、TPS、尚未落盘的输出及每次请求临时变换的模型上下文都不在完整回放范围内。历史视图清空实时读数；停止后的当前视图同样清空占用、等待队列和 TPS。因此这里是“记录历史”，不是完整运行现场重放。

| 展示内容                                                | 运行中当前视图                              | stop／异常恢复后的当前视图                     | 历史回放                                                         |
| ------------------------------------------------------- | ------------------------------------------- | ---------------------------------------------- | ---------------------------------------------------------------- |
| Research／Worker／Reviewer 状态、结果、提交、审查、通知 | 当前持久状态                                | 保留完成记录，未完成部分补中断信息             | 所选事件的持久状态，运行标记不播放实时动画                       |
| Research time                                           | 浏览器当前时间减创建时间                    | 正常结束时间；异常退出用最后可信活动估算并标注 | 事件时间；已停止的历史使用该实例的结束时间                       |
| 总 tokens、缓存命中率                                   | 原生用量累计                                | 从保存的原生记录汇总                           | 运行中的帧按事件范围累计；停止后的最后一帧保留完整已落盘用量        |
| Run 耗时                                                | 已完成 run 的实际记录；未结束不伪造完成时间 | 保留实际结束记录；中断且未确认结束时留空       | 该事件已经保存的实际时间                                         |
| 模型、thinking、上下文占用、System prompt、会话         | 当前角色及已登记原生分支                    | 保存的原生分支；缺失内容提示不可用             | 该事件登记的记录 ID 与分支                                       |
| LLM 活动／排队数、实验等待队列、TPS、正在压缩           | 实时读取                                    | 清空                                           | 清空，不尝试恢复                                                 |
| 实验日志                                                | 展开时读取并刷新，不产生历史事件            | 展开时尽力读取剩余日志，不轮询                 | 完成日志；停止且结果未知时可读取剩余日志，不提供运行中的日志片段 |
| 连接提示、主题、筛选／指标选择、页签、滚动              | 当前浏览器状态                              | 当前浏览器状态                                 | 保持用户选择，不从事件恢复；切换会话时重置分页                   |

进入历史回放时，Dashboard 会清空尚未发送给 Researcher 的消息。返回 Live 后不会恢复这份草稿。

后台连接通知带有当前事件序号。客户端不会将旧序号的实时信息合并到新状态，也不会让较慢的旧快照响应将停止后的界面重新显示为运行中。Researcher 和 Worker 的已记录错误同样在其会话侧栏展示；尚未创建会话的新审查不借用上一轮 Reviewer 的对话。最新审查按记录顺序选择，同毫秒或系统时钟回拨不会改选旧轮次。

结果图在首次绘制前测量容器宽度，再通过 ResizeObserver 随容器变化更新 SVG。字体保持 12px，平行坐标轴多时可横向滚动。刻度数值按可用宽度缩短，必要时用科学计数法，悬停可查看原始值。较窄的散点图在横轴显示两端刻度。

Results 从上到下依次是 **Chart metrics**、主图和 **Research Frontier**、**Metric progress**。指标选择作用于整页，可以混选主目标与数值 auxiliary，默认全部 primary。图中的指标按规范中的 primary、auxiliary 顺序排列。宽屏将主图和 Research Frontier 并排显示，窄屏先显示主图，再显示列表。切换选中的指标数量时，散点图和平行坐标使用相同的自适应画布高度。

指标标题、坐标轴标签和悬浮卡片统一用薄荷绿表示 primary、紫色表示 auxiliary，并用 ↑ / ↓ 标明已声明的优化方向；未声明方向不加箭头。趋势线沿用指标类别颜色，前沿散点的颜色仍表示是否属于展示前沿。悬浮卡片每行一个指标，名称与数值左右排列，长数值显示简写、悬停数值可读完整值。默认的 **Navigate** 模式下，鼠标点击数据点不固定选中。卡片出现时淡入，详情按钮打开 Population。

- **Best measured results** 在勾选一项时显示单轴散点，勾选两项时显示二维散点。薄荷绿标出 Research Frontier 中的结果，灰蓝表示其他候选，玫红点是 baseline，绘制在其他结果之上。两轴都有优化方向且前沿有至少两个不同坐标时，虚线连接同一组前沿结果。零项时提示至少选择一项。没有配对测量时提示无数据。视野内越密集，圆点越小且越透明。浮动简介包含提案、状态和所选指标，详情按钮打开 Population。
- **Parallel coordinates** 在勾选三项及以上时出现在主图位置。每项指标对应一条轴，折线展示 Research Frontier 中的结果。Baseline 可另外绘制作为参照。
- **Research Frontier** 用当前 Live 或回放帧里的结果，按所有勾选的 min/max 指标计算前沿。候选需有每个参与排名的指标测量值。没有方向的指标仍可展示测量值。每行显示提案、Worker ID 和指标，点击整行直接打开 Population 详情。长列表在卡片内部滚动。`get_result_frontier` 和 Population 的前沿标记按任务声明的主目标计算。
- **Metric progress** 为每个勾选指标单独显示一张图。卡片按 Results 主栏的可用宽度自动排布，宽屏可显示多列，窄屏单列。声明 min/max 的指标显示历史最好值阶梯线，未声明方向的观测连接实际测量点。横轴可切换经过时间和有结果的 Worker 数，Baseline 位于 0。缺失辅助测量时，其他结果保留其完成序号。
- **雷达图**：在 baseline / Worker 详情中点击指标行选择至少三个指标，选择由 Population 共用并保留，独立于 Results。图位于指标列表下方，baseline 固定在由内向外第二圈，即半径 50%；相对 baseline 更好向外、更差向内。不显示范围数值标签，悬停点可读实际值。

平行坐标和雷达图按 spec `directions` 归一化：min 越小越向上／向外，max 越大越向上／向外；未声明方向的辅助轴向上／向外仅表示更大。缺失或非数值不补零、不转成数值轴。某轴没有 baseline 测量时，雷达图该轴回退到实测范围，第二圈不表示该轴有 baseline 证据。

雷达图尺度以 baseline 为中心，对称覆盖已有结果偏差，并给 baseline 绝对值的 10% 留作最小尺度；已有最大偏差通常位于半径 10% 或 90%，留出两侧空间。这样支持零值、负值和双向变化，而非使用不适合负值的直接比值。平行坐标和雷达图的尺度在当前视图内固定，超范围用琥珀色标记。平行坐标用工具栏的四角按钮恢复全图并按当前事件重算尺度，雷达图用 **Reset ranges to this frame** 重算，baseline 仍在 50% 位置。

Results 顶部的 **Shortcuts** 展开图表操作说明。每张趋势图、前沿散点图和平行坐标图独立控制视野，两种模式都可用滚轮缩放。

- **Navigate** 是默认模式。拖动平移，Shift + 拖动放大到框内。
- **Select points** 中，拖动框选并替换当前选择，Shift + 拖动追加框内结果。单击选中一项，Shift + 单击添加或移除该项。按住空格拖动可临时平移。

正在拖框时，Esc 取消这次拖框并保留已选结果。平时按 Esc 清空鼠标所在图表的选择，鼠标在图表外时则清空键盘焦点所在图表的选择。

在平行坐标图中，点击折线或顶点可选中整个结果，框选命中矩形内的顶点或穿过矩形的线段。普通结果以 50% 不透明度显示，悬停或键盘聚焦时提高到 72%，选中时提高到 88%。每种主题使用 64 色，按当前前沿顺序分配，超过后打乱顺序再用一轮。颜色取自 HoloViz Colorcet 3.2.1 的 `glasbey_dark` 和 `glasbey_light`，按半透明绘制时的背景对比和色差筛选并重排，并去掉与 baseline 玫红相近的颜色。工具栏的 **Baseline** 开关控制是否绘制 baseline，默认开启；baseline 用玫红虚线画在最上层，不论是否属于前沿。开关在切换指标后保持。[Colorcet 调色盘](https://colorcet.holoviz.org/user_guide/Categorical.html) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)

散点图和趋势图的选中点用主文字色（深色主题为白、浅色主题为近黑）填充并略微放大，外加一圈背景色描边，与前沿、其他候选和 baseline 的颜色区分。趋势图中的 baseline 同样用玫红标出。键盘聚焦结果后可用 Enter 或空格，配合 Shift 增减选择。图表工具栏固定显示选中数量、清空和 CSV 导出。切换工具时保留选择，清空与导出按钮根据当前选择状态启用。拖动历史进度条或返回 Live 时，保留手动调整的坐标范围。相邻的四角适配按钮恢复当前画面的自动范围。切换图的横轴类型或指标轴时会重新适配。

同坐标的测量结果共用一个标记。单图超过 2,000 个可见点时，屏幕上约 4×4 CSS 像素内的近邻也可能共用标记，放大后可分开查看。悬停或聚焦标记时，简介显示结果总数，可用两侧按钮或在简介内按左右键逐条查看和打开详情。框选按原始坐标计算，CSV 导出包含实际选中的结果。

顶部 **Export CSV** 下载当前画面的 Baseline 和全部已测结果，包含所选指标的原始数值。图表工具栏的 **CSV** 按钮下载该图选中的结果。回放到更早事件时，尚未出现的选中结果不计入当前数量或导出文件。

正式 PF 不负责判断任务正文中的其他接受条件；各目标历史最优值也可能来自不同 Worker，不能当成一个实际方案。图表不按雷达面积评分，也不计算超体积等汇总分数。

## 研究说明与 Markdown 文档

研究显示名取任务 YAML 的 `title`，省略时使用文件名。Worker 列表使用 `launch_worker` 单独提交的 `description`；程序不解析 Markdown 标题或 Goal 来生成这些名称。

Dashboard 的 Research instructions 展示完整研究 Markdown；assignment、Worker 报告和审查反馈也以文档阅读。网页通过 `react-markdown` 和 `remark-gfm` 渲染标题、列表、表格和代码块；`remark-frontmatter` 将 YAML 前置内容作为代码块完整显示，代码块和行内代码随当前主题显示，不把正文拆成一组由关键词推断的字段。

Agent 可用 `list_workers` 按任务和报告正文筛选。列表返回 Worker 摘要和正式结果，`get_worker` 提供 assignment 和 report 路径供按需阅读。[工具参考](TOOLS.md#list_workers)

## TUI 与 Pi 的关系

宿主管理命令使用 Pi 原生通知和选择窗口。`dashboard` 每次都显示完整 HTTPS 链接，重复执行复用当前服务；不自动打开浏览器。`check` 将已有研究信息、收尾警告和检查结果合为一条通知，避免 Pi 合并连续普通提示时覆盖前面的信息。`pause` 成功后提示已暂停新模型请求；`resume` 成功后提示恢复请求已接受，Agent 的后续状态可在 `view` 查看。命令报错使用原生错误提示，不显示成功通知。

交互式 `/evoresearch start` 根据 Pi 当前工作目录确定 Git 仓库，再读取其根目录的 `research.md`，成功后选定这项 Research，并直接打开 Agents 页面。面板通过 Pi 的 `ctx.ui.custom` 全终端覆盖层打开，各页占满终端，复用 Pi 的 CustomEditor、消息与工具输出组件、ScrollView 和 VStack，没有嵌套一套 InteractiveMode。ScrollView 负责滚动边界和跟随状态；VStack 负责固定区域的拼装与补齐。普通模式的 custom overlay 只接收宽度，因此保留一层显式高度适配，让两种宿主模式使用相同逻辑。窗口缩小时优先保留输入、状态栏及至少一行正文。Esc 依次关闭补全、退出输入或筛选、退出会话，最后从顶层页面返回宿主 Pi；研究继续运行。之后用 `/evoresearch view` 或 `/evoresearch` 再次进入。

Researcher 会话默认浏览，输入框置灰；按 Enter、Ctrl+N（fullscreen 下也可点击输入框）启用编辑。输入统一经 Supervisor 投递到 Researcher 进程，由原生 `AgentSession.prompt()` 处理，保留 input hook、skill/模板展开、无需交互 UI 的已加载插件命令及 queue/steer；命令补全信息从角色进程读取。编辑状态下 Enter 在忙时使用 steer，空闲时正常开始对话；follow-up 快捷键在忙时排队。面板实现多角色页面、Population 列表和导航；`/evoresearch pause`、`resume`、`stop` 等管理命令在宿主 Pi 输入框执行，未适配的 Pi 内置命令同样回宿主执行。

宿主 Pi 的 `/evoresearch` 命令补全与 help 分别说明 pause、resume、stop。pause 立即阻止三个正式角色的新对话和摘要请求，已发出的请求、工具和后台实验可以完成；消息输入禁用并清空草稿，不另外保留未发送文本。Researcher 的 API 错误和内部故障都暂停研究，保留错误原因。resume 恢复当前 API 等待角色并将研究设为 running；内部故障 Researcher 确认收尾后重新打开原会话，暂停中的初始化则继续。预算和 Worker 并发只限制新 Worker，不阻止已有角色恢复。stop 才取消角色和托管进程。完整边界见[命令参考](COMMANDS.md)。

Dashboard 的研究控制在运行时显示 Pause，暂停后显示 Resume；错误恢复仍使用同一入口。研究 paused 时可 Resume，包括 Researcher 正在 starting 的情况；恢复开始后显示 Pause，可再次暂停后续模型请求。历史和只读条件下控制仍禁用。`api_error` 显示错误原因和等待恢复提示，但它仍是当前角色，不归入已结束 Agent；Reviewer 会话继续连接，等待实验的标签不能盖住 API 错误。实验是否仍在执行由 Evaluation 记录决定。

输入时使用前台 Pi 的编辑按键；只读页和浏览状态由面板导航。面板显式使用 Pi 传入的按键表，让原生组件的提示与实际按键一致，关闭后恢复原按键表，不修改用户配置。`app.tools.expand` 默认 `Ctrl+O`，统一展开或折叠工具输出、压缩摘要、分支摘要和 skill 内容，底栏显示 expand／collapse；`app.thinking.toggle` 默认 `Ctrl+T`，切换思考块。对话正文目前通过键盘展开，鼠标只处理滚动。后台插件的快捷键、临时 UI 叠层、widget、header/footer/editor 不跨进程转发。角色本身始终以无交互 UI 模式运行，不因用户打开会话而切换执行方式。

TUI 对话默认显示当前分支的 Context，一次加载最新摘要和全部保留消息。标题行右侧单独显示 `[Context]` 或 `[Full History]`，在浏览时按 `c` 切换。Researcher、Worker 和 Reviewer 的标题下方固定一行 `Session:`，显示 Pi 会话文件路径。路径尚不可用时显示 `—`，宽度不足时优先保留文件名一端。Full History 包含该会话所有分支的记录，先显示最近一页，滚到顶部后继续往上翻会加载更早的记录，并保持阅读位置。

角色页使用两行状态栏，两行共用左右边距。第一行左侧显示输入模式和角色，右侧显示运行状态或审查结论，以及消息跟随状态。第二行左侧显示模型、`think:<等级>` 和上下文占用，右侧显示当前回复的 TPS。宽窗口带上下文用量条，70% 起用 warning、90% 起用 error 色。窄窗口按空间省略跟随状态、用量条、TPS 或排队消息数。状态栏使用 Pi 当前主题。

TUI 的现有快照轮询检测到连接失败时，保留已加载内容，显示 disconnected、清空 TPS、压缩状态及未发送文本，并禁用 Researcher 输入。临时断线恢复后可重新输入；后台退出或实例改变导致断线时，应返回 Pi 重新 `attach`，不会自动切换到另一种查看服务。

已结束 Worker 和审查读取保存记录。打开审查时，TUI 选中当前最新一轮；后续新建审查时保留正在查看的轮次。

TUI 与 Dashboard 对话状态栏采用相同数据口径：

- 活动会话的上下文用量直接使用 Pi 的 `getContextUsage()`，包含最近一次 API 用量及后续消息的原生估算，与 Pi 自身显示口径一致。保存的会话和历史回放只显示该时点最后一次有效 API 用量，不估算后来追加的消息；压缩、上下文编辑或切换模型后，旧读数失效，暂时显示未知。展示不改变 Pi 自动压缩的判断。
- TPS 表示当前这一次回复的输出 tokens / 耗时，耗时从回复开始事件到结束事件，包含等待首字的时间。生成过程中使用 Pi 对文本、thinking 和工具调用内容的估算，统一显示 `TPS: … tok/s`，不加近似符号；结束后使用 API 的输出 token 数校正，活动会话空闲时保留最近一次完成回复的速度；保存的会话、历史回放与停止后清空 TPS。没有有效用量或耗时则显示 `TPS: —`，不把整个会话平均值当作当前速度。虚拟模型路由后，实际模型名称、上下文窗口和 thinking 使用 Pi 的公开 routedModel 信息；历史按原生回复的实际模型匹配已保存的模型描述。
- 模型与 thinking、API 用量从原生会话分支读取。`evoresearch.session_display` 仅补存模型显示名和窗口大小等模型描述，不是 LLM 消息，不重复存储 token 用量，也不增加 SQLite 模型记录。回复速度只保存在角色进程内存，不写入 JSONL 或 SQLite；保存的会话接口只返回模型与上下文信息，实时接口另外提供 TPS 和压缩活动。
- 历史页遵守会话分支与原生记录边界，分页不改变读数。打开活动会话时，通过 Supervisor 读取角色进程报告的实时状态；关闭会话、查看历史页或研究停止后不使用实时读数。

状态行始终限制在终端宽度内。返回宿主 Pi 后不显示 evoresearch 常驻 widget 或 footer 状态，也不为这些展示轮询研究；宿主已有 footer 插件保持原样。

页头显示研究标题和状态，下一行显示页签、Researcher 状态与模型并发。打开会话后，还显示会话位置和视图，例如 `Agents › Researcher` 和 `[Context]`，下方是会话文件路径。页脚以 Pi 的按键提示样式显示常用操作，宽度不足时在提示之间换行。Token 用量显示在 Agents 列表页标题右侧。选中的页签带括号，选中的 Agent 带箭头。Population 列表用分隔线隔开标题和条目，选中条目与 Settings 分组使用主题底色。运行、完成、等待和停止分别辅以 `●`、`✓`、`◷`、`○`，失败用 `!`，并显示状态文字。这些是普通 Unicode 字符。

角色页不加载宿主的自定义 header/footer/editor，不依赖 `pi-powerline-footer`。后台角色启动时没有交互 UI，依赖 `session_start` 中 `hasUI` 判断的界面插件不会初始化其编辑器或页脚；打开面板不会重发启动事件。宿主 Pi 已安装的美化插件仍在宿主界面正常使用。其他边界见[插件集成](SUBAGENTS.md)。

后台角色进程的 stdout/stderr 在启动时直接重定向到 `logs/<role>-<id>-<nonce>.log`，包括插件的 `console.debug/log/info/warn/error`、异步回调和直接写入 stdout/stderr 的内容。不替换全局 console 方法，也不把这些诊断输出写入会话 JSONL 或模型上下文。Supervisor 的原始输出写入 `supervisor.log`。通过独立进程的输出重定向避免日志破坏前台 TUI；普通前台 Pi 自身的输出不受修改。文件位置见[存储说明](STORAGE.md#项目目录)。

面板最终输出会移除 Pi 原生消息携带的 OSC 133 A/B/C 消息边界标记，避免反复重绘时在 iTerm2 左侧积累蓝色三角，并残留到退出面板之后。颜色、链接、图片和输入光标控制序列保留，宿主 Pi 自身的消息标记不受修改。已经留在终端中的标记不会因更新代码而自动消失。

Supervisor 在后台独立运行，正式角色分别运行在独立进程。`start` 成功后自动 attach；新的 Pi 需在原 Git 工作区内执行 `/evoresearch attach [research_id]`。研究目录已清理时，无法重新连接。未 attach 时 `view` 和 `dashboard` 会报错，不隐式选择。`detach` 清除当前 Pi 的连接，不停止后台研究；对已停止研究还会关闭本 Pi 创建的对应只读查看服务。关闭面板或退出前台 Pi 不释放研究，`/evoresearch stop` 才停止角色、托管进程并收尾留档；同一 Git 项目不允许同时运行另一项 Research。

会话页保留固定顶部、中央滚动区域和底部输入框/状态栏，复用 Pi 的消息、Markdown、工具、编辑器和滚动组件。它读取保存的原生历史并订阅后台运行信息，不对同一文件另开一个 `pi --resume` 执行者。插件生成的消息、工具参数和结果照常可读；插件的 JavaScript `renderCall`、`renderResult`、message renderer 不序列化到前台，使用 Pi 标准组件回退显示。前台不会仅为查看记录而重新初始化角色插件。

每次打开面板时，通过 Pi 的公开接口读取宿主当前已生效的显示设置：思考隐藏、输出边距、代码块缩进、图片开关及宽度、编辑器边距和补全列表高度。默认值与规范化复用 Pi 的设置管理器；只在内存中读取，不修改设置文件或后台角色配置。面板内切换会话或 Full History / Context 时保留当前思考显示选择。已保存的 shell 输出若被截断，仍显示完整输出文件的位置。

TUI 实时会话通过 `/api/session-live` 读取角色内存快照及后续事件。事件携带角色实例标识与递增序号；断线、实例变化或事件缺口时重新读取快照，避免把不同会话的流式输出拼接起来。Supervisor 只保留有上限的临时事件缓冲；持久历史仍是原生 JSONL，这不是会话文件的解析缓存，也不用于恢复执行。

`check` 和 `start` 会检查当前项目的历史记录。已有研究时给出提醒；确认旧进程异常退出后，补记中断状态并警告。从旧研究派生时创建新条目和 Researcher 会话。TUI 和 Dashboard 的实时视图会显示继承的 Worker、审查和 run。Dashboard 回放从最早来源研究的 Baseline 开始，沿当前派生路径依次读取各段的记录。每一帧只显示当时已有的 Worker、结果和会话。图表的 **Elapsed time** 累计各段研究用时，略过 stop 到下次 start 之间的空档。各段的预算独立计算。完整退出与恢复边界见[文件与恢复](STORAGE.md)。

## tmux

面板复用 Pi 的终端与键盘适配，不修改用户的 tmux 配置，也不要求开启 `allow-passthrough`。布局取当前 pane 提供的终端尺寸，不依赖整个显示器或 tmux window 的大小。面板不开启终端鼠标报告：regular 模式下鼠标归终端（及 tmux），fullscreen 使用 Pi 原生鼠标分发。

本机 tmux 的真实 PTY 测试覆盖两种 Pi 模式下的切页、进入 Population 详情并滚动、窗口缩放、输入开关及退出后恢复宿主；regular 模式还检查打开面板后 tmux 的鼠标标志不变，fullscreen 模式检查点击与滚轮。测试使用独立 tmux server，不读取或修改用户配置；它不等于验证所有终端的桌面剪贴板。

使用配置与复制边界见[使用指南](USAGE.md#tmux)。修改过的 Enter 由 Pi 自身解析，面板不另设一套 tmux 按键；Pi 自带 `docs/tmux.md` 说明了 extended keys 的配置要求。

## 会话与历史

TUI 与 Dashboard 都可查看 Researcher、Worker 和每次 Reviewer 的历史及保留上下文，并加载更早记录。记录来自 Pi 原生 JSONL；基础 system prompt 另以原生 custom entry 保存。

Dashboard 对话顶部同样显示模型名、`think:<等级>`、上下文用量/容量及百分比，配有用量条和高占用颜色提示。数据来自所选会话在该历史时刻保存的原生状态；并非宿主 Pi 的状态。

Dashboard 按原生消息类型展示：user 正文按原文显示，保留换行、缩进、Markdown 标记和 XML 文本，不作 Markdown 渲染；首次任务也直接显示为 User，不另加 `evoresearch-task` 卡片。assistant 正文使用 Markdown，思考单独折叠，通知和压缩摘要保留各自标签。工具调用独立成卡片，标题展示工具名、关键参数和返回状态；展开后查看完整 JSON 输入、原样输出、图片附件及可用的结构化结果。调用与结果按 `toolCallId` 配对，不再把工具参数塞进 assistant 正文，也不重复展示结果。`Returned` 只表示工具调用返回，例如 `background_bash` 返回时实验仍可能运行；缺少结果时标为 `No recorded result`，不据此推断正在运行。分页边界或压缩后只剩结果时仍显示独立结果卡片，加载到对应调用后自动合并。网页状态更新保留展开状态。

TUI 和 Dashboard 将 Pi 的 `nestedCalls` 记录展示在父工具下面；TUI 不把没有独立历史消息的嵌套执行事件创建成独立工具卡片。父工具结果到达后显示与重开历史一致的调用名称、状态、参数及错误。记录被 Pi 截断、参数省略或调用尚未结束时如实标注，不补造未保存的子调用输出。

鼠标遵循 Pi 的 TUI 模式约定。Pi 默认 fullscreen，可用 `tuiMode: "regular"` 或 `pi --tui-mode regular` 切回 regular。regular 模式把鼠标留给终端，因为终端拥有滚动历史；每项操作都保留键盘路径。面板不自行开启鼠标报告，因此 regular 下可直接用终端拖选复制，滚轮也照常作用于终端。fullscreen 下 Pi 把规范化的鼠标事件分发给面板的 `handleMouse`：面板只认领页签、Agent 行、Population 条目、输入框的点击以及滚轮；其余拖动交给 Pi 原生文字选择（`fullscreenCopyOnSelect` 默认松开即复制）。滚轮始终由面板处理，不会滚动面板背后的宿主会话。鼠标相关提示（如“click here”）只在 fullscreen 显示。Population 列表与详情均为单栏，按行选择不会混入另一个面板。

对话滚动直接使用 Pi 原生 ScrollView 的状态管理，不另存一套 follow/最大滚动位置。TUI 打开会话时跟随最新输出；手动向上滚动后停止跟随。发送 Researcher 消息（包括 steer/queue）时恢复跟随，Ctrl+End 或手动滚回底部也会恢复。恢复发生在提交时，若用户在等待消息投递期间又手动滚动，稍后完成的投递不会把视图拉回底部。仅编辑草稿不改变滚动位置。实时 Agent 结束后，读取保存记录期间保留原会话画面，避免临时清空内容将浏览位置重置到顶部。

“保留上下文”是按 Pi compact 规则还原的摘要与消息，不是逐次模型请求抓包；插件在请求前临时改写的最终 payload 没有完整保存。

网页的历史游标使用数据库事件序号；树、指标、审查和会话按同一事件版本查看。历史模式禁用控制。SSE 通知最新序号，客户端合并通知后读取状态，断线重连重新同步；后台完成记录不依赖浏览器在线。会话使用该版本 SessionRef 的 `last_entry_id` 限定 Full History，使用 `leaf_id` 还原 Context；不保存或查询会话字节水位。实验日志不生成增长事件，也不记录字节边界。Live 模式只在展开 starting/running 实验日志时每次请求结束后间隔一秒刷新，收起、切换历史或运行结束后停止轮询；unknown 不触发刷新。历史中已成功或失败的运行展示结束日志；停止后的 unknown 运行可查看仍存在的日志，明确保留中断错误及未知结果，不推算实验结束时间。运行中的历史时点不展示后来追加的日志。原生会话记录边界缺失或选中分支内容变化时明确报错。

历史读取失败的提示在后续成功读取或返回 Live 时清除。Population 的五个选项卡始终存在；Metrics、Result 尚无提交结果时显示空状态，Report 尚未提交时也显示空状态。已有 Result 时显示运行耗时汇总与结果 JSON；Assignment 直接使用所选事件快照中的冻结任务，不额外请求文件。回放前后不自动切换选项卡。对话同样保留用户选择的 Full History／Context，只清除已不属于当前回放位置或模式的局部分页。命令已被服务端接受、仅后续画面刷新失败时，仍清空已发送草稿，并明确提示刷新失败，避免误导用户重复提交。

全局状态、对话与文件读取各自合并向前更新：已有请求完成后再读取最新事件，避免持续更新不断取消请求。全局状态逐步发布已经验证的快照，不要求追上持续增长的通知序号才显示；发送命令和返回 Live 只等待一轮读取，后续刷新独立进行。倒退历史、切换 Agent、文件或对话视图时取消旧请求，并立即隐藏不属于当前目标或晚于当前时点的内容。当前资源最近一次读取失败在连续更新时仍显示，后续成功读取或切换读取目标时清除；不将真实失败一直显示为 Loading。

每次 `start` 都记录角色配置、LLM 设置、来源文件 hash 和 Pi 默认模型。TUI 显示最近一次启动的快照，网页历史回放显示对应时点的快照。TUI 的 Dashboard 一栏来自本次 attach 读取的配置；网页的同名一栏显示当前服务的实际地址、监听设置、证书模式和 Basic Auth 状态，不随回放变化。新 Pi attach，或在当前 Pi detach 后再 attach，即可应用新的 Dashboard 设置。任务预算仍可按 `resume` 读取 `research.md` 的规则单独调整。

模型名称与 thinking 分行显示，角色未覆盖的字段标明继承自启动时的 Pi 默认值。Compaction overrides 按角色展示框架覆盖项，空对象表示继承 Pi 配置，不冒充已经解析的实际预算；Worker 另列首次继承摘要预算。Configuration sources 展示启动时实际读取的配置文件路径，SHA-256 指纹默认折叠，不把当前磁盘配置当作历史配置。网页的 Dashboard 分组单独显示当前服务的监听 IP、配置端口和实际访问地址；只有端口显式为 `0` 时才标为 Automatic。

## 网页服务与安全

生产页面使用 React、TypeScript、React Flow 和 SVG 图表，树位置由项目代码计算。Vite 只用于开发和构建。

网页颜色只来自 [tokens.css](../../web/src/theme/tokens.css) 的 CSS 变量，分两层：`--palette-*` 原始色板只在该文件内使用；组件、React Flow 的 `--xy-*` 变量和 SVG 图表只引用 `--color-*`、`--chart-*` 等语义变量，SVG 颜色通过 class 设置而非属性。默认跟随系统／浏览器的明暗设置，并随系统变化更新；侧栏手动选择后以该选择为准，保存在浏览器 localStorage。换色时改色板或 `[data-theme]` 下的语义映射；新增主题只需新增一组语义映射并登记到 [theme.ts](../../web/src/theme/theme.ts)。发行包带预构建页面，`/evoresearch dashboard` 在当前 Pi 中按需启动网页服务，无需启动 Vite。运行中的 API 和 SSE 转发到 Supervisor 的随机回环控制端口；Supervisor 不提供网页。stop、detach、切换 attachment 或退出 Pi 时网页服务关闭；stop 后再次执行 `dashboard` 可打开只读网页。

Result、Settings 的配置对象、结构化指标和非对话文档中的 JSON 代码块共用语法高亮，保留原始文本与数值精度。Agent 对话与上下文中的代码块继续按原样展示，不启用这层高亮。

服务默认使用 `https://127.0.0.1:40233`，可通过 `dashboard.host`、`dashboard.port` 设置；默认自动生成自签名证书，也可通过 `dashboard.tls` 指定证书。Dashboard 校验浏览器 Origin。设置 `dashboard.strict_host_check: true` 后，还会检查访问地址的主机名和端口。认证 token 位于打开链接的 URL fragment，前端将它保存在当前标签页的 sessionStorage，清除 fragment，并通过请求头访问 API；不使用 cookie。可选 `dashboard.basic_auth` 增加原生浏览器登录，API 仍校验 token，token 始终使用独立请求头，凭据不会返回给界面。token 只在当前 Dashboard 服务运行期间有效，stop、detach、切换 attachment 或退出 Pi 后，旧链接不能认证新服务。控制操作检查权限和研究身份，API 不提供任意文件路径读取，Worker 凭证不会随网页状态发送。完整链接是访问凭据，不要公开分享。

这面向可信本机使用，不是多用户远程部署方案；同一系统用户本就可以读取本机状态与文件。正常 dashboard 与开发 Vite 的来源处理不同，开发连接方式见[开发指南](DEVELOPMENT.md)。

页面目前读取完整状态快照，历史状态从事件重建。尚无超大种群按需加载或吞吐保证；性能范围以[测试](TESTING.md)为准。

### Dashboard 浏览器状态边界

React 状态不等于研究历史。研究事实来自当前事件快照；交互偏好、请求状态和布局测量留在浏览器，不写入历史。状态按以下范围管理：

| 位置                                      | 状态及范围                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `useResearchConnection`                   | 当前展示快照、最新序号、历史游标、连接/请求/错误状态、服务身份、新候选计数。实时快照单独保留；连接标签读取实时副本，不受历史状态影响。SSE 在回放时只能更新实时副本与最新序号，不覆盖历史画面。返回 Live 先恢复实时副本，刷新成功后才开放控制。历史请求由独立的 `useHistorySnapshot` 串行合并，过时请求失败不阻塞新游标；当前展示快照仍由连接 hook 统一选择。发送中的 ref 防止同一批事件重复提交。 |
| `App`                                     | Researcher 草稿、投递模式、Population 指标选择在页面与候选切换间保留；发送回执只清除本次提交的草稿。新候选提示只在 Live 显示。                                                                                                                                                                                                                                                                    |
| `useDashboardRoute`                       | 页面和所选 Agent/Worker 存在 URL，由路由管理；历史位置不改写 URL 选择。所选实体尚未出现的历史帧不展示其详情。                                                                                                                                                                                                                                                                                     |
| `HistoryBar` / `useHistoryPlayback`       | 速度、播放时钟、速度弹窗属于浏览器操作。播放以时间推进目标序号；手动定位或返回 Live 停止播放。加载失败停止播放，不自动执行研究控制命令。                                                                                                                                                                                                                                                          |
| `SessionLog` / `useSessionPages` | 选中的视图、记录版本、已加载页与滚动位置属于当前对话。Live 上翻补页时固定所读记录，回放的相同记录版本可跨 Event 复用。切换记录边界时取消旧的补页请求，回退时立即隐藏较新正文和 System prompt。Latest Reviewer 尚无会话时清空上一轮内容。 |
| `AgentConversation` / `Agents`            | System prompt 的 portal 容器只用于布局；显示已保存 Agent 的开关是浏览偏好。实时状态不会写回研究快照。                                                                                                                                                                                                                                                                                             |
| `Population` / `WorkerDetail` / `RunList` | 搜索、筛选、分支折叠保留在当前页面。Worker 详情按 Worker ID 重建，Result 在尚无结果的帧显示空状态，保留当前选项卡；每个 run 的日志展开状态按 evaluation ID 隔离。                                                                                                                                                                                                                                 |
| `Artifact`                                | 产物正文与错误按 Worker、产物种类、run 和事件序号加载。向前加载时可暂留较早的已验证正文；回退时不显示晚于目标事件的内容，取消后的响应不能覆盖当前内容。                                                                                                                                                                                                                                           |
| `Results` / `MetricChart`                 | 切换 Live/History 保留选定指标、进度横轴和手动缩放范围。平行坐标回退时按当前事件显示前沿，手动缩放期间保留各轴的显示尺度。离开 Results 时卸载图表。Population 的指标选择由 App 单独保留。                                                                                                                                                                     |
| `CandidatePreview`                        | 悬浮对象、关闭计时器、锚点、焦点与位置仅用于预览；候选或锚点消失后关闭，不能在未来帧重新冒出旧预览。                                                                                                                                                                                                                                                                                              |
| `FlowCanvas` / `useChartWidth`            | 节点尺寸、画布 pan/zoom 和图表宽度仅影响布局，不改变实体、指标或历史游标；尺寸 observer 与动画帧随组件清理。                                                                                                                                                                                                                                                                                      |
| `ResearchStats`                           | 浏览器时钟仅用于运行中的实时经过时间；正常停止复用该实例的结束记录，历史使用选中事件时间。历史用量按原生记录时间汇总；历史 LLM 占用清空。                                                                                                                                                                                                                                                         |
| `theme` / `api`                           | 主题使用 localStorage，认证使用标签页 sessionStorage；两者不随历史游标回放。研究快照、产物和会话正文不持久化到这些存储中。                                                                                                                                                                                                                                                                        |

实现入口：[panel.ts](../../src/ui/panel.ts)（布局与按键路由）、[conversation-pane.ts](../../src/ui/conversation-pane.ts)（会话）、[researcher-input.ts](../../src/ui/researcher-input.ts)（输入）、[population-page.ts](../../src/ui/population-page.ts)、[pages.ts](../../src/ui/pages.ts)（Agents 与 Settings）、[chrome.ts](../../src/ui/chrome.ts)（页头与按键提示）、[population.ts](../../src/ui/population.ts)、[App.tsx](../../web/src/app/App.tsx)、[features/](../../web/src/features/)、[theme/tokens.css](../../web/src/theme/tokens.css)、[MarkdownDocument.tsx](../../web/src/components/MarkdownDocument.tsx)、[session-log.ts](../../src/server/session-log.ts)。

面板只有 Agents、Population、Settings 三页，1–3 和 ←/→ 用于切页。Researcher 会话默认浏览。按 Enter、Ctrl+N（fullscreen 下也可点击输入框）启用输入后，这些键才作为普通文本与光标移动；Ctrl+N 或 Esc 回到浏览模式。编辑时，Pi 的清空键（默认 Ctrl+C）清空草稿并留在编辑模式。草稿只保存在当前面板内存中。Supervisor 接收发送的消息后将其写入 SQLite inbox，再交给 Researcher。已打开的面板和网页也会在收到停止状态后立即变为只读，并清空未发送文本；停止后的面板保留置灰输入框并说明输入不可用；网页也禁用修改操作，HTTPS 服务拒绝所有研究控制命令。

## 研究总用量

TUI 的 Agents 标题显示 `Tokens 2.1M (cache hit 75.0%)`。Dashboard 的 **Total tokens** 卡片单独显示累计用量，有可计算的命中率时再显示 **Cache hit**。

- 总 tokens 沿当前派生路径累计 API 已报告的 input、output、cacheRead 和 cacheWrite，包含三个正式角色、历次 refresh、摘要请求及研究内的 Pi subagent；这不是当前上下文大小，也不是费用。回放运行中的时点时，三个主角色按该时点已发布的原生记录边界累计，保留已关闭或替换会话的用量；helper 按时间尽力限定。初始化失败的诊断尝试也发布原生记录引用，计入对应历史时点的用量；已发布引用无法读取时标记用量不完整。
- 缓存命中率为所有请求的 `cacheRead / (input + cacheRead + cacheWrite)`，按输入 token 加权。命中率不可计算时，TUI 显示 `—`，Dashboard 省略这一行。
- 数据来自原生 session；旧对话的独立父子会话及 subagent 工具返回里的重复用量不再计数。停止后的当前视图、最后一帧和后续派生研究都保留该段已落盘的完整用量，包括进程来不及发布会话位置的记录。更早的历史帧仍按事件边界统计。
- 内存缓存只保存明确的用量记录（时间、token 数和 subagent 引用等），不把清空正文或摘要的副本当成原始会话记录。
- 同一研究、同一版本的实时用量请求在执行期间共享一次统计。下次刷新仍会分批检查文件变化，能发现没有触发研究事件的追加记录。
- 会话记录缺失或不完整时，两个界面仍显示已知用量，TUI 另显示 `partial records`。主角色的历史统计以原生记录 ID 为边界，helper 则按时间尽力限定。外部 runner 未提供 Pi 原生用量记录的消耗不在统计范围内。

### 会话记录与中断状态

Dashboard 的 System prompt 卡片位于会话标题与状态下方、消息滚动区外，只展示该 Agent 会话保存的基础系统指令。Session file 与模型、thinking、上下文和 TPS 同属会话信息区，文件行在状态行上方；展开文件名可查看和复制完整路径。Full History 查看该 Agent 自己的完整历史（含初始继承摘要和压缩前记录）；Context 查看最近一次 compaction 摘要、保留的近期消息和后续对话，并非最终发送给模型的完整 API 请求。子 Worker 的两种视图都不拼接父 Worker 的原始对话。两种视图都从当前时点的最近一页开始，滚到顶部后继续往上翻会自动补载，并保持阅读位置。拖动进度条和播放期间暂停补页。连续 Event 指向同一份会话记录时复用已加载的对话。记录边界变化时，从新时点的最后一条开始，丢弃旧请求。Live 中浏览更早记录时固定会话位置，可用 Resume live updates 回到最新。查看保存的会话时用 Back to latest 回到该时点的最后一条。

Worker 因研究停止、异常退出或未正常收尾而中断时，持久化状态为 `interrupted`。TUI 和 Dashboard 直接使用该状态，具体原因保留在错误详情中，不再根据错误内容推断显示状态。

Reviewer 会话按审查轮次查看。TUI 页头显示所属 Worker 和轮次，例如 `Worker x3yw1kk25vgj › Review 2`。`[` 查看上一轮，`]` 查看下一轮。↑↓ 和 PgUp/PgDn 在所有会话中滚动正文。底栏显示实际 Reviewer 的 ID，并在审查完成后显示 `approved` 或 `changes requested`。Dashboard 将轮次与时间放在选择器中，身份与结论放在标题和审查信息区。失败和中断的审查同样可查看已有会话与错误原因。

只读权限不等于研究已停止。Worker、Reviewer 会话及历史时间点始终只读；已停止研究的 Researcher 输入也禁用。每项研究只有一个 attached Pi，运行中和只读查看都占用 attachment；detach 或退出后另一 Pi 才可接手。前台断线不会改变后台角色状态。发送消息未收到确认时，如果在同一个前台界面下一次提交了相同文本和投递方式，会复用提交 ID，避免给 Researcher 发两次。

TUI 和 Dashboard 的 Researcher 输入统一交给后台处理，支持 `/compact` 和 `/compact 补充要求`，调用同一套定制压缩流程；没有独立的 Compact 按钮。两者也支持该角色已加载且不要求交互 UI 的插件命令、prompt template 和 `/skill:名称`；TUI 从角色读取补全列表。`/model`、`/reload` 等 Pi 内置命令需回到普通 Pi 输入框使用。每个 Worker 在画板上只有一个 Reviewer 节点，节点标注审查次数，在会话内选择每次审查，不为每次调用另画节点。

会话分页每次直接读取并解析所选记录范围内的原生会话文件，不缓存解析结果。读取到已记录的原生 entry ID 即停止；历史查询不会纳入后续记录，也不会因为后续半行或损坏记录而改变已保存的历史。

三类角色分别在独立进程中加载用户启用的插件，模块变量、ESM/CommonJS 缓存和全局 `fetch` 自然分开，不再依靠 web-access 专用的模块标识来隔离角色。插件的工具、生命周期 hook 和 provider 在各自角色进程正常运行；角色内部 pi-subagents 的前后台助手仍遵循上游实现，不属于另行改造范围。进程隔离不隔离共享文件、网络服务或 GPU。Pi-ai 的公开子路径按实际目录解析，避免根入口别名把 utils/transcript 拼接到 compat.js 后面。Reviewer 允许 web-access 的启用、搜索、抓取和读取结果工具，但不因此获得写文件或其他角色控制权限。

Worker 的 abandoned 表示自主放弃（可查看 report），cancelled 表示 Researcher 取消（显示取消原因），cancelling 表示正在停止且仍占并发容量。前两者归入已保存 Agents，不进入 measured results/Pareto front。
