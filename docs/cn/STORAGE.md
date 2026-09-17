# 存储与恢复

研究文件留在项目与 Git；协调状态放在用户级 SQLite；对话使用 Pi 原生 JSONL。三者各有用途，完整备份需要一起保留。

## 项目与 Worker 文件

```text
用户项目/
  research.md
  research_spec.json
  evo-baseline-<commit>/                # <commit> 为准备前 HEAD 的前 7 位
    report.md
    result.json
    run-1/metrics.json
  .pi/evoresearch.json                 # 可选项目配置
  .evoresearch/researches/<research-id>/
    task.md                           # 启动时 Markdown 原文
    handoff-<epoch>.md                 # 需要 refresh 时由 Researcher 写
    worktrees/<worker-id>/             # Worker 自己的项目根目录
      项目代码和继承来的历史记录…
      evo-<worker-id>/
        assignment.md
        report.md
        result.json
        run-1/metrics.json
        run-2/…
```

默认任务文件为 `research.md` / `research_spec.json`；多个任务可用 `<name>_research.md` / `<name>_research_spec.json`。Research spec 不在研究目录再复制一份，原文随 Research 保存到 SQLite，也随项目 Git 继承。

baseline 分支与证据目录同名，后缀是准备前 HEAD commit ID 的前 7 位。准备完成后，代码、两个任务文件和 baseline 目录内全部文件一起提交。大型模型等产物可放在该目录外，由报告引用。数据库只固定这次最终 commit，不另存测量前 commit。

每个 Worker 的分支为 `evo-<worker-id>`。assignment、最终 report/result 和被选中的 run 指标必须提交；大日志、模型等可保留在文件系统并由报告引用。框架为正式运行保存 `execution.log`；baseline 不要求这个文件，也没有 `executions.json`。仅有 commit 不能保证未提交的大产物仍然存在。

Worker 继承父 commit 中的历史目录，保持只读，自己的内容写入新 ID 目录。这样可以直接探索旧结果而不覆盖父记录。Git 对象共享，但各 worktree 检出的文件仍会占磁盘；未提交或 ignored 的数据、虚拟环境不会自动复制过去。

`research_id`、`worker_id`、`evaluation_id` 是 12 字符随机 ID。`run-1`、`run-2` 是单个 Worker 内的执行序号，由程序分配，失败后不回收；不是另一个 Worker 身份。记录同时保留实际路径，界面和查询工具无需猜目录名。

## 用户级状态

默认路径：

- `~/.pi/agent/evoresearch/config.json`：全局框架配置。
- `~/.pi/agent/evoresearch/state.sqlite`：研究、Worker、审查、执行、指标、消息、事件及模型请求记录。
- `~/.pi/agent/sessions/`：Pi 原生会话；数据库按角色登记实际路径和固定历史位置。

设置 `PI_CODING_AGENT_DIR` 后，以上 `~/.pi/agent` 替换为该目录。`evoresearch/` 是本插件创建的目录；SQLite 使用 Node 的 `node:sqlite`，不是 Pi 提供的状态服务。进程句柄、连接和可重建队列留在 Supervisor 内存。

数据库采用 WAL、`synchronous=FULL` 和短写事务。多个连接可以读取，写入由 SQLite 串行协调。每项研究还需单独认领 owner PID、启动身份和实例 ID，避免两个 Supervisor 同时派发；这项检查与数据库写锁用途不同，不另设 flock/locks 目录。

## 数据库何时写入

1. **start**：原子保存冻结的任务文件、baseline 最终 commit、已验证指标、选中 run、配置和首次事件。
2. **launch_worker**：保存 assignment、父 ID/commit/会话位置和新 Worker 身份，同时扣 proposal 预算；worktree 随后创建。
3. **review / evaluation**：保存检查结论；正式实验排队时只保留未完成的 mailbox 请求，接纳顺序按数据库插入顺序；正式执行开始时登记 run、代码、命令、输出目录与进程身份，结束时登记退出状态和验证后的 metrics。
4. **complete_worker**：先校验已提交的 `result.json` 和执行证据，再在 Worker 分支写入并提交 `report.md`，然后保存权威均值与最终 commit；原生会话完整落盘后确认完成并投递结果消息。
5. **控制与恢复**：保存 pause/resume、配置变更、消息确认及请求去重记录，避免重连后重复接受同一操作。

当前状态快照读取当前表；`list_workers` 和历史分页在 SQLite 内按事件序号查询，不扫描 worktree 汇总。分页 cursor 固定一个事件序号，期间新完成的 Worker 不会挤乱旧页。报告按 `commit:path` 读取，日志与会话按保存的长度水位限制历史可见范围，不用现在的文件内容冒充过去状态。

## 会话与交接

Pi compact 追加摘要，不删除此前历史。因此数据库只需引用原生 session、leaf 和校验信息，不创建派发会话镜像。子 Worker 和 Reviewer 各自的新会话是执行记录，不是旧会话备份。

`refresh_researcher(handoff_path)` 读取 Researcher 写出的 Markdown，再结合冻结任务和最新数据库状态建立新会话。文件相对 Research 目录解析；旧会话保留可查。具体压缩与继承规则见[上下文](CONTEXT.md)。

## 退出与恢复

一个 Research 由一个活 Supervisor 管理，位于持有它的 Pi 进程中。关闭面板、detach 或 `/reload` 不停止它；正常退出 Pi 会停止派发、取消全部研究角色和实验，并做有超时限制的收尾。

重新 `/evoresearch attach <research-id>` 时：

- 活 owner 不会被另一个 Pi 抢占；无活 owner 时才重建管理器。
- 已保存结果和未处理消息继续使用原身份，不重复扣预算。
- 中断 Worker 保留工作区和会话，进入 needs_decision；不自动重放工具或重跑实验。
- 原暂停状态、预算和首次启动时间保留；attach 不等于 resume。已明确失败的 Researcher 需用户修正原因后用不带文件的 `resume` 请求重建；重建不解除已有暂停，也不清预算。

外部进程的 POSIX/Windows 边界见[架构](ARCHITECTURE.md#5-暂停退出与恢复)。恢复记录不等于恢复训练内存；续算由项目 checkpoint 机制负责。

## 清理与备份

`.evoresearch/` 会加入仓库的 Git exclude；项目自己的递归扫描、测试和构建也应排除它。嵌套 worktree 共享 Git 对象，但不会隔离 GPU、端口或外部输出目录。

默认保留所有 worktree。清理前确认没有活动进程，保存被引用的非 Git 文件，用 Git worktree 命令清理目录；历史查询仍需原 Git 对象和 Pi 会话。当前没有自动归档或垃圾回收命令。

完整备份包括项目与 Git、外部输出、SQLite 及其一致备份、被引用的 Pi 会话。不要只复制正在写入的 `state.sqlite` 而漏掉 WAL；可先正常退出持有研究的 Pi 再备份。仅复制项目不能恢复全部协调状态与对话。
