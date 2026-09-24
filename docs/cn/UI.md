# TUI 与 Dashboard 架构

[文档入口](README.md) · [数据设计](DATABASE.md) · [上下文与历史](CONTEXT.md)

操作步骤和按键见[使用指南](USAGE.md)。本页说明界面数据的含义、实现方式和边界。

## TUI 页面结构

默认的 Agents 页呈现当前角色委派树：Researcher 为根，未结束的 Worker 为子节点；Worker 状态为 reviewing 时，在其下显示 Reviewer。这与 Population 的代码继承树不同，完成或失败的 Worker 只保留在 Population 中。树选中项按稳定的 Agent 标识保持，节点结束时移出树；已经打开的会话继续保留供阅读。

Enter 或鼠标点击 Agent 打开全屏会话，Esc 返回原页面。Population 也可打开历史 Worker 和审查会话，因此不再设置独立 Worker、Reviewer、Activity 或 Inbox 页。会话继续复用 Pi 的流式消息、工具自定义渲染和 widget，pi-subagents 的信息在所属会话中显示。

Settings 按当前任务限制、启动时 Pi 默认模型、角色覆盖、模型并发、上下文设置和配置来源分组，只读展示。颜色来自当前 Pi 主题，选中项和运行状态用强调色，等待用 warning，完成用 success，失败用 error；状态文字同时保留。

## 演化树

根节点是已测 baseline；其他节点各对应一个 Worker。连线按 `parent_worker_id` 表示代码继承，null 连向 baseline。Researcher 的派发、Reviewer 和 Subagent 调用不形成代码父代。

树深表示继承次数，不表示执行时间；同层 Worker 不必一起完成。Worker 修复或增加 run 不新增节点。界面提供搜索、折叠、状态筛选和详情；选择一个节点不会改变 Researcher 的派发策略。

Worker 状态与结果优劣分开：审查反馈供 Worker 判断和修复，completed 表示结果已正式接受。未完成结果不参加排名；baseline 参与比较但不增加已完成 Worker 数。分数变差仍可完成并作为父代。

实时视图用 “Waiting for experiment”（TUI：waiting for experiment）区分等待执行与正在运行实验，不额外增加 Worker 生命周期状态。等待队列属于实时信息，不混入历史时点。

## 指标展示

TUI Population 在宽窗口用左右列表和详情，窄窗口保留选中项附近的列表，把空间留给指标。详情先列 Primary objectives 及 min/max，再列 Auxiliary observables（声明了方向的数值观测同样标注）。文本换行、JSON 缩进；零、false 和 null 保留实际含义，缺失值表示未测量。列表摘要可能舍入并标 `≈`，详情使用完整值。

Dashboard 提供：

- **Progress**：各主目标的实际结果点与历史最好值。横轴可切换经过时间和有效完成 Worker 数；baseline 位于 0。
- **两目标比较**：散点和 Pareto 前沿；多目标时也可选择二维投影。
- **平行坐标**：默认多目标 PF 视图，每条线是一项真实结果。
- **雷达图**：只看选中的 baseline 或一个 Worker，至少选择三个指标才绘图，少于三个时保留数值显示。

平行坐标和雷达图都允许在同一个选择区混选主目标与数值 auxiliary，默认选全部 primary。按 spec `directions` 归一化：min 越小越向上／向外，max 越大越向上／向外；未声明方向的辅助轴向上／向外仅表示更大。缺失或非数值不补零、不转成数值轴。

PF 始终按全部 primary 计算，勾选只改变显示。PF 不负责判断任务正文中的其他接受条件；各目标历史最优值也可能来自不同 Worker，不能当成一个实际方案。

归一化范围在当前视图中保持稳定，避免新结果使旧线条不断移动。超范围值会被标记，可用 **Reset ranges** 重新计算；刚启动只有 baseline 时范围尤其有限。图表不按雷达面积评分，也不计算超体积等汇总分数。

## 研究说明与 Markdown 文档

研究显示名取任务 YAML 的 `title`，省略时使用文件名。Worker 列表使用 `launch_worker` 单独提交的 `description`；程序不解析 Markdown 标题或 Goal 来生成这些名称。

Dashboard 的 Research instructions 展示完整研究 Markdown；assignment、Worker 报告和审查反馈也以文档阅读。网页通过 `react-markdown` 和 `remark-gfm` 渲染标题、列表、表格和代码块，不把正文拆成一组由关键词推断的字段。

Agent 查询工具另有目的：列表只返回 ID、description 和 result；单个 Worker 详情提供 assignment/report 路径，Agent 按需读取全文。数据库中保留 Markdown 全文，与工具只返回路径并不矛盾。详见[工具参考](TOOLS.md)。

## TUI 与 Pi 的关系

交互式 `/evoresearch start` 读取当前目录的 `research.md`，成功后选定这项 Research，并直接打开 Agents 页面。面板通过 Pi 的 `ctx.ui.custom` 全终端覆盖层打开，各页占满终端，复用 CustomEditor、消息和工具输出组件，没有嵌套一套 InteractiveMode。Esc 依次关闭补全、退出输入或筛选、退出会话，最后从顶层页面返回宿主 Pi；研究继续运行。之后用 `/evoresearch view` 或 `/evoresearch` 再次进入。

Researcher 会话默认浏览，输入框置灰；按 Ctrl+N 或点击输入框启用编辑，发送消息使用原生 `AgentSession.prompt()`，保留 input hook、skill/模板展开、已加载插件命令、文件补全及 queue/steer。编辑状态下 Enter 在忙时使用 steer，空闲时正常开始对话；follow-up 快捷键在忙时排队。面板实现多角色页面、演化树和导航；`/evoresearch pause`、`resume`、`stop` 等管理命令在宿主 Pi 输入框执行，未适配的 Pi 内置命令同样回宿主执行。

输入时 Pi 的配置按键与已加载 Researcher 插件快捷键优先；只读页和浏览状态由面板导航。关闭面板恢复宿主，不改写全局快捷键。选中角色可使用临时 UI 叠层与 widget；完整 FleetView、全局 header/footer/editor 替换等不属于全面兼容承诺，见[插件集成](SUBAGENTS.md)。

正式角色与 Supervisor 均由启动研究的 Pi 进程持有，可以使用插件自定义工具渲染和流式会话。没有独立 `attach` 或 `detach` 命令；同一 Git 项目不允许同时运行另一项 Research。关闭面板不释放研究，`/evoresearch stop` 才会停止角色、托管进程并收尾留档；正常退出 Pi 复用相同收尾流程。

`check` 和 `start` 会检查当前项目的历史记录。已有研究时给出提醒；确认旧进程异常退出后，补记中断状态并警告。用户选择加载旧进度时创建新的 Researcher 上下文，但不会自动重跑不明结果的实验。完整退出与恢复边界见[文件与恢复](STORAGE.md)。

## 会话与历史

TUI 与 Dashboard 都可查看 Researcher、Worker 和每次 Reviewer 的历史及保留上下文，并加载更早记录。记录来自 Pi 原生 JSONL；基础 system prompt 另以原生 custom entry 保存。

面板在 Pi 两种 TUI 模式中都接收鼠标滚轮。fullscreen 复用 Pi 原生分发；regular 在面板持有焦点时使用 SGR 鼠标报告，将滚轮和点击转换为相同的面板事件。终端鼠标模式先保存，切出到其他弹窗或退出面板时恢复，不修改 Pi 的全局设置。

TUI 打开会话时跟随最新输出；手动向上滚动后停止跟随，Ctrl+End 回到最新。实时 Agent 结束后，读取保存记录期间保留原会话画面，避免临时清空内容将浏览位置重置到顶部。

“保留上下文”是按 Pi compact 规则还原的摘要与消息，不是逐次模型请求抓包；插件在请求前临时改写的最终 payload 没有完整保存。

网页的历史游标使用数据库事件序号；树、指标、审查、日志和会话在同一水位查看。历史模式禁用控制。SSE 通知最新序号，客户端合并通知后读取状态，断线重连重新同步；后台完成记录不依赖浏览器在线。会话和执行日志只读取记录水位以内的字节；文件已经截短时明确报错，不把残缺文件当完整历史返回。

Settings 展示这项 Research 启动时固定的框架配置和 Pi 默认模型。修改磁盘上的框架配置或宿主 Pi 的 `/model` 不会更新这些值，没有运行中 reload；任务预算仍可按 `resume` 读取 `research.md` 的规则单独调整。

## 网页服务与安全

生产页面使用 React、TypeScript、React Flow 和 SVG 图表，树位置由项目代码计算。Vite 只用于开发和构建。发行包带预构建页面，Supervisor 的本地 HTTP 服务同时提供页面、API 和 SSE，`/evoresearch dashboard` 无需启动 Vite。

服务只监听 `127.0.0.1`，检查 Host 和浏览器 Origin；认证 token 位于打开链接的 URL fragment，前端交换 cookie 后清除 fragment。控制操作检查权限和研究身份，API 不提供任意文件路径读取，Worker 凭证不会随网页状态发送。token 是访问凭据，并非一次性链接，不要公开分享。

这面向可信本机使用，不是多用户远程部署方案；同一系统用户本就可以读取本机状态与文件。正常 dashboard 与开发 Vite 的来源处理不同，开发连接方式见[开发指南](DEVELOPMENT.md)。

页面目前读取完整状态快照，历史状态从事件重建。尚无超大种群按需加载或吞吐保证；性能范围以[测试](TESTING.md)为准。

实现入口：[panel.ts](../../src/ui/panel.ts)、[population.ts](../../src/ui/population.ts)、[App.tsx](../../web/src/App.tsx)、[MarkdownDocument.tsx](../../web/src/MarkdownDocument.tsx)、[session-log.ts](../../src/server/session-log.ts)。

面板只有 Agents、Population、Settings 三页，1–3 和 ←/→ 用于切页。Researcher 会话默认浏览。按 Ctrl+N 或点击灰色输入框启用输入后，这些键才作为普通文本与光标移动；Ctrl+N 或 Esc 回到浏览模式。停止后的面板保留置灰输入框，按 Ctrl+N 或点击输入框会说明输入不可用；网页也禁用修改操作，HTTP 服务拒绝所有研究控制命令。
