# 人工命令参考

[文档入口](README.md) · [使用指南](USAGE.md) · [Agent 工具](TOOLS.md)

本页介绍用户在普通 Pi 输入框执行的研究管理命令。`launch_worker`、`request_review` 等由 Agent 调用的工具单独列在[工具参考](TOOLS.md)。

## Pi 中的命令

在普通 Pi 输入框使用。`check`、`start` 和 `resume` 都不接受路径，固定读取当前目录的 `research.md` 及其配套 `research_spec.json`。`check` 核对当前 Git 项目的遗留状态并提醒已有研究和异常退出，不启动 Agent；`start` 复用同一检查。其他命令不执行这项补记。首次 start 成功后自动选定 Research；除检查、启动和未选定研究时的配置查询外，操作针对这项研究。

| 命令                                | 行为                                                                                      |
| ----------------------------------- | ----------------------------------------------------------------------------------------- |
| `/evoresearch`                      | 已连接时打开研究面板，否则显示帮助                                                        |
| `/evoresearch help`                 | 显示帮助                                                                                  |
| `/evoresearch check`                | 读取 `research.md`，检查任务/spec、配置、Git/Git LFS、`.gitignore` 对 `/.evoresearch/` 的忽略、baseline 和证据；核对当前项目的旧状态并提醒，不启动研究 |
| `/evoresearch start`                | 复用 check；拒绝项目已有活实例，选择新建或加载同任务旧进度，成功后选定该研究并打开面板    |
| `/evoresearch view`                 | 打开已选定研究的 TUI                                                                      |
| `/evoresearch dashboard`            | 打开本地网页，或打印完整访问链接                                                          |
| `/evoresearch stop`                 | 停止当前研究的角色和托管进程，保存日志、中断状态；Pi 保持运行                             |
| `/evoresearch pause`                | 停止接受新 proposal，已有 Worker 继续执行                                                 |
| `/evoresearch resume`               | 读取 `research.md`。限制未改时恢复派发或只重建失败的 Researcher；限制已改时应用新限制并恢复派发 |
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

`resume` 用来对照当前目录的 `research.md` 更新 YAML 任务限制；仓库、baseline、任务正文和 spec 必须与原任务一致。它不重新运行完整启动检查，不要求限制修改已提交，也不要求重新测量 baseline。完整格式见[任务约定](TASKS.md)，框架配置的固定规则见[配置说明](CONFIGURATION.md)。

## Researcher 面板中的输入

普通 Pi 聊天和 Researcher 聊天是两个会话。交互式 start 成功后自动打开 Agents；选中 Researcher 按 Enter 打开会话，再按 Enter 启用输入，也可用 Ctrl+N 切换输入开关或点击灰色输入框。Esc 依次回到会话浏览、Agent 树和普通 Pi，研究继续运行，用 `/evoresearch view` 再次进入：

- Enter：空闲时启动处理；忙时按 `steer` 交付新指令。
- Pi follow-up 快捷键：按 `queue` 等当前工作结束后交付。
- `/compact`：定制压缩，可附加压缩要求；也可回普通输入框使用 `/evoresearch compact`。

面板在持有研究的 Pi 内运行，能处理 Researcher 已加载的扩展命令、skill 和 Pi prompt template。Researcher 正在重建或没有可用会话时，普通消息暂存 inbox；此时 `/compact` 仅接受不附加要求的形式，其他会话命令暂不可用。所有 `/evoresearch ...` 管理命令都应按 Esc 返回普通 Pi 后输入。

`/model`、`/reload`、`/quit` 等未适配的 Pi 内置命令在普通 Pi 输入框执行。`/model` 不改变已经冻结的研究默认模型。没有 Worker/Reviewer 手动压缩命令；`refresh_researcher` 是 Researcher 工具，不是人工 slash 命令。两种上下文操作见[上下文设计](CONTEXT.md)。

## 研究由 Pi 持有

研究通过 Pi TUI 中的 `/evoresearch start` 启动，由该 Pi 进程持有 Supervisor 和三个正式角色会话。本包不提供独立的 `evoresearch` 终端命令。

关闭面板或浏览器不停止研究；退出持有研究的 Pi 会停止角色和托管实验。新的 Pi 不自动恢复研究。`start` 默认新建独立研究；交互界面存在同任务的已停止记录时，可选择加载旧进度。同项目同时只允许一个运行中的 Research（包括暂停状态）；`start` 发现活实例时拒绝重复启动，提示先停止。加载创建新的 Researcher 摘要上下文，并保留退出信息，不重启旧 Worker。`stop` 与退出 Pi 共用收尾逻辑，但 Pi 保持运行，完成后可再次 start。当前没有单独的 `budget` 命令。

`stop` 等待角色、托管进程和日志收尾。若等待超时，明确提示仍在停止，旧研究继续占用项目；后台收尾完成后才可再次 start。直接退出 Pi 则采用有时间上限的退出流程。

## 实现入口

Pi 命令注册见 [host.ts](../../src/host.ts)，面板连接见 [client.ts](../../src/client.ts)；状态变更及实际操作见 [supervisor/service.ts](../../src/supervisor/service.ts)。退出、显式加载和中断实验的边界见[存储与恢复](STORAGE.md)。

停止后，当前 Research 仍保持选中。`view` 和 `dashboard` 使用独立的只读查看服务读取 SQLite 状态、已保存会话及实验记录，不启动 Supervisor 或 Agent，也不执行恢复操作。若打开新的 Pi 后没有选中记录，`view`/`dashboard` 默认查看当前 Git 项目最近的一项研究。只读查看不能发送消息、pause、resume 或 compact；继续研究应使用 `start` 并选择加载旧进度。退出 Pi 时只读服务一起关闭。停止前已打开的浏览器若断开，重新运行 `dashboard` 获取当前查看地址。

再次 `start` 成功后，当前选中项会切换到本次启动的 Research，之后的 `view`、`dashboard` 和管理命令都作用于它。选择新建会获得新的 research_id，旧记录保留；已经打开的旧研究网页不会自动切换到新研究。
