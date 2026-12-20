# 文件、会话与恢复

[文档入口](README.md) · [数据库设计](DATABASE.md) · [上下文设计](CONTEXT.md)

研究证据留在项目与 Git，协调状态保存在用户级 SQLite，对话保存在 Pi 原生 JSONL。这三部分互相引用，完整备份需要一起保留。本页介绍文件位置和退出恢复；表结构、字段和增量事件单独见[数据库设计](DATABASE.md)。

## 项目目录

```text
目标项目/
  research.md
  research_spec.json
  .gitattributes                         # 大文件的 Git LFS 规则
  .pi/evoresearch/config.jsonc                   # 可选项目配置（或 config.json，二选一）
  evo-baseline-<commit>/                  # 与 baseline 分支同名
    result.json
    run-1/
      metrics.json
      其他需要留档的运行产物…
  .evoresearch/<research-id>/
    researcher_handoff.md                # 最新一次 refresh 的交接文件
    supervisor.log                       # 后台 Supervisor 启动与进程诊断
    logs/<role>-<id>-<nonce>.log          # 角色进程 stdout/stderr，非实验日志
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

`check`、`start` 根据 Pi 当前工作目录确定 Git 仓库，再读取其根目录的 `research.md`；`resume` 使用已连接研究保存的任务文件路径，配对规则见[任务约定](TASKS.md)。研究目录不另存任务 Markdown 或 spec。SQLite 里的启动原文不改，已提交的任务文件也随 Git 继承。Researcher 的工作目录就是这个研究目录。

Researcher 在研究目录工作，没有自己的候选代码 worktree。Worker 的分支为 `evo-<worker-id>`，Reviewer 在该 Worker 的 worktree 审查。子 Worker 从父提交建立新分支，自己的证据写在新 ID 目录；继承来的 baseline 和父代记录保持只读。

后台进程的启动和原始 stdout/stderr（包括插件 console 输出）写入上述诊断文件，不输出到前台终端，不写入原生会话 JSONL，也不作为模型上下文。它们与正式实验的 `run-<n>/execution.log` 分开；后者仍是需要提交的实验记录。

`research_id`、`worker_id`、`evaluation_id` 使用 12 字符随机 ID。`run-<n>/` 是单个 Worker 内的执行序号，失败后不回收。Store 从项目根目录、研究 ID、Worker ID 和运行序号还原这些路径，详见[路径如何还原](DATABASE.md#路径如何还原)。

## baseline 与实验文件提交

baseline 分支和目录的后缀是**准备前** HEAD 的前 7 位小写十六进制字符。准备时先提交待测代码、任务文件和配套配置，同一 commit 下完成重复测量，最后提交 baseline 证据；`start` 固定的是包含代码和证据的最终提交，其 commit ID 不一定与目录后缀相同。

Worker 提交实现和 assignment；程序逐轮提交运行输出，complete_worker 生成并提交最终 result 和传入的 report。大文件使用 Git LFS。Git/LFS 必须已安装和配置，`.gitattributes` 中需有已提交的 LFS 模式。正式运行由框架保存 `execution.log`；baseline 不要求这个文件，也没有 `executions.json`。

完成校验核对 assignment、report/result、选中运行的 metrics，以及它们与运行代码、输出提交的关系。每次实验结束且工作区检查通过后，自动保存本次 run 目录中的全部文件，记录 output_commit 并建立固定 Git 引用；当前分支中的 run 文件必须与归档一致。文件校验读取每个选中 run 真实 output_commit 中的 metrics.json，核对记录的测量值，并检查当前 HEAD 没有修改已保存输出；聚合函数只接收测量值，不读取文件。干净回退可以从工作区移除后续 run，归档文件仍可通过 output_commit 读取，因此最终交付不要求包含所有历史 runs。脚本执行或指标校验失败也保存输出，但不参与聚合。工作区检查失败时不自动提交，output_commit 为 null，文件留给 Worker 处理；手动提交不补登记，也不继承批准。自动保存失败记录 archive_error，运行标为 failed，并终止 Worker；不重试保存。准备检查和 Worker 完成检查使用 Git LFS 原生 `fsck --pointers --objects`，验证引用的指针和本地对象，不访问远程下载。

已提交的任务文件和 .gitignore、baseline 的 metrics/result、Worker 已提交的 assignment/report/result，以及归档 run 文件共用本地文本读取规则：普通 Git 文件直接读取，LFS 指针解析为本地对象内容；查看不会触发远程下载。原始 Git blob 读取仍保留给指针及对象校验。框架生成的 result/report 只对这两个明确路径强制加入 Git，不受项目宽泛忽略规则影响，也不会顺带提交其他文件。

Git worktree 共享对象库，但检出的文件仍各自占磁盘。ignored 数据、虚拟环境和未提交文件不会自动复制给子 Worker；setup 必须能在新 worktree 工作。worktree 也不隔离 GPU、端口或外部输出目录。

## 用户级文件

| 默认位置                                                | 用途                                        |
| ------------------------------------------------------- | ------------------------------------------- |
| `~/.pi/agent/evoresearch/config.json` 或 `config.jsonc` | 用户级框架配置                              |
| `~/.pi/agent/evoresearch/state.sqlite`                  | 所有研究的协调数据和事件                    |
| `~/.pi/agent/sessions/`                                 | Pi 原生会话文件，按数据库保存的实际路径访问 |

设置 `PI_CODING_AGENT_DIR` 后，用该目录替换 `~/.pi/agent`。数据库是框架自己的状态存储，并非 Pi 的服务；进程句柄、连接和可重建队列仍在 Supervisor 内存中。

数据库采用 WAL 和短写事务。进程运行期间还可能存在 `state.sqlite-wal`、`state.sqlite-shm`。每项研究通过 `supervisor_pid`、`supervisor_start_identity` 和 `supervisor_instance_id` 认领管理权；PID 与启动身份一起检查，避免 PID 被复用后误认进程。管理权检查和 SQLite 写锁解决的是不同问题。

## 原生会话引用

三个正式角色沿用 Pi 按工作目录分组的存储方式，默认路径为：

```text
~/.pi/agent/sessions/--<工作目录编码>--/<时间戳>_<session-id>.jsonl
```

工作目录编码来自绝对路径：去掉开头的路径分隔符，再将路径分隔符和冒号替换为 `-`。Researcher 使用 `<项目>/.evoresearch/<research_id>/`；Worker 与审查它的 Reviewer 都使用该 Worker 的 worktree，因此位于同一个 sessions 子目录，但各有独立 JSONL。这里不按角色名称再分目录，也不把对话 JSONL 存入项目研究目录。界面的 Session file 显示实际文件路径。

Researcher refresh 保留原进程和 Agent，继续写同一个会话文件，以原生 compaction 重置上下文。API 错误恢复继续原进程和原会话；内部故障 Researcher 收尾后重新打开原会话，不能安全继续时明确报错。从已停止研究派生时创建新会话。复用 Reviewer 也继续写同一个文件，各轮审查保存各自的历史边界。角色与文件的对应关系以数据库引用为准，不能只靠目录名判断。路径构造见 [session.ts](../../src/pi/session.ts)。

同一 Worker 的 Reviewer 共享背景仅缓存在 Supervisor 内存，通过 IPC 交给角色进程；Worker 结束或 Supervisor 关闭时释放。不会新增缓存文件、数据库字段或 JSONL 缓存元数据，也不从 user 消息提取缓存。完整首次输入由 Pi 正常记录为一条 user 消息。Reviewer 是独立新会话，不复制 Researcher 原生历史或初始化 compaction。详见 [上下文设计](CONTEXT.md#构造本次审查上下文)。

pi-subagents 的助手会话默认放在父 JSONL 旁边的同名目录内，由上游按运行 ID、前后台任务及 fork 等方式继续分组。显式 `sessionDir` 或插件的 `defaultSessionDir` 可改变位置；没有父会话路径时，上游使用临时目录。详见 [Subagent 会话存储](SUBAGENTS.md#助手会话存储)。这些对话与研究目录中的进程诊断日志不同，备份会话时应连同助手目录一起保留。

Worker JSON 只保存会话引用。下例展示 Store 返回的对象，其中 `file_path` 从 `session_files` 表补齐。

```json
{
  "file_path": "/absolute/path/to/session.jsonl",
  "session_id": "native-session-id",
  "leaf_id": "context-leaf-id",
  "last_entry_id": "last-recorded-entry-id",
  "branch_hash": "content-hash"
}
```

`leaf_id` 固定当前上下文分支，`last_entry_id` 固定完整历史的最后一条原生记录，`branch_hash` 用于核对选中分支内容。回退分支不会清除之前的完整历史，因此两个 ID 可以不同。Worker 的 `researcher_session_snapshot` 指向派发时的 Researcher 历史，包含 `launch_worker` 的 assistant 消息及该批真实工具结果。Reviewer 以它构造继承上下文；这不是当前 Researcher 会话的实时镜像。

记录的位置或祖先缺失、entry ID 重复、父引用成环时拒绝读取该分支；不自动改写或修复 JSONL，也不切到文件最新对话。历史读取到保存的 `last_entry_id` 即停止，基础 system prompt 跟随 `leaf_id` 指定的分支。

Pi compact 会追加摘要，旧历史仍在文件中。界面因此能分别展示完整历史和压缩后保留的上下文。历史查询使用实体快照中的原生记录 ID 限制可见范围，不保存会话字节偏移；报告和已归档实验日志按 `commit:path` 读取，避免用现在的文件内容冒充过去版本。失败实验没有 output_commit 时，Live 可查看现存日志，历史视图明确显示日志未保存；强杀收尾后的 unknown 实验保留尽力读取现存日志的规则。

`refresh_researcher({handoff})` 覆盖研究目录中的同一份 `researcher_handoff.md`。同一会话追加汇总 summary，summary 引用该文件而不加载全文；完整历史保留，模型上下文不保留旧对话原文。交接文件不另建每代副本。具体顺序见[上下文设计](CONTEXT.md)。

## 写入顺序与失败边界

| 操作         | 主要持久化步骤                                                                            |
| ------------ | ----------------------------------------------------------------------------------------- |
| start        | 保存冻结任务、baseline、配置、研究身份和初始事件                                          |
| launch       | 保存 Worker、assignment、父代和会话引用，同时增加累计派发数；随后创建 worktree 并启动角色 |
| review       | 冻结 reviewed_commit，保存显式 decision、Markdown 反馈和 Reviewer 会话             |
| evaluation   | 排队；取得容量后登记 run、获批 code_commit 及命令；执行并校验，工作区检查通过后提交输出；登记 output_commit、退出状态和测量 |
| complete     | 校验当前 HEAD 和实验记录；completed 筛选成功 runs 并生成 result.json，与报告一起提交；登记 result 和 final_commit，保存会话后标记完成并通知 |
| 结果通知交付 | 消息先在 SQLite inbox 排队；完整消息及其 ID 写入 Researcher 会话并落盘后，确认已投递      |
| 人工输入派发 | 先在 inbox 排队；会话持久保存输入派发元数据并确认 inbox，再调用 Pi 原生输入或命令处理     |

SQLite 当前记录与对应事件在同一事务提交。Git 提交、文件写入和 SQLite 之间没有一个共同事务。框架保存失败可能留下已创建文件或提交，不自动回滚或修复；该 Agent 报错退出。SQLite 写入失败则停止 Supervisor，由统一收尾关闭未完成记录。Worker 完成通知的批量交付和去重见[上下文设计](CONTEXT.md)。

## 退出、状态核对和派生

同一 Git 项目同时只允许一个运行中的 Research，包括暂停状态；所有关联 worktree 通过规范化的 Git 公共目录识别为同一个项目。SQLite 的 `project_owner:<Git 公共目录>` 记录项目持有者，Supervisor 启动事务同时校验和登记所有权，避免并发启动绕过前置检查。停止后保留指针供下次核对，确认原进程停止后才允许接管。一个 Research 同时由一个独立后台 Supervisor 管理，其 PID 和启动身份用于识别实例。前台 Pi 只是客户端：关面板、浏览器、Pi `/reload` 或退出前台 Pi 都不会停止后台研究。

交互式 Pi 启动时检查当前配置目录中的整个研究数据库，从任意目录启动都能发现其他项目的未收尾记录。确认 Supervisor 已退出后，使用现有收尾流程补齐记录。Pi 按研究显示项目路径和 ID，单项收尾失败时提示原因并继续检查其他项。启动检查使用当前数据格式；升级前要用能读取旧库的版本完成收尾。见[数据库迁移](DATABASE.md#数据库迁移)。

`/evoresearch check` 根据 Pi 当前工作目录确定 Git 仓库，再读取其根目录的 `research.md`，核对该 Git 项目的研究记录，不因此启动 Agent；TUI 提醒已有研究，对未正常收尾的记录显示 warning。`start` 复用这项项目检查；`attach` 同样核对 Supervisor 的进程身份，确认异常退出后补齐中断记录，即使旧数据库状态仍为 running；它不执行 baseline 等完整启动检查。进程 ID 和启动身份仍然对应活进程时保持原状；身份无法确认时也不会假定进程已死。对于确认已停止但缺少完整收尾标记的实例，补齐中断记录后再打开只读查看或从旧研究派生。

收尾和重新启动都需确认上一实例的角色进程及其 ProcessGuard 已经退出，避免角色先退出、独立的守护进程仍在终止实验时就封存日志或启动新的执行者。对单项研究执行状态核对时，即使已有 exit 收尾记录，也会检查已登记的角色和守护进程 PID 与启动身份；尚存活或身份无法确认时，等待超时会明确报错，不直接接管。Linux 和 macOS 的僵尸进程视为已经退出；PID 被其他新进程复用不会当作旧实例仍存活。

Windows 先探测 PID 是否存在，明确已退出时不再启动 PowerShell 查询身份，避免历史角色较多时反复创建查询进程。存在的 PID 仍需比对启动身份，权限或身份无法确认时保持 `unknown`，不据此接管。

新研究及其 Researcher 在 Supervisor 取得所有权前均记录为 `stopped`。Supervisor 在取得所有权的同一事务中将新研究设为 `running`、Researcher 设为 `starting`，创建新的 `supervisor_instance_id` 并保存运行记录。若启动握手失败，前台先确认所启动的子进程退出，再调用统一收尾入口；尚未取得实例的失败启动保留 stopped 并记录原始失败说明，不伪造 Supervisor 运行记录。并发启动已推进状态时，不以旧失败覆盖新状态。`/evoresearch stop` 请求后台取消 Researcher、Worker、Reviewer 和托管进程，补记日志和中断状态；它只停止已连接的研究，不关闭前台 Pi。完成后保留当前研究的只读查看，允许随后 start。若角色或托管进程未及时结束，stop 返回“仍在停止”的错误，Supervisor 继续收尾并保留项目占用，期间不能启动另一项研究。收尾写入失败明确报错，不宣称日志已完整保存。

数据库收尾集中在 `supervisor/recovery.ts`。正常 stop 先取消角色并等待退出、处理最终登记；强杀后由 Pi 启动检查或 `check`、`attach`、`start` 等命令触发相同的恢复流程。确认旧角色及守护进程退出后，在一个 SQLite 写事务中登记全部未完成任务的中断、关闭 runtime、撤销该研究的管理及角色 token、写入 stopped 状态与实例 exit。各实体仍有独立事件，但整次收尾一起提交；任何写入失败都会整体回滚，下一次核对重新执行业务收尾。恢复不检查 Git 输出引用，不补记未登记的 output_commit，也不修改分支、暂存区或推断测量成功。取证结果与进程清理回执先保存，供重试复用；它们不将任务提前标记为结束。进程探测与 ProcessGuard 清理回执在事务前处理，不在持锁期间等待进程。异步实验结束或进程核对返回后仍需检查当前实例，旧回调不能在封存或新实例接管后改变结果。

用户 stop 的 exit 原因为 `user_stop`；Supervisor 自身致命故障后收尾退出记录 `supervisor_error` 和原始错误；Supervisor 消失且没有 exit 时记录 `unclean_exit` 和发现时间，不猜测是强杀、崩溃还是断电。恢复先读取最后业务 event 与原生会话（含 subagent）的完整记录时间，将最后可信活动作为估算结束时间保存到 supervisor_runtimes.data.last_activity_at；缺少会话时退回业务 event。取证在旧进程的收尾等待之前完成，避免把恢复期间的取消消息或修复事件算成原运行时长。界面明确标注估算，不冒充实际退出时刻；重复核对不改变已保存的估算。并发核对时，较慢的旧操作不会覆盖已完成的收尾或新实例状态。前台 Pi 退出不写研究退出记录。Supervisor 在模型请求结束或确认角色进程退出时归还名额。

- 已完成 Worker、结果、会话和未处理 inbox 保留。
- 未完成 Worker（包括尚未启动的 assignment）转为 `interrupted`，保留工作区和中断原因，不自动重新执行。
- 未确认结束的实验保存为 `unknown`，核对进程身份；不能仅凭输出文件推断成功。可能仍存活的实验继续保留不确定状态及相应容量约束。实验结果与资源占用分别判断：Worker 已终止且其角色清理均已确认后，unknown 历史记录不再占用新实验额度；仅确认 shell PID 消失不足以释放仍待清理的资源。
- 不恢复实验进程内存、不重放半截工具调用、不自动启动 Researcher。

这里的补记写入 SQLite 的状态、事件和错误详情，不向原生 Pi JSONL 伪造 Assistant 报错或工具返回。会话查看仍以最后成功登记的会话引用和读取边界为准；Supervisor 消失后角色写入 JSONL、但未能登记的尾部内容不会自动扩大这个边界，内存里尚未落盘的流式内容也无法恢复。实验 `execution.log` 保留在文件系统中，不记录文件长度、不生成日志增长事件，不从残缺输出推断成功。强杀后的展示按最后保存的状态尽力提供已有内容与中断原因，不补造丢失的输出；停止与历史视图清空 LLM 占用、实验等待队列及 TPS 等实时读数。

`start`、`attach` 和 `clean` 的选择列表都从当前 Git 工作区的 `.evoresearch/<research_id>/` 读取 ID，再按 ID 查询当前 Pi 的 SQLite 数据库，只保留 `project_root` 与工作区根目录一致的记录。列表按数据库中的 `created_at` 从新到旧排列。

交互式 `start` 只提供曾启动 Supervisor 且已停止的研究作为派生来源。没有候选时直接新建独立研究。有候选时，可选择全新开始或从旧研究派生。

- **全新开始**：创建独立 `research_id`，冻结当前任务、baseline 和配置，使用干净的上下文；刷新计数从 0 开始，旧研究保持独立。
- **从旧研究派生**：创建新的 `research_id`、研究目录、配置快照和 Researcher 会话。新一轮使用当前任务限制，时长预算和 proposal 计数从零开始。TUI 和 Dashboard 展示沿派生路径累计的研究时长和 token 用量。只有任务与评测 baseline 保持一致时才能派生。原研究保持已停止，仍可从同一项记录再次派生。

派生后，新研究可以查询祖先 Worker 的结果、审查、运行日志及原生会话。已完成 Worker 可以用作新 Worker 的代码父代。Researcher 按启动时的选择，从摘要或原对话继续。原研究的记录、Agent 和实验进程仍归原研究。每段研究独立保存事件，Dashboard 在回放时沿父子关系依次读取。

`start [user_prompt]` 的可选输入在取得 Supervisor 管理权的同一事务中保存到 Research 的 `startup_input`，随后加入新 Researcher 的首轮消息；认领失败不覆盖它。不传或只传空白时清除该字段，历史事件及会话保留原内容。resume 沿用原会话，不重复追加该输入。

`start` 和 `clean` 还会检查整个 Git 仓库的运行状态。即使活跃研究位于另一个关联 worktree，或研究目录已丢失，它仍会阻止新研究启动和手动清理。无交互界面的 `start` 在没有活实例时直接创建新研究。

`start` 成功后自动连接新研究，Pi `/reload` 保留当前连接。`view` 和 `dashboard` 只使用已有连接。

`attach <research_id>` 跳过菜单。无论 ID 来自菜单还是手动输入，连接前都会检查本地研究目录和数据库中的项目归属。检查通过后，Pi 才在 SQLite 中原子认领该研究。每项研究同时只允许一个 Pi 连接，原 Pi 断开或退出后另一 Pi 才能接手。

研究运行时，Pi 连接 Supervisor 的内部 API，核对研究 ID 和实例 ID。研究已停止时，Pi 在打开只读查看服务前再次检查项目清理锁和研究目录。若正在清理或目录已消失，连接失败并释放本次新认领的占用。两种 API 都仅供本机访问，不提供网页。

`dashboard` 按需在当前 Pi 启动独立网页服务，运行中将已认证 API 请求转发到 Supervisor，停止后直接读取保存记录。网页服务优先使用研究配置端口，占用时改用系统分配端口。stop、detach、切换 attachment 或退出 Pi 都关闭网页服务；stop 保留只读 attachment 及其占用，不自动重开网页。只读服务不轮询其他 Pi；实时网页仅保留 Supervisor 进程退出检测。

`researcher_refresh_count` 仅统计成功的主动 refresh：摘要和新会话位置保存成功后增加一次，重复登记不重复增加。失败、尚未完成、从旧研究派生、API 恢复、内部故障恢复和退出状态核对都不增加。运行身份由已有 nonce/token 校验，refresh 来源按请求关联，不依赖这个统计值。

Researcher 的 API 错误和内部故障都会暂停所有新 LLM 请求；当前请求、工具和后台实验仍可完成。API 错误记录 `api_error` 并保留角色，`resume` 只恢复当前 Supervisor 持有、未结束的对应 Agent，继续原生模型流程，不追加 Continue 或摘要。内部故障记录 `failed` 并收尾；确认旧角色清理后，resume 重新打开 Researcher 原会话，同时恢复其他当前 API 等待角色并将研究设为 running。文件或会话身份校验失败时再次报错并暂停；单纯缺少工具返回交给 Pi 处理。内部故障的 Worker／Reviewer 不自动恢复。Supervisor 自身致命失败结束整个实例，需 `start` 从旧研究派生。完整边界见[命令参考](COMMANDS.md)。

## 外部进程与平台

每个角色进程保持与 Supervisor 的 IPC 连接，Supervisor 异常消失时角色会收到断开并中止，不把前台客户端断开误认为研究结束。角色与托管 shell/实验通过退出流程和 ProcessGuard 清理。正常停止时继续转发命令已经写入管道的剩余输出，避免退出过程中丢弃日志尾部；输出读取阻塞不会阻止辅助进程收尾。POSIX 使用进程组和守护机制，尽量在角色或管理进程退出后终止关联进程。内核强杀、第三方自行分离的进程仍不能承诺完整清理。

Supervisor 也有独立 ProcessGuard，管理它自己执行的 Git/LFS 命令，包括 worktree 创建、提交、检出及证据校验；Git hooks、LFS filters 等命令后代也在该命令的管理范围内。Agent 内框架执行的 Git/LFS 复用该 Agent 自己的 Guard，两者不共享。单独强杀 Supervisor PID 后，其 Guard 通过 IPC 断连清理命令，不依赖同时杀掉 Supervisor 进程组。启动登记 Guard PID 和启动身份，查询启动身份不可用时记录 null。停止及异常恢复先等待它退出，再读取清理凭据。无法确认时记录 `unconfirmed`，仍可完成收尾并只读查看。重新启动或切换同一 Git 项目的研究需要自动确认清理结果，或通过 [`force-unlock`](COMMANDS.md#人工解除项目锁定) 记录人工确认。前台 `check` 等非 runtime 调用仍使用普通本地 Git 进程。

Windows 自动尝试 Job Object：每个 ProcessGuard 在接受命令前加入一个启用 `KILL_ON_JOB_CLOSE` 的 Job，作为自身意外退出时的内核兜底。它还为每条命令创建独立 Job，**句柄由外层 Guard 持有**，命令启动助手先加入该 Job，随后才收到启动命令。这样没有“实验已经执行才加入 Job”的窗口。原 shell 退出后，外层 Guard 继续查询 Job，等待被重定向输出的后代结束；取消时调用 `TerminateJobObject`，确认成员数归零后再报告结束，其他命令不受影响。启动助手意外退出也会触发其 Job 的清理。

Guard 在 Windows 上也采用 detached 启动，避免所属 Agent 被强杀时，被 Node/libuv 的父进程退出清理连带终止，来不及处理 IPC 断连。Supervisor、角色和 Guard 启动使用 `windowsHide`，避免创建可见后台控制台；这不改变 IPC 或退出归属。detached 不代表可以逃离外部宿主不允许脱离的 Job。Job 句柄不传给实验；外层 Guard 死亡时最后一个句柄关闭，由 Windows 终止其 Job 中的成员。等待命令 Job 清空的超时使用单调时钟，不受系统时间回拨影响。

可选原生依赖缺失或 Job 注册失败时记录 warning，仍允许 best-effort 运行，使用 `taskkill /T /F`。清理等待覆盖 taskkill 的 5 秒期限，不提前退出；启动失败、非零退出和超时都会报告错误，即使原 PID 已消失也不把失败改成成功。降级模式不能可靠跟踪已脱离 shell 的后代，成功执行 fallback 不构成 Job 级保证。该机制不覆盖外部服务、WSL 内部进程或未归入 Job 的进程；尚未完成 Windows 真机验证。

Supervisor 与各 Agent 的 ProcessGuard 都把临时清理凭据写在 `state.sqlite` 同目录，文件名为 `state.sqlite.guard-<role>-<id>-<launch>.cleanup.json`。JSON 保存本次启动标识（`launch`）、Guard PID（`pid`）、清理是否确认（`confirmed`）及错误列表（`errors`）。Guard 用临时文件和原子重命名写入。写库方等待 Guard 退出，核对启动标识和 PID，提交 SQLite 后删除凭据。对于升级前启动的 Guard，恢复流程也会尝试读取原研究 `logs/` 里的凭据。运行日志照常放在研究目录。

文件缺失、损坏、标识不匹配或清理超时均记为 `unconfirmed`。Supervisor 结果写入 `supervisor_runtimes`，Agent 结果写入 `agent_runtimes`。

Supervisor 的凭据还记录启动它的 Supervisor PID 和启动身份（`owner`）。如果 Supervisor 在登记运行前退出，启动恢复和项目检查会核对该进程已退出、数据库中也没有本次运行，再删除这份凭据。

如果 Supervisor 来不及登记 Agent 的 Guard PID，恢复该研究时会检查相关进程是否已退出。满足条件时，框架保存能读取的错误详情，保留 `unconfirmed` 状态，再删除临时凭据。

单独强杀未完成的 Worker 时，Supervisor 立即记录 `failed`，用 queue inbox 通知 Researcher，并取消这个 Worker 尚在执行的 Reviewer；相关审查记为 `interrupted`。Worker 的失败或完成状态不立即释放并发名额：其自身及 Reviewer 的 Guard 仍在收尾或结果未确认时继续占用，晚到的成功清理结果可以解除占用。Reviewer 内部故障时，等待它的 Worker 收到审查错误；旧 Reviewer 未完成清理前不启动下一轮。Reviewer 的 API 等待仍保留原审查，Worker 继续等待结果。Researcher 故障不会连带终止正常 Worker 的工具或实验，但会阻止它们发起新模型请求，直到用户恢复。

可执行收尾的角色在失败或停止时，仍会保存最终原生会话引用，包括模型报错和工具取消后产生的记录。失败、中断或取消的 Worker，以及未完成审查的 Reviewer，允许补齐这些会话记录；已接纳的完成/放弃结果及完成审查的会话边界保持不变。SIGKILL 无法执行这一步，保留最后一次已确认的引用，不把未知内容补进历史。

手动压缩命令只交给当前 Researcher 进程，退出后不会重放。人类输入和 Worker 通知所在的 inbox 继续保留。研究暂停或 Researcher 不处于 running/idle 时，不接收新的人工输入或手动压缩请求。Supervisor 退出时，内存中的 LLM 队列随之消失。恢复流程仍须确认旧角色进程退出。

清理结果未确认时保留错误和容量约束，需要排查残留进程，不能仅修改 Agent 状态来假定资源已释放。正常管道收尾会继续读取已写入输出；强制终止 Windows 命令 Job 会同时终止启动助手，因此仍在助手内存或尚未转发的管道输出不能保证保存。

这些管理范围不自动覆盖插件自行 spawn 的进程。nicobailon/pi-subagents 的后台助手有自己的 runner 和终止流程；助手执行的项目命令、第三方扩展或自行分离的后代，不因此获得本项目 ProcessGuard 的完整清理保证。宿主被强杀时不能承诺所有插件进程都已退出。具体集成与限制见[Subagent 集成](SUBAGENTS.md)。

项目内的新研究直接存放在 `.evoresearch/<research-id>/`。研究 ID 是 12 位小写字母与数字；如需增加项目共享文件，应使用语义明确、与研究 ID 不冲突的名称。当前没有其他固定顶层内容，也不迁移旧目录。

## 清理与备份

准备好的项目在已提交的 `.gitignore` 中写入 `/.evoresearch/`。`/evoresearch check` 用 baseline 提交里的这份文件确认该目录被忽略；`request_review()` 再检查 Worker 工作区里的 `.gitignore` 仍忽略它。校验直接用 `ignore` 库解释根目录 `.gitignore` 的内容，检查 `.evoresearch/` 目录本身，不创建临时仓库，也不读取或修改 `.git/info/exclude`、全局忽略规则或 Git 模板。项目递归扫描、测试和构建也应排除它。

### 手动清理

`/evoresearch clean` 先列出当前检出目录下的 `.evoresearch/<research-id>/`，再用当前 Pi 数据库中的 `project_root` 核对归属。手动删除研究目录会让该研究从 `start`、`attach` 和 `clean` 的候选列表消失，可能留下 Worker 分支和 LFS 文件。自动回收单个 Worker 的 worktree 会保留研究目录，不影响候选列表。确认后，命令重新核对项目、进程和 Git 状态。若项目仍有研究在运行、相关进程退出情况无法确认、worktree 被锁定或移到别处，清理会停止。

- 对选中研究仍登记的 Worker 执行 `git worktree remove --force`，删除对应的本地 `evo-<worker-id>` 分支与 `refs/evoresearch/runs/<research-id>/…` 归档引用。先前自动回收了 worktree 的 Worker 也会清理分支。保留 `evo-baseline-*`、其他分支和远端数据。
- 删除选中的 `.evoresearch/<research-id>/`，包括未提交文件、被忽略的文件和日志。仅在 `.evoresearch/` 已空时删除该父目录。无法从当前数据库确认归属的其他目录会保留。
- 在移除引用前，从所选 Worker 分支、分支 reflog、Worker 暂存区和实验归档收集 LFS 指针。这样也能找到已回退的提交和只暂存过的文件。移除引用后检查保留的 Git 引用、reflog 和暂存区，只删除已无引用的候选对象。跳过自定义 LFS 存储。普通 Git 对象由 Git 自行回收，命令不会清空 reflog 或执行全仓库 prune。
- 清理前会核对 SQLite 文件的实际位置。即使通过符号链接访问，数据库位于待删目录内时也会拒绝清理。SQLite 和原生会话仍保留。研究目录缺失时，无法通过 `attach` 连接，也无法从该研究派生。

### 自动回收 worktree

Supervisor 只管理当前 `research_id` 的 worktree。启动时检查本研究已有的终态 Worker，运行中由 Worker 退出、取消完成或启动失败触发检查。队列按结束时间排序，默认保留最近 50 个符合条件的 worktree。每个 fork 的队列独立。配置见 [worktree_gc](CONFIGURATION.md)。

- 先等 Worker、Reviewer、相关请求和进程清理结束。正常 stop 在角色退出后、关闭 Supervisor 的 ProcessGuard 前尝试最后一次回收。超时、强杀或进程状态无法确认时可能保留额外目录。
- 有未提交修改、暂存内容、普通未跟踪文件，或实验目录里有未跟踪文件（包括被忽略的日志）时跳过，不占名额。若某个 run 没有 `output_commit` 且目录仍有内容，也跳过。已保留的目录在实际回收前再次检查。
- 仅执行 `git worktree remove`，不使用 `--force`。实验记录目录以外的 ignored 文件（如缓存、虚拟环境）会随 worktree 删除。需要长期保存的数据应提交或放到外部目录。
- 保留分支、提交、实验引用、SQLite 记录和原生会话。回收后可用 `git show <final_commit>:evo-<worker-id>/report.md` 查看报告，用 `git show <output_commit>:evo-<worker-id>/run-<n>/metrics.json` 查看测量值。子 Worker 从父代的 `final_commit` 创建，不依赖旧目录。

### 归档与备份

每个已保存 run 的输出提交另由 `refs/evoresearch/runs/<research-id>/<worker-id>/<run-number>` 固定引用，Worker 回退后仍可读取。仅删除分支或 `.evoresearch/` 不会删除这些 Git 归档；引用存在时，GC 也不会回收其可达对象。Prepare 在用户确认清理旧研究后，先删除该研究的 worktree、分支及归档引用，再进行 GC/LFS prune；保留其他研究的引用。

清理前确认没有活动进程、保存被引用的非 Git 文件，并用 Git worktree 命令管理检出目录。历史证据仍需要 Git 对象和 LFS 内容；对话仍需要原生会话文件。删除 worktree 后，读取依赖该路径的证据或查询当前 HEAD 也会受影响。

完整备份应包含目标项目及 Git/LFS 对象、需要保留的外部输出、SQLite 的一致备份和所有被引用的 Pi 会话。可先用 `stop` 正常停止研究再备份；只退出前台 Pi 不会停止写入。不要只复制正在写入的 `state.sqlite` 而遗漏 WAL。仅复制项目无法恢复所有协调状态与对话。

当新版提示需要升级数据库时，先停止共用该库的所有研究，再运行 `/evoresearch migrate-db`。命令会备份整个 SQLite 数据库并打印路径。没有迁移路径时，也可保留旧库，在独立状态目录开始新研究。详见[数据库迁移](DATABASE.md#数据库迁移)。

### 多轮实验的提交边界

同一获批实现可以连续运行多轮，所有输出（包括 checkpoint、samples、trace）必须在各自分配的 `run-<n>/` 内。程序在每轮结束且工作区检查通过后自动提交输出，保存获批提交 code_commit 和输出提交 output_commit；自动输出提交沿用实现批准，Worker 自行提交的新版本需审核。Worker 回退前须先结束后台任务、提交保存全部未提交工作，并确认工作区与暂存区干净，再自行 reset 到目标提交。回退后工作区只保留该分支历史中的 runs，其他 runs 保留数据库记录，自动保存过的输出由固定 Git 引用留档。最终 result.json 汇总 code_commit 对应当前适用批准、且输出提交保留在当前分支上的全部成功 runs；失败或其他实现的 runs 不计入结果。框架提交 result/report 后固定 final_commit，子 Worker 继承这个交付 commit。

complete_worker 验证当前分支上的输出提交、对应实现及文件完整性，生成数值均值和非数值原值列表的 result.json，再与 report.md 一起提交。Git LFS 属性、指针及本地对象内容交给 Git LFS 原生校验，不自行解析 .gitattributes 或猜测产物文件名。

Worker 实验产物必须保存实际文件，不能只提交指向其他位置的符号链接；大文件内容通过 Git LFS 保存。普通源码中合法的工作区内部符号链接不受此限制。

主动 abandoned 同样保存并提交 report.md，但不要求 result.json；已有 runs 的归档不被删除或改写。单独取消保存原分支和会话，worktree 遵循上述回收规则。cancellation 记录决策原因，不能确认进程退出时保持 cancelling。
