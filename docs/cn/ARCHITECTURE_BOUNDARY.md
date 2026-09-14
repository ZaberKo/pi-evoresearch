# 研究架构与职责

本文说明当前实现的研究流程与职责边界；接口、实现步骤和验收条件见 [PLAN.md](PLAN.md)。

## 一次尝试怎样完成

proposal 是 Researcher 提出的具体修改方案，例如“从另一 Worker 的结果代码继续，将参数 X 改为 Y，其他设置保持不变”。每份 proposal 分配一个 Worker。

```text
Researcher 选择代码来源并提出 proposal
  → Worker 实现方案，完成必要的测试和调试
  → Worker 调用 request_review()，Reviewer 检查代码是否正确实现 proposal
  → 检查通过后，Worker commit 实现和assignment，再用普通 shell 运行实际实验
  → Worker 生成分支内 report.md、result.json 并 commit，调用 complete_worker()
  → 系统登记结果，通知 Researcher，更新界面
```

当前实验的 report.md 在实验完成后才生成，包含实测结果、观察与可选后续建议；Reviewer读取冻结的任务/proposal、实际代码及Researcher背景，不依赖该报告。检查失败时，Worker 按反馈修复后重新请求检查。检查通过后若修改了相关代码或配置，也要重新检查。完成工具核对代码、执行记录与输出是否对应；它不运行实验，也不在实验结束后再启动一次 Reviewer。

一次正式执行失败不等于 Worker 失败：保留该 run 的状态和日志，Worker 回到工作状态，读取错误、修复并重试。实现改变后重新审查；代码不变的临时故障可以直接重试。新执行由代码分配下一个 run 编号，不覆盖失败目录。需要改变 proposal 时交回 Researcher 决定。最后一次run失败不抹掉同一最终实现此前的成功测量。result.json 汇总最后一次实现修改后的全部成功正式运行，主指标及完整数值辅助观察取均值；失败执行即使留下 metrics.json，也不能计入。complete_worker() 校验后才登记结果。

## 谁负责什么

| 部分 | 职责 |
|---|---|
| Researcher | 综合研究目标、指标和历史，决定从哪个 Worker 的结果继续、下一次尝试改什么 |
| Worker | 完成一个 proposal，调试和运行实验，记录观察并可提出后续建议 |
| Reviewer | 在实际实验前，检查实现是否符合 proposal 和任务限制；不评判实验分数好坏 |
| Supervisor | 按 Researcher 的决定启动角色，管理会话、资源、预算、消息和故障恢复 |
| Pi | 提供模型调用、工具执行、会话、上下文压缩和扩展接口 |
| pi-subagents | 供三个研究角色委派查论文、读代码、局部实现或检查等辅助工作 |
| TUI / Dashboard | 展示研究进展，并将用户消息和控制请求交给 Supervisor |

三个研究角色与 Supervisor 都在当前 Pi 进程内，使用 Pi SDK 创建独立会话；pi-subagents作为必需依赖随包交付并加载，负责普通探索委派；依赖不可用时不启动缺少探索能力的新角色。Supervisor 是我们编写的管理程序，不是另一个决策 Agent；无需 fork Pi。Worker 内部优先复用 Pi 普通 Agent 的展示，Researcher 与各 Worker 的工作关系由我们展示。

Worker只保留七种状态：排队（queued）、工作中（running）、审查中（reviewing）、实验运行中（evaluating）、完成（completed）、失败（failed）、需要Researcher决定（needs_decision）。修复、审查通过后等待运行、写报告都属于running；具体证据保存在Review和Evaluation记录中。能否运行或完成由这些证据决定，不靠阶段名称代替校验。

## 任务准备的三个层次

| 层次 | 负责什么 |
|---|---|
| 通用 prepare-evoresearch skill | 创建准备分支，实际改造项目、生成实验脚本、验证、commit，再生成并提交任务 |
| 领域准备指南 Markdown | 提供某类问题的目标/观察选择依据、修改范围与专项评估方法；不绑定具体仓库 |
| 具体 research.md | 固定一个仓库和准备后的commit，以及实际目标、允许修改内容和运行方法 |

指南作为可选文件随用户请求交给skill。比如架构优化指南可以说明怎样比较不同架构、哪些观察有助于解释结果；skill阅读项目代码后，落实为具体目标、范围和脚本。运行时直接使用生成的任务与代码，不依赖原指南继续存在或保持不变。

准备代码先commit，得到base_commit；再生成并单独commit引用它的任务文件，避免自引用。准备和提交属于skill职责，启动研究是后续操作。可复用指南见[指南模板](../../skills/prepare-evoresearch/assets/domain-preparation-guide_template.md)，具体任务见[任务模板](../../skills/prepare-evoresearch/assets/research_template.md)。

## 怎样从已有代码继续研究

准备 skill 在用户项目根目录生成 `research.md`：YAML保存repo绝对路径、base_commit完整ID及可选任务限制，正文定义Goal、指标与辅助观察、允许修改内容和评估方法。一次启动形成一项独立研究（research），保存当时的任务内容和初始代码 commit。

**初始代码称为 seed。** Researcher 可以直接从它派发 proposal，不必先运行基线实验。没有测量时，界面显示“尚未测量”，不参与指标比较；若需计算相对原始代码的改进幅度，应先取得同一评估条件下的基线结果。seed 是代码起点，不占用 worker_id，也没有 Worker 会话。

后续可以选择已完成、具有有效结果和固定代码及会话的 Worker 作为父 Worker。分数变差、不在最优集合中、或已有子 Worker，都不妨碍再次选它。完成后即可继续派发，不必等待其他 Worker。

单目标时，结果工具返回最好结果（含并列）；多目标时，返回 Pareto 前沿：没有其他结果能在所有主目标上都不差、且至少一项更好。它提供比较信息，选择从哪里继续仍由Researcher决定。Researcher及普通调查助手还可用list_workers和get_worker直接查SQLite中的历史清单、指标和证据引用，不需逐个worktree汇总。

## Worker 身份和继承关系

`launch_worker(parent_worker_id, assignment)` 的第一个参数表示从哪个 Worker 的结果继续；首次或后续任何一次想从研究启动时固定的 seed commit 开始，都传 `null`；这不会重置研究历史或预算。接受派发时生成新的 12字符随机 worker_id，并在用户级数据库中固定来源。例如子 Worker 从父 Worker 继续：

| 字段 | 子 Worker 的记录含义 |
|---|---|
| `worker_id` | 子 Worker 的完整 ID，持久的逻辑 Worker 身份，关联本次 proposal、分支、worktree 和会话 |
| `parent_worker_id` | 父 Worker 的完整 ID；直接从 seed 开始时为 null |
| `parent_commit` | 派发时读取父 Worker worktree 的 HEAD，并确认它对应父 Worker 已完成的代码；从 seed 开始时使用 seed commit |
| `parent_session_ref` | 父 Worker 已完成会话的固定引用，包括 session_path、leaf_entry_id 和持久保存校验信息；从 seed 开始时为空 |

worker_id 不是进程 ID。修复、重跑或进程重启不换身份；更换研究方案或代码起点，应派发新的 Worker。不另设 experiment_id。

**parent_commit 在接受派发时固定。** 它必须与父 Worker 已完成的代码及上下文记录对应；如果 HEAD 已有未登记的改变，不能直接继承。之后创建 worktree 始终使用已固定的 commit，不能再读父分支当时的最新 HEAD。每个新 Worker 都创建自己的新分支和新 worktree，即使多个 Worker 从同一 commit 开始，也不复用彼此的工作区。

界面按 parent_worker_id 画演化树；parent_worker_id 为 null 的 Worker 连到 seed 代码起点。Researcher 派发 Worker 是工作关系，父 Worker 传递代码和上下文是继承关系，普通 subagent 调用又是另一种关系。三者分别展示。

不保存 reference_ids 或结构化的建议来源关系。Worker 的观察、建议及证据引用写入 Markdown 报告，Researcher 自行判断是否采用；引用另一 Worker 的建议不会改变子 Worker 的代码父代。

## 上下文怎样继承

上下文只存为 Pi 原生 JSONL，全局数据库按 worker_id 索引实际会话及固定位置。compact 追加摘要而保留旧历史；框架定制压缩内容和上下文构建，不另存一套对话快照。

子 Worker 从父 Worker 固定会话位置建立独立原生会话，开始新 proposal 前强制一次继承专用 compact；之后使用普通 Pi compact。直接从 seed 开始没有父历史，用任务、代码起点和 proposal 初始化。

Researcher所有compact均为特殊策略：保护实验信息、压缩早期讨论并保留近期原文。派发只固定历史及proposal/配置；request_review后才创建Reviewer，复用这套特殊compact，保留派发前近期对话并加入待审代码，不读取后来聊天或Worker自述；Reviewer后续使用普通Pi compact。refresh独立从任务、SQLite和交接重建新Researcher，不属于compact。详见[CONTEXT.md](CONTEXT.md)。

Worker 可自行修复当前方案；改变已确定的方法、关键参数或研究方向的想法，随报告交给 Researcher 决定。

## 配置与调度

全局配置在getAgentDir()/evoresearch/config.json，项目覆盖在repo/.pi/evoresearch.json，仅管理LLM并发、角色model/thinking及上下文策略。Worker数量、停止预算和任务执行限制写在research.md的YAML中；max_workers／max_proposals／max_walltime均可省略，已设置条件按OR判断。长shell不占LLM槽，其他角色及助手可继续请求；不另设Reviewer数量上限。模型调用与普通／特殊compact共用请求调度。详见[CONFIGURATION.md](CONFIGURATION.md)。

## 生命周期与存储边界

- 关闭研究面板、detach或关闭网页不停止研究；退出持有研究的整个 Pi，停止派发并同时取消研究 Agent 和实验，再限时保存状态、关闭资源。
- Linux/macOS 使用独立小看护进程托管实验进程组；Pi 被 SIGKILL 后，看护从 IPC 断开获知并终止实验。Windows允许best-effort运行：正常执行、取消与超时尽力清理进程树，强杀或后台后代逃离时可能残留；Job Objects仍为TODO，尚未在Windows真机验收。主动逃离进程组的程序不在保证内。macOS代码尚未在真实Mac验证。
- `refresh_researcher(handoff_path)` 用交接文件和最新持久状态启动新 Researcher；其他 Worker、Reviewer 及其助手继续运行。旧 Researcher 的助手随旧 Researcher 停止。
- 项目与 worktree 保存任务、方案、代码、报告和实验输出；Pi 保存原生会话；用户级 SQLite 保存后台协调与恢复状态。项目不再建立 journal/ 或 runtime/。
- 日常 Pi 会话及其助手不由研究 Supervisor 管理。研究角色继续加载用户启用的插件、skills 和工具，并遵守任务及角色限制。
- 保存待审代码前，先等相关编辑和可能写代码的助手结束，确保 Reviewer 检查固定版本。
- pause停止新增proposal并通知Researcher，已接受Worker继续收尾；预算耗尽同样处理。首版只保留pause/resume，移除全研究stop。
- 默认保留worktree；清理前保存被引用的非Git证据并确认实际进程已退出。

详见 [存储说明](STORAGE.md)、[插件共存](SUBAGENTS.md)、[界面](UI_PLAN.md) 和 [工具与命令](COMMANDS.md)。
