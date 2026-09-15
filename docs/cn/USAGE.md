# 使用指南

pi-evoresearch 在你的项目上并行尝试改进方案。Researcher 决定提什么 proposal；每个 Worker 在独立分支和 worktree 中实现一个 proposal，可以运行多次实验；Reviewer 在正式实验之前检查实现。你通过 `research.md` 约定目标、可修改范围和比较方法。

## 1. 安装并准备项目

在插件仓库执行一次：

```sh
pnpm install
pnpm build
pi install /absolute/path/to/pi-evoresearch
```

随后在**要优化的项目根目录**启动新的 Pi，执行 `/evoresearch help` 确认加载。需要 Node.js 22.19+、pnpm、Git 和已配置模型的 Pi；安装排错及平台限制见[本地安装与调试](DEVELOPMENT.md)。

在 Pi 中执行 `/skill:prepare-evoresearch`，说明研究目标、允许修改的内容和评估要求，也可以附上一份领域准备指南的路径。例如使用 [PyTorch 优化指南](../../examples/domain-preparation-guide/pytorch-training-optimization.md)，再补充当前项目的数据、性能目标及硬件条件。

skill 默认会：

1. 新建 `evo-prepare-<short-name>` 分支。
2. 整理项目的评估 API 和脚本，使脚本支持指定输出目录，并写出 `metrics.json`。
3. 运行 smoke test，确认评估入口能工作，然后提交准备后的代码。
4. 在项目根目录生成并提交 `research.md`，记录准备好的 commit、目标、proposal 策略、修改范围及实验协议。

skill 会修改和提交项目，但不会自动开始研究。启动前检查 `research.md`；也可以参照[研究模板](../../skills/prepare-evoresearch/assets/research_template.md)自行准备。

## 2. 启动研究

在 Pi 普通输入框依次执行：

```text
/evoresearch check research.md
/evoresearch start research.md
```

`check` 是程序检查：校验任务文件和仓库引用，不调用 LLM，不运行实验，也不能代替评估脚本的 smoke test。`start` 才会创建研究、调用模型并派发 Worker。路径包含空格时加引号。

启动后，普通 Pi 会话仍是默认前台。它和研究角色有各自的对话；在普通输入框聊天不会自动发给 Researcher。用 `/evoresearch view` 或 `/evoresearch` 打开研究面板。

## 3. 使用 TUI

### 选页面和 Worker

| 按键 | 页面／作用 |
|---|---|
| F1 | Population：演化树、Worker 状态和指标 |
| F2 | Researcher：查看对话并发送消息 |
| F3 | Worker：查看选中 Worker 的对话，只读 |
| F4 / F5 / F6 | Activity 操作记录 / Inbox 消息记录 / Settings 配置 |
| F7 | Reviewer：查看选中 Worker 的审查对话，只读；↑/↓ 切换各次审查 |
| F10（Researcher 页） | 切换输入和浏览会话；保留未发送草稿 |
| Esc | 关闭面板；有补全菜单或筛选时先退出该状态 |

在 F1 用 ↑/↓ 选择 Worker，←/→ 折叠／展开它的后代，Enter 打开该 Worker 的对话。F1 和 F3 都可以用 Ctrl+F 筛选 Worker，↑/↓ 切换选中项。

### 看指标

F1 的 Worker 列表提供主指标和数值辅助观测摘要。选中 Worker 后，详情分开列出 **Primary objectives** 和 **Auxiliary observables**，包括文本、布尔值和结构化观察，不只显示数值。

宽窗口中，列表和详情左右排列；窄窗口中，列表只保留选中项附近几项，详情显示在下面。PgUp/PgDn 滚动详情，Ctrl+Home/End 跳到详情首尾，不需要先翻过全部 Worker 才能看指标。

摘要为节省空间可能缩短数字，带 `≈` 表示经过舍入；详情显示完整值。`—` 表示尚无该项结果，不代表零。正在运行的 Worker 尚未提交最终结果时，不把临时测量当成最终分数。

### 与 Researcher 对话和压缩上下文

F2 输入文字，发送方式与 Pi 一致：

- **Enter**：空闲时开始处理；忙时作为 **steer**，在 Pi 允许接收新指令的下一个边界交付，不强杀正在运行的 shell。
- **Pi 的 follow-up 快捷键**：发送 **queue**，等当前工作结束后处理。Linux/macOS 默认 Alt+Enter，Windows/WSL 默认 Ctrl+Q；面板显示你当前配置的按键。

不再用 Ctrl+T 切换发送模式。Ctrl+T 恢复 Pi 原本的显示／隐藏 thinking 功能；修改了 Pi 的对应绑定时，面板也使用新按键。

输入时，Ctrl+←/→ 按单词移动光标，Ctrl+End 移到行尾，PgUp/PgDn 翻动输入内容。要滚动 Researcher 历史，先按 **F10** 进入浏览状态；再次 F10 回到输入。浏览状态不会因 Enter 或 follow-up 键发送草稿。切换页面或筛选 Worker 也不会覆盖 Researcher 草稿。

Researcher 页支持文件路径补全、已加载插件的命令、skill 和 prompt template。内置 `/model`、`/reload`、`/quit` 等命令需要按 Esc 回到普通 Pi 输入框执行。

在 Researcher 页输入 `/compact`，可附加压缩要求；也可以在面板外执行 `/evoresearch compact`。两者都请求 Researcher 的定制压缩，忙时等当前完整操作结束，不重启 Researcher，无论用 Enter 还是 follow-up 键提交都使用同一压缩流程。Worker、Reviewer 没有手动压缩入口，运行中的后续压缩由 Pi 自动处理。

### 看每个 Agent 的历史和上下文

在 F2（先按 F10 进入浏览状态）、F3、F7 会话页：

| 按键 | 作用 |
|---|---|
| F9 | 切换完整历史和压缩后保留的上下文 |
| F8 | 保存的历史采用分页读取时，加载更早记录 |
| PgUp / PgDn | 上下滚动会话 |
| Ctrl+End | 回到最新消息并跟随更新 |
| Ctrl+O（默认） | 展开／收起工具输出；遵循 Pi 的 `app.tools.expand` 快捷键配置 |
| Ctrl+T（默认） | 显示／隐藏 thinking；遵循 Pi 的 `app.thinking.toggle` 快捷键配置 |

工具展开和 thinking 切换在 Researcher 输入状态也可使用。

记录来自 Pi 原生会话文件；保留上下文展示摘要和仍保留的消息，也可查看已记录的基础 system prompt。它不是逐次模型请求的完整抓包，不包含插件在每次请求前临时改写的全部内容。

本机持有研究时使用实时会话和插件自己的工具渲染。另一 Pi 进程连接时读取保存的记录，工具使用通用渲染；普通文本经研究收件箱发送，除已适配的 `/compact` 外，不支持在远程 Researcher 页执行 slash 命令。

### 哪些是 Pi 原生，哪些由扩展实现

没有重新实现一套 Pi 聊天界面：输入框、补全、消息和工具输出组件复用 Pi，queue/steer 也交给 Pi 的会话接口处理。

本扩展实现的是**研究面板的页面、Worker 树、指标详情和这些页面的导航按键**。F1–F10、树的折叠和详情滚动由面板定义；Pi 普通会话没有这些多 Agent 导航功能。面板不改写 Pi 全局绑定，关闭后恢复普通 Pi。

输入和筛选时，Pi 已配置的按键优先于面板功能键；Researcher 插件快捷键也不会被同名页面切换键覆盖。因此，如果你将 F3 配成编辑操作，输入时它执行编辑，不能同时切页。面板功能键目前不能独立改绑；Esc 保留为退出补全／筛选／面板。只读页面和浏览状态使用页面导航规则。

## 4. 使用 dashboard

连接研究后，在 Pi 普通输入框执行：

```text
/evoresearch dashboard
```

打开命令提供的完整链接即可；正常使用不需要运行 Vite 或另开终端。网页可看演化关系、主指标进展和多目标比较。Researcher 页、Worker 的 Session 页、每次 Review 下的 Reviewer session 都支持查看历史和保留上下文。

页面由本机服务提供，默认仅监听回环地址。首次访问使用链接中的 token 建立浏览器认证，并检查 Host 和 Origin；完整链接包含访问凭据，不要公开分享。仅输入一个不带认证信息的根地址可能提示 Authentication required。

`pnpm dev:fixtures` 是独立的**网页演示／开发**入口：一个命令启动模拟数据服务和 Vite，不连接真实研究、不调用模型。按它打印的完整链接访问；与上面的正常 dashboard 用法分开。详见[网页调试](DEVELOPMENT.md#网页调试)。

## 5. 暂停、恢复与找结果

| 操作 | 命令与效果 |
|---|---|
| 暂停新 proposal | `/evoresearch pause`；已接受的 Worker 继续执行和收尾 |
| 恢复派发 | `/evoresearch resume`；仍受剩余预算约束 |
| 调整任务限制 | 修改 `research.md` 后执行 `/evoresearch budget research.md`；不能顺带修改研究目标、评估协议等内容，已用预算不清零 |
| 查看研究列表 | `/evoresearch attach` |
| 连接已有研究 | `/evoresearch attach <research-id>` |
| 解除当前连接 | `/evoresearch detach` |

研究运行在持有它的 Pi 进程中。关面板、关浏览器和 detach 都不会停止研究；**退出持有研究的 Pi 会停止 Agent 和托管实验**。重新 attach 能恢复研究记录，中断的训练不会自动续跑，应先检查 Worker 状态并与 Researcher 决定后续处理。

每个 Worker 的分支名是 `evo-<worker-id>`。在它的 worktree 中，同名目录保存 `assignment.md`、最终 `report.md`、`result.json`，以及 `run-1/`、`run-2/` 等执行目录。父 Worker 的记录保留在父 ID 对应的目录中，不会和当前 Worker 混用。实际 worktree 和证据路径可在界面详情中查看。

## 6. 配置和更新

- 全局配置：`~/.pi/agent/evoresearch/config.json`。
- 项目配置：`<项目根目录>/.pi/evoresearch.json`。
- 设置了 `PI_CODING_AGENT_DIR` 时，全局配置改从该目录下的 `evoresearch/config.json` 读取。

不需要再配置一份 API 密钥。没有显式指定角色模型时，Researcher、Worker、Reviewer 跟随连接的 Pi 的模型和 thinking；在普通输入框切换 `/model`，后续请求采用新选择。任务的 Worker 数和时间预算写在 `research.md`，LLM 并发等设置写在配置文件中。

`/evoresearch config` 查看配置，文件修改后的应用方式见[配置说明](CONFIGURATION.md#修改与恢复)。本地插件只安装一次，源码更新后需要构建；运行时代码还需重启持有研究的 Pi，不能依靠 `/reload` 热替换。操作步骤见[构建与更新](DEVELOPMENT.md#修改后构建与更新)。完整命令及 Agent 工具见[命令参考](COMMANDS.md)。
