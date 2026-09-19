# TUI 与 Dashboard 架构

[文档入口](README.md) · [数据设计](DATABASE.md) · [上下文与历史](CONTEXT.md)

操作步骤和按键见[使用指南](USAGE.md)。本页说明界面数据的含义、实现方式和边界。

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

Dashboard 的 Research instructions 展示完整研究 Markdown；assignment、report 和审查反馈也以文档阅读。网页通过 `react-markdown` 和 `remark-gfm` 渲染标题、列表、表格和代码块，不把正文拆成一组由关键词推断的字段。

Agent 查询工具另有目的：列表只返回 ID、description 和 result；单个 Worker 详情提供 assignment/report 路径，Agent 按需读取全文。数据库中保留 Markdown 全文，与工具只返回路径并不矛盾。详见[工具参考](TOOLS.md)。

## TUI 与 Pi 的关系

普通 Pi 会话始终是默认前台。`/evoresearch view` 通过 Pi 的 `ctx.ui.custom` 打开研究面板，复用 CustomEditor、消息和工具输出组件，没有嵌套一套 InteractiveMode。

本机 Researcher 输入调用原生 `AgentSession.prompt()`，保留 input hook、skill/模板展开、已加载插件命令、文件补全及 queue/steer。面板实现多角色页面、演化树和导航；未适配的 Pi 内置命令应回普通输入框执行。

输入时 Pi 的配置按键与已加载 Researcher 插件快捷键优先；只读页和浏览状态由面板导航。关闭面板恢复宿主，不改写全局快捷键。选中角色可使用临时 UI 叠层与 widget；完整 FleetView、全局 header/footer/editor 替换等不属于全面兼容承诺，见[插件集成](SUBAGENTS.md)。

本机持有研究时可以使用插件自定义工具渲染和流式会话；另一 Pi 进程连接时使用通用持久消息展示，文本走收件箱，slash 仅适配 `/compact`。

## 会话与历史

TUI 与 Dashboard 都可查看 Researcher、Worker 和每次 Reviewer 的历史及保留上下文，并加载更早记录。记录来自 Pi 原生 JSONL；基础 system prompt 另以原生 custom entry 保存。

“保留上下文”是按 Pi compact 规则还原的摘要与消息，不是逐次模型请求抓包；插件在请求前临时改写的最终 payload 没有完整保存。

网页的历史游标使用数据库事件序号；树、指标、审查、日志和会话在同一水位查看。历史模式禁用控制。SSE 通知最新序号，客户端合并通知后读取状态，断线重连重新同步；后台完成记录不依赖浏览器在线。

## 网页服务与安全

生产页面使用 React、TypeScript、React Flow 和 SVG 图表，树位置由项目代码计算。Vite 只用于开发和构建。发行包带预构建页面，Supervisor 的本地 HTTP 服务同时提供页面、API 和 SSE，`/evoresearch dashboard` 无需启动 Vite。

服务只监听 `127.0.0.1`，检查 Host 和浏览器 Origin；认证 token 位于打开链接的 URL fragment，前端交换 cookie 后清除 fragment。控制操作检查权限和研究身份，API 不提供任意文件路径读取，Worker 凭证不会随网页状态发送。token 是访问凭据，并非一次性链接，不要公开分享。

这面向可信本机使用，不是多用户远程部署方案；同一系统用户本就可以读取本机状态与文件。正常 dashboard 与开发 Vite 的来源处理不同，开发连接方式见[开发指南](DEVELOPMENT.md)。

页面目前读取完整状态快照，历史状态从事件重建。尚无超大种群按需加载或吞吐保证；性能范围以[测试](TESTING.md)为准。

实现入口：[panel.ts](../../src/ui/panel.ts)、[population.ts](../../src/ui/population.ts)、[App.tsx](../../web/src/App.tsx)、[MarkdownDocument.tsx](../../web/src/MarkdownDocument.tsx)、[session-log.ts](../../src/server/session-log.ts)。
