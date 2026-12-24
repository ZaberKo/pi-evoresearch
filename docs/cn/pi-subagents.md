# pi-subagents · 子 Agent

[文档目录](README.md) · [研究角色的委派权限](architecture.md#插件与研究角色)

让 Pi 并行调查问题、修改代码或审查变更。每个子 Agent 在同一 Node.js 进程中拥有独立的 Pi 会话，结果发回委派任务的会话。

## 安装

使用 Node.js 22.19 或更高版本和 Pi 1.10 及以上的 1.x 版本。EvoResearch 已包含此插件。如需单独使用，先停用提供同名工具的其他扩展，再执行以下命令。

```sh
pi install npm:@zaberchann/pi-subagents
```

也可以从源码安装。在仓库根目录执行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm --filter @zaberchann/pi-subagents build
pi install ./packages/subagents
```

## 查看和管理任务

可以直接告诉 Pi “让 explorer 追踪登录流程，同时让 reviewer 审查最近的改动。收到结果后汇总。”

输入框下方最多显示 3 个运行中的直属任务。`(+2)` 表示该任务还有两个后代任务，包含已结束的任务。没有运行中的直属任务时，紧凑列表自动隐藏。

1. 输入框为空时，按 **↓** 选中任务，按 **Enter** 展开任务树。也可以输入 `/subagents` 直接全屏打开任务树，包括已结束的任务。
2. 按 **↑ ↓** 切换任务，按 **Enter** 全屏查看对话。支持鼠标的终端也可单击选中、双击打开。
3. 在任务树中按 **Esc** 退出全屏，底栏恢复默认状态，没有运行中的任务时自动隐藏。浏览底栏时直接打字即可回到主输入框。有草稿时仍可用鼠标选中和打开任务，返回后草稿保留。输入和补全期间，方向键与 Enter 仍由 Pi 处理。

展开的底栏最多显示 9 个任务，连同标题约占终端高度的三分之一或更少。按 ↑ ↓ 浏览，PgUp / PgDn 仍滚动 Pi 主对话。底栏和全屏按分支中最新任务的启动时间排序，最新的分支在前。全屏可翻页查看全部任务。全屏中每个任务占一行，依次显示状态图标、标题、类型、ID 和用时。宽度不足时先省略用时，再省略类型。完整信息显示在对话顶部，面板顶部统计各状态的任务数。宽度足够时带状态名，不够时全部只显示图标和数字：`●` 运行中、`×` 失败、`!` 中断、`✓` 空闲、`■` 已停止。已结束的任务标题用较淡的颜色显示。

终端宽度达到 104 列时，左侧显示任务树，右侧预览选中任务的对话，两栏等宽。窄屏下按 Tab 切换任务树和对话。对话用 Pi 原生组件只读展示，默认跟随最新消息，向上滚动时暂停跟随。滚动条沿用 Pi 的 `fullscreenScrollbar` 设置：默认在滚动或悬停时显示，停下 1 秒后隐藏，也可以拖动。点击对话底部的 **Jump to latest message**（空间不足时显示为 **Latest**）或按 Ctrl+End 恢复跟随。需要补充要求时，让父 Agent 给指定任务发消息。

| 按键 | 操作 |
| --- | --- |
| ↑ ↓ | 在任务树中切换任务，在对话中逐行滚动 |
| PgUp / PgDn | 在当前栏翻页，鼠标滚轮可直接滚动对话 |
| Enter 或 Tab | Enter 进入对话，Tab 在两栏间切换 |
| Home / End | 跳到开头或末尾。Ctrl+Home 和 Ctrl+End 只作用于对话，两栏同时显示时在任务树中也可使用，跳到底部恢复跟随 |
| Pi 的工具展开键，默认 Ctrl+O | 展开或折叠工具输出、长消息、摘要和 skill |
| S | 在任务树打开停止菜单，默认选中取消 |
| Esc | 从对话或停止菜单返回任务树，在任务树中退出全屏 |

停止前用 ↑ ↓ 选择范围，再按 Enter 确认。手动停止运行中的任务时，会一起停止它的所有子任务，并通知它的父 Agent。停止全部运行中任务时，其下属任务也会被停止，其他分支上已结束的任务保留原状态。已停止的任务仍可查看，无法再通过消息继续。

## 本地预览

安装工作区依赖后，在仓库根目录运行 `pnpm dev:pi`。预览末尾有带代码块的完成报告和带表格的来信。正文换行后超过 7 行时默认显示前 6 行，按 Ctrl+O 展开当前对话中所有折叠内容，再按一次收起。按 PgUp 回看主对话中的委派和回复，输入 `/subagents` 全屏打开任务树，按 Enter 查看对话。返回主对话后输入 `/preview-job` 查看下一条[后台任务通知](pi-background-bash.md#预览完成通知)。默认使用暗色主题，`--light` 仅为本次预览启用亮色主题。

下列命令直接打开全屏面板，按 Esc 退出预览。

```sh
pnpm --filter @zaberchann/pi-subagents dev:fixtures
pnpm --filter @zaberchann/pi-subagents dev:fixtures --light
```

两种预览均包含 72 个模拟任务。在全屏任务树中按 PgDn / PgUp 翻页。首个任务 `Fix duplicate cache writes` 包含 12 轮测试记录。按 Enter 进入对话，按 PgUp / PgDn 翻页，Home 跳到最初的委派，End 返回最新消息。停止操作只改变本次预览，重新启动即可重置。在 `packages/subagents/` 下也可运行 `pnpm dev:fixtures` 和 `pnpm test`。

## 委派与消息

| 工具 | 用法 |
| --- | --- |
| `subagent_spawn` | 用 `description` 和 `task` 创建一个任务，立即返回包含六位 `id` 和 `status` 的 JSON 对象。可选 `agent_type`、`model` 和 `effort`。 |
| `subagent_status` | 以 JSON 数组列出直接子任务。传 `id` 时返回带字段名的文本。已有结果时，原文放在 `<result>` 标签内。 |
| `send_message` | 用 `id` 和 `message` 向直接父级或子级发消息。`wait` 默认 0 秒，收到对方的新消息或结果时可提前返回。超时不撤回消息。 |
| `subagent_wait` | 返回第一条匹配的消息或完成通知，超时或没有运行中的目标任务时，以 JSON 数组返回各任务的 `id` 和 `status`。可用 `ids` 指定范围，`wait` 默认 60 秒。 |
| `subagent_stop` | 按 `id` 停止子任务及其后代。全部停止后返回，不再另发停止通知。历史记录保留。 |

两处 `wait` 都接受有限的非负秒数，不能传 `null`。等待到期后任务继续运行。

## Agent 类型

- `general` 是默认类型，使用新会话处理任务。
- `explorer` 负责调查，`reviewer` 负责独立审查。两者禁用 `edit` 和 `write`。提示词要求 Bash 只用于读取和检查，但 Bash 仍有写入能力。
- `fork` 复制父级对话和系统提示词。用 `task` 指定后续工作。

子 Agent 与父级共用工作目录。并行委派时，避免让多个任务同时修改同一文件。首次任务消息用 `<subagent_context>` 说明自身 ID、父 ID，以及最终回复会自动发给父级，用 `<task>` 标记任务。Fork 还会被告知前面的对话属于父级，只作为任务的上下文。子 Agent 没有最终回复时，完成通知会注明。通信 ID 由六位小写字母和数字组成，在同一棵树中唯一。Pi 的 Session ID 沿用原生格式。

在 EvoResearch 中，新建的非 Fork 子会话会在首条消息的 `<subagent_context>` 中收到所属角色的文件操作限制。嵌套委派也沿用这些限制。Fork 保留父级上下文，不重复追加。独立使用插件时不会加入研究角色的提示。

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

支持 Claude Code frontmatter 的子集。必填 `name`、`description`，可选 `tools`、`disallowedTools`、`model` 和 `effort`。工具列表支持逗号分隔的字符串或 YAML 数组。正文追加到新会话的系统提示词。调用时省略 `effort` 或传 `null`，优先使用 Agent 定义的等级。定义中也未设置时，继承父级。只有 `model` 支持 `inherit`。

子 Agent 只能收窄父级工具权限。普通 Pi 通过父会话的工具和命令来源加载扩展与 Skills。只有 hook 的扩展和没有文件路径的 SDK 工厂无法通过这种方式发现。

## 配置

插件不会自动创建配置文件。需要调整时，创建全局配置 `~/.pi/agent/subagents.json` 或受信任项目的 `.pi/subagents.json`。项目配置只覆盖同名字段。默认值如下。

```json
{
  "maxSubagents": 8,
  "maxDepth": 2
}
```

- `maxSubagents` 限制同一主会话下所有层级中同时运行的子 Agent 数量。主 Agent 和空闲的子 Agent 不计入。达到上限后，创建或重新激活子 Agent 会直接报错，不排队。
- `maxDepth` 限制委派深度。主 Agent 为第 0 层，默认可创建子 Agent 和孙级 Agent。达到上限的 Agent 不提供 `subagent_spawn` 工具，`fork` 也遵循此规则。设为 0 时，主 Agent 也无法创建子 Agent。

## 生命周期与历史

- `running` 时收到的消息按顺序排队，当前任务结束后投递。正在等待的工具可直接接收对应回复。每次完成独立通知。
- `idle`、`failed` 和 `interrupted` 可通过发送消息在原会话继续。主动停止后为 `stopped`，不能继续。
- 父级完成回复、按 Esc 或压缩上下文都不会停止子任务。用 `/new`、`/resume` 或 `/fork` 切走时，已保存会话中的任务继续执行。切回原会话时补发结果。退出 Pi 会中断未完成的工作。
- 每个子会话使用原生 `<timestamp>_<session-id>.jsonl`，目录名为父会话文件名去掉扩展名。父级记录子会话引用，子级保存身份和运行状态。恢复时检查当前分支及所属 Session ID，避免 fork 接管原会话的任务。无持久化模式只保留内存记录。
- `subagent.identity` 保存内部身份。直接通信和完成通知分别以 `subagent.message` 和 `subagent.completion` 进入模型上下文。
