# Subagent 设计与集成规范

## 包与职责

本仓库用 pnpm workspace 管理三个同版本的 Pi 包。发布时使用同一个 Git tag。两个独立插件均可单独安装，主包用精确版本依赖并注册它们。只安装主包即可获得两者，避免同时加载提供同名工具的旧插件。

| 包 | 职责 |
| --- | --- |
| `pi-evoresearch` | 研究流程、角色权限、调度、实验、归档与界面 |
| `@zaberko/pi-subagents` | 同进程内的独立 Pi SDK 会话、委派、消息、历史与管理 |
| `@zaberko/pi-background-bash` | 后台命令、日志、进程清理与完成通知 |

Researcher、Worker、Reviewer 仍由 Supervisor 管理，各有独立进程。子 Agent 不占种群名额。研究角色注入自己的工作目录限制、查询工具、模型请求调度、用量统计与完成检查。子 Agent 不能代替角色提交、启动正式实验、审批或管理种群。正式实验由 EvoResearch 接入后台命令插件。独立插件无需了解研究目录或数据库。

## 委派

- `subagent_spawn({agent_type?, description, task, model?, effort?, cwd?})` 每次异步创建一个会话。description 是本次任务的短标题。可连续调用创建多个任务。
- `subagent_status({id?})` 查看一个或全部直接子 Agent。
- `send_message({id, message, wait?})` 仅限父子双向通信，默认立即返回。收到对方消息时可提前结束等待。
- `subagent_wait({ids?, wait?})` 等待子 Agent 的消息或完成，默认 60 秒。两种 wait 都使用有限非负秒数，不能传 null。等待结束不停止任务。
- `subagent_stop({id})` 停止指定子树，保留记录。

使用六位随机小写字母和数字作通信 ID，在同一会话树中检查重名。模型首次收到的任务消息使用 `<subagent_context>` 和 `<task>` 标记身份、父 ID 和任务。身份不写入 system prompt。Pi Session ID 单独沿用原生格式。

### Agent 定义

默认 `general` 用于通用执行，`explorer` 用于调查，`reviewer` 用于独立审查。后两者禁用 edit、write，保留 bash，靠提示词约束只读行为。Researcher 额外注册 `research-explorer`，用于跨 Worker 核实代码和实验记录。

用户可在 `~/.pi/agent/agents/` 或受信任项目的 `.pi/agents/` 中定义 Markdown。项目覆盖用户，用户覆盖内置预设。采用 Claude Code frontmatter 的子集，必填 name、description，可选 tools、disallowedTools、model、effort。正文是追加的角色指令。默认继承父级模型、思考等级、工具、插件和 Skills。工具限制只能收紧。普通 Pi 通过父会话的工具和命令来源加载对应的扩展与 Skills。只有 hook 的扩展和没有文件路径的 SDK 工厂无法通过这种方式发现。研究角色另行传入已启用的资源。特殊类型 `fork` 使用 Pi 原生会话复制，沿用父级上下文，不引入新角色。

### 配置

在 Pi 用户或项目 settings.json 中配置。未配置时使用以下默认值。

```json
{
  "@zaberko/pi-subagents": {
    "maxConcurrent": 8,
    "maxDepth": 2
  }
}
```

根会话深度为 0。每棵树内所有运行中的子 Agent 共享并发上限，空闲会话不占名额。超限时拒绝新委派，避免父子互等。EvoResearch 的 LLM 请求限额独立生效。

## 生命周期与历史

- `running` 时收到消息按顺序排队，当前任务结束后投递。正在等待的工具可直接接收对应回复。每次完成独立通知。
- `idle`、`failed` 和 `interrupted` 可通过发送消息在原会话继续。主动停止后为 `stopped`。
- 父级完成回复、Esc 或 compact 不停止子任务。普通 Pi 使用 /new、/resume 或 /fork 切走时保留运行中的子任务。结果归原会话，切回时补投。退出进程后不自动重跑中断任务。
- 在普通 Pi 打开 `/subagents`，用 ↑↓ 选择任务，Enter 查看对话，Esc 返回。`s` 停止当前任务及其子任务，`a` 停止全部，均需确认。通过主 Agent 发送补充要求。
- 每个子会话使用原生 `<timestamp>_<session-id>.jsonl`，目录为父会话文件名去掉扩展名。父级记录子会话引用，子级保存身份和运行状态。恢复按当前分支及所属 Session ID 判断，避免 fork 认领原会话的任务。无持久化模式只保留内存记录。
- Pi 的 custom 记录保存内部状态，custom_message 将消息送入模型上下文。新类型按模块命名，包括 `subagent.identity`、`subagent.message`、`subagent.completion`、`background_bash.completion` 和 `evoresearch.inbox`。旧通知仍可识别，历史 JSONL 不改写。
