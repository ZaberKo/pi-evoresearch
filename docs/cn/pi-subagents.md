# pi-subagents · 子 Agent

[文档目录](README.md) · [研究角色的委派权限](architecture.md#插件与研究角色)

让 Pi 并行调查问题、修改代码或审查变更。每个子 Agent 在同一 Node.js 进程中拥有独立的 Pi 会话，结果发回委派任务的会话。

## 安装

使用 Node.js 22.19 或更高版本和 Pi 1.10 及以上的 1.x 版本。EvoResearch 已包含此插件。单独安装时，先停用提供同名工具的其他扩展，再在仓库根目录执行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm --filter @zaberko/pi-subagents build
pi install ./packages/subagents
```

## 查看和管理任务

可以直接告诉 Pi “让 explorer 追踪登录流程，同时让 reviewer 审查最近的改动。收到结果后汇总。” 在 Pi 中输入 `/subagents` 打开任务树。需要补充要求时，让父 Agent 给指定任务发消息。

| 按键 | 操作 |
| --- | --- |
| ↑ ↓、PgUp / PgDn | 选择任务或滚动对话 |
| Enter | 查看任务对话和工具结果 |
| Esc | 取消确认、返回任务树或关闭面板 |
| s | 停止选中的任务及其所有子任务，需确认 |
| a | 停止全部任务，需确认 |

## 本地预览

在仓库根目录安装开发依赖后，运行以下任一命令。预览直接打开真实的 `/subagents` 面板，无需安装插件、配置模型或启动研究。

```sh
pnpm dev:subagents
pnpm dev:subagents --light
```

要同时查看[后台任务通知](pi-background-bash.md#预览完成通知)，运行 `pnpm dev`，在 Pi 对话中按 S 打开同一面板。

预览包含 8 个模拟任务。按 Enter 打开第一项，向下滚动查看工具输出和后续消息。停止操作只改变本次预览，重新启动即可重置。在 `packages/subagents/` 下也可运行 `pnpm dev:fixtures` 和 `pnpm test`。

## 委派与消息

| 工具 | 用法 |
| --- | --- |
| `subagent_spawn` | 用 `description` 和 `task` 创建一个任务，立即返回六位 ID。可选 `agent_type`、`model`、`effort` 和 `cwd`。 |
| `subagent_status` | 列出直接子任务。传 `id` 查看单个子任务的状态和最近结果。 |
| `send_message` | 用 `id` 和 `message` 向直接父级或子级发消息。`wait` 默认 0 秒，收到对方消息时可提前返回。 |
| `subagent_wait` | 等待子任务的消息或完成通知。可用 `ids` 指定范围，`wait` 默认 60 秒。 |
| `subagent_stop` | 按 `id` 停止子任务及其后代，保留历史。 |

两处 `wait` 都接受有限的非负秒数，不能传 `null`。等待到期后任务继续运行。

## Agent 类型

- `general` 是默认类型，使用新会话处理任务。
- `explorer` 负责调查，`reviewer` 负责独立审查。两者禁用 `edit` 和 `write`。提示词要求 Bash 只用于读取和检查，但 Bash 仍有写入能力。
- `fork` 复制父级对话和系统提示词。用 `task` 指定后续工作。

默认使用父级工作目录。多个任务会同时编辑相同文件时，可用 `cwd` 指定不同的工作目录。首次任务消息用 `<subagent_context>` 和 `<task>` 标记自身 ID、父 ID 和任务。通信 ID 由六位小写字母和数字组成，在同一棵树中唯一。Pi 的 Session ID 沿用原生格式。

### 自定义 Agent

把 Markdown 文件放在 `~/.pi/agent/agents/` 或受信任项目的 `.pi/agents/` 下。项目定义优先于用户定义，用户定义优先于内置预设。`fork` 是保留名称。

```markdown
---
name: test-planner
description: 找出改动缺少的回归测试。
tools: read, bash, send_message
model: inherit
effort: high
---

阅读测试和调用方，给出最小复现步骤及能捕获错误的断言。保持工作区不变。
```

支持 Claude Code frontmatter 的子集。必填 `name`、`description`，可选 `tools`、`disallowedTools`、`model` 和 `effort`。工具列表支持逗号分隔的字符串或 YAML 数组。正文追加到新会话的系统提示词。模型和思考等级默认继承父级，调用参数优先于 Agent 定义。

子 Agent 只能收窄父级工具权限。普通 Pi 通过父会话的工具和命令来源加载扩展与 Skills。只有 hook 的扩展和没有文件路径的 SDK 工厂无法通过这种方式发现。

## 配置

在 `~/.pi/agent/settings.json` 或受信任项目的 `.pi/settings.json` 中设置。默认值如下。

```json
{
  "@zaberko/pi-subagents": {
    "maxConcurrent": 8,
    "maxDepth": 2
  }
}
```

根会话深度为 0，默认可创建子 Agent 和孙级 Agent。每棵树内所有运行中的子 Agent 共享并发上限，空闲会话不占名额。超限时立即拒绝新委派。

## 生命周期与历史

- `running` 时收到的消息按顺序排队，当前任务结束后投递。正在等待的工具可直接接收对应回复。每次完成独立通知。
- `idle`、`failed` 和 `interrupted` 可通过发送消息在原会话继续。主动停止后为 `stopped`，不能继续。
- 父级完成回复、按 Esc 或压缩上下文都不会停止子任务。用 `/new`、`/resume` 或 `/fork` 切走时，已保存会话中的任务继续执行。切回原会话时补发结果。退出 Pi 会中断未完成的工作。
- 每个子会话使用原生 `<timestamp>_<session-id>.jsonl`，目录名为父会话文件名去掉扩展名。父级记录子会话引用，子级保存身份和运行状态。恢复时检查当前分支及所属 Session ID，避免 fork 接管原会话的任务。无持久化模式只保留内存记录。
- `subagent.identity` 保存内部身份。直接通信和完成通知分别以 `subagent.message` 和 `subagent.completion` 进入模型上下文。
