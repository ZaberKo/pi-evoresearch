# 文件、会话与恢复

[文档入口](README.md) · [数据库设计](DATABASE.md) · [上下文设计](CONTEXT.md)

研究证据留在项目与 Git，协调状态保存在用户级 SQLite，对话保存在 Pi 原生 JSONL。这三部分互相引用，完整备份需要一起保留。本页介绍文件位置和退出恢复；表结构、字段和增量事件单独见[数据库设计](DATABASE.md)。

## 项目目录

```text
目标项目/
  research.md
  research_spec.json
  .gitattributes                         # 大文件的 Git LFS 规则
  .pi/evoresearch.json                    # 可选项目配置
  evo-baseline-<commit>/                  # 与 baseline 分支同名
    report.md
    result.json
    run-1/
      metrics.json
      其他需要留档的运行产物…
  .evoresearch/researches/<research-id>/
    task.md                              # 启动时 Markdown 原文
    researcher_handoff.md                # 最新一次 refresh 的交接文件
    worktrees/<worker-id>/               # Worker 自己的项目根目录
      项目代码和从父提交继承的记录…
      evo-<worker-id>/
        assignment.md
        report.md
        result.json
        run-1/
          metrics.json
          execution.log
          其他需要留档的运行产物…
        run-2/…
```

任务文件名可自定义，配对规则见[任务约定](TASKS.md)。研究目录额外保存 `task.md`，但不另复制一份 spec；两份启动原文都保存在 SQLite，已提交的任务文件也随 Git 继承。

Researcher 在研究目录工作，没有自己的候选代码 worktree。Worker 的分支为 `evo-<worker-id>`，Reviewer 在该 Worker 的 worktree 审查。子 Worker 从父提交建立新分支，自己的证据写在新 ID 目录；继承来的 baseline 和父代记录保持只读。

`research_id`、`worker_id`、`evaluation_id` 使用 12 字符随机 ID。`run-n` 是单个 Worker 内的执行序号，失败后不回收。实际路径也存入数据库，无需通过 ID 猜路径。

## baseline 与证据提交

baseline 分支和目录的后缀是**准备前** HEAD 的前 7 位小写十六进制字符。准备结束时，代码、任务文件、LFS 规则及 baseline 证据一起提交；`start` 固定的是这次最终提交，其 commit ID 不一定与目录后缀相同。

每个 Worker 应提交 assignment、最终 report/result、运行测量和重要产物，大文件使用 Git LFS。Git/LFS 必须已安装和配置，`.gitattributes` 中需有已提交的 LFS 模式。正式运行由框架保存 `execution.log`；baseline 不要求这个文件，也没有 `executions.json`。

完成校验强制核对 assignment、report/result 和选中运行的 metrics，以及它们与代码、执行记录的关系。其他产物是否完整留档由 Worker 按任务及角色要求执行；代码不会逐项检查所有 checkpoint、样本或日志。因此只有 commit ID，不能证明所有未提交的大文件都已保存。

Git worktree 共享对象库，但检出的文件仍各自占磁盘。ignored 数据、虚拟环境和未提交文件不会自动复制给子 Worker；setup 必须能在新 worktree 工作。worktree 也不隔离 GPU、端口或外部输出目录。

## 用户级文件

| 默认位置                               | 用途                                        |
| -------------------------------------- | ------------------------------------------- |
| `~/.pi/agent/evoresearch/config.json`  | 用户级框架配置                              |
| `~/.pi/agent/evoresearch/state.sqlite` | 所有研究的协调数据和事件                    |
| `~/.pi/agent/sessions/`                | Pi 原生会话文件，按数据库保存的实际路径访问 |

设置 `PI_CODING_AGENT_DIR` 后，用该目录替换 `~/.pi/agent`。数据库是框架自己的状态存储，并非 Pi 的服务；进程句柄、连接和可重建队列仍在 Supervisor 内存中。

数据库采用 WAL 和短写事务。进程运行期间还可能存在 `state.sqlite-wal`、`state.sqlite-shm`。每项研究通过 `process_id`、`process_start_identity` 和 `instance_id` 认领管理权；PID 与启动身份一起检查，避免 PID 被复用后误认进程。管理权检查和 SQLite 写锁解决的是不同问题。

## 原生会话引用

数据库不把整段对话复制进 Worker JSON，而是保存引用：

```json
{
  "file_path": "/absolute/path/to/session.jsonl",
  "session_id": "native-session-id",
  "leaf_id": "entry-id",
  "branch_hash": "content-hash"
}
```

`leaf_id` 固定要读取的历史位置，`branch_hash` 用于核对该分支内容。Worker 的 `researcher_session_snapshot` 指向派发时的 Researcher 历史，包含 `launch_worker` 的 assistant 消息及该批真实工具结果。Reviewer 以它构造继承上下文；这不是当前 Researcher 会话的实时镜像。

Pi compact 会追加摘要，旧历史仍在文件中。界面因此能分别展示完整历史和压缩后保留的上下文。历史查询通过数据库保存的会话长度水位限制可见范围；报告按 `commit:path` 读取，避免用现在的文件内容冒充过去版本。

`refresh_researcher({handoff})` 覆盖研究目录中的同一份 `researcher_handoff.md`。新会话只继承汇总 summary，summary 引用该文件而不加载全文；旧会话正常留档。交接文件不另建每代副本。具体顺序见[上下文设计](CONTEXT.md)。

## 写入顺序与失败边界

| 操作           | 主要持久化步骤                                                                            |
| -------------- | ----------------------------------------------------------------------------------------- |
| start          | 保存冻结任务、baseline、配置、研究身份和初始事件                                          |
| launch         | 保存 Worker、assignment、父代和会话引用，同时增加累计派发数；随后创建 worktree 并启动角色 |
| review         | 冻结审查对象，保存反馈和 Reviewer 会话；没有程序解析的审查决定字段                        |
| evaluation     | 排队；取得容量后登记 run、代码及命令；创建目录并执行；记录进程、退出状态和测量            |
| complete       | 校验已提交结果与证据；写入并提交报告；登记最终结果；保存 Worker 会话后标记完成并写入通知  |
| inbox delivery | 消息先在 SQLite 排队；完整消息及其 ID 写入 Researcher 会话并落盘后，确认已投递            |

SQLite 当前记录与对应事件在同一事务提交。Git 提交、文件写入和 SQLite 之间没有一个共同事务。工具失败可能留下已创建文件或报告提交，不能把错误理解为所有磁盘操作都已回滚；根据返回的具体错误修复后重试。Worker 完成通知的批量交付和去重见[上下文设计](CONTEXT.md)。

## 退出与恢复

一个 Research 同时由一个活 Supervisor 管理，运行在持有它的 Pi 或 CLI 进程中。关面板、浏览器、detach 或 Pi `/reload` 不会停止它；正常退出持有进程会停止派发、取消角色和托管实验，并执行有时间上限的收尾。它不是退出 Pi 后仍独立运行的服务。

重新 attach 时：

- 有活 owner 时连接已有服务，不由另一个进程重复派发。
- 没有活 owner 时认领研究，核对保存的状态、请求与外部进程身份，再恢复管理。
- 已完成结果和未处理 inbox 保留原身份，不重复扣 proposal 预算。
- 中断 Worker 保留工作区和会话，转为 `needs_decision`；不自动重放未结束工具或重跑实验。
- 暂停状态、已用预算和研究开始时间保留。attach 本身不等于 resume。

对未经正常交接就中断的 Researcher，恢复路径增加代数、清空当前会话引用并创建新会话，同时保存旧会话引用并投递恢复说明（代码中的 `researcher_recovered`）。它不重放半截工具交互，也不执行主动 refresh 的旧上下文摘要流程。旧原生会话仍可按说明读取。

明确标记为失败的 Researcher 不会无限自动重试。修复原因后，用不带文件的 `resume` 或网页的 Retry Researcher 请求重建；重建保留已有暂停和限制。恢复派发、更新预算的具体语义见[命令参考](COMMANDS.md)。

恢复协调记录不等于恢复训练进程的内存；续算依赖项目本身的 checkpoint 和恢复命令。

## 外部进程与平台

托管 shell/实验通过 ProcessGuard 清理。POSIX 使用进程组和守护机制，尽量在持有进程退出或异常消失后终止关联进程。

Windows 按 best-effort 运行，不以缺少 Job Objects 阻止启动。进程树清理依赖平台终止手段，不能承诺与 POSIX 进程组相同的强制终止保证。

这些管理范围不自动覆盖插件自行 spawn 的进程。pi-subagents Workflow 的 shell gate 由上游 `pi.exec()` 执行，不经过本项目 ProcessGuard；宿主被强杀时可能留下 gate 命令。具体限制见[Subagent 集成](SUBAGENTS.md)。

## 清理与备份

`.evoresearch/` 加入仓库的 Git exclude；项目递归扫描、测试和构建也应排除它。默认保留所有 worktree，目前没有自动归档或垃圾回收命令。

清理前确认没有活动进程、保存被引用的非 Git 文件，并用 Git worktree 命令管理检出目录。历史证据仍需要 Git 对象和 LFS 内容；对话仍需要原生会话文件。删除 worktree 后，读取依赖该路径的证据或查询当前 HEAD 也会受影响。

完整备份应包含目标项目及 Git/LFS 对象、需要保留的外部输出、SQLite 的一致备份和所有被引用的 Pi 会话。可先正常退出持有进程再备份；不要只复制正在写入的 `state.sqlite` 而遗漏 WAL。仅复制项目无法恢复所有协调状态与对话。

当前不提供旧框架版本的数据迁移或兼容层。使用不兼容存储格式时应使用独立状态目录开始新研究，不把修改旧库结构当作常规恢复步骤。
