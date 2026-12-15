# SQLite 数据库设计

[文档目录](README.md) · [文件与恢复](STORAGE.md) · [Agent 查询接口](TOOLS.md)

SQLite 保存当前协调状态和可追溯的研究事件。**当前行保存实体状态，历史事件保存增量。** Store 读取时补齐可推导的路径。 查询一个当前 Worker 不需要先拼接它的历史事件。

数据库默认位于 `~/.pi/agent/evoresearch/state.sqlite`；设置 `PI_CODING_AGENT_DIR` 后位于该目录的 `evoresearch/state.sqlite`。同一用户数据库可保存多项 Research，但同一 Git 项目同时只允许一项运行（暂停也占用）；各项研究的预算和并发额度独立。

Research、Worker 等内部 ID 由程序随机生成，长度为 12，字符集为小写 `a–z` 和数字 `0–9`。Agent 引用已有 Worker ID 即可；查询不存在的 Worker 返回不存在的错误。

## 实现方式与事务

- `better-sqlite3` 提供 SQLite 连接，Drizzle 声明 schema 并执行常规类型化读写。
- 查询中的 JSON 函数、历史分页、PRAGMA、初始化 DDL 等仍有参数化 SQL。不是完全禁止 SQL，也不是所有业务都裸拼 SQL。
- 启用 foreign_keys、WAL、synchronous=FULL、busy_timeout=5000ms。
- 研究状态写入使用同步 `BEGIN IMMEDIATE` 事务，Git、文件和模型操作在这些事务之外执行。
- 初始化与结构检查集中在 `store/bootstrap.ts`。首次设置 WAL 时如遇其他进程正在切换模式，会有限重试。空库在写事务里再次确认后建表，中途失败完整回滚；已有库在读事务里校验，不占用写锁，也不会自动补表或重建索引。
- 普通读取校验 SQLite 文件头里的 `user_version`，并检查字段、非空约束、主键、索引和外键定义。这个数据格式号同时覆盖表结构、JSON 字段和事件语义。每个数据库文件只有一个 `user_version`，各项研究的事件序号各自计算。

Git 提交和数据库事务不是一个跨系统原子事务。完成过程必须先核查文件与提交，再登记状态；失败时可能留下已写文件或 Git 提交，重试会重新验证证据。

## 数据库迁移

`/evoresearch migrate-db` 升级当前 Pi 配置目录下的整个数据库，与当前 Git 项目无关。

1. 更新插件前，用原版本停止共用该库的所有研究，包括处于暂停状态的研究。
2. 如果之前发生过强杀或断电，先用原版本重开一次交互式 Pi，等启动检查完成收尾。如果原版本还没有启动检查，在涉及的项目运行 `/evoresearch check`，也可以按 ID 执行 `/evoresearch attach <id>`。如果已经更新了插件并遇到未收尾提示，先切回能读取旧库的版本完成这一步。
3. 退出使用该库的 Pi，更新插件并重新启动，再手动执行 `/evoresearch migrate-db`。确认框会显示数据库路径和格式变更。选中 **Back up and migrate** 才会创建备份并升级，默认选中 **Cancel**。

迁移会拒绝 Supervisor 仍在运行、退出无法确认或还需收尾的研究。提示会指出对应的研究 ID；仍有 Pi 连接时会提示在哪个 Pi 执行 `detach` 或退出。

迁移支持从数据格式 11 开始。命令先检查从旧格式到当前格式的每一步，并加载所需的 SQL 和 JSON 转换程序，再取得 SQLite 写锁，核对研究和前台连接状态。

通过检查后，SQLite 将旧库备份到旁边的独立目录，例如 `state-backup-20261120-143052-a1B2c3/state.sqlite`。目录名包含 UTC 时间和随机后缀，写入中的备份文件带 `.partial` 后缀。原库旁边如果有 `state.sqlite-wal` 和 `state.sqlite-shm`，这两个文件由 SQLite 在原目录管理。备份时，SQLite 将 WAL 中已提交的数据写入备份的 `state.sqlite`，这一个文件即可独立打开。后来打开备份时，如果 SQLite 生成 WAL 或 SHM，它们会出现在备份目录中。

只有备份完成才会执行迁移脚本。脚本执行后校验表结构、外键定义及其引用的数据，再把结构变更和 `user_version` 一起提交。

失败提示会指出数据库路径、出错步骤及底层原因。已完成的旧库备份会保留并显示路径。迁移事务失败时会回滚；如果回滚本身也报错，请按提示确认数据库状态后再使用或重试。

格式 11 → 12 给 `researches` 增加可空的父研究 ID。已有研究的父 ID 为 NULL。

格式 12 → 13 在同一事务中删除 `rpc_calls` 表及索引，并精简当前记录、历史事件、业务回执、会话索引和运行元数据中的路径。任一步失败，两项改动一起回滚。升级成功后，旧 RPC 记录只保留在迁移前的备份里。

迁移会先核对当前记录中即将删除的路径和分支名。如果按 ID 和运行序号推导的值与原记录不符，迁移会报错并回滚。

迁移会用旧记录、历史事件和回执中的会话路径核对 `session_files`。索引缺失时补齐。如果同一研究中的同一个会话 ID 对应多个路径，迁移会报错并回滚。

迁移只读取数据库中的记录，无需访问 worktree 或会话文件。inbox 正文、用户指标、命令和错误消息中的路径保持原样。

格式 13 → 14 将 Supervisor 和 Agent 的运行记录从 `metadata` 迁入两张独立表。同一 Reviewer 的多轮运行只保留最后一轮，历次审查内容仍在 `reviews`。如果合并会覆盖尚未确认的进程清理记录，迁移会报错并回滚。迁移同时删除 `cursor_key`、旧实验取消标记和已完成的 Researcher 上下文交接记录。

### 路径如何还原

- 每项研究在 `researches.data.project_root` 保存一次仓库绝对路径。任务文件、spec、baseline 证据目录和项目配置来源相对它定位。全局配置和外部 TLS 文件仍使用原路径。
- Store 根据所属研究的 ID 构造 `<project_root>/.evoresearch/<research_id>`。派生研究读取祖先 Worker 时使用祖先的根目录和研究 ID。
- Worker 的 worktree 在研究目录下的 `worktrees/<worker_id>`，分支和实验目录名均为 `evo-<worker_id>`。assignment、report、result 和每次运行的目录与日志按固定名称定位。数据库不保存这些路径或分支名。普通和 10k fixture 使用相同的目录和分支规则。
- 读取已归档的报告和结果使用 `final_commit` 及仓库内路径，实验输出使用 `output_commit` 及对应的 `run-<n>` 路径。路径精简不会删除 worktree，也不支持移动项目后从新地址恢复。
- 研究、Worker、Review 中的会话引用只保存会话 ID 和历史边界。Store 用所属研究 ID 和会话 ID 从 `session_files` 还原路径。历史事件与回执也按相同规则读取。尚未发布的 runtime 会话和派生研究的来源会话可以独立于本研究的索引，因此分别在 `agent_runtimes` 和 `metadata` 中保留其文件位置。


已有表结构的库若低于格式 11，或升级缺少中间步骤，会在执行前报错。要从空库开始，按提示备份并手动移走或删除旧库。数据库为空时会直接提示没有记录可迁移。库已是当前格式时，命令只校验结构。库比程序支持的格式更新时，改用能读取该库的 EvoResearch 版本。普通 `check`、`start`、`attach` 遇到可迁移的旧库时会提示运行迁移命令。

## 表的分工

| 表                    | 保存什么                                     | 是否参与研究状态历史                    |
| --------------------- | -------------------------------------------- | --------------------------------------- |
| `researches`          | 每项研究的当前状态和项目根目录               | 是                                      |
| `workers`             | 每个 Worker 的当前状态，另有检索列           | 是                                      |
| `reviews`             | 每轮审核的 commit、结论、反馈和会话引用      | 是                                      |
| `evaluations`         | 每次正式运行的状态、命令、测量与进程信息     | 是                                      |
| `inbox`               | 面向 Agent 的持久消息和确认状态              | 是                                      |
| `events`              | 上述实体在各次变更中的增量                   | 它本身就是历史日志                      |
| `receipts`            | 已成功处理的业务请求及返回值，用于去重       | 不作为实体快照重放                      |
| `supervisor_runtimes` | 每次 Supervisor 启动、清理与退出记录         | 依据所选实例读取                        |
| `agent_runtimes`      | 每个 Agent 最近一次运行的进程和会话状态      | 不重放                                  |
| `metadata`            | 项目与前台连接占用、待交接的上下文、LLM 调度 | 不重放                                  |
| `capabilities`        | 认证凭据的 hash、研究、角色、目标            | 不重放                                  |
| `llm_requests`        | 尚未结束的模型请求：queued/active            | 不重放为历史占用                        |
| `session_files`       | 研究内原生 session ID 与文件路径的索引       | 不保存内容边界；用于跨 refresh 汇总用量 |

`inbox` 保存待交给 Researcher 的通知和人工输入。人工 slash 命令可由 Pi 直接处理，不一定发给模型。`llm_requests` 记录当前模型请求的排队和占用情况。

## 关系和索引

`researches.id` 唯一标识研究。Worker、Review、Evaluation、Inbox 都带 research_id；Review/Evaluation 另带 worker_id。Worker JSON 的 `parent_worker_id` 对应表列 `parent_worker_id`，null 表示 baseline。

`workers` 把 id、research_id、parent_worker_id、status、created_at 提取为普通列，与 `data` JSON 同事务维护。`(research_id,status,created_at)` 索引支持研究内状态与创建时间查询；按研究读取父代关系也可用该索引的 research_id 前缀，无需另一个 parent_worker_id 索引。finished_at 只保存在 JSON 中，查询排序直接读取该字段。Review/Evaluation 有研究与 Worker 联合检索索引；events 按 `(research_id,seq)` 查询，不额外维护未使用的 type 索引。

llm_requests 按 `(research_id,status,created_at,id)` 建立索引，inbox 按 `(research_id,acknowledged_at)` 建立索引。待处理的 inbox 消息按 SQLite rowid 的插入顺序读取。

这些逻辑关系并非全部靠 SQL 外键约束实现。Store 还检查所属 Research、不可变 Worker 身份/assignment、事件内实体一致性。不要绕过 Store 只改一份 JSON 或只改检索列。

## researches：当前 Research

SQL 表包含 `id`、`data` 和可空的 `parent_research_id`。独立研究的父 ID 为 NULL。派生研究仅保存直接父 ID，外键指向 `researches.id`。父研究完成收尾后才可作为来源，派生不会写入父研究，所以无须保存父事件编号或复制完整祖先链。

Population 的只读查询沿父链读取 Worker、审查和实验。各条记录保留原来的归属和文件引用。调度、写入和历史事件仍按当前 `research_id` 处理。

下表是 `data` 内的字段。

| 字段                                          | 含义                                                                                                                                                                                                            |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `research_id`、`project_root`                    | 研究 ID、仓库根目录的绝对路径                                                                                                                                                                                           |
| `research_instructions`                       | `{file_path,content}`，启动时冻结的任务 Markdown 路径和全文                                                                                                                                                     |
| `research_specification`                      | `{file_path,content}`，启动时冻结的 spec 路径和 JSON 文本                                                                                                                                                       |
| `baseline`                                    | 起点提交、相对项目根目录的证据目录、导入的 result                                                                                                                                                                   |
| `config`                                      | 本次启动的合并配置、Pi 默认模型与来源记录，结构见下方                                                                                                                                                           |
| `status`、`pause_reason`                      | running/paused/stopped；研究状态直接读取 status。暂停原因 user/researcher_error/null 在 stop 后保留；预算只参与新 Worker 准入，不写暂停状态 |
| `created_at`                                  | 开始时间，毫秒时间戳，也是 walltime 预算起点                                                                                                                                                                    |
| `state_version`                               | 本 Research 最近一次已提交业务状态变更的序号                                                                                                                                                                    |
| `worker_launches`                             | 已生效或仍等待返回确认的 proposal 数；启动后失败仍占次数，未保存成功返回而撤销的派发退回次数                                                                                                                                                                |
| `researcher_refresh_count`                    | 当前 Research 成功完成的主动 refresh 次数，从 0 开始；只用于统计，不参与身份校验                                                                                                                                |
| `startup_input` | 本次 start 传入的用户原文；可选，在 Supervisor 启动事务中保存，用于首轮消息，不在 resume 时重发 |
| `researcher_session`                          | 当前 Researcher 的 SessionRef，尚未保存时为 null                                                                                                                                                                |
| `researcher_status`                           | Researcher 状态：starting/running/idle/api_error/failed/stopped。running 覆盖输入准备、推理、工具执行和压缩；idle 表示本轮结束，api_error 表示原角色等待 API 恢复。全局 pause 不覆盖 Agent 原阶段，只阻止新模型请求 |
| `limits`                                      | 当前生效的任务数量、时间和实验限制                                                                                                                                                                              |
| `supervisor_url`、`supervisor_instance_id`    | 本地管理服务地址与拥有者实例身份                                                                                                                                                                                |
| `supervisor_pid`、`supervisor_start_identity` | 后台 Supervisor 的进程及其启动身份；不使用前台 Pi 的 PID，避免只凭可能复用的 PID 认领                                                                                                                           |
| `last_error`                                  | 最近错误或 null，格式见下方                                                                                                                                                                                     |

两个文件分开保存，Markdown 不被拆成 Goal/章节字段。`Snapshot.task` 是从冻结文本解析出的消费视图，不是 researches 中重复保存的 `task` 对象。

研究暂停与恢复集中在 `supervisor/research-lifecycle.ts`。API 错误记录 api_error 和原始错误，但不结束角色或设置 runtime done；内部故障才记录 failed 并收尾。Researcher 的两类错误都暂停新模型请求，Worker／Reviewer 单独错误不全局暂停。重复 pause 直接跳过，不覆盖原因或新增事件；resume 只恢复当前 Supervisor 管理且未结束的 API 等待角色，不按历史 Reviewer ID 复活旧审查。确认内部故障 Researcher 已收尾后，resume 在同一事务将其设为 starting、恢复其他当前 API 等待角色并将研究设为 running，随后重新打开原会话；无需等待初始化登记才解除暂停。主动 refresh 仍保留原角色实例，摘要和会话位置保存成功后才登记 `researcher_refreshed` 并增加计数；重复登记由 receipt 去重。

整轮收尾由 `supervisor/recovery.ts` 统一写入：未完成实体、各自的事件、已退出进程的 LLM 请求、runtime、该研究全部能力 token、研究状态与 Supervisor exit 在同一个写事务提交。恢复不重放命令或自动启动旧角色；已完成记录保持原样。ProcessGuard 负责进程终止，数据库收尾只登记已确认的中断事实。实验结束回调在异步核对后，还会在写事务内核对研究未停止、Supervisor 实例未改变，避免迟到的回调改写已封存的记录。

`Snapshot.timing` 是只读派生视图：recorded_at 来自所选 seq 的 event.created_at；stopped_at 在研究停止后取对应实例的结束时间。正常结束取 exit.recorded_at；尚未取得 Supervisor 实例的启动失败取 supervisor_closed 事件时间；异常恢复取 supervisor_runtimes.data.last_activity_at，并以 stop_time_estimated 标明估算。last_activity_at 取收尾前最后业务 event 与原生会话完整记录的最大时间，在等待旧进程前单独固定保存，重试收尾也不重新取证；exit.recorded_at 仍是检测后完成收尾的时间，两者含义不同。读取历史按当时的实例 ID 查询退出记录，不会混入重启后的实例。

```json
{
  "project_root": "/project",
  "baseline": {
    "commit": "准备完成后的最终提交",
    "directory": "evo-baseline-a1b2c3d",
    "result": {
      "primary": { "loss": 0.3 },
      "auxiliary": {},
      "selected_runs": [1]
    }
  },
  "config": {
    "effective": {
      "dashboard": { "host": "127.0.0.1", "port": 40233, "tls": null },
      "llm": { "max_concurrent_requests": 4, "request_timeout_seconds": 600 },
      "roles": {
        "researcher": {},
        "worker": {},
        "reviewer": {}
      }
    },
    "pi_model_defaults": { "model": "provider/model", "thinkingLevel": "high" },
    "sources": [
      {
        "path": "./.pi/evoresearch/config.json",
        "hash": "文件内容校验值",
        "scope": "project"
      }
    ]
  }
}
```

上例使用默认框架配置，字段说明见[配置](CONFIGURATION.md)。角色覆盖的 `model`、`thinkingLevel` 和 `compaction` 保存在 `config.effective.roles`；不再有独立的 `config.effective.context`。这些内容随完整 Research JSON 存入 SQLite，没有额外的同名列。`sources.scope=global` 仅表示用户级文件来源，不表示跨 Research 的全局额度。启动时捕获的 Pi 模型和 `thinkingLevel` 存入 `pi_model_defaults`，后续不随宿主 `/model` 改变。没有顶层 role_models 或 Worker 配置副本。

`resume` 读取已连接研究保存的 `research.md` 原路径，不使用当前前台 Pi 的工作目录。其中的限制与当前生效限制不同时更新 `limits`；不会改写 SQLite 里启动时冻结的两个文档。显示和校验当前预算应读 `limits`，而不是重新从初始 Markdown 取限额。

## workers：当前 Worker

| 字段                                         | 含义                                                                                            |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `worker_id`、`research_id`                   | Worker 及所属研究                                                                               |
| `parent_worker_id`、`parent_commit`          | 直接父 Worker 或 null、创建时固定的父代码提交                                                   |
| `status`                                     | queued/running/reviewing/evaluating/api_error/cancelling/completed/abandoned/cancelled/failed/interrupted |
| `description`                                | launch 单独传入的简短 proposal 说明                                                             |
| `assignment`                                 | `{content}`，保留原始 Markdown 供搜索与审计                  |
| `created_at`、`finished_at`                  | 创建和终态时间；未结束为 null                                                                   |
| `final_commit`                               | 程序保存最终报告及结果后的 HEAD；abandoned 只保存报告，未登记为 null                            |
| `report`                                     | `{content}` 或 null，保留已登记报告的原文                                       |
| `result`                                     | 校验后的 `{primary,auxiliary,selected_runs}` 或 null                                            |
| `session`                                    | Worker 的原生会话引用或 null                                                                    |
| `researcher_session_snapshot`                | 包含派发消息及完整真实工具批次的固定 Researcher 会话引用或 null                                 |
| `last_error`                                 | 带来源、操作、时间和原因的最近错误或 null                                                       |

`api_error` 不是 Worker 终态，finished_at 保持空，并继续占用原 Worker 名额。实验结束可以保存结果和输出提交，但不将该错误状态覆盖为 running；恢复时根据现有未结束 Review／Evaluation 判断阶段，不保存暂停前状态。

只有直接父代入库；`ancestor_ids` 在查询时沿父代关系构建。Worker 不保存配置副本、assignment_hash、派发状态版本或完成状态版本，也不保存重复的审核状态。Review 和 Evaluation 直接记录审核/测量的 Git commit，不保存自定义代码指纹。

完成分两阶段：先写 result/final_commit/report，后保存最终会话并标记 completed。因此内部行可以暂时具有 result 而 status 仍为 running；Agent 的 `get_worker` 在 completed 前仍返回 `result:null`。

`selected_runs` 在完成时根据实际 HEAD 和 evaluations 记录计算，不维护“当前 HEAD 对应 runs”的数据库字段。筛选规则见[最终版本与重复测量](TOOLS.md#最终版本与重复测量)。生成的编号列表与聚合值同时保存在 `workers.data.result` 和 Git 中的 `result.json`；events 记录相应 Worker 变化。reset 不删除 evaluations 或 reviews，只改变 Git 历史中哪些输出提交仍被保留。

数据库为审计保留 Markdown 原文；`list_workers` 和 `get_worker` 是另外设计的接口，不直接展开这些全文。[工具参考](TOOLS.md)给出了实际返回值。

## Review、Evaluation 与错误

### Review

每条含 review_id、reviewer_id、research_id、worker_id、reviewed_commit、decision、status、feedback、session、created_at、finished_at、last_error。review_id 标识单轮审核，reviewer_id 标识可复用的 Reviewer。decision 在完成前为 null，完成时为 approved 或 changes_requested。feedback 是最终 Markdown；reviewed_commit 是本轮审核的已提交版本。

Review.session 用于展示审查历史和继续同一个 Reviewer 会话。新建独立 Reviewer 的共享背景仅存在 Supervisor 内存，经 IPC 传递，不存入 SQLite 或额外 JSONL 元数据；也不通过 Review.session 查找缓存。详见 [上下文设计](CONTEXT.md#构造本次审查上下文)。

每次审查在启动时创建一条 `running` 记录，之后更新同一条记录。`running` 和 `api_error` 都表示审查尚未结束：

- `api_error`：原 Reviewer 等待 API 恢复，原审查请求保持等待，finished_at 为空。

- `completed`：正常返回意见；不表示代码通过审查。
- `failed`：审查启动或运行发生内部故障，结束本轮。
- `interrupted`：研究停止或异常退出导致审查中断。

`created_at` 是请求获准开始的时间，`finished_at` 在结束时填写；`feedback` 在完成前为空字符串，`session` 随会话保存更新。失败和中断原因存入结构化 `last_error`。程序核对审查结束时内容未变，再保存反馈并还给 Worker。每轮保留自己的会话边界。复用 reviewer_id 时，从上次已完成的审查继续，跳过其后的失败或中断轮次。正式实验要求适用于当前实现的最新已完成审查结论为 approved；程序自动保存输出的提交沿用该批准。

### Evaluation

每条含 evaluation_id、research_id、worker_id、run_number、code_commit、output_commit、command、status、created_at、finished_at、pid、process_start_identity、exit_code、metrics、error、archive_error。

Evaluation 不保存 review_id；正式实验开始前，通过当前 HEAD、已登记的自动输出提交链和 reviews 检查批准是否适用。结果按获批提交 SHA 匹配，而不是按 review_id 或审查时间分组；同一个 SHA 再次获批不拆分测量，批准不同 SHA 则需要该版本自己的测量。

`code_commit` 是 Reviewer 批准的提交；沿用同一批准的重复运行共用这个值。运行期间只在 Supervisor 内存中保留启动 HEAD，用于冻结校验与提交输出；不写数据库。输出保存后，父提交直接从 Git 读取。`output_commit` 是保存本次输出的提交，尚未保存时为 null。实验结束且工作区检查通过即自动提交，包括失败实验；output_commit 只表示输出保存位置，聚合仍只接受成功测量。工作区违规时不自动提交，由 Worker 自行处理；手动提交不登记 output_commit，也不继承批准。`archive_error` 单独保存自动输出提交失败原因，区别于执行错误 `error`；保存失败的运行标为 failed，并终止 Worker；不重试保存。输出提交由固定 Git 引用保留，防止干净回退后被回收。若 Git 已提交但 SQLite 尚未登记时中断，收尾只关闭未完成记录，不查找或补记输出提交，不修复分支和暂存区。Worker 不再保存可能过时的“当前代码版本”，最终交付以 final_commit 为准。

实验日志不保存逐时点长度，不定时扫描，也不因日志增长写入事件。Live 下展开日志后独立刷新；历史时点已 succeeded/failed 的运行读取结束日志（最多读取末尾 1 MiB），尚未结束的运行不展示后来追加的日志。研究已停止且状态 unknown 的运行可尽力读取现存日志，但不轮询，也不据此推断成功或结束时间。已保存运行的日志从 output_commit 读取，回退移除工作区目录也不影响查看；未归档运行只能尽力读取现存日志。不保存中间输出副本。

status 为 starting/running/succeeded/failed/unknown。Supervisor 在内存中按请求到达顺序安排实验，正式接纳后才分配 run_number 并写入 evaluations。unknown 表示进程状态尚不能确认，不能直接当作已释放实验名额。

这里的 `metrics` 是**单次测量**，与 Worker 的 `result`（聚合结果）不同。成功时保存 `{primary,auxiliary}`；失败时可能为 null。error 是运行错误文本；无法确认进程退出时保留原始报错，并附加未确认状态的说明，后续进程核对不覆盖已有原因。进程身份字段是 pid/process_start_identity，不是 Research 的 supervisor_pid/supervisor_start_identity。

### 最近错误

Research 和 Worker 的 `last_error` 结构是：

```json
{
  "source": "worker",
  "operation": "run",
  "occurred_at": "2026-09-19T12:00:00.000Z",
  "message": "具体错误原因"
}
```

Research 的 source 为 researcher/supervisor；Worker 为 worker/reviewer/supervisor。occurred_at 使用 ISO 时间，其他多数 created_at/finished_at 字段使用毫秒时间戳。最近错误可能已经修复，不能替代 status；旧错误可在事件历史中查到。

## 一次写入怎样产生历史

业务层继续向 Store 提供完整的修改后对象，增量由 Store 自己计算：

1. 读取完整当前行，并保留修改前值。
2. 业务函数修改对象，通过 saveWorker/saveReview 等保存。
3. 当前表只对**变化的顶层 JSON 字段**调用 json_set/json_remove，同时维护检索列；Store 读取时还原运行所需的完整对象。
4. `changesBetween()` 递归比较对象，形成更细的事件增量。数组整体替换；新增实体用 `path:[]` 的 set 保存完整初始文档。
5. 只有实体实际变化才增加 `state_version`，将相同序号的 events、成功请求去重结果和当前状态一起提交。无变化的成功请求仍保存原序号的去重回执。`effects` 不重复保存 state_version，历史重建从事件 seq 得到它。

`session_updated` 由角色进程的会话事件触发上报，保存已有 SessionRef，不复制对话正文。连续的会话变化可合并为一次上报，一条消息不保证对应一个数据库事件。上报串行执行，只有持久化会话位置实际变化才产生历史增量；定时检查 inbox 和实时界面采样不因此生成会话事件。

例如这里只修改 Worker 状态和报告：

```json
{
  "research_id": "研究ID",
  "seq": 12,
  "type": "worker_updated",
  "created_at": 1789819200000,
  "effects": {
    "worker": {
      "entity_id": "WorkerID",
      "changes": [
        { "operation": "set", "path": ["status"], "value": "running" },
        { "operation": "set", "path": ["report"], "value": null }
      ]
    }
  }
}
```

这是读出的事件形状示例。SQLite 的 research_id、seq、type、created_at 各保存在对应列；JSON 列 effects 只保存上述 effects 对象，不再重复保存事件外壳。`Store.events()` 读取列和 effects，直接返回完整事件；历史回放读取 seq 和 effects。删除对象字段使用 `{"operation":"remove","path":[...]}`；path 是字符串数组，字段名中的点号或引号不会被当作分隔符。

`state_version=12` 表示这项 Research 的第 12 个业务状态版本，可能由 Worker、运行、消息确认或任务预算变化引起，不是 Researcher 的第 12 轮对话。框架配置及来源文件 hash 每次 `start` 时保存为快照，派生研究将当前配置保存在新条目；Dashboard 登录凭据只存在于前台 Pi。当前 Pi 在 attach 时读取 `dashboard` 配置，供 TUI 和网页服务使用，不覆盖快照，也不产生研究历史事件。`researcher_refresh_count` 只统计当前研究中成功的主动 refresh。内部模型排队、进程清理回执等纯运行协调写入不产生研究事件；相关角色状态或错误的变化仍记录在实体历史中。

当前表的顶层 JSON 更新和 events 的递归增量是两种粒度。SQLite 仍保存文本 JSON，这不保证磁盘只写变化字段的字节。单个事件目前每种实体最多记录一个身份；批量业务可用多个事件表达。

Worker 能力凭据在启动角色进程时创建，原始 token 仅属于运行协调记录；Worker JSON、启动命令回执和事件历史不再保存 runner_token。Research 的进程身份与地址暂时保留，它们参与占用核对、退出恢复及连接检查；历史身份只用于记录，不能作为当前连接依据。

Reviewer 异常退出时若意见已被接纳，通过 Store 读取 `receipts` 中该轮审核的原始完成回执（包括原 seq），不再扫描 events 的 review patch。后续会话更新不会改变完成回执的版本。

## 当前查询、历史和游标

- 当前 snapshot、`list_workers` 的第一页和 `get_worker` 各自在一个读事务内读取当前表。历史回放按 seq 从 SQLite 流式读取事件，把增量依次应用到重建的记录上。浏览历史时可从已缓存的检查点继续回放。缺失事件会报错。
- `list_workers` 查询当前研究和各级来源研究的 Worker。可提取的状态等值条件由 SQLite 用 `status` 列过滤，可利用索引。其余条件由 SQLite 调用 JS 函数，解析 Worker 的 `data` 列并用 UCAST 匹配。SQLite 排序后逐条返回命中的 `data`，工具将其转换为 [`list_workers` 的返回字段](TOOLS.md#list_workers)。未完成 Worker 的 `result` 为 `null`。
- 第一页成功返回且还有下一页时，工具按 Pi 会话在内存中保存排序后的所有命中摘要。后续页从 `cursor` 指定的起点取最多 `limit` 项。同一会话内的新查询成功后替换上一份缓存，只有一页时清除缓存。正常关闭会话时释放其缓存。若助手异常退出且没有发出关闭通知，缓存可能留到所属 Runner 退出。超出整页的 JSON 字符上限会报错，已有分页缓存仍可使用。
- `cursor` 用 Base64URL 编码查询指纹、分页起点以及 Worker 列表的缓存 ID 或前沿查询的历史 seq。翻页时校验查询和分页位置，无需数据库签名密钥。
- `get_worker` 只查当前详情，并在数据库读事务结束后读取 Git HEAD；文件系统和数据库之间不构成一个联合历史快照。

历史 snapshot 与已停止研究的当前 snapshot 清空 LLM 活动数，active/queued 返回 null；实时 evaluation_queue 不进入固定版本历史，研究停止后返回空队列。快照与 SSE 共用实时状态读取规则，后台仍存活的外部请求不因界面清空而提前释放。JSONL 的对话历史读取直接使用实体 SessionRef：`last_entry_id` 限定完整历史，`leaf_id` 与 `branch_hash` 定位并校验选中分支；不另外保存会话字节边界。`session_files` 仅索引曾经使用的会话文件，以便角色重载或重试后仍能汇总旧会话用量。历史主角色用量由已有 events 的 SessionRef 变更还原各会话在所选 seq 的最后记录边界，按原生记录 ID 累计；helper 用量按 event.created_at 尽力限定。不在 events 或 SQLite 中另存用量副本。Researcher 初始化失败的诊断引用通过事件的 `usage_session` 发布，参与历史用量累计，但不替换实体的上下文来源；只保存引用，不复制用量或对话。execution.log 不保留中间历史；已归档运行的日志从 output_commit 读取；失败但未归档的运行在历史中显示日志未保存，不读取之后可能修改的磁盘文件。强杀收尾后 unknown 运行仍尽力读取现存文件。events 只重建研究实体，不保证还原任意时刻所有文件和进程。

## 请求重试与备份边界

协调表保留独立用途，字段的取舍如下：

| 表                    | 字段设计与保留原因                                                                                                                                                                                                                                                     |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `receipts`            | research_id/request_id 为去重身份，kind 和 request_hash 检查是否错误复用请求；response 保存返回值及提交序号，重试直接返回原结果。                                                                                                                                      |
| `llm_requests`        | research_id/source 标识调度范围和来源；owner_pid/owner_start_identity 识别真正的请求进程；status 判断是否占用容量；created_at 决定排队顺序。不保存开始、结束时间；释放、取消或确认所属进程已退出后删除记录。Token 与费用来自原生会话用量；TPS 只存在活动角色进程内存。 |
| `supervisor_runtimes` | 主键为 (research_id, instance_id)。data 保存本次 Supervisor 运行的状态和清理结果。                                                                                                                                                                                     |
| `agent_runtimes`      | 主键为 (research_id, role, agent_id)。data 保存该 Agent 最近一次运行的状态和清理结果。                                                                                                                                                                                 |
| `metadata`            | 按 key/value 保存 `project_owner`、`project_cleanup`、`attachment_owner`、`researcher_context`、`llm_schedule_sequence` 和 `llm_last_source`。                                                                                                                         |
| `capabilities`        | token_hash 为认证查询主键；research_id/role/worker_id 限定权限。完整收尾撤销该研究所有能力 token，单独替换已退出的前台附件仅撤销管理 token。这里只存 token 的 hash，启动 Agent 所需的原始 token 由其 runtime 协调记录保存，两者用途不同。                              |
| `session_files`       | research_id/session_id 唯一定位原生文件。file_path 相对 Pi 的 sessions 目录，外部文件使用原路径。注册后不可更换。                                                                                                                                                      |

角色进程与 Supervisor 通过 Node IPC 传递 JSON-RPC 请求和响应。Supervisor 只在内存里保留尚未完成的请求，退出后不会恢复旧调用。

runner 请求等待原请求的处理结果，不设置固定超时。所属角色取消可以结束普通请求的等待，已接纳的操作仍由 Supervisor 收尾。失败报告和退出阶段的最终会话登记不另设短期限，由进程关闭流程统一约束；实验准入、审查和输出保存也不因等待较久被判失败。

receipts 使用 `(research_id,request_id)` 去重，核对操作类型/请求指纹，成功重试返回已保存结果；不会再增加 proposal、重复登记同一次完成。Agent 的新工具调用通常是新请求 ID，不能把随意重发当作原请求重放。

inbox 保留未确认消息。系统通知先固定当前批次，Worker 更新合并在前、其他通知逐条在后；整批进入上下文后才触发一次模型请求，完整消息持久写入原生会话后确认；人工输入则先保存 `evoresearch.input_delivery` 派发元数据并确认，再交给 Pi 的原生命令/输入处理。后者表示已经开始派发，不保证模型或命令执行完成；崩溃后的不确定输入不会自动重放。具体顺序见[上下文与通知](CONTEXT.md#其他消息与-subagent)。

metadata 中的 `researcher_context:<research_id>` 保存从已停止研究派生时的上下文请求、来源会话和启动说明。`kind` 为 `reload` 时从摘要继续，为 `fork_history` 时复制已保存的原对话。Researcher 成功登记新会话时删除交接记录，登记失败时保留以便重试。API 恢复不创建上下文转换记录、请求副本或恢复名单，内部故障恢复也不生成摘要来源。主动 refresh 不创建进程交接元数据，也不以刷新计数作为索引。角色是否仍受管理使用现有 runtime 的 nonce、done、退出和清理记录，不新增 active 字段。

每次 Supervisor 启动在 `supervisor_runtimes` 中占一行。时间统一使用 Unix 毫秒。启动时记录 started_at 和负责 Git/LFS 命令的 guard。guard 包含 PID、启动身份（无法查询时为 null）和 cleanup 状态。清理凭据位于数据库同目录，由实例 ID 定位。清理结果与研究停止状态分别保存。清理未确认时仍可打开只读记录。自动确认清理完成或操作者确认残留命令已停止后，新 Supervisor 才能接管。人工确认写入 manual_cleanup_confirmed_at，保留原始清理状态和错误。

Supervisor 完整收尾后写入 exit.recorded_at 和 exit.reason。`normal_exit` 表示正常退出，`user_stop` 表示用户停止研究，`supervisor_error` 表示 Supervisor 自身致命故障后退出，`unclean_exit` 表示后来发现未完整收尾。异常恢复先保存估算的 last_activity_at，完整收尾后再写 exit。退出前台 Pi 不产生研究退出记录。

`agent_runtimes` 的 agent_id 对 Researcher 使用 research_id，对 Worker 使用 worker_id，对 Reviewer 使用 reviewer_id。Reviewer 的 data 额外记录 worker_id 和当前 review_id。复用 Reviewer 时更新同一行，旧审查请求重试时仍可从回执取回原结果。nonce 和 token 校验当前进程身份。PID、启动身份和 guard 清理记录供关闭和恢复时检查。launched_at 和 exited_at 使用 Unix 毫秒。Supervisor 未观察到子进程退出时 exited_at 为 null。done 仅表示角色协议已完成，进程可能还在收尾。

`metadata` 中的 `project_owner:<Git 公共目录>` 保存项目持有者，启动时在 SQLite 事务内校验并更新。

手动清理使用已有的 metadata 表。`project_cleanup:<Git 公共目录>` 在确认后临时记录执行清理的 Pi 进程 PID 和启动身份，防止清理和研究启动同时进行。清理结束后释放，异常退出的进程由下次操作核实后释放。清理成功后，若 `project_owner` 指向本次清理的研究，就移除该记录。研究目录是否存在由文件系统决定，数据库不另存清理标记。

`attachment_owner:<research_id>` 保存唯一 attached Pi 的 `{pid,start_identity,nonce}`；这不是 Supervisor 的运行身份。SQLite 事务确保两个 Pi 不能同时认领，进程启动身份识别 PID 复用，nonce 防止错误释放别人的占用并保留 reload 身份。stop 保留记录；detach、退出或切换研究时删除。Pi 被 kill 后，下次 attach 验证进程已退出再替换，并撤销遗留的管理 token；无法确认退出时不会抢占。无需新增表或锁文件。

预算修改前后的 limits 由事件历史保留，不额外复制修改时的任务文件全文。Supervisor 按 Worker 本次启动的 nonce 在内存中记录取消的实验请求 ID。排队前和异步校验结束后都会检查取消标记，Worker 退出时释放。取消操作的业务回执仍保存在 `receipts`。

保留的重复表示各有用途：当前行服务实时查询，事件增量服务历史回放；Worker 的状态、时间等检索列与当前状态 JSON 在同一事务里同步，供 SQL 筛选和排序。冻结任务里的初始预算与当前 limits 分别表示初始输入和后来调整后的限制。session_files 用于跨会话用量汇总；实体上的原生记录 ID、进程启动身份、能力凭据和上下文转换记录分别参与历史边界、清理、授权或恢复。

数据库不包含 Git 对象、LFS 实体和全部会话内容。完整备份需要同时保留它们，操作建议见 [STORAGE.md](STORAGE.md)。当前历史从事件起点累计应用，尚无超大事件历史的检查点或吞吐保证。

实现：[schema.ts](../../src/store/schema.ts)、[bootstrap.ts](../../src/store/bootstrap.ts)、[Store](../../src/store/index.ts)、[changes.ts](../../src/store/changes.ts)、[历史重建](../../src/store/history.ts)、[协议类型](../../src/protocol/index.ts)。

Worker 的可选 `cancellation` 记录 Researcher 提供的 `reason` 和 `requested_at`；cancelling 仍占并发容量。abandoned 有已提交 report 和 final_commit，但 result 为 null，不计入已完成结果集合。

Reviewer 重试及恢复统一从 receipts 读取已接受的业务返回值；runtime 不再另存 result 副本。
