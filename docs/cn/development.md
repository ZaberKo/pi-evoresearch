# 安装、更新与开发

[文档入口](README.md) · [架构与代码导航](architecture.md) · [测试](testing.md)

日常使用见[使用指南](usage.md)。本项目需要 Node.js、Git、Git LFS、pnpm，以及已配置模型的 Pi；Node.js 环境要求见 [package.json](../../package.json) 的 `engines`，JavaScript/TypeScript 开发统一使用 pnpm。

后台 Supervisor 和角色子进程需要可从磁盘导入的 Pi SDK，当前支持 Pi 1.10 及以上的 1.x 版本（见 `package.json` 的 `peerDependencies`）。仅在宿主内提供虚拟模块、没有对应 SDK 文件的 standalone Pi 不支持此后台运行方式；启动检查会明确报错，不会把内存函数序列化给子进程或悄悄安装另一套 SDK。

## 从源码安装

在仓库根目录执行以下命令。Subagents 和 Background Bash 会一起构建并随主包加载。请停用单独安装的版本或其他功能相同的插件，避免冲突。

```sh
git lfs install
pnpm pi-sync
pi install .
pi list
```

Pi 不需要单独开启开发者模式，本地安装直接引用该目录，只安装一次即可。上述命令进行用户级安装；若只在目标项目启用，可在目标项目执行 `pi install -l /absolute/path/to/pi-evoresearch`。

随后在要优化的项目根目录启动 Pi，执行 `/evoresearch help`，并检查 `/skill:prepare-evoresearch` 可以补全。

网页搜索为可选功能。按需执行 `pi install npm:pi-web-access`，更新时执行 `pi update npm:pi-web-access`，然后重启 Pi。

`pnpm pi-sync` 使用本仓库锁文件安装依赖、检查类型并构建三个包和 Dashboard。

若资源缺失：用 `pi list` 检查安装目录、`pi config` 检查资源是否启用，确认构建生成了 `dist/host.js`，查看 Pi 的加载错误。项目安装可能需要按 Pi 提示信任项目。

包内包含 [prepare-evoresearch](../../skills/prepare-evoresearch/SKILL.md) 和 [create-evoresearch-domain](../../skills/create-evoresearch-domain/SKILL.md)，分别用于准备具体研究和编写领域准备指南。它们由 `package.json` 的 `pi.skills` 声明；不是放进 extensions。用户独立 skill 的路径才是 `.pi/skills/` 或 `~/.pi/agent/skills/`。Pi 的公开说明见[本地包](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/packages.md#local-paths)和[扩展](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md)。

### 切换安装方式

为避免 Pi 重复加载扩展，切换前先移除旧版本。

- **源码版转 npm 版** — 用 `pi list` 找到 `pi-evoresearch` 的本地路径，执行 `pi remove <路径>`，再执行 `pi install npm:@zaberchann/pi-evoresearch`。源码目录会保留。
- **npm 版转源码版** — 执行 `pi remove npm:@zaberchann/pi-evoresearch`，再按上面的步骤从源码安装。

## 命令含义

| 命令                                     | 做什么                                                                                          |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `pnpm install`                           | 安装依赖；已有锁文件的可复现安装用 `--frozen-lockfile`                                          |
| `pnpm build:plugins` | 构建两个独立插件，供主包、测试与 Dashboard 使用 |
| `pnpm build:runtime`                     | 先构建插件，随后编译扩展后端 TypeScript，清理失去源码的旧产物，并复制英文角色 system prompt 和 Agent 定义；不监控文件 |
| `pnpm build:web`                         | 构建浏览器页面到 `dist/web`；执行一次后结束                                                     |
| `pnpm build`                             | 顺序构建 runtime 和 web                                                                         |
| `pnpm dev:dashboard` | 用模拟数据预览 Dashboard，指定 `live` 时连接已打开的研究 |
| `pnpm dev:tui` | 用模拟数据预览 EvoResearch 研究面板 |
| `pnpm dev:pi [--light]` | 在 Pi 对话中预览后台任务通知和子任务面板，默认暗色 |
| `pnpm check`                             | 检查运行时与网页 TypeScript，包括未使用的局部声明和参数                                         |
| `pnpm test` / `test:ui` / `test:browser` | 运行层、Dashboard 单元及浏览器测试；范围见[测试](testing.md)                                  |
| `pnpm check:pack`                        | 构建打包并在干净 pnpm 项目验证安装与资源发现                                                    |
| `pnpm pi-sync`                           | 按锁文件安装依赖、类型检查并构建；本地插件代码更新后、重载前执行                                |

命令名中的 `:runtime`、`:web` 只是 scripts 的命名，分别表示 Pi 扩展及后台进程部分和浏览器部分。

## 修改与更新

本地目录不变就不需重新 `pi install`。更新运行时代码前，先用 `/evoresearch stop` 正常停止相关研究。涉及数据库升级时，须用旧版停止共用该库的所有研究，并退出其他使用该库的 Pi。然后执行：

```sh
pnpm pi-sync
```

`pnpm pi-sync` 依次执行 `pnpm install --frozen-lockfile`、`pnpm check` 和 `pnpm build`。依赖与锁文件未变时，安装会很快结束。刚修改 `package.json` 并需要写回锁文件时，改用 `pnpm install`，不要加 `--frozen-lockfile`。

重启更新后的 Pi。若提示升级数据库，先执行 `/evoresearch migrate-db`，再用 `attach` 连接已有研究，或用 `start` 新建研究或从旧研究派生。只退出或重启前台 Pi 不会停止后台 Supervisor。[数据库迁移](database.md#数据库迁移)

入口 `extensions/evoresearch.ts` 导入编译后的 `dist/host.js`。`/reload` 不会编译，也不能替换已在运行的 Supervisor 或保证清除 ESM 缓存；它不是 runtime 热升级。不要在重要实验运行中替换运行时代码。

仅改网页时，运行 `pnpm build:web`，刷新已打开的 Dashboard 页面即可；不用重新安装或启动 Vite。开发网页的自动更新则用下节命令。

连续编译 TypeScript 可用 `pnpm exec tsc -p tsconfig.build.json --watch`；它不清理已删除源码的旧产物，也不复制 Markdown 角色 prompt 和 Agent 定义，删文件或改这些资源后仍需 `pnpm build:runtime`。完整构建按当前源码核对 `dist/` 中的运行时文件，保留独立的 `dist/web/`；打包检查再次核对，不维护旧模块名列表。单入口排错可用 `pi -e /absolute/path/to/pi-evoresearch/extensions/evoresearch.ts`，但完整 skill 资源发现应以包安装验证。

## 修改数据库格式

更新 Drizzle 表定义后，用 `pnpm exec drizzle-kit generate --name=<迁移名>` 生成 SQL，并将 SQL 与 `drizzle/meta/` 一起提交。检查生成的 SQL 如何保留旧数据，并同步空库初始化 SQL。事务边界由迁移入口管理。JSON 数据或事件语义变化时，迁移需要自行定义相应的转换。

在 `src/store/format.ts` 更新数据格式号，并登记从上一格式升级到下一格式的 SQL。没有登记的步骤会使整条迁移路径在执行前报错。格式 11 的建表脚本用于建立 Drizzle Kit 的结构基线，现有 11 版库从 `11 → 12` 的 SQL 开始执行。

用 `pnpm exec drizzle-kit check` 校验迁移文件历史，再将迁移应用到临时旧库，核对当前结果和历史回放。用 `pnpm check:pack` 验证安装后的插件能找到并执行随包发布的 SQL。[测试与验证](testing.md)

## 网页调试

在仓库根目录执行。Dashboard 和研究 TUI 都接受两个可选参数，数据集可选 `fixtures`（默认）或 `fixtures-10k`，研究状态可选 `running`（默认）、`paused` 或 `stopped`。省略数据集时可以直接写状态。

```sh
pnpm dev:dashboard
pnpm dev:dashboard paused
pnpm dev:dashboard fixtures stopped
```

一个命令启动演示数据 API 和 Vite，打印带认证 fragment 的完整链接。按这个链接打开，前端改动自动更新，Ctrl+C 关闭两个服务并清理本次的独立运行目录 `.evoresearch-fixtures/run-*`。

默认尝试 5173 端口，占用时换端口；不要自行猜地址。首次只打开不带 token 的根地址会缺少认证，重启服务后需使用新链接。

Dashboard 和 TUI 共用演示数据。Results 可勾选辅助指标 **p95_latency_ms** 查看趋势与前沿。TUI 的 Population 摘要显示该数值，点进 Baseline 或已完成 Worker 的详情还能看到非数值观测 **notes**。

### 连接真实研究

`pnpm dev:dashboard live` 用本地前端源码展示已打开的 Dashboard。页面上的操作会发给该研究，包括暂停和发送消息。退出 Vite 后研究继续运行。

1. 打开 Dashboard 前，为前台 Pi 设置 `EVORESEARCH_DEV_ORIGIN=https://127.0.0.1:5173`。Dashboard 由当前 Pi 提供，读取该进程的环境变量；修改后需重启 Pi。
2. 从 `/evoresearch dashboard` 取得服务地址和认证 fragment。
3. 设置 `EVORESEARCH_SERVER` 为 Dashboard 的 HTTPS 地址，只含主机和端口。假设端口为 40233，在插件仓库执行 `EVORESEARCH_SERVER=https://127.0.0.1:40233 pnpm dev:dashboard live`。
4. 打开 Vite 的地址，并在其后附上同一个 `/#token=…`。若 Vite 换了端口，允许的 Origin 也必须一致。

只有显式指定 `live` 才读取 `EVORESEARCH_SERVER`。没有提供地址时命令会报错。`live` 不接受模拟数据、研究状态或缓存参数。

## TUI 调试

在仓库根目录运行 `pnpm dev:pi`，默认使用暗色主题。加上 `--light` 只将本次预览切换为亮色，不改变个人 Pi 设置。Pi 会打开一段排查缓存重复写入的模拟对话。按 PgUp / PgDn 查看用户提问、工具调用、子 Agent 的回复和[后台测试结果](pi-background-bash.md#预览完成通知)。输入 `/preview-job` 追加下一条通知，输入 `/subagents` 全屏打开[子任务树](pi-subagents.md#本地预览)。按 ↑ ↓ 选择任务，Enter 查看对话，Esc 返回任务树，再按一次 Esc 返回主界面。输入 `/quit` 退出预览。只看子任务面板可运行 `pnpm --filter @zaberchann/pi-subagents dev:fixtures`。

预览从插件源码加载，使用临时目录和模拟数据，不读取个人 Pi 配置、不调用模型，也不执行示例命令。

预览 EvoResearch 研究面板时，在仓库的交互式终端运行以下任一命令。默认场景是 `running`。

```sh
pnpm dev:tui
pnpm dev:tui fixtures paused
pnpm dev:tui stopped
```

Dashboard 和 TUI 复用相同的基线、实验、审查与会话记录，再在本次运行的数据库中应用所选研究状态。

- `running` 展示实现、审查、评测和局部 API 故障四种活跃 Worker。Researcher 可编辑并提交消息，提交内容进入临时收件箱。Agent 对话使用预生成的记录。
- `paused` 展示 API 配额错误和禁用的 Researcher 输入框。
- `stopped` 展示只读 Researcher，以及 Population 中已完成、失败和中断的 Worker 与保存的审查。

每个 Worker 的任务名称唯一。Agents 中的四个例子分别是：

- `Implement grouped projection kernels for variable sequence lengths` 正在实现，尚无审查，也可用于查看长任务名换行。
- `Review padding-aware attention masks` 正在第二轮审查，第一轮要求修改。打开 Reviewer 后可用 `[` 和 `]` 切换。
- `Evaluate adaptive activation clipping` 已获批准，实验正在运行。
- `Tune the compiled graph workspace` 已保存一次成功测量，后续回复遇到 API 错误。

Population 的第一位 Worker `Reduce attention heads` 有两轮已完成审查、一次失败实验和两次成功重复测量。其他条目涵盖不同指标取舍、效果退步、Worker 失败、主动放弃、取消和中断。Enter 打开详情，`c` 查看 Worker 对话，`r` 查看审查。Researcher 有压缩摘要和足够的旧消息，打开 Full History 后可向上翻页。

示例的实验日志、测量、Report 和 Result 保存在缓存的 Git 仓库与各 Worker worktree 中，使用普通产物接口读取。实验输出和完成报告使用正式保存函数，结果也经过正式的 run 选择与聚合。主动放弃的 Worker 有报告，其他异常记录保留各自的错误原因。

预览以离线 Pi 的全屏模式运行，使用 Pi 的原生主题和默认按键。Pi 配置和运行用的 SQLite 放在本次预览的独立目录，示例会话文件由缓存提供。编辑 Researcher 草稿时，Ctrl+C 清空输入框。退出编辑后按 Ctrl+C，或在顶层按 Esc，可回到终端并清理运行目录。Pi 的界面不会写入 shell 滚屏。

预览直接复用正式 TUI 面板。共享演示场景由 [fixture-data.ts](../../src/dev/fixture-data.ts) 按事件顺序生成，[fixtures.ts](../../src/dev/fixtures.ts) 负责临时目录、API 和清理。

普通 fixture 有 32 个 Worker。每个 Worker 和已创建的 Reviewer 都有自己的 Pi 对话，包含提案、检查过程和对应的工具记录。在 Dashboard 打开 **Show finished Workers** 可以看已结束的会话，TUI 可在 **Population** 中找到这些 Worker。可搜索以下提案检查对应的交互。

- **Reduce attention heads** 有一次失败、两次成功的评测，可拖回放核对每次工具调用和返回出现的时点。
- **Pack projection weights into contiguous tiles** 有三轮审查。切换 **Context** 和 **Full History** 可查看压缩前后的对话。
- **Review padding-aware attention masks** 的第二轮仍在进行，可查看等待返回的 `request_review`。
- **Benchmark a speculative fused attention kernel** 的评测失败并留下日志。**Try validation-time token remapping** 在审查后放弃，保留意见和报告。

## Fixture 缓存

普通和 10k 数据分别缓存在 Git 忽略的 `.evoresearch-fixtures/cache/standard/` 和 `.evoresearch-fixtures/cache/10k/`。TUI、Dashboard 和三种研究状态共用对应规模的缓存。启动时复制 SQLite，并把时间线平移到本次启动时间，原来的时间间隔保持不变。Git worktree、日志和示例会话作为共享样本读取。退出只清理本次运行的目录，收件箱和状态修改也只写入本次的 SQLite。

生成源码、相关数据层源码或依赖锁文件变化时，下次启动自动生成新缓存。预览也会检查 Git 仓库的 `.git`、研究的 `worktrees/` 目录和数据库登记的 Pi 会话文件，发现缺失就重建。启动时不会逐一检查实验文件。如果手动删除过某个 Worker 的日志或结果，可在命令末尾加 `--refresh-cache` 重建所选规模，例如 `pnpm dev:dashboard fixtures-10k --refresh-cache`。旧版本会保留给仍在运行的预览读取。关闭所有预览后，可删除 `.evoresearch-fixtures/cache/` 回收空间。

## 10,000 个 Worker 的界面预览

```sh
pnpm dev:dashboard fixtures-10k
pnpm dev:tui fixtures-10k
pnpm dev:dashboard fixtures-10k stopped
```

两个界面共用同一套生成逻辑，每次预览各建一个 `.evoresearch-fixtures/run-10k-*` 目录。普通 fixture 最多并行 4 个 Worker，10k 历史最多并行 12 个。两套数据都按固定种子生成不同的提案间隔、审查时间和评测时长。实现、审查、评测及结果提交按模拟时间交错写入历史，先发出的提案可能后提交结果。10k 回放从 Baseline 开始，首批提案同时包含命名示例和负载样本，历史覆盖约三天，最后停在四个有会话的活跃场景。

10k 历史开始时批量占满空位。有 Worker 结束后，Researcher 下一轮决策会补上已经释放的空位，其他 Worker 继续运行。负载样本每次提案按当时已提交的结果选父节点，约八成沿用 Pareto 前沿、偏向较新结果，余下会回访整个历史中的非前沿分支，偶尔从 Baseline 重开。测量继承父方案的特征。缩减通道、蒸馏、量化类校准和推理优化带来不同的精度、时延和内存变化，还会出现回退、收益递减及测量波动。

负载样本的任务、模型配置、评测日志、测量、报告和结果按各自状态生成，并提交到同一个 Git 仓库。已完成 Worker 的报告与结果从提交读取，`list_workers` 可按任务和报告正文筛选。每个负载样本的目录只保存自身文件，方便用 `get_worker` 返回的路径阅读。可搜索 `Reduce attention heads` 等命名示例查看完整 Git worktree 和 Pi 对话。

用 Dashboard 的 **Show finished Workers** 查看截断，在 **Activity** 翻实验和审查列表，在 **Population** 用适配全部查看整棵树，或搜 `Stress proposal 05000`。**Results** 可测试缩放、框选和拖回放条。TUI 的 **Population** 可以测试长列表翻页、首尾跳转和搜索。预览使用隔离的数据和 Pi 配置，退出时清理本次目录。

## 断点与依赖

可在目标项目目录用 Node inspector 启动开发依赖中的 Pi：

```sh
node --inspect-brk=127.0.0.1:9229 /absolute/path/to/pi-evoresearch/node_modules/@earendil-works/pi-coding-agent/dist/cli.js
```

编辑器通过 Node Attach 连接 9229，继续运行；构建包含 source map，可在 `src` 设置断点。该端口只调试前台 Pi；后台启动不继承 inspector 参数，避免多个角色争用同一端口。普通开发无需 inspector。

依赖声明见 `package.json`，实际安装的依赖由 `pnpm-lock.yaml` 固定。更新依赖时同步锁文件，并运行[测试](testing.md)中的集成检查。

Pi 核心包和 TypeBox 声明为可选 peer dependencies，运行时使用启动方 Pi 已安装的模块文件。这里的 optional 用于阻止包管理器自动补装另一套 SDK，并不表示可以缺少 Pi SDK。开发依赖另行安装这些包，供 TypeScript 和 tests 使用，不随发行包安装。研究从 Pi 命令启动，没有独立面向用户的研究 CLI；启动后的后台进程不依赖前台 Pi 保持存活。

扩展入口通过 Pi 官方加载器取得宿主模块及文件路径，子进程 bootstrap 通过这些路径重新导入同一套 SDK。只传递可序列化的路径和启动数据，不跨进程传递 provider、插件或会话闭包。代码见 [extensions/runtime.ts](../../extensions/runtime.ts) 和 [process/bootstrap.ts](../../src/process/bootstrap.ts)。角色从自身资源配置加载工具、hooks、provider 和认证资料；不会依赖前台 Pi 内存中的临时注册状态。

根包以 `workspace:*` 依赖两个插件，打包时 pnpm 将其替换为精确版本。三个包使用相同版本和 Git tag。发布前先运行 `pnpm check:pack`，验证隔离安装、宿主 SDK、迁移和角色委派。先发布两个独立包，再发布根包。具体步骤见[发布指南](releasing.md)。

`web/` 是内部 pnpm 子项目，共用根锁文件；`tmp/` 中的参考仓库不进入 workspace 或发行包。

两个插件在各自的 `tests/` 目录维护独立测试和样本。EvoResearch 的 `tests/` 与源码按模块对应分组，共享测试环境放在 `tests/support/`，独立测试宿主放在 `tests/fixtures/`。Vitest 的 `core` project 不加载完整 Pi SDK，`runtime` project 提供宿主 SDK；需要自签名 HTTPS 的测试单独启用测试连接池。修改模块时可先运行对应目录或 project，再按实际影响验证 SDK、后台进程或浏览器集成；目录、契约划分与清理约定见[测试](testing.md)。

## 命令执行和文本解析

进程身份与存活探测放在 `src/process/`，Windows 的 PowerShell 和 taskkill 实现集中在 `src/process/windows.ts`。Supervisor 只将底层探测结果转换为研究状态，不自己执行平台命令。ProcessGuard 与 Job Object 保留在 `src/resources/`，负责命令所有权、退出确认和清理报告。等待清理的期限使用单调时钟，避免系统时间调整影响退出等待。

框架的 Git、Git LFS、进程查询和浏览器启动使用可执行文件加参数数组，不把路径或报告拼接为 shell 命令。业务 Git 操作通过 `src/git.ts`，环境检查在 `src/evaluation/tooling.ts` 调用 CLI。读取 Git 输出的路径时只去掉最后一个换行，不对路径使用 `trim()`。本机路径转换为 Git 路径时只转换本平台的目录分隔符，保留 POSIX 文件名中的反斜杠。传递字面文件名与传递 Git pathspec（例如排除实验目录）需要明确区分。

Agent 的 Bash 工具按设计执行 shell 程序。正式实验先启动固定的等待脚本，完成进程登记后才放行 Agent 命令。命令传递由 Pi 的 shell 配置决定。Pi 1.8 起，Windows Git Bash 使用环境变量传递脚本，旧式 WSL 启动器使用 stdin。这两种方式都会对传给等待脚本的位置参数做单引号转义，保留其中的引号、换行和 `$()`。Windows 进程身份查询使用固定 PowerShell 程序，只插入已验证的正整数 PID。

Markdown 正文不解析为研究规则或审查结论。YAML、JSON、Mongo 风格筛选由对应库解析；Git 的 NUL 分隔输出、原生 JSONL、Linux procfs 等按明确格式读取。Linux 进程记录格式异常时返回未知状态，不把解析失败解释成进程已经退出。LFS 声明检查的范围见[任务约定](tasks.md)。

## 平台

Linux/WSL 已有真实 shell 和 PTY 测试。macOS 仍需真机验证。Windows 使用 Pi 可发现的 Git Bash/配置 shell，以及 PowerShell 进程身份检查。ProcessGuard 通过可选 Koffi 调用 Windows Job API：外层 Guard 持有各命令 Job，先将启动助手加入 Job，再发送执行请求；取消调用 `TerminateJobObject`，等待 Job 活动进程归零。外层 Guard 自己所在的 Job 提供强杀兜底。

平台自动选择。Guard detached 启动并保留 IPC，避免 Node/libuv 在 Agent 退出时先杀掉清理者；仍受外部宿主 Job 的限制。后台 Node 进程使用 `windowsHide`，命令 Job 清理期限使用单调时钟。Job 不可用时发出警告并使用 best-effort taskkill。确认角色和相关 Guard 的清理后，Supervisor 才释放 Worker 名额。

各平台的 ProcessGuard 都把临时清理凭据写在 `state.sqlite` 同目录。框架核对凭据、将清理结果存入 SQLite，再删除临时文件。研究日志仍放在研究目录。凭据格式和人工恢复流程见[存储与恢复](storage.md#外部进程与平台)。

Windows Job 句柄所有权、先登记后执行、等待退出和错误分支有模拟测试，另有只在 Windows 运行的真实后代进程测试；Linux 测试通过不代表 Windows 内核行为已验证。进程范围和强杀时的日志限制见[存储与恢复](storage.md)。

## 待讨论

待讨论：研究查询工具是否采用 Pi 原生 `outputSchema`／`structuredContent`，让程序调用直接读取结构化结果。本轮仅适配工具暴露、显示和用量统计，保留现有查询与审查反馈的返回格式。

待讨论：TUI／Dashboard 是否提供取消当前生成、取消压缩，以及取消后的对话回滚操作。此前决定暂缓，当前未实现这些交互。
