# 人工命令参考

[文档入口](README.md) · [使用指南](USAGE.md) · [Agent 工具](TOOLS.md)

本页介绍用户在普通 Pi 输入框执行的研究管理命令。`launch_worker`、`request_review` 等由 Agent 调用的工具单独列在[工具参考](TOOLS.md)。

## Pi 中的命令

在普通 Pi 输入框使用。`check`、`start` 和 `resume` 都不接受路径。`check`、`start` 读取当前目录的 `research.md` 及其配套 `research_spec.json`；`resume` 读取已连接研究原路径的任务文件，不受当前 Pi 工作目录影响。`check` 核对当前 Git 项目的遗留状态并提醒已有研究和异常退出，不启动 Agent；`start` 复用同一检查。`attach` 连接已停止的研究时也会核对该研究并补齐中断记录，但不执行完整启动检查或恢复角色。`start` 成功后自动 attach 到该研究；也可用 `attach` 连接已有研究。除检查、启动、连接和未连接时的配置查询外，操作都针对当前已连接的研究。

| 命令                                | 行为                                                                                      |
| ----------------------------------- | ----------------------------------------------------------------------------------------- |
| `/evoresearch`                      | 已连接时打开研究面板，否则显示帮助                                                        |
| `/evoresearch help`                 | 显示帮助                                                                                  |
| `/evoresearch check`                | 读取 `research.md`，检查任务/spec、配置、Git/Git LFS、`.gitignore` 对 `/.evoresearch/` 的忽略、baseline 和证据，以及 pi-subagents 已安装、启用且无副本冲突；核对当前项目的旧状态并提醒，不启动研究 |
| `/evoresearch start`                | 复用 check；拒绝项目已有活实例，选择新建或加载同任务旧进度，成功后选定该研究并打开面板    |
| `/evoresearch attach [research_id]`  | 无参数时列出当前 Git 项目的研究供选择；传 ID 时直接连接。运行中可管理，已停止时只读，不启动或恢复角色 |
| `/evoresearch detach`              | 无参数；清除当前 Pi 的连接，不停止后台研究；若连接的是已停止研究，关闭本 Pi 为它创建的只读服务 |
| `/evoresearch view`                 | 打开已选定研究的 TUI                                                                      |
| `/evoresearch dashboard`            | 打开本地网页，或打印完整访问链接                                                          |
| `/evoresearch stop`                 | 停止当前研究的角色和托管进程，保存日志、中断状态；Pi 保持运行                             |
| `/evoresearch pause`                | 停止接受新 proposal，已有 Worker 继续执行                                                 |
| `/evoresearch resume`               | 读取已连接研究原路径的 `research.md`。限制未改时恢复派发或只重建失败的 Researcher；限制已改时应用新限制并恢复派发 |
| `/evoresearch compact [researcher]` | 请求 Researcher 定制压缩，忙时等当前完整操作结束                                          |
| `/evoresearch config`               | 只查看启动时保存的配置、来源和角色模型；未选定研究时查看当前文件配置                      |

`check` 不调用 LLM、setup 或 evaluator，也不创建研究记录。它验证 baseline 文件、JSON Schema、汇总关系、运行时依赖的 Git/LFS 配置，以及 baseline 提交的 `.gitignore` 忽略 `/.evoresearch/`；任务特有的软件、数据和硬件由准备流程验证。`start` 还会确认检查期间分支、HEAD 和工作区没有改变。

## 暂停与恢复的准确含义

`pause` 只关闭新 proposal 的入口，不冻结对话或进程：

- 已接受的 Worker，包括仍在排队的，继续启动、审查、运行实验和收尾。
- Researcher 仍可继续当前对话、处理用户消息和 Worker 通知、整理结果，但不能派发新 Worker。
- `pausing` 表示已有 Worker 尚未全部结束；`paused` 表示它们都已结束，不表示 Researcher 停止对话或不再请求模型。

需要立即终止角色和托管实验时使用 `stop`。

时间或 proposal 总预算耗尽也会阻止新派发；Worker 并行容量满时，新的派发调用会返回容量错误；Researcher 需等空位再派发。

`resume` 重新允许新增 proposal，不需要逐个恢复已有 Worker，也不会重新启动它们。Researcher 会收到恢复派发通知，暂停期间的 Worker 结果仍按普通通知交付。

`resume` 不清零累计 proposal 数或开始时间；暂停期间仍计入研究总时间：

| 情形              | `research.md` 的限制与当前生效限制相同                                  | `research.md` 的限制已修改                           |
| ----------------- | ----------------------------------------------------------------------- | ---------------------------------------------------- |
| Researcher 正常   | 按原限制恢复派发，仍检查预算                                            | 应用新限制并恢复派发                                 |
| Researcher 已失败 | 只请求重建 Researcher，保留暂停状态和原限制；预算耗尽也可重建以继续分析 | 应用新限制、请求恢复派发，并重建失败角色；仍检查预算 |

重建会等待旧角色收尾，使用旧会话作为摘要来源建立新会话，保留旧记录；失败重试不增加 `researcher_refresh_count`。它不会重放未完成工具或重启其他 Worker，也不会在持续失败时无限重试。限制未改时，如研究原先暂停，需要在角色就绪后再次 `resume` 才恢复派发。

`resume` 用来对照已连接研究原路径的 `research.md` 更新 YAML 任务限制；仓库、baseline、任务正文和 spec 必须与原任务一致。它不重新运行完整启动检查，不要求限制修改已提交，也不要求重新测量 baseline。完整格式见[任务约定](TASKS.md)，框架配置的固定规则见[配置说明](CONFIGURATION.md)。

## Researcher 面板中的输入

普通 Pi 聊天和 Researcher 聊天是两个会话。交互式 start 成功后自动打开 Agents；选中 Researcher 按 Enter 打开会话，再按 Enter 启用输入，也可用 Ctrl+N 切换输入开关（Pi fullscreen 模式下也可点击灰色输入框）。Esc 依次回到会话浏览、Agent 树和普通 Pi，研究继续运行，用 `/evoresearch view` 再次进入：

- Enter：空闲时启动处理；忙时按 `steer` 交付新指令。
- Pi follow-up 快捷键：按 `queue` 等当前工作结束后交付。
- `/compact`：定制压缩，可附加压缩要求；也可回普通输入框使用 `/evoresearch compact`。

面板与 Dashboard 都把输入交给后台 Supervisor，再投递给 Researcher，由原生会话处理插件命令、skill、prompt template 和 input hook；要求交互 UI 的命令不可用。Researcher 正在重建或没有可用会话时，输入保留在 inbox，待会话就绪后处理。所有 `/evoresearch ...` 管理命令都应按 Esc 返回普通 Pi 后输入。

`/model`、`/reload`、`/quit` 等未适配的 Pi 内置命令在普通 Pi 输入框执行。`/model` 不改变已经冻结的研究默认模型。没有 Worker/Reviewer 手动压缩命令；`refresh_researcher` 是 Researcher 工具，不是人工 slash 命令。两种上下文操作见[上下文设计](CONTEXT.md)。

## 后台运行与连接

研究通过 Pi 中的 `/evoresearch start` 启动。Supervisor 独立运行在后台，Researcher、Worker 和 Reviewer 各用独立的 Pi 会话进程。本包不提供独立的 `evoresearch` 终端命令。

关闭面板、浏览器或前台 Pi 都不停止研究。新 Pi 可执行 `/evoresearch attach`，在当前 Git 项目的研究列表中选择；即使只有一项也会显示选择界面。`/evoresearch attach <research_id>` 直接连接指定研究，不要求 Pi 位于该项目目录。非交互调用必须传入 ID。取消选择或连接失败时保留之前的连接。多个 Pi 可以同时查看并向同一后台研究提交命令。

`detach` 无参数，仅清除当前 Pi 的选中项，不影响后台研究或其他客户端；再次 `/reload` 也不会恢复已断开的选择。若当前连接为只读，同时关闭本 Pi 为该研究创建的查看服务，其浏览器页面将断开。查看其他历史研究可直接再次 `attach` 选择，也可先 `detach`。

`view` 和 `dashboard` 只打开已连接的研究，不再隐式选择。尚未 attach 时会提示先执行 `attach` 或 `start`。`attach` 不重启已停止的研究；继续研究应使用 `start` 并选择加载旧进度。

`start` 默认新建独立研究；交互界面存在同任务的已停止记录时，可选择加载旧进度。同项目同时只允许一个运行中的 Research（包括暂停状态）；`start` 发现活实例时拒绝重复启动，提示先 attach，必要时 stop。加载创建新的 Researcher 摘要上下文，并保留退出信息，不重启旧 Worker。当前没有单独的 `budget` 命令。

`stop` 等待角色、托管进程和日志收尾，前台 Pi 保持运行。若等待超时，明确提示仍在停止，旧研究继续占用项目；后台收尾完成后才可再次 start。后台运行不等于电脑重启后自动恢复。

## 实现入口

Pi 命令注册见 [host.ts](../../src/host.ts)，面板连接见 [client.ts](../../src/client.ts)；状态变更及实际操作见 [supervisor/service.ts](../../src/supervisor/service.ts)。退出、显式加载和中断实验的边界见[存储与恢复](STORAGE.md)。

当前 Pi 的 `/evoresearch stop` 完成后保留只读 attachment，并关闭已打开的 Dashboard 服务和浏览器连接。`view` 仍可查看记录；再次显式执行 `dashboard` 才启动新的只读网页服务，不启动 Agent。若由另一客户端停止研究或后台异常退出，网页服务也会关闭；先重新 `attach`，再运行 `view` / `dashboard` 获取有效连接。只读查看不能发送消息、pause、resume 或 compact；继续研究应使用 `start` 并选择加载旧进度。Dashboard 服务由当前 Pi 持有，detach、切换 attachment 或退出 Pi 时关闭；运行中的后台 Supervisor 不受前台退出影响。

再次 `start` 成功后，当前选中项会切换到本次启动的 Research，之后的 `view`、`dashboard` 和管理命令都作用于它。选择新建会获得新的 research_id，旧记录保留；已经打开的旧研究网页不会自动切换到新研究。
