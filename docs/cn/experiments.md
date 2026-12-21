# 研究角色的后台命令与正式实验

[文档目录](README.md) · [工具参考](tools.md) · [上下文与通知](context.md)

EvoResearch 加载 [Pi 后台 Bash](pi-background-bash.md)，为 Worker 增加正式实验的调度、校验和归档。普通命令的参数、日志和完成通知见插件文档。

| 会话 | 加载方式 |
| --- | --- |
| 普通 Pi 会话 | 加载 pi-evoresearch 扩展时自动注册，无须 `/evoresearch start` |
| 正式 Researcher、Worker、Reviewer | 框架创建会话时自动加载同一套后台工具实现，每个会话独立管理自己的任务 |
| 子 Agent | 继承父会话允许的后台工具，每个会话独立管理任务，不能发起正式实验 |

只有正式 Worker 的 `background_bash` 提供 `evaluation` 参数，默认值为 `false`。Reviewer 的后台命令只用于只读、低成本的检查。

等待 `background_bash` 启动的任务时，向 `bash_job` 传入 `action: "get"`、返回的 `job_id` 和正数 `wait`。`subagent_wait` 只等待子 Agent 的消息或结果。

普通命令和正式实验使用相同的 [Shell 配置和环境](pi-background-bash.md#shell-配置和环境)。为便于复现，实验依赖的初始化脚本应保存在项目中。

## 正式实验

Worker 通过 `background_bash({command, evaluation: true})` 启动正式实验。实现必须先通过 `request_review` 审查。

1. **启动前**，程序检查工作区和暂存区。存在未提交修改或未被 Git 忽略的新文件时，实验无法启动。
2. **资源可用后**，Supervisor 分配 run 编号并登记实验。Worker 进程创建输出目录和 `execution.log`，等 Supervisor 确认进程登记后才执行命令。
3. **命令结束后**，Worker 进程关闭日志。Supervisor 检查工作区和 HEAD，即使命令失败或被取消也会检查。只有退出码为 0 且未发现其他错误时，才读取并校验 `metrics.json`。
4. **归档时**，工作区检查通过后，程序用独立暂存区只提交本次 run 目录，并在 SQLite 记录 `output_commit`。脚本或指标校验失败也会保存输出，但该次测量不参与聚合。未启动的命令不会触发自动提交。

`code_commit` 指向获批的实现，重复实验共用该值。每次输出提交的父提交是该次实验启动时的 HEAD。修改实现后要提交新版本并重新审查、测量。旧版本的成功记录会保留，不计入新版本的聚合结果。

本次 run 目录以外的违规改动会列在错误信息中，程序保留现场，交给 Worker 修复。正常忽略的缓存文件不受影响。若工作区检查通过但自动保存失败，程序通过 `archive_error` 报告原因，把实验标为 `failed` 并终止 Worker，不会自动重试。

`wait` 可以在排队时到期；真正分配 run 以后才返回对应实验编号和目录。执行超时不包含排队，取 `timeout` 与 Research 的 `evaluation_timeout_seconds` 中较短的已设置限制。

正式实验还在排队、未分配日志路径时显示 `Log: pending`。没有日志路径就结束的任务显示 `Log: none`。分配实验目录后会显示 `Experiment`、`Experiment directory` 和 `Code commit`。输出提交成功后还会显示 `Output commit`。若命令已经退出，状态仍为 `finishing`，需等校验和保存结束。即使退出码为 0，也要以最终状态判断实验是否成功。

指标校验失败或归档中缺少 `execution.log` 时，实验不能计为成功。Worker 向 Supervisor 提交一次收尾请求，等待指标校验和输出保存，不设置固定的确认等待期限；大文件归档期间任务保持 finishing，Worker 仍被冻结。所属角色退出可取消等待，Supervisor 仍会处理已收到的收尾请求。注册进程等请求同样等待确认；实际错误或所属角色取消会结束等待，不报告实验成功。

正式实验直接使用原有 `execution.log`，不再复制一份命令日志。SQLite 是实验状态的权威来源，后台任务记录只是执行与通知信息。

Worker 在实验排队、执行和输出保存期间保持代码冻结，仍可调用 `bash_job` 查询或停止。自然空闲且仍有后台任务或未交付完成结果时，Worker 不会被判定为异常结束，Reviewer 也不会提前提交最终反馈。请求审查、完成 Worker 或 refresh Researcher 前，需结束或停止所属后台任务，并接收最终结果（自动通知或 `bash_job get/stop`）；不会把未交付的 Shell 结果遗留在旧会话。

## 检查日志与处理失败

正式实验从排队到收尾期间，Worker 的 `bash`、`background_bash`、`subagent_*` 和 `send_message` 均被禁用。此时可用 `read` 分段读取工具返回的日志路径。研究目录可能被 Git 忽略，扫描项目文件时容易漏掉这份日志。

例如，评估脚本把结果写入其他实验的目录时，Supervisor 在实验结束后检查工作区，拒绝自动提交，并在错误中列出违规路径。Worker 会在 `background_bash` 的直接返回、异步完成通知或 `bash_job get` 的 `Error` 字段看到原因。Reviewer 的审查意见由 `request_review` 单独返回。

若只是输出参数写错，先读日志和输出，确认原因。要沿用原批准和测量结果，在原 Worker 分支和启动提交上撤销本次暂存的改动，把误改的已跟踪文件（含已归档的实验）恢复到 HEAD。只删除确认由本次实验新建且无需保留的文件和目录。工作区恢复干净后，可用下一个编号重试。若手动提交修复或保留失败输出，新提交需重新审查和测量。

启动记录缺失、分支或 HEAD 改变、无法核实工作区状态时，先保留现场并排查。框架不会自动执行清理。

## 停止实验

如果正式实验已经把退出结果交给 Supervisor 校验，停止请求不能撤销这次提交。工具按校验结果返回成功或失败。取消实验时若无法确认清理结果，工具返回 `failed` 并说明原因。

## 完成通知与角色退出

Worker 更新与[后台任务通知](pi-background-bash.md#完成通知)复用同一套投递逻辑。正式角色的空闲唤醒与用户输入共用同一个入口，等输入准备和当前轮次的收尾结束后再判断是否需要唤醒。

研究暂停期间，任务继续运行并保存结果。Pi 能接收完成通知时，Dashboard 和 TUI 的实时对话可在恢复前看到通知。父会话如果已经在等待恢复，后到的通知可能要等到下一次请求前才写入对话。新的模型请求统一等到恢复后发出。用户主动中断 Agent 后，完成结果不会自行重启模型。如需停止后台命令，可用 `bash_job`。

执行 `/evoresearch stop` 或所属角色退出会清理该角色任务，记录停止原因。研究角色在收到 Supervisor 的退出信号时，先同步记录停止意图和原因，再清理共享 ProcessGuard，避免用户 stop 被误记成普通失败。退出、reload 或切换前台 Pi 会话不影响独立后台研究；普通 Pi 会话自己的后台任务仍在该会话退出、reload、切换/新建时清理。`/evoresearch stop` 只停止已连接的研究。

Windows 的共享 ProcessGuard 为每条命令持有独立 Job Object。命令启动助手先加入 Job，随后才运行命令；shell 退出后仍等待 Job 中的后代。单任务取消直接终止对应 Job，并等待成员归零；其他命令继续运行。没有 Job Object 时允许 best-effort `taskkill`，不因原生依赖缺失而拒绝启动。`taskkill` 的启动失败、非零退出和超时均报告错误，原 PID 消失不能将这些错误变成成功。角色异常退出后，独立 Guard 通过 IPC 断连收尾；Supervisor 核对清理结果后才释放关联 Worker 的资源名额。强杀场景、清理结果文件及降级限制见[存储与进程清理](storage.md)。

## 存储与实现

研究角色在运行时 agent 目录中按 Pi Session ID 隔离任务。每个任务都有 `job.json`，普通命令写入 `output.log`，正式实验引用已有实验日志。

- `src/background/` 接入研究角色的环境、实验执行器和实验结果展示。
- `src/runner/shell.ts` 处理正式实验的排队、输出保存和数据库操作。
