# 人工命令参考

[文档入口](README.md) · [使用指南](usage.md) · [Agent 工具](tools.md)

本页介绍用户在普通 Pi 输入框执行的研究管理命令。`launch_worker`、`request_review` 等由 Agent 调用的工具单独列在[工具参考](tools.md)。

## Pi 中的命令

在普通 Pi 输入框使用。`check`、`start` 和 `resume` 都不接受路径。`check` 和 `start` 使用当前 Git 仓库根目录的 `research.md` 和配套的 `research_spec.json`。`resume` 使用已连接研究原路径的任务文件。

`check` 核对项目已有研究与启动条件，显示检查结果后返回。`start` 先查看已有研究，选定新建或派生后读取任务和配置，完成检查后启动并自动连接到新研究。`attach` 连接已有研究，已停止的研究以只读方式打开。三个命令都核对 Supervisor 的进程身份，发现已异常退出的实例时补齐中断记录。`migrate-db` 针对当前 Pi 配置目录使用的整个数据库。

| 命令                                | 行为                                                                                                                                                                                               |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/evoresearch`                      | 已连接时打开研究面板，否则显示帮助                                                                                                                                                                 |
| `/subagents` | 全屏打开当前 Pi 会话的[子任务树](pi-subagents.md#查看和管理任务)。按 Enter 查看对话，S 打开停止菜单。研究中的 Worker 由研究面板管理。 |
| `/evoresearch help`                 | 显示帮助                                                                                                                                                                                           |
| `/evoresearch migrate-db`           | 经确认后备份并升级当前 Pi 配置目录的数据库；无参数，须先停止使用该库的研究并退出其他使用该库的 Pi |
| `/evoresearch force-unlock <research_id>` | 仅在报错提示时使用。核实旧研究的进程都已退出后，人工解除项目锁定 |
| `/evoresearch check`                | 读取 `research.md`，检查任务/spec、配置、Git/Git LFS、`.gitignore` 对 `/.evoresearch/` 的忽略、baseline 和证据；核对当前项目的旧状态并提醒，不启动研究 |
| `/evoresearch start [user_prompt]`  | 复用 check；拒绝项目已有活实例，选择新建或从旧研究派生，可附本次启动的用户输入，成功后选定研究并打开面板 |
| `/evoresearch attach [research_id]` | 选择当前工作区的本地研究，或指定本地研究 ID。运行中可管理，已停止时只读，不启动或恢复角色                                                                                              |
| `/evoresearch detach`               | 无参数；清除当前 Pi 的连接和本地 Dashboard／只读服务，释放 attachment，不停止后台研究                                                                                                              |
| `/evoresearch view`                 | 打开已选定研究的 TUI                                                                                                                                                                               |
| `/evoresearch dashboard`            | 启动或复用 Dashboard 服务，并打印完整访问链接                                                                                                                                                      |
| `/evoresearch stop`                 | 停止当前研究的角色和托管进程，保存日志、中断状态；Pi 保持运行                                                                                                                                      |
| `/evoresearch clean`                | 选择当前项目的一项或全部已停止研究，确认后删除本地研究目录、Worker 分支、实验归档引用和独占的 LFS 对象 |
| `/evoresearch pause`                | 阻止三个正式角色发起新的对话和摘要请求，已发出的请求、工具和后台实验可以完成                                                                                                                                                          |
| `/evoresearch resume`               | 恢复 paused 研究；继续当前 Agent，必要时恢复故障 Researcher，并读取原路径 `research.md` 的限制变更                                                                                           |

`check` 会核对基线文件、JSON Schema、实验结果的汇总关系和 Git/LFS 配置，并确认基线提交中的 `.gitignore` 能忽略 `/.evoresearch/`。它不调用模型，不执行环境准备或评估命令，也不创建研究记录。任务所需的软件、数据和硬件由准备流程验证。`start` 还会确认检查期间分支、HEAD 和工作区没有改变。

`check` 不检查 Pi 插件。Subagents 和 Background Bash 随主包加载，网页搜索插件 `pi-web-access` 可选。

`start` 后的整段正文作为可选用户输入，保留引号、反斜杠和换行，无须额外加引号。它与框架说明、文件路径合为 Researcher 的一条首轮 user 消息，适用于新建和从旧研究派生。不传或仅有空白时省略；下次显式 start 不传时不重复插入上次输入，resume 不重新追加。

选择有 Researcher 对话的旧研究后，默认的 **Continue from summary** 会用旧对话的摘要初始化新会话。选 **Continue with original conversation** 则从最后保存的对话位置接着做，跳过派生时的摘要。两项都会用新会话发送本次的启动说明和可选输入。

在任意目录的普通 Pi 输入框执行 `/evoresearch migrate-db`。确认框默认选中 **Cancel**，选择 **Back up and migrate** 才会开始备份与升级。升级成功后会显示备份路径。[支持范围与升级步骤](database.md#数据库迁移)

## 人工解除项目锁定

只有在报错明确提示执行 `/evoresearch force-unlock <research_id>` 时才需要此命令。此时旧研究已经停止，但系统无法确认 Supervisor 启动的命令是否全部退出。例如服务器突然断电，ProcessGuard 来不及写入清理凭据，或者清理子进程时超时。

1. 核对报错中的研究 ID，检查该研究遗留的 Git、shell 和实验进程，结束仍在运行的进程。
2. 在任意目录的交互式 Pi 执行报错中给出的命令，无需 attach。程序会检查已登记的 Supervisor、Agent、ProcessGuard 和相关实验进程。无法确认这些进程退出时，操作会被拒绝。
3. 确认所有残留进程都已停止后，选择解锁，再重试原命令。

`force-unlock` 只为这一次 Supervisor 运行记录人工确认，保留原始错误。它不会终止进程或删除文件。

## 手动清理研究文件

先停止该 Git 项目中的研究，再从项目目录的交互式 Pi 运行 `/evoresearch clean`。无需 attach。命令从当前项目的 `.evoresearch/` 读取研究目录，只列出当前 Pi 数据库中项目根目录匹配的研究。

1. 有多项时，按研究 ID、创建时间和标题选择一项，或选 **All research runs**。只有一项时跳过此步。若其他研究仍从选中研究派生，先清理这些派生研究，或选择全部。
2. 核对项目路径、删除范围和数量。默认选中 **Cancel**，按 Esc 也会取消。选择 **Delete permanently** 才执行。

`stop` 结束研究后，当前 Pi 仍以只读方式连接，方便查看结果。若清理范围包含当前连接的研究，`clean` 会在确认并通过检查后先断开连接、关闭 Dashboard，再删除文件。取消清理或只清理其他研究时，当前连接保持不变。若其他 Pi 正在查看选中的研究，请先在那个 Pi 中执行 `/evoresearch detach`。

清理不会切换当前分支，也不会修改项目主工作区的文件和暂存区。若当前分支恰好是要删除的 Worker 分支，先手动切换到想保留的分支，再执行清理。

**清理会丢弃所选目录内所有未提交修改、被忽略的文件和日志。** 保留 prepare 创建的 baseline、SQLite 记录与 Pi 会话。清理后的研究不再出现在 `attach` 和 `start` 的选择列表中，也无法通过 ID 连接。具体范围见[清理与备份](storage.md#清理与备份)。

## 暂停与恢复的准确含义

`pause` 立即将研究标为 `paused`，阻止三个角色的新对话和摘要请求。插件自行发起的请求照常处理。已发出的请求、当前工具调用和后台实验可以完成。写入 Pi 会话的工具结果与后台完成通知可在实时对话中看到，模型在恢复后才继续处理。TUI 和 Dashboard 清空并禁用 Researcher 输入，手动 compact 也不可用。需要终止角色和实验时使用 `stop`。

研究已暂停时，重复 `pause` 直接跳过，不重复通知、记录事件或覆盖原因。`resume` 在一次事务中恢复当前 API 等待角色并将研究设为 `running`；再次执行会因已经运行而拒绝。恢复后可重新 pause，继续阻止后续模型请求。正常 `resume` 只解除请求等待，已有通知随原会话继续处理。

proposal 总数、研究时间和 Worker 并发上限只限制是否接收新 Worker，不自动暂停整个研究。最后一个 proposal 名额用完时工具返回提醒，之后提交明确报错；已有任务继续，Researcher 收集结果后自然进入 `idle`。恢复已有 Agent 不增加 proposal 数或占用新的 Worker 名额，也不要求还有剩余预算。

模型请求先使用 Pi 原生重试。Pi 不再重试后，角色记录 `api_error`，保留进程、原会话和后台任务，等待用户恢复。Researcher 的 API 错误或内部故障都会触发全局 pause；Worker／Reviewer 单独出错只报告，不暂停整个研究。Reviewer 的 API 错误不结束原 `request_review`，审查仍保持等待。框架不提供局部恢复工具；上游可取消对应 Worker，或等待用户下一次全局暂停和恢复。

`resume` 只恢复当前 Supervisor 仍管理、尚未结束的 `api_error` Agent；历史审查和已经取消、完成的角色不会重新启动。API 恢复从失败前的有效上下文继续 Pi 原生请求和重试，不重新执行成功工具，不额外压缩原对话，也不为 Worker／Reviewer 添加恢复指令。已经开始的摘要或自动压缩继续原操作。Researcher 在本次恢复了 API 出错角色时会收到一条状态通知，放在积压 Worker 更新之后、同一批交给模型；它描述正在重试，不保证 API 已正常。

内部故障记录为 `failed`，走原有角色收尾。确认旧进程及资源已收尾后，`resume` 将故障 Researcher 设为 `starting`、重新打开原会话，同时恢复其他当前 API 等待角色并将研究设为 `running`。文件完整性或会话身份校验失败、或问题仍未解决时，Researcher 再次报错并暂停研究。单纯缺少工具返回交给 Pi 原生处理，不用摘要替代，也不重放未完成工具。内部故障的下游 Worker／Reviewer 不自动恢复。Supervisor 自身致命失败则完整收尾退出，之后使用 `start` 从已停止研究派生。

`resume` 不重置累计 proposal 数或开始时间；暂停期间仍计入研究总时间。其状态判断如下：

| 当前情况 | 行为 |
| --- | --- |
| running | 拒绝：研究已经运行 |
| paused，Researcher 正常或 api_error | 恢复当前 API 等待角色并解除全局暂停 |
| paused，Researcher failed | 确认旧角色收尾后重新打开原会话，同时恢复其余 API 等待角色并解除暂停 |
| paused，Researcher starting | 解除暂停，让原初始化继续，不另建角色 |
| stopped | 拒绝：使用 `start` 从旧研究派生 |

暂停和 Researcher 错误都不关闭 Dashboard，查看和恢复入口继续可用；`dashboard` 每次显示完整 URL，由用户打开，不自动启动浏览器。

`resume` 用来对照已连接研究原路径的 `research.md` 更新 YAML 任务限制；仓库、baseline、任务正文和 spec 必须与原任务一致。限制实际变化时，会通知 Researcher 新的限制；限制未变且没有故障恢复时，不额外唤醒空闲 Researcher。它不重新运行完整启动检查，不要求限制修改已提交，也不要求重新测量 baseline。完整格式见[任务约定](tasks.md)，框架配置的固定规则见[配置说明](configuration.md)。

## Researcher 面板中的输入

普通 Pi 聊天和 Researcher 聊天是两个会话。交互式 start 成功后自动打开 Agents；选中 Researcher 按 Enter 打开会话，再按 Enter 启用输入，也可用 Ctrl+N 切换输入开关（Pi fullscreen 模式下也可点击灰色输入框）。Esc 依次回到会话浏览、Agent 树和普通 Pi，研究继续运行，用 `/evoresearch view` 再次进入：

- Enter：空闲时启动处理；忙时按 `steer` 交付新指令。
- Pi follow-up 快捷键：按 `queue` 等当前工作结束后交付。
- `/compact`：定制压缩，可附加压缩要求；Dashboard 的 Researcher 输入框也支持。

面板与 Dashboard 都把输入交给后台 Supervisor，再投递给 Researcher，由原生会话处理插件命令、skill、prompt template 和 input hook；要求交互 UI 的命令不可用。研究暂停、Researcher 处于 API 错误、故障或没有可用会话时，输入不可用；后端也拒绝这些输入，避免在恢复后意外执行。暂停前已经接受的输入和通知继续保留。所有 `/evoresearch ...` 管理命令都应按 Esc 返回普通 Pi 后输入。

`/model`、`/reload`、`/quit` 等未适配的 Pi 内置命令在普通 Pi 输入框执行。`/model` 不改变已经冻结的研究默认模型。没有 Worker/Reviewer 手动压缩命令；`refresh_researcher` 是 Researcher 工具，不是人工 slash 命令。两种上下文操作见[上下文设计](context.md)。

## 后台运行与连接

研究通过 Pi 中的 `/evoresearch start` 启动。Supervisor 独立运行在后台，Researcher、Worker 和 Reviewer 各用独立的 Pi 会话进程。本包不提供独立的 `evoresearch` 终端命令。

关闭面板、浏览器或前台 Pi 都不停止研究。新 Pi 可执行 `/evoresearch attach`，从当前 Git 工作区的 `.evoresearch/` 目录中选择研究。只列出当前 Pi 数据库中项目根目录匹配的研究，即使只有一项也会显示选择界面。`/evoresearch attach <research_id>` 跳过菜单，先检查当前工作区的 `.evoresearch/<research_id>/` 目录，再核对数据库中的项目归属。目录缺失时即使研究仍在运行也无法重新连接，需在已连接的 Pi 中停止研究，或恢复原目录后再连接。非交互调用必须传入 ID。取消选择或连接失败时保留之前的连接。同一研究同时只允许一个 Pi attach，包括已停止研究的只读查看；先在原 Pi detach 或退出，再用另一个 Pi 连接。原 Pi 被 kill 后，下次 attach 确认进程已退出便可接手，不需要手动删锁。

`detach` 无参数，关闭当前 Pi 的本地查看服务并释放 attachment，不停止后台研究；再次 `/reload` 也不会恢复已断开的选择。查看其他历史研究可直接再次 `attach` 选择，新连接成功后释放旧研究；连接失败保留原选中项。正常退出 Pi 也释放占用；`/reload` 保留占用。

`view` 和 `dashboard` 只打开已连接的研究，不再隐式选择。尚未 attach 时会提示先执行 `attach` 或 `start`。`attach` 不重启已停止的研究；继续研究应使用 `start` 并选择从旧研究派生。

交互式 `start` 从当前检出目录的 `.evoresearch/<research_id>/` 取得 ID，按 ID 查询当前 Pi 数据库。只有 `project_root` 与当前项目根目录一致、曾启动 Supervisor 且已停止的研究才能进入派生列表。列表按数据库中的 `created_at` 从新到旧排列。没有候选项时直接新建独立研究。选定派生来源后，启动前仍会检查任务与 baseline 是否兼容。

新建和派生都会读取当前框架配置。同一 Git 仓库的所有关联 worktree 同时只允许一项研究运行（包括暂停状态）。即使研究目录丢失，仍在运行的研究也会阻止 `start` 和 `clean`。派生创建独立研究条目与 Researcher 会话，保留对原 Worker 记录的读取，不重启旧 Worker。当前没有单独的 `budget` 命令。

`stop` 等待角色、托管进程和日志收尾，前台 Pi 保持运行。若等待超时，明确提示仍在停止，旧研究继续占用项目；后台收尾完成后才可再次 start。后台运行不等于电脑重启后自动恢复。

`stop` 保留 attachment 占用。停止已开始后，不再接受消息或其他控制操作；需要另一个 Pi 接手查看时，仍须 detach 或退出当前 Pi。

## 实现入口

Pi 命令注册见 [host.ts](../../src/host.ts)，面板连接见 [client.ts](../../src/client.ts)；研究暂停、失败和恢复的状态转换见 [research-lifecycle.ts](../../src/supervisor/research-lifecycle.ts)，Worker 等业务操作见 [supervisor/service.ts](../../src/supervisor/service.ts)。退出、显式加载和中断实验的边界见[存储与恢复](storage.md)。

当前 Pi 的 `/evoresearch stop` 完成后保留只读 attachment，并关闭已打开的 Dashboard 服务和浏览器连接。`view` 仍可查看记录；再次显式执行 `dashboard` 才启动新的只读网页服务，不启动 Agent。后台 Supervisor 进程异常退出时，实时网页服务也会关闭；在当前 Pi 中重新执行 `attach` 后，再运行 `view` / `dashboard` 获取只读连接。只读查看不能发送消息、pause、resume 或 compact；继续研究应使用 `start` 并选择从旧研究派生。Dashboard 服务由当前 Pi 持有，detach、切换 attachment 或退出 Pi 时关闭；运行中的后台 Supervisor 不受前台退出影响。

再次 `start` 成功后，当前选中项会切换到本次启动的 Research，之后的 `view`、`dashboard` 和管理命令都作用于它。选择新建会获得新的 research_id，旧记录保留；已经打开的旧研究网页不会自动切换到新研究。
