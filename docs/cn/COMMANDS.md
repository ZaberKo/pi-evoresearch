# 人工命令参考

[文档入口](README.md) · [使用指南](USAGE.md) · [Agent 工具](TOOLS.md)

本页介绍用户在 Pi 或终端输入的命令。`launch_worker`、`request_review` 等由 Agent 调用的工具单独列在[工具参考](TOOLS.md)。

## Pi 中的命令

在普通 Pi 输入框使用。路径包含空格时加引号。除检查、启动、连接和未连接时的配置查询外，操作针对当前连接的 Research。

| 命令                                | 行为                                                                            |
| ----------------------------------- | ------------------------------------------------------------------------------- |
| `/evoresearch`                      | 已连接时打开研究面板，否则显示帮助                                              |
| `/evoresearch help`                 | 显示帮助                                                                        |
| `/evoresearch check <task.md>`      | 检查任务/spec、配置、Git/Git LFS、baseline 分支、工作区及已提交证据，不启动研究 |
| `/evoresearch start <task.md>`      | 检查后固定当前 baseline commit，保存任务、配置和结果，启动新研究                |
| `/evoresearch attach [research-id]` | 不带 ID 列出研究；带 ID 连接，必要时重建 Supervisor，保留暂停状态               |
| `/evoresearch detach`               | 解除界面连接，原持有进程继续管理研究                                            |
| `/evoresearch view`                 | 打开研究 TUI                                                                    |
| `/evoresearch dashboard`            | 打开本地网页，或打印完整访问链接                                                |
| `/evoresearch pause`                | 停止接受新 proposal，已有 Worker 继续执行                                       |
| `/evoresearch resume [task.md]`     | 恢复派发，或重建失败的 Researcher；带文件时更新任务限制，具体规则见下文         |
| `/evoresearch compact [researcher]` | 请求 Researcher 定制压缩，忙时等当前完整操作结束                                |
| `/evoresearch config`               | 查看已应用配置、来源和角色模型；未连接时查看当前项目配置                        |
| `/evoresearch config reload`        | 重读当前研究的框架配置，不修改任务预算                                          |

`check` 不调用 LLM、setup 或 evaluator，也不创建研究记录。它验证 baseline 文件、JSON Schema、汇总关系以及运行时依赖的 Git/LFS 配置；任务特有的软件、数据和硬件由准备流程验证。`start` 还会确认检查期间分支、HEAD 和工作区没有改变。

## 暂停与恢复的准确含义

`pause` 只关闭新 proposal 的入口。已接受的 Worker，包括还在排队的，仍可审查、排队实验和完成。收尾期间研究为 `pausing`，所有 Worker 进入终态后为 `paused`。时间或 proposal 总预算耗尽也会阻止新派发；Worker 并行容量满时，新的派发调用会返回容量错误；Researcher 需等空位再派发。

`resume` 不清零累计 proposal 数或开始时间：

| 情形              | 不带文件的 `resume`                                                     | `resume <task.md>`                                   |
| ----------------- | ----------------------------------------------------------------------- | ---------------------------------------------------- |
| Researcher 正常   | 按原限制恢复派发，仍检查预算                                            | 应用新限制并恢复派发                                 |
| Researcher 已失败 | 只请求重建 Researcher，保留暂停状态和原限制；预算耗尽也可重建以继续分析 | 应用新限制、请求恢复派发，并重建失败角色；仍检查预算 |

重建会等待旧角色收尾，再增加 `researcher_generation` 并建立新会话，保留旧记录。它不会重放未完成工具或重启其他 Worker，也不会在持续失败时无限重试。不带文件重建后，如研究原先暂停，需要在角色就绪后再次 `resume` 才恢复派发。

`resume <task.md>` 用来更新 YAML 任务限制；仓库、baseline、任务正文和 spec 必须与原任务一致。它不重新运行完整启动检查，不要求限制修改已提交，也不要求重新测量 baseline。完整格式见[任务约定](TASKS.md)，配置 reload 的区别见[配置说明](CONFIGURATION.md)。

## Researcher 面板中的输入

普通 Pi 聊天和 Researcher 聊天是两个会话。先用 `/evoresearch view` 打开面板，再在 Researcher 页发送消息：

- Enter：空闲时启动处理；忙时按 `steer` 交付新指令。
- Pi follow-up 快捷键：按 `queue` 等当前工作结束后交付。
- `/compact`：定制压缩，可附加压缩要求；也可回普通输入框使用 `/evoresearch compact`。

持有研究的 Pi 能在该页处理已加载的扩展命令、skill 和 prompt template。另一进程连接时读取已保存会话，普通消息经 inbox 投递；只支持不附加要求的 `/compact`，其他 slash 命令回持有研究的 Pi 执行。

`/model`、`/reload`、`/quit` 等未适配的 Pi 内置命令在普通 Pi 输入框执行。`/model` 不改变已经冻结的研究默认模型。没有 Worker/Reviewer 手动压缩命令；`refresh_researcher` 是 Researcher 工具，不是人工 slash 命令。两种上下文操作见[上下文设计](CONTEXT.md)。

## 终端 CLI

安装并构建后，`evoresearch` 提供以下接口：

```text
evoresearch check <task.md>
evoresearch start <task.md>
evoresearch list
evoresearch attach [research-id]
evoresearch status [research-id]
evoresearch dashboard [research-id]
evoresearch pause [research-id]
evoresearch message <research-id> <queue|steer> <text>
evoresearch compact <research-id> [researcher]
evoresearch config <research-id> [reload]
evoresearch resume <research-id> [task.md]
```

CLI 不使用 Pi 面板的“当前连接”作为选择依据；省略 ID 时，程序按当前目录所属 Git 仓库查找研究；只有恰好一项匹配才能自动选择。项目外、没有匹配或存在多项研究时，需显式提供 ID。`list/status` 用于查看记录；`message` 明确指定收件研究和交付方式。

CLI 的 `start/attach` 可以持有 Supervisor，并保持该进程运行。它们不会把研究交给独立守护服务。关闭面板、浏览器或 detach 不停止研究；退出持有研究的 Pi 或 CLI 进程会停止角色和托管实验。当前没有全研究 `stop` 或单独的 `budget` 命令。

## 实现入口

Pi 命令和面板连接见 [client.ts](../../src/client.ts)；终端命令见 [cli.ts](../../src/cli.ts)；状态变更及实际操作见 [supervisor/service.ts](../../src/supervisor/service.ts)。退出、重新连接和中断实验的边界见[存储与恢复](STORAGE.md)。
