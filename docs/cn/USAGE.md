# 使用指南

[文档入口](README.md) · [人工命令](COMMANDS.md) · [任务格式](TASKS.md)

pi-evoresearch 在项目上并行尝试改进方案。Researcher 提出 proposal；每个 Worker 在独立分支和 worktree 中实现一个 proposal，可以调试和运行多次实验；Reviewer 在正式实验前检查实现。目标、研究方法、修改范围和评估流程写在 `research.md`，供程序校验的测量 Schema 和优化方向写在配套的 `research_spec.json`。

## 1. 安装并准备项目

在插件仓库执行：

```sh
pnpm install
pnpm build
pi install npm:pi-subagents   # 已安装并启用则跳过
pi install /absolute/path/to/pi-evoresearch
```

随后在**要优化的项目根目录**启动新的 Pi，用 `/evoresearch help` 确认加载。环境要求、插件依赖与安装排错见[开发指南](DEVELOPMENT.md)。

在 Pi 中调用 `/skill:prepare-evoresearch`，说明目标、允许修改的内容及评估要求。可以先用 `/skill:create-evoresearch-domain` 生成领域准备指南目录，以 `PREPARE.md` 为入口，并可包含相对链接的参考文档、脚本等；把该目录交给准备 skill，并补充项目的数据与硬件条件。仓库中的 [PyTorch 优化示例领域](../../examples/domain-preparation-guide/pytorch-training-optimization/PREPARE.md) 可作为编写领域目录的参考：入口文档加一个会被复制进项目的延迟测量模块。领域指南用于准备任务，不会自动成为运行时上下文；运行时需要的约束应写入任务文件。

准备过程会：

1. 从原项目 HEAD 创建 `evo-baseline-<commit>` 分支，`<commit>` 是该 commit ID 的前 7 位十六进制字符。
2. 整理评估 API 和 CLI，使其接受输出目录并写出 `metrics.json`。
3. 在项目根目录生成 `research.md`（目标、proposal 策略、修改范围、评估命令与条件、setup）和 `research_spec.json`（`directions` 方向表及两份测量 JSON Schema）。
4. 按任务和 spec 验证完整流程，包括 fresh checkout 的 setup、API/CLI、指标、输出隔离及失败处理；通过后跑完整 baseline，每次运行以 `evo-baseline-<commit>/run-n` 作为评估命令的输出目录，再把 `result.json` 和 `report.md` 写入同名目录。
5. 将准备代码、任务文件与 baseline 证据一起提交，再运行检查。只要求最终 commit，不要求测量前先提交一次。

Git 不会把 ignored 数据或虚拟环境复制到新 worktree。准备阶段应验证依赖和固定输入如何获得，使用可访问的外部路径或明确的 setup。skill 会修改并提交项目，但不会自动开始研究。也可根据[任务格式与测量约定](TASKS.md)自行准备。

研究名称使用 YAML 的可选 `title`，省略时显示任务文件名。程序不从正文提取标题或 Goal；网页提供完整研究说明的 Markdown 阅读视图。

## 2. 启动研究

在 Pi 普通输入框执行：

```text
/evoresearch start
```

`start` 读取当前目录的 `research.md` 和 `research_spec.json`，自动检查两个任务文件、配置、当前 baseline 分支、干净工作区、已提交文件及结果算术；检查通过后固定当前 HEAD 和 baseline，再启动 Researcher。只想检查、不启动时使用 `/evoresearch check`。

`check` 不调用模型、不运行 setup 或实验，也不创建研究记录。baseline 必须已经完成；它能核对测量文件及均值，不能证明准备阶段每条命令成功、没有遗漏成功重复、结果来自最终代码。这些由准备 Agent 实际执行并在报告中说明。后续 Worker 的正式实验另有运行时记录核验。

交互式 Pi 中，start 新建或加载研究成功后直接进入研究面板，默认显示 Population。按 Esc 返回普通 Pi，研究继续运行；用 `/evoresearch view` 或 `/evoresearch` 再次进入。普通 Pi 输入框的聊天不会发给 Researcher；面板 Researcher 页的输入才发给 Researcher。所有 `/evoresearch ...` 管理命令在普通 Pi 输入框执行。

## 3. 使用 TUI

### 页面与选择

浏览时按 **←/→** 循环切页，也可以按数字直接选择：

| 数字      | 页面                                               |
| --------- | -------------------------------------------------- |
| 1         | Population：演化树、Worker 状态和指标              |
| 2         | Researcher：查看对话；进入即开始输入               |
| 3         | 选中 Worker 的对话，只读                           |
| 4 / 5 / 6 | Activity 操作记录 / Inbox 消息记录 / Settings 配置 |
| 7         | 选中 Worker 的 Reviewer 对话，只读；↑/↓ 切换审查   |

输入时数字和方向键用于编辑文字。Esc 先关闭补全、退出筛选或回到浏览；浏览时 Esc 返回普通 Pi，研究继续运行。页面切换会保留 Researcher 草稿。

Population 中 ↑/↓ 选择 Worker，Space 折叠或展开后代，Enter 打开 Worker 对话。Population 和 Worker 页中 Ctrl+F 筛选 Worker。

Pi 的 fullscreen 模式支持点击顶部页签切页、点击 Researcher 输入框进入编辑、滚轮滚动内容。可在 Pi `/settings` 设置 TUI mode，或用 `pi --tui-mode fullscreen` 启动。普通 regular 模式由终端管理鼠标和滚动，使用上述键盘操作即可；扩展不会自行开启终端鼠标捕获。

面板顶部显示 Researcher 状态与最近错误。若启动失败，先处理显示的原因，再返回普通 Pi 执行 `/evoresearch resume` 重试。

### 指标

演化树以已测量的 baseline 为起点，baseline 不计为 Worker。列表显示主指标和数值辅助观测摘要；选中项的详情分别列出 **Primary objectives** 和 **Auxiliary observables**，包括文本、布尔值及结构化观察。

宽窗口左右排列列表与详情，窄窗口在列表下显示详情，并只保留选中位置附近的列表项。PgUp/PgDn 滚动详情，Ctrl+Home/End 跳到详情首尾。摘要中的 `≈` 表示舍入，详情显示完整数值；`—` 表示没有结果。正式完成前的运行测量不会冒充 Worker 最终分数。

### 与 Researcher 对话

按 2 进入 Researcher 页后即可输入：

- **Enter**：空闲时开始处理；忙时作为 **steer**，在 Pi 接收新指令的下一个边界交付，不强杀当前 shell。
- **Pi 的 follow-up 快捷键**：作为 **queue**，等待当前工作结束。Linux/macOS 默认 Alt+Enter，Windows/WSL 默认 Ctrl+Q；面板提示当前配置的按键。

输入时，Ctrl+←/→、Ctrl+End、PgUp/PgDn 保留 Pi 编辑行为。要滚动历史，先按 Esc 进入浏览状态；按 Enter 回到输入。浏览状态不会因 Enter 或 follow-up 键发送草稿，切换页面也会保留草稿。

持有研究的 Pi 中，Researcher 页支持文件路径补全、已加载插件命令、skill 和 prompt template。`/model`、`/reload`、`/quit` 等未适配的 Pi 内置命令应先按 Esc 回到浏览，再按 Esc 回普通 Pi 输入框执行。

输入 `/compact`，可附压缩要求，或在面板外执行 `/evoresearch compact`，都请求 Researcher 定制压缩；忙时等当前完整操作结束，不重启会话。Worker 和 Reviewer 不提供手动压缩入口。压缩与重建的区别见[上下文设计](CONTEXT.md)。

### 历史与保留上下文

在 Researcher 浏览状态、Worker 或 Reviewer 页中：

| 按键                           | 作用                             |
| ------------------------------ | -------------------------------- |
| c                              | 切换完整历史与压缩后保留的上下文 |
| p                              | 保存的历史分页时，加载更早记录   |
| PgUp / PgDn                    | 滚动会话                         |
| Ctrl+End                       | 回到最新消息并跟随更新           |
| Pi 的工具展开键，默认 Ctrl+O   | 展开或收起工具输出               |
| Pi 的 thinking 键，默认 Ctrl+T | 显示或隐藏 thinking              |

工具展开和 thinking 切换在 Researcher 输入状态也可用。记录来自 Pi 原生 JSONL；保留上下文包括摘要、仍保留的消息及已保存的基础 system prompt。它不是逐次模型请求的完整记录，不包含插件临时改写的全部请求内容。

角色会话已结束或尚未创建时，面板读取保存的历史记录。Researcher 重建期间输入的普通文本会暂存 inbox；此时仅支持不带附加提示的 `/compact`，其余会话命令需等新 Researcher 就绪。

### 与 Pi 按键和插件的关系

输入框、补全、消息与工具输出组件复用 Pi；研究页面、演化树、指标和导航由扩展实现。面板不改写 Pi 全局绑定，关闭后恢复普通 Pi。

输入和筛选时保留 Pi 编辑按键及 Researcher 插件快捷键；数字键、左右方向键不会切页。只读页面和浏览状态使用面板导航，面板不再占用 F 系列按键。插件 UI 的具体支持边界见[插件共存](SUBAGENTS.md)。

## 4. 使用 dashboard

在连接研究的 Pi 中执行：

```text
/evoresearch dashboard
```

打开完整链接即可，正常使用不需要启动 Vite。网页展示演化树、主指标进展、PF 和个体比较；Researcher、Worker Session 及各次 Reviewer session 均可切换历史与保留上下文。图表选轴和界面设计见[界面说明](UI.md)。

本机服务只监听回环地址，首次访问使用链接中的 token 建立浏览器认证，并检查 Host 和 Origin。完整链接包含访问凭据；不带凭据直接打开根地址可能提示 Authentication required。

开发页面时用 `pnpm dev:fixtures`：一个命令启动模拟数据服务和 Vite，无需 Pi，不连接真实研究或调用模型。按它打印的完整链接访问。其他开发方式见[开发指南](DEVELOPMENT.md)。

## 5. 暂停、恢复与结果

- `/evoresearch pause`：停止接受新 proposal；已接受的 Worker，包括仍在排队的，继续执行和收尾。
- `/evoresearch resume`：读取 `research.md`。限制未改时按原限制恢复派发；Researcher 已失败且限制未改时只请求重建，保留当前暂停状态和预算。限制已改时应用新限制并恢复派发。可以修改未提交的限制，但不能顺带更改任务正文、Research spec 或 baseline。
- `/evoresearch check`：读取 `research.md`，核对该项目的遗留状态，提醒已有研究和异常退出，不启动 Agent。
- `/evoresearch start`：读取 `research.md` 并先执行检查；已有运行实例时拒绝重复启动；否则选择全新开始或加载同任务旧进度，成功后后续命令针对这项研究。
- `/evoresearch stop`：停止角色和托管进程，记录日志和中断状态，保留 Pi 运行；仍可使用 `view`/`dashboard` 只读查看，继续研究可再次 start 并选择加载旧进度。

Researcher 明确失败后不会无限自动重试。修正报错原因后执行 `resume`（此时不要改 `research.md` 里的限制），或点击网页的 **Retry Researcher**。程序等旧角色收尾后创建新会话，保留旧记录，不重放未完成工具，也不重启其他 Worker。即使预算耗尽也能重建以继续分析；已有暂停保持不变。等 Researcher 就绪后再次 `resume` 才恢复派发；需要增加预算时，先改 `research.md` 的限制再执行 `resume`，它会更新限制、恢复派发并重建失败角色。

关面板、关浏览器不会停止研究。**退出持有研究的 Pi 会停止研究 Agent 和托管实验**；它不是独立后台服务。重新 start 并选择加载旧进度会恢复记录和角色管理，中断训练不会自动续跑，需检查 Worker 状态并与 Researcher 决定下一步。进程与平台边界见[存储与恢复](STORAGE.md)。

baseline 的分支和证据目录同名。每个 Worker 的分支为 `evo-<worker-id>`，其 worktree 中的同名目录保存 `assignment.md`、`report.md`、`result.json` 及 `run-1/`、`run-2/` 等。失败运行保留编号；最终结果只汇总最终实现的成功正式运行，重复测量取均值。父 Worker 和 baseline 的记录保留在各自目录内，不与当前 Worker 混用。界面详情提供实际 worktree 和证据路径。

## 6. 配置与更新

全局配置位于 `~/.pi/agent/evoresearch/config.jsonc` 或 `config.json`，项目配置位于 `.pi/evoresearch.jsonc` 或 `.pi/evoresearch.json`。同一位置只保留一个文件；注释和尾随逗号写在 `.jsonc`。设置 `PI_CODING_AGENT_DIR` 后，全局文件改从该目录下的 `evoresearch/config.jsonc` 或 `config.json` 读取。各字段说明见 [examples/evoresearch.config.jsonc](../../examples/evoresearch.config.jsonc)。

API 凭据沿用 Pi。未显式配置的角色模型和 thinking 使用启动时冻结的 Pi 默认值；之后切换 `/model` 不影响后台 Research。Worker 数和研究预算写在 `research.md`；LLM 并发等框架设置写在配置文件。用 `/evoresearch config` 查看已应用配置和角色模型，修改后的生效规则见[配置说明](CONFIGURATION.md)。

本地安装后，源码更新需要重新构建；运行时代码还需重启持有研究的 Pi，`/reload` 不能热替换活动研究。操作步骤见[开发指南](DEVELOPMENT.md)，人工操作见[命令参考](COMMANDS.md)，角色调用及查询返回值见[Agent 工具](TOOLS.md)。
