# 测试范围

2026-09-14最近一次全量验证：42个核心测试文件、365项测试已通过；10项Dashboard单元测试、6项Chromium测试通过。类型检查、生产构建和干净pnpm安装包检查通过。新增max_walltime时长解析、无效任务声明拒绝和按模板撰写任务的固定输出契约验证；保留最终实现多次测量的均值、失败运行排除、证据篡改拒绝与修正后重试；保留连续run与run-100验证。Explore集成测试检查查询工具、探索指引、Bash保留和正式角色上下文隔离。

本次文件命名和分支调整验证了101项相关测试；真实Pi集成额外核对每个Worker实际检出的分支为evo-<worker-id>。Git测试核对父Worker和原项目分支保持不变。新文件名的文档链接和安装包检查通过。

Proposal strategy新增后验证了93项任务及上下文相关测试：策略进入Researcher任务上下文、空策略被拒绝、策略变更影响冻结任务身份，而预算变更不影响它。

测试统一用pnpm。清单说明验证内容，不代表所有故障组合都已覆盖；模型集成使用确定性provider或本地HTTP服务。

| 命令 / 文件 | 验证范围 |
|---|---|
| `pnpm test` | 构建后运行任务、配置、SQLite、Git、权限、调度、会话与集成测试 |
| `task.test.ts` | 时长单位/组合/月年换算、非法输入、模板输出契约、资源说明冻结、未完成任务及旧字段拒绝 |
| `integration.test.ts` | 真实Pi SDK、确定性provider、Git与shell；完整研究流程，以及强杀owner后看护终止实验、新host attach保留会话/needs_decision、不重复执行 |
| `embedded-supervisor.test.ts` | 同进程多角色、nonce与owner身份、单角色失败隔离、多Worker/执行记录退出落账、写入失败仍关闭服务、竞争认领和限时关闭 |
| `process-guard.test.ts` | 真shell输出/退出码、启动门、取消隔离、shell退出后的后台后代、背压，以及强杀host后的进程组清理 |
| `shell-lifecycle.test.ts`、`shell-process.test.ts`、`audit-processes.test.ts` | shell超时、取消、后代存活、日志写入失败和进程清理 |
| `delegation-activity.test.ts` | 所属Session隔离、后台完成与通知送达、前台结果消费、resume与迟到结果、公开RPC及真实Agent/Workflow |
| `result.test.ts`、`service.test.ts` | 最终实现版本、全部有效重复测量均值、失败/旧版本排除、源文件篡改、非有限值、错误提交修正重试；审查允许未提交代码，实验前要求提交 |
| `review-contract.test.ts`、`service.test.ts` | 审查结果类型、非空反馈/证据、拒绝无证据pass且不放行实验 |
| `role-scope.test.ts` | 从外部UI输入及原生续话并发启动真实助手，验证研究归属、模型、查询工具和shell不串用 |
| `role-overflow.test.ts` | 原生上下文溢出后压缩并重试成功，不被误判为角色失败；不可恢复错误正常上报 |
| `llm-shutdown.test.ts` | 延迟模型结束、关闭后的数据库回调、额度释放失败不会成为未处理异常 |
| `windows-process.test.ts`、`shell-transport.test.ts` | 模拟Windows验证Pi shell选择、启动登记、taskkill取消/超时与身份检查；真实Bash验证stdin启动门。不是Windows真机验收 |
| `posix-processes.test.ts` | 进程组解析及ps路径；平台分支测试不替代真实Mac验收 |
| `pi-context.test.ts`、`audit-context.test.ts` | 原生JSONL、固定历史继承和普通/特殊compact |
| `pi-models.test.ts` | 真实Pi runtime读取settings/models/auth，通过本地HTTP验证模型默认、覆盖、切换及摘要配置 |
| `pi-compatibility.test.ts` | 三角色全局/项目资源、各自cwd、插件去重与普通扩展工具 |
| `native-pi-tui.test.ts` | Python PTY启动真实Pi CLI；项目锁定Pi 0.85.1，验证面板attach/F2/Esc/detach、宿主会话与插件共存；不发LLM请求 |
| `host-ui.test.ts`、`research-ui.test.ts`、`native-conversation.test.ts`、`native-research-input.test.ts` | 增量工具/消息渲染、中途进入会话、历史角色切换失败、原生快捷键/补全、input hook/slash顺序、queue和角色压缩 |
| `audit-recovery.test.ts` | 持久请求竞争、报告/commit绑定、会话闭合和重复请求 |
| `frontier.test.ts`、`queries-history.test.ts`、`audit-ui-api.test.ts`、`service-supervisor.test.ts` | PF有效完成序号、详情记录不重复及历史分页固定、Worker失败后的暂停收尾与迟到错误 |
| `store.test.ts`、`queries-history.test.ts` | 最新快照直接读当前表、并发读事务一致性，以及转入历史回放后的分页顺序 |
| `execution-logs.test.ts` | 短实验最终日志长度、已结束日志不再扫描、恢复补录、采样/完成竞争、日志读取失败仍落账 |
| `llm.test.ts` | 全局与研究并发限制、公平性和FIFO；1/40条同源队列的调度数据读取次数不变 |
| `server-http.test.ts`、`audit-dashboard.spec.ts` | SSE积压批量通知、重连游标、40条连续变更合并刷新、认证及请求失败恢复 |
| `pnpm test:ui` | 图表数据、Pareto和历史序号 |
| `pnpm test:browser` | Chromium交互、认证、SSE重连与请求失败恢复 |
| `pnpm check`、`pnpm check:pack` | 类型检查，以及干净pnpm项目中的发布包安装/导入/CLI和英文角色和Explore Markdown读取 |

模型集成使用测试provider或本地HTTP服务，不代表付费模型长时间运行。真实PTY测试覆盖普通宿主和面板共存，不代表所有插件UI或原生内置命令均已嵌入。

## 平台与未覆盖项

- 本轮进程看护测试运行于Linux/WSL。macOS实现已有平台分支，但尚未在真实Mac验证。Windows允许best-effort运行：正常执行、取消与超时尽力清理进程树，强杀或后台后代逃离时可能残留；Job Objects仍为TODO，尚未在Windows真机验收。
- 看护覆盖经托管后端启动、仍在所属进程组中的程序；主动逃离进程组、第三方直接spawn、看护自身强杀不在保证内。
- 尚未覆盖真实GPU/checkpoint续算、所有付费provider长期运行、磁盘写满或损坏、所有spawn/COMMIT时刻的崩溃矩阵、大规模数据库/种群压力和所有第三方插件组合。
- 当前测试组合为Pi 0.85.1与pi-subagents 0.19.0；不把结果外推到所有插件版本。历史全局CLI smoke仅证明入口加载与宿主/面板共存。

开发安装和原先未安装全局Pi时的测试方式见[DEVELOPMENT](DEVELOPMENT.md)；具体交互限制见[SUBAGENTS](SUBAGENTS.md#如何与其他插件共存)。
