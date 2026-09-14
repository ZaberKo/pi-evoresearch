# 研究记录放在哪里

当前存储实现如下。research_id、worker_id、evaluation_id 使用运行层生成的12字符随机 ID；这就是完整 ID，不另存一套长 UUID。文中的 `<…-id>` 表示对应 ID，不使用递增代号作为身份。一次启动形成一项研究（research）。研究内每个 proposal 对应一个持久的 Worker：它有自己的 `worker_id`、分支、worktree 和 Pi 会话。Worker 会话恢复仍使用原 ID，不再另外生成 experiment_id。

## 实验内容留在项目与 worktree

```text
用户项目/
  research.md
  .pi/evoresearch.json                # 可选项目配置，可提交Git
  .evoresearch/researches/<research-id>/
    task.md
    handoff-<epoch>.md                 # 需要交接时才写
    worktrees/<worker-id>/             # 此 Worker 的项目根目录
      项目代码…
      evo-<worker-id>/
        assignment.md
        report.md
        result.json                  # 最终实现的有效重复测量均值
        run-1/
          metrics.json、日志、模型文件…
        run-2/                       # 确有第二次执行时才创建
```

准备skill先创建并切换到 `evo-prepare-<short-name>` 分支，提交可运行的代码和脚本，再生成并提交research.md；其中base_commit指向前一次准备代码提交。`task.md` 是研究启动时保存的任务副本，保留目标、范围以及YAML中的Worker上限和停止预算；这些任务参数不从框架config继承。领域准备指南用于准备阶段，必要要求已写入具体任务/代码，不另存一份运行期指南配置。proposal、代码、报告属于各 Worker，在其分支中提交 Git。当前report.md只在实验完成后生成，审查前不要求报告。Worker完成报告与result.json并commit后调用 `complete_worker()`；历史报告按 `commit:path` 读取。

子 Worker 默认保留父 commit 中已有的 proposal、报告和日志，作为可按需查阅的历史；不为创建子 Worker 而删除它们，也不把全部历史文件自动塞进上下文。新报告归入新 worker_id 的目录，新输出使用该 Worker 内本次执行的序号，不能覆盖祖先记录或把祖先指标当成本次结果。父 worktree 中未提交的文件不会随 Git 继承，需要时通过原始证据引用读取。

根目录用一个 `evo-<worker-id>/` 汇集当前 Worker 的方案、报告和输出；例如 `evo-k7m2qav4c6pa/`。这样文件名短，输出归属直接可见，继承来的父代目录也容易区分。ID生成时检查数据库唯一性及现有路径，冲突不覆盖。run-1表示该Worker第一次执行，不是另一个Worker ID；执行序号、内部evaluation_id和输出路径一起持久化，恢复不改号，新执行不覆盖旧目录。每次正式执行固定生成run目录下的metrics.json，日志也留在该目录。项目已有结果由准备skill接入或提取到此结构；大型产物可按明确需要放外部，由报告引用，不改变metrics.json入口。指标、大日志、模型文件不强制进入 Git，不复制到另一套中心归档。框架不要求 overview.md、notes/ 或每轮研究笔记；确有研究结论要补充时，可以写普通 Markdown。

## 后台协调状态放在用户级目录

Pi 的 `getAgentDir()` 返回用户级 Agent 目录，默认是 `~/.pi/agent`，可由 `PI_CODING_AGENT_DIR` 改变。Pi v0.84.2 的公开扩展接口没有自动分配插件专属数据目录的 API；`evoresearch/` 由本插件自行创建，不是 Pi 预建目录。不在项目中创建 runtime/ 和 journal/。[Pi 路径配置](https://github.com/earendil-works/pi/blob/v0.84.2/packages/coding-agent/src/config.ts)

| 保存位置 | 保存什么、为什么 |
|---|---|
| `getAgentDir()/evoresearch/config.json` | 角色模型、上下文策略默认值与共享LLM并发上限；项目在.pi/evoresearch.json覆盖，任务限制另在任务YAML |
| `getAgentDir()/evoresearch/state.sqlite` | research 与 Worker 索引、继承关系、已接受派发、预算、消息去重、结果是否已由 Researcher 处理、恢复所需的实验进程记录、LLM请求占用、有效配置版本和事件序号 |
| Supervisor 内存 | 当前进程句柄、连接、缓存和可从持久状态重建的队列 |

**使用磁盘 SQLite 文件，不使用 `:memory:` 数据库。SQLite 是本框架新增的依赖，不是 Pi 提供的全局状态 API。** 数据库保存恢复数据及管理者认领记录，不能保存活的Session、进程句柄或直接终止实验。记录的 PID、地址和租约也必须核验，不能在重启后直接认定仍有效。

之前的“跨实验操作记录”实际指后台协调历史。例如：一个 Worker 的派发已接受，但 worktree 尚未建好；另一个 Worker 的报告已提交，但 Researcher 还没处理。代码、报告和日志仍在 worktree；数据库只记这些操作是否已接受、执行或处理，以及文件、commit、会话的引用，避免恢复时重复派发或漏掉结果。

原 journal 的这部分职责改由全局数据库的事件表承担，不再每次操作都在项目里写文件。TUI/Dashboard、Researcher及普通调查助手通过统一查询服务读取同一份状态。SQLite同时保存已接受的主指标、辅助观察及证据引用，支持实验列表、过滤和排序；不用遍历worktree重建清单。完整报告、代码和日志仍通过文件与Git查阅。

查询最新序号时，在同一个读事务内直接读取当前状态表；旧序号从事件重建。两条路径保持相同排序，翻页不会因新事件提交而漏项或重复。

实验日志在运行时记录可读长度，结束时将最终长度与执行结果一同提交；日常只检查未结束实验，恢复时补查缺失记录。已保存的终态日志长度不随文件后续变化改写。最终日志读取失败会记为实验失败，已确认退出的进程仍释放资源。

## 管理者、退出与恢复

每项研究只有一个管理对象，运行在持有它的Pi进程内。SQLite事务原子认领research，保存owner PID、启动身份和实例ID；另一个Pi不得抢占仍存活的owner。心跳迟到不代表owner死亡。当前不再依赖Linux的flock或locks目录，保留SQLite自身事务锁。

正常退出整个Pi：禁止新任务，同时取消全部研究Session及实验，按Worker和执行记录分别保存中断事件，再释放管理者占用；落账失败也会关闭HTTP服务。关闭面板、detach、/reload或切换普通Pi会话不停止研究。

Linux/macOS的实验由独立小看护进程启动并登记进程组；Pi被SIGKILL后，IPC断开，看护终止这些进程组后退出。仅覆盖经过该后端启动且未逃离进程组的程序；不保证看护也被强杀时仍可清理。Windows允许best-effort运行：正常执行、取消与超时尽力清理进程树，强杀或后台后代逃离时可能残留；Job Objects仍为TODO，尚未在Windows真机验收。macOS实现尚未在真实Mac验收。

`/evoresearch attach <research-id>`重新认领无活owner的研究并核对SQLite、Git、输出和Pi会话：
- 已提交的结果和未处理消息按原身份继续处理，不重复扣预算。
- 中断的Worker保留工作区与会话，进入needs_decision；不自动重放未闭合工具。
- 正在运行或身份不明的实验须核实进程组，不能仅凭metrics.json判定成功或直接重跑。
- 不接回独立的Worker Agent进程；角色原本就和Pi一起退出。训练续算要求项目自身提供checkpoint支持。
- pause、预算与首次启动时间保持，attach不等于resume。

SQLite使用磁盘文件、WAL与synchronous=FULL，每次确认先提交，不能依赖退出时才保存。多连接写入由SQLite串行协调；单次写锁不能代替上述owner认领检查。[SQLite并发](https://sqlite.org/wal.html#concurrency)、[持久性](https://www.sqlite.org/pragma.html#pragma_synchronous)

## 会话只用 Pi 原生 JSONL

会话默认保存在 `~/.pi/agent/sessions/`，实际路径遵循 Pi 配置。框架按 `worker_id` 登记其会话引用，**原生历史本身已可读取，因此不另建会话镜像或派发时的备份快照**。[Pi 会话格式](https://github.com/earendil-works/pi/blob/v0.84.2/packages/coding-agent/docs/session-format.md)

Pi 的 compact 会追加压缩记录，不删除此前的历史。我们利用原生记录格式定制摘要内容和后续 prompt 的上下文选择方式。引用需固定 `session_path`、`leaf_entry_id` 及相应记录已持久保存的水位或校验信息，不能只记路径后总是读取最新消息。[Pi 压缩机制](https://github.com/earendil-works/pi/blob/v0.84.2/packages/coding-agent/docs/compaction.md)

子Worker继承父固定历史后，先追加一次特殊compact，之后使用普通Pi compact。Reviewer在request_review时从Researcher派发时固定历史创建会话，特殊compact保留近期原文和受保护事实；不读取后来消息或Worker讨论；Reviewer后续采用普通Pi compact。独立会话是运行记录，不是备份。Researcher特殊compact与refresh重建的区别见[CONTEXT.md](CONTEXT.md)。

普通助手沿用其插件的会话设置；临时助手没有持久记录时，不能承诺恢复。采用的发现应进入报告或交接文件。

## 工作区保留、清理与备份

- 每个新 worker_id 都从固定 parent_commit 创建自己的 `evo-<worker-id>` 新分支和新 worktree，并在新 worktree 中检出该分支，包括从初始代码开始的 Worker；不复用父代或其他 Worker 的工作区。同一 Worker 恢复时可以继续使用自己的工作区。
- Git 对象库共享已提交内容，但各 worktree 检出的文件仍占磁盘空间，不能将“已 commit”理解成完全不增加空间。[Git worktree](https://git-scm.com/docs/git-worktree)
- 默认保留 worktree。用户要求清理时，先保存仍被引用的非 Git 输出并登记位置；只有代码 commit 并不等于保住了日志和模型。
- 仓库内嵌套 worktree 的基本 Git 行为已验证；`.evoresearch` 需从 Git、本项目构建与测试扫描中排除。worktree 不自动隔离 GPU、端口或输出目录。
- 完整备份包括项目文件与 Git 历史、非 Git 输出、全局数据库中该 research 的记录及引用的 Pi 会话。仅复制项目目录能保留研究文件，不能完整恢复后台状态和上下文。

两级配置与LLM请求调度见[CONFIGURATION.md](CONFIGURATION.md)。

继承字段见 [架构说明](ARCHITECTURE_BOUNDARY.md)，具体协议与验收条件见 [PLAN.md](PLAN.md)。

最终 result.json 由 Worker 根据 run 数据生成，complete_worker() 校验后才把指标保存到 SQLite；数值均值由框架重新计算后保存，消除各 Worker 的舍入差异。文件字段为 primary、auxiliary、selected_runs；所有最终实现的成功正式运行都参与算术均值，失败及旧实现记录仅留作证据。框架不保存硬件资源租约；CPU/GPU 使用规则在任务和 assignment Markdown 中。
