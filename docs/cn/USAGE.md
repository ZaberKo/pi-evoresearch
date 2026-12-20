# 使用指南

[文档入口](README.md) · [人工命令](COMMANDS.md) · [任务格式](TASKS.md)

pi-evoresearch 在项目上并行尝试改进方案。Researcher 提出 proposal；每个 Worker 在独立分支和 worktree 中实现一个 proposal，可以调试和运行多次实验；Reviewer 在正式实验前检查实现。目标、研究方法、修改范围和评估流程写在 `research.md`，供程序校验的测量 Schema 和优化方向写在配套的 `research_spec.json`。

## 1. 安装并准备项目

在扩展仓库根目录执行。请安装并启用 `pi-subagents` 和 `pi-web-access`，已启用的插件可跳过对应的安装命令。

```sh
git lfs install
pi install npm:pi-subagents
pi install npm:pi-web-access
pnpm pi-sync
pi install .
```

如果访问模型或搜索服务需要代理，请在启动 Pi 前[配置代理环境变量](CONFIGURATION.md#模型和联网工具的代理)。

随后在**要优化的项目根目录**启动新的 Pi，用 `/evoresearch help` 确认加载。环境要求、插件依赖与安装排错见[开发指南](DEVELOPMENT.md)。

在 Pi 中调用 `/skill:prepare-evoresearch`，说明当前项目的目标、允许修改的内容及评估要求。

如果多个项目要解决同一类问题，可以先把专家经验整理成一份**领域指南**。

1. **创建指南**。用 `/skill:create-evoresearch-domain` 和 Pi 讨论如何选择优化方向、设计实验和评估结果。Pi 会把这些方法整理到一个目录中，以 `PREPARE.md` 为入口，还可以附上参考文档、脚本和模板。
2. **在不同项目中复用**。每次调用 `/skill:prepare-evoresearch` 时，提供同一个指南目录，补充当前项目的数据和硬件条件。Pi 会把适用的策略和约束写进 `research.md`。研究开始后，Agent 不会自动读取指南目录。

仓库中的 [PyTorch 指南](../../examples/domain-preparation-guide/pytorch-training-optimization/PREPARE.md) 和 [JAX/NVIDIA GPU 指南](../../examples/domain-preparation-guide/jax-training-optimization/PREPARE.md) 都附带延迟测量模块，准备时会将模块复制到目标项目。

准备过程会：

1. 从原项目 HEAD 创建 `evo-baseline-<commit>` 分支，`<commit>` 是该 commit ID 的前 7 位十六进制字符。
2. 整理评估 API 和 CLI，使其接受输出目录并写出 `metrics.json`。
3. 在项目根目录生成 `research.md`（目标、proposal 策略、修改范围、评估命令与条件、setup）和 `research_spec.json`（`directions` 方向表及两份测量 JSON Schema）。
4. 按任务和 spec 验证完整流程，包括 fresh checkout 的 setup、API/CLI、指标、输出隔离及失败处理；通过后跑完整 baseline，每次运行以 `evo-baseline-<commit>/run-<n>/` 作为评估命令的输出目录，再把 `result.json` 写入同名目录。
5. 将准备代码、任务文件与 baseline 证据一起提交，再运行检查。只要求最终 commit，不要求测量前先提交一次。

Git 不会把 ignored 数据或虚拟环境复制到新 worktree。准备阶段应验证依赖和固定输入如何获得，使用可访问的外部路径或明确的 setup。skill 会修改并提交项目，但不会自动开始研究。也可根据[任务格式与测量约定](TASKS.md)自行准备。

研究名称使用 YAML 的可选 `title`，省略时显示任务文件名。程序不从正文提取标题或 Goal；网页提供完整研究说明的 Markdown 阅读视图。

## 2. 启动研究

在 Pi 普通输入框执行：

```text
/evoresearch start
```

`start` 根据 Pi 当前工作目录确定 Git 仓库，再读取其根目录的 `research.md` 和 `research_spec.json`，自动检查两个任务文件、配置、当前 baseline 分支、干净工作区、已提交文件及结果算术，并确认 pi-subagents 已安装、启用且无副本冲突；检查通过后固定当前 HEAD 和 baseline，再启动 Researcher。只想检查、不启动时使用 `/evoresearch check`。

可在命令后附本次启动的用户输入，例如 `/evoresearch start 先调查缓存方案，再比较迭代深度。`。这段文字会加入 Researcher 的首条 user 消息，新建和从旧研究派生都支持；不传时省略，resume 不重复追加。引号、反斜杠和换行按原文保留。

从有已保存对话的研究派生时，可以选择从摘要继续，也可以沿用原对话。遇到断电等中断时，沿用原对话可以直接接上最后一次保存的上下文。界面选项见[命令说明](COMMANDS.md#pi-中的命令)。

`check` 不调用模型、不运行 setup 或实验，也不创建研究记录。baseline 必须已经完成；它能核对测量文件及均值，不能证明准备阶段每条命令成功、没有遗漏成功重复、结果来自最终代码。这些由准备 Agent 实际执行，并在交付说明中告知用户。后续 Worker 的正式实验另有运行时记录核验。

交互式 Pi 中，start 新建或派生研究成功后直接进入研究面板，默认显示 Agents。按 Esc 返回普通 Pi，研究继续运行；用 `/evoresearch view` 或 `/evoresearch` 再次进入。普通 Pi 输入框的聊天不会发给 Researcher；面板 Researcher 会话的输入才发给 Researcher。所有 `/evoresearch ...` 管理命令在普通 Pi 输入框执行。

Supervisor 和三类 Agent 使用独立后台进程；退出前台 Pi 不停止研究。新开 Pi 后先运行 `/evoresearch attach`，从当前 Git 项目的研究列表选择，或用 `/evoresearch attach <research_id>` 直接连接。两种方式都要求当前 Git 工作区中存在对应的 `.evoresearch/<research_id>/` 目录，且数据库中记录的项目根目录一致。`view` 和 `dashboard` 不再自动选择研究，未连接时会提醒先 attach。连接运行中的研究可以继续管理和向 Researcher 输入；连接已停止的研究只读，不会自动恢复。

## 3. 使用 TUI

### 页面与选择

面板只有三个页面，浏览时按 **←/→** 或 **1–3** 切换：

| 数字 | 页面       | 内容                                                     |
| ---- | ---------- | -------------------------------------------------------- |
| 1    | Agents     | Researcher、所有未结束的 Worker，以及正在审查的 Reviewer |
| 2    | Population | baseline 和全部 Worker 的平铺列表、状态与结果          |
| 3    | Settings   | 只读的模型默认值、角色配置、任务限制、并发和上下文设置   |

Agents 是默认入口。它展示当前委派关系，Reviewer 放在对应 Worker 下；Worker 结束后从这里移除，仍可在 Population 查看。排队、等待实验及正在实验的 Worker 也属于未结束任务。pi-subagents 助手的工具输出和消息仍在所属 Agent 会话内展示。

```text
Researcher                         running
├─ Worker abcdefghijkl             evaluating
│  方案简述
└─ Worker mnopqrstuvwx             reviewing
   方案简述
   └─ Reviewer                     reviewing
```

↑/↓ 选择 Agent，Enter 打开会话；会话里 Esc 返回原页面。Researcher 会话可显式启用输入，Worker 与 Reviewer 只读。已经打开的会话在 Agent 结束后仍可阅读。首页只读查看停止的研究时保留 Researcher 入口，历史 Worker 从 Population 打开。

Population 的列表中 ↑/↓ 逐项选择，**PgUp/PgDn** 翻页并选中新一屏第一项，Ctrl+F 筛选。**Ctrl+Home** 跳到并选中 Baseline，**Ctrl+End** 跳到并选中当前列表的最后一项。Worker 按创建时间排列。Baseline 详情展示证据和指标。

三页均占满终端，标题、选中项和运行状态使用当前 Pi 主题配色：运行中用强调色，等待/暂停用警示色，成功用绿色，失败用红色，次要信息与停止状态置灰；同时保留状态文字。

所有操作都有键盘路径，底部列出常用按键。鼠标行为跟随 Pi 的 TUI 模式，面板不另行捕获鼠标：

- **fullscreen（默认）**：Pi 原生分发鼠标：可点击页签、Agent 行、Population 条目和输入框，滚轮滚动当前页面或会话，不影响宿主会话。点击以外的拖动交给 Pi 原生文字选择，默认松开即复制（Pi 设置 `fullscreenCopyOnSelect`）。
- **regular**：在 Pi 设置中把 `tuiMode` 设为 `regular`，或以 `pi --tui-mode regular` 启动。鼠标完全交给终端，可直接拖选、复制文字，滚轮照常作用于终端；面板用键盘操作。

Population 使用全宽列表，Enter 打开所选条目的全宽详情，Esc 返回列表；Worker 详情按 `c` 查看会话、`r` 查看审查历史。顶层页面按 Esc 返回普通 Pi，研究继续运行。

面板显示 Researcher 状态和最近错误。启动失败时，先处理原因，再返回普通 Pi 执行 `/evoresearch resume`。

### 指标

Population 第一项是已测量的 baseline，它不计为 Worker；其后的 `commit` 表示基线代码的 Git 提交哈希缩写。列表显示主指标和数值辅助观测摘要；选中项的详情分别列出 **Primary objectives** 和 **Auxiliary observables**，包括文本、布尔值及结构化观察。

列表按完整条目排版。放不进一屏的条目显示简要信息，按 Enter 查看完整详情。右侧的 `Items` 按条目计数，Baseline 算一项。详情只有在正文超出屏幕时才显示 `Lines`，用于标明当前可见的行。长摘要会换行。详情中的 ↑/↓ 逐行滚动，**PgUp/PgDn** 翻屏，fullscreen 下也可用滚轮。摘要中的 `≈` 表示舍入，详情显示完整数值。Worker 正式完成并提交结果后才显示最终指标。

### tmux

建议在自己的 `~/.tmux.conf` 中启用：

```tmux
set -g mouse on
set -g extended-keys on
```

如果 tmux 支持 `extended-keys-format`，还可加 `set -g extended-keys-format csi-u`；不支持时省略该项，Pi 也支持默认的 xterm 扩展按键格式。普通 Enter、Esc、方向键和数字切页沿用原操作；修改过的 Enter 是否能区分，取决于外层终端和 tmux 的键盘配置。

面板本身不写剪贴板。regular 模式下用终端原生选择或 tmux copy mode 复制；fullscreen 下由 Pi 原生选择负责复制，行为以 Pi 的 `fullscreenCopyOnSelect` 设置为准。

颜色仍取自 Pi 主题；如果 tmux 内外配色不同，核对外层终端的 RGB 能力声明，不要为不支持真彩色的终端盲目强制 RGB。

### 与 Researcher 对话

在 Agents 中选中 Researcher，按 Enter 打开会话。初始为浏览状态，底部输入框置灰；按 **Enter** 或 **Ctrl+N**（fullscreen 下也可点击输入框）才启用输入，此后：

- **Enter**：空闲时开始处理；忙时作为 **steer**，在 Pi 接收新指令的下一个边界交付，不强杀当前 shell。
- **Pi 的 follow-up 快捷键**：作为 **queue**，等待当前工作结束。Linux/macOS 默认 Alt+Enter，Windows/WSL 默认 Ctrl+Q；面板提示当前配置的按键。

发送消息后会跟随新输出；再次手动向上滚动时暂停跟随，手动滚回底部或浏览状态按 Ctrl+End 可恢复。仅编辑草稿不会跳转历史位置。

输入时，Ctrl+←/→、Ctrl+End、PgUp/PgDn 保留 Pi 编辑行为。**Ctrl+N** 在输入和浏览之间切换。Esc 或 fullscreen 下点击输入框上边框也可回到浏览状态。浏览状态的 Enter 进入输入，草稿要在编辑时发送。切换模式或页面会保留草稿。Population 的 Ctrl+F 筛选使用独立的 Pi 原生单行输入框。研究停止后，置灰的输入区会显示输入不可用的原因。

Ctrl+N 仅在 Researcher 会话页面生效，不注册全局快捷键，也不影响 Pi 会话选择器中的同名快捷键。若前台 Pi 的其他按键操作占用此键，保留原绑定，使用 Enter 启用输入、Esc 退出；后台 Researcher 插件的快捷键不转发到面板。macOS 使用 Control 键，不是 Command 键。

Researcher 输入经 Supervisor 投递到原生会话，支持已加载且不要求交互 UI 的插件命令、skill 和 prompt template；TUI 从后台读取命令补全信息。`/model`、`/reload`、`/quit` 等未适配的 Pi 内置命令应按 Esc 依次退出输入、会话和面板，再在普通 Pi 输入框执行。

在可用的 TUI 或 Dashboard Researcher 输入框输入 `/compact`，可附压缩要求；忙时等当前完整操作结束，不重启会话。暂停或错误状态下拒绝新的压缩请求，先处理原因并恢复。Worker 和 Reviewer 不提供手动压缩入口。压缩与重建的区别见[上下文设计](CONTEXT.md)。

### 历史与保留上下文

在 Researcher 浏览状态、Worker 或 Reviewer 会话中：

| 按键                           | 作用 |
| ------------------------------ | ---- |
| `c`                            | `full history` 打开完整历史，`context` 返回保留上下文 |
| `r`                            | 在有审查记录的 Worker 对话中打开最新一轮，Esc 返回该 Worker |
| ↑ / ↓、PgUp / PgDn             | 滚动会话。Full History 到顶后继续上滚可加载更早记录 |
| `[`                            | Reviewer 中查看上一轮审查 |
| `]`                            | Reviewer 中查看下一轮审查 |
| Ctrl+End                       | 回到最新消息并跟随更新 |
| Pi 的工具展开键，默认 Ctrl+O   | 展开或收起工具输出、摘要和 skill |
| Pi 的 thinking 键，默认 Ctrl+T | 显示或隐藏 thinking |

有多轮审查时，Reviewer 底栏显示切换按键。工具展开和 thinking 切换在 Researcher 输入状态也可用。保留上下文从 Pi 的 JSONL 读取，包括基础 system prompt、最近的摘要和保留消息。插件仅在模型请求前做的临时修改不会显示在这里。

会话默认存放在用户级 Pi sessions 目录，按角色的工作目录分组，不按角色名称分目录。正式角色和 pi-subagents 助手的具体位置见[会话存储](STORAGE.md#原生会话引用)。

角色会话已结束或尚未创建时，面板读取保存的历史记录。研究暂停、Researcher 等待 API 恢复或故障初始化期间，输入不可用；暂停前已接受的消息仍保留。

### 与 Pi 按键和插件的关系

输入框、补全、消息与工具输出组件复用 Pi；研究页面、演化树、指标和导航由扩展实现。面板不改写 Pi 全局绑定，关闭后恢复普通 Pi。

输入和筛选时保留 Pi 编辑按键；数字键、左右方向键不会切页。只读页面和浏览状态使用面板导航，面板不再占用 F 系列按键。后台角色不绑定前台插件 UI，具体支持边界见[插件共存](SUBAGENTS.md)。

## 4. 使用 dashboard

`start` 已自动连接到新建或加载的研究。换到另一个 Pi 时，先在原 Pi detach 或退出，再 attach 并打开网页：

```text
/evoresearch attach
/evoresearch dashboard
```

`attach` 列出当前工作区的本地研究。指定 `research_id` 可跳过菜单，仍需在对应的工作区内执行。运行中的研究连接到同一个后台 Supervisor；已停止的研究仅打开保存记录。`view` 和 `dashboard` 本身不弹出选择界面。

打开完整链接即可，正常使用不需要启动 Vite。默认地址是 `https://127.0.0.1:40233`，通过框架配置的 `dashboard.host` / `dashboard.port` 修改。网页默认进入 `/agents`，其他页面也有独立路由，支持浏览器前进、后退及刷新：研究说明与运行统计只在这里显示，下方委派画板按 Researcher → Worker → Reviewer 排列。点击节点在侧边查看保留上下文或完整会话历史；Researcher 可直接输入，停止、历史状态和断线时置灰。Show finished Workers 加入最近结束的 100 个 Worker 及其审查。更早的会话可从 Population 和 Activity 打开。Results 顶部的 Chart metrics 统一控制下方图表和前沿；悬停结果点显示简介卡片，卡片内按钮进入 Population 详情。页面底部的全局 Recorded history 栏可查看持久化历史状态，所有页面同步切换，不代表完整运行现场回放。图表选轴和界面设计见[界面说明](UI.md)。

默认使用自签名证书，浏览器会提示证书不受信任；如需免警告或可靠防止局域网中间人冒充服务端，可配置 `dashboard.tls` 使用受信任证书。

通过 SSH 访问远端 Dashboard 时，默认可以用不同的本地端口。比如本地 `41233` 转发到远端 `40233`。

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:41233:127.0.0.1:40233 research-server
```

在本地浏览器打开 `https://127.0.0.1:41233/#token=...`，保留远端 `/evoresearch dashboard` 返回的 token。

网页服务由当前 Pi 按需启动，stop、detach、切换 attachment 或退出 Pi 时关闭并释放端口。stop 保留只读 attachment 及其占用；再次执行 `dashboard` 才重新打开只读网页。后台 Supervisor 进程退出，也会使实时网页服务关闭。只读查看服务不轮询其他 Pi 的状态，由当前 Pi 关闭。

服务默认监听回环地址，也可通过 `dashboard.host` 配置本机网卡地址或监听所有网卡。首次访问使用链接中的 token 建立当前服务的浏览器认证。Dashboard 校验浏览器请求的来源，可用 `dashboard.strict_host_check` 进一步限制访问地址的主机名和端口。token 存在当前标签页的 sessionStorage 中，以请求头发送；不使用 cookie。stop、detach、切换 attachment 或退出 Pi 后旧链接失效。可选 `dashboard.basic_auth` 增加用户名与密码登录，链接 token 仍然必需。完整链接包含访问凭据；不带凭据直接打开根地址可能提示 Authentication required。

开发页面时用 `pnpm dev:fixtures`：一个命令启动模拟数据服务和 Vite，无需 Pi，不连接真实研究或调用模型。按它打印的完整链接访问。其他开发方式见[开发指南](DEVELOPMENT.md)。

## 5. 暂停、恢复与结果

- `/evoresearch pause`：暂停所有新 LLM 请求；已发出的请求、工具和后台实验可以完成。
- `/evoresearch resume`：恢复 paused 研究及当前 API 等待的 Agent，读取已连接研究原路径的 `research.md` 应用限制变更。Researcher 内部故障时确认旧角色收尾后重新打开原会话，同时解除全局暂停；原本暂停的初始化也会继续。可以修改未提交的限制，但不能顺带更改任务正文、Research spec 或 baseline。
- `/evoresearch check`：读取 `research.md`，核对该项目的遗留状态，提醒已有研究和异常退出，不启动 Agent。
- `/evoresearch migrate-db`：升级当前 Pi 配置目录的数据库并保存备份。先停止共用该库的研究，再按[数据库迁移](DATABASE.md#数据库迁移)的步骤执行。
- `/evoresearch start [user_prompt]`：可附本次启动的用户输入。已有运行实例时拒绝重复启动。可全新开始，或从当前项目中仍保留研究目录的已停止研究派生。选定后读取任务文件并检查启动条件。
- `/evoresearch attach [research_id]`：连接当前工作区的研究。省略 ID 时交互选择，已停止的研究以只读方式打开。
- `/evoresearch clean`：永久清理所选研究的本地文件、Worker 分支、实验归档引用和独占的 Git LFS 对象。清理后无法再连接或派生。详见[清理与备份](STORAGE.md#清理与备份)。
- `/evoresearch stop`：停止角色和托管进程，记录日志和中断状态，保留 Pi 运行；仍可使用 `view`/`dashboard` 只读查看，继续研究可再次 start 并选择从旧研究派生。

暂停期间，消息输入禁用并清空草稿。已经写入 Pi 会话的工具结果和后台通知可以在实时对话中查看。重复 pause 直接跳过。正常 resume 只解除请求等待，已有通知随原会话继续处理。暂停期间仍计入研究总时间，累计 proposal 数不重置。

模型请求先由 Pi 原生重试，最终 API 错误进入 `api_error` 并保留角色、会话和后台实验。Researcher 出错会全局暂停；Worker／Reviewer 单独出错只报告。用户恢复时，只恢复当前 Supervisor 仍管理的 API 等待角色，旧历史审查不会被复活；正在等待 Reviewer 的原 `request_review` 在审查完成后正常返回。内部故障的下游不自动恢复，Researcher 故障恢复也不重放未完成工具或用摘要替代原会话。详细限制见[命令参考](COMMANDS.md)。

达到 proposal 或时间预算时，不再接收新 Worker，但已有工作仍可完成。最后一个 proposal 名额被接受时工具提示已达上限，之后提交报错；Researcher 正常处理结果，结束对话后进入 idle，不自动进入 pause 或新增 complete 状态。Worker 并发名额满只拒绝新增，API 等待中的 Worker 仍占原名额。

关面板、关浏览器或退出前台 Pi 不会停止研究；使用 `stop` 才停止后台角色及托管实验。新的 Pi 通过 `attach` 重新连接。后台 Supervisor 异常退出或电脑重启后，可以用 `start` 从已收尾的旧研究派生。新 Researcher 可以查看源研究的成果和中断记录，旧实验不会自动续跑。进程与平台边界见[存储与恢复](STORAGE.md)。

baseline 的分支和证据目录同名。每个 Worker 的分支为 `evo-<worker-id>`，其 worktree 中的同名目录保存 `assignment.md`、`report.md`、`result.json` 及 `run-1/`、`run-2/` 等。失败运行保留编号；最终结果只汇总最终实现的成功正式运行，数值标量取均值，其他观测按 run 保留原值列表；result.json 由框架在完成时生成。父 Worker 和 baseline 的记录保留在各自目录内，不与当前 Worker 混用。TUI 详情显示当前 worktree 路径，未检出时显示 `Not checked out`。自动回收后仍可通过 Git 查看已提交的证据。

## 6. 配置与更新

全局配置位于 `~/.pi/agent/evoresearch/config.jsonc` 或 `config.json`，项目配置位于 `.pi/evoresearch/config.jsonc` 或 `.pi/evoresearch/config.json`。同一位置只保留一个文件；注释和尾随逗号写在 `.jsonc`。设置 `PI_CODING_AGENT_DIR` 后，全局文件改从该目录下的 `evoresearch/config.jsonc` 或 `config.json` 读取。各字段说明见 [examples/example_config.jsonc](../../examples/example_config.jsonc)。

API 凭据沿用 Pi。未显式配置的角色模型和 thinking 使用启动时冻结的 Pi 默认值；之后切换 `/model` 不影响后台 Research。Worker 数和研究预算写在 `research.md`；LLM 并发等框架设置写在配置文件。TUI 和 Dashboard 的 Settings 页面可查看已应用配置和角色模型，修改后的生效规则见[配置说明](CONFIGURATION.md)。

本地安装后，源码更新需要重新构建；运行时代码还需 stop 后重新 start，前台 Pi 的 `/reload` 或重启不能热替换后台活动研究。操作步骤见[开发指南](DEVELOPMENT.md)，人工操作见[命令参考](COMMANDS.md)，角色调用及查询返回值见[Agent 工具](TOOLS.md)。
