# pi-evoresearch 中文文档

pi-evoresearch 通过 Pi 启动种群式研究：Supervisor 在独立后台进程协调，Researcher、Worker、Reviewer 各自在独立的 Pi SDK 进程运行。Researcher 选择研究方向和代码父代，Worker 在独立 worktree 实现并测量 proposal，Reviewer 检查实现并将意见交还 Worker。程序负责会话、消息、并发、证据校验和持久化。

退出前台 Pi 不停止研究；新 Pi 用 `/evoresearch attach [research_id]` 连接，再打开 `view` 或 `dashboard`。`start` 成功后自动连接，停止研究使用 `/evoresearch stop`。

这些文档描述仓库当前实现。Agent 应遵循的研究约束、程序实际强制校验的条件、尚未验证的平台能力会分别说明。

## 从哪里开始

| 想了解的问题                                               | 阅读                                |
| ---------------------------------------------------------- | ----------------------------------- |
| 如何准备项目、开始研究、查看结果                           | [使用指南](usage.md)                |
| 三个 Agent 谁调用谁，哪些步骤并行、哪些等待                | [架构与角色协作](architecture.md)   |
| 每个 Agent 的上下文与通知文字，compact 和 refresh 如何工作 | [上下文构成与压缩](context.md)      |
| 框架增加了哪些 tool call，参数和返回值是什么               | [Agent 工具参考](tools.md)          |
| 研究角色如何执行、校验和归档正式实验 | [研究角色的后台命令与正式实验](experiments.md) |
| `/evoresearch` 与 Researcher `/compact` 怎么用             | [人工命令参考](commands.md)         |
| research.md、spec、metrics、result 各自写什么              | [任务与测量约定](tasks.md)          |
| SQLite 有哪些表，Research/Worker 存什么，如何记录历史      | [数据库设计](database.md)           |
| 更新后如何升级数据库                                      | [数据库迁移](database.md#数据库迁移) |
| Git、实验文件、会话放在哪里，退出后如何恢复                | [文件存储与恢复](storage.md)        |
| 模型、并发、研究预算与上下文预算如何配置                   | [配置与调度](configuration.md)      |
| 树、指标、历史页面分别代表什么                             | [界面与数据含义](ui.md)             |
| 如何安装、构建、调试和更新本地代码                         | [开发指南](development.md)          |
| 如何验证改动，已有测试覆盖到哪里                           | [测试与验证](testing.md)            |
| 如何验证发行包、配置 GitHub Actions 和发布到 npm | [发布指南](releasing.md) |
| 标志如何构造，用哪些颜色和字体                             | [标志与品牌](brand.md)              |

第一次使用可按“使用指南 → 任务与测量约定 → 配置”阅读；理解实现可按“架构 → 上下文 → 工具 → 数据库”阅读。

## 独立插件

EvoResearch 已包含这两个插件，也可以在普通 Pi 会话中单独安装使用。

| 包 | 文档 |
| --- | --- |
| [`@zaberchann/pi-subagents`](pi-subagents.md) | 委派任务、父子通信、自定义 Agent、并发限制和 [TUI 预览](pi-subagents.md#本地预览) |
| [`@zaberchann/pi-background-bash`](pi-background-bash.md) | 后台命令、等待与超时、查询与停止、日志和完成通知 |

## 统一术语

| 术语                  | 本项目中的含义                                                          |
| --------------------- | ----------------------------------------------------------------------- |
| Research              | 一次 `start` 创建的研究，拥有冻结任务、baseline、预算和 Worker 种群     |
| proposal / assignment | Researcher 提出的高层研究任务；交给 Worker 的全文保存为 `assignment.md` |
| Worker                | 一个 proposal 的实现者；重试实验仍是同一个 Worker                       |
| Review / Reviewer     | 一次审查记录 / 可复用的审查 Agent；同一 Reviewer 会话可以对应多轮审查     |
| Evaluation / run      | 一次正式实验执行；一个 Worker 可以有多个 run                            |
| baseline              | 准备阶段已测量、已提交的起点；没有 Worker ID，不占 proposal 预算        |
| Subagent              | 由 `@zaberchann/pi-subagents` 管理的辅助会话，不占 Worker 名额     |
| compact               | 在同一会话中用摘要替代较早上下文；原始历史仍保留                        |
| refresh               | Researcher 在同一会话保留完整历史；上下文重置为总结，不保留旧对话尾部       |

代码契约集中在 [protocol](../../src/protocol/index.ts)。示例中的路径、ID 和指标仅用于说明，不是框架预设的研究目标。
