# 本地安装与调试

日常准备、运行和查看研究见[使用指南](USAGE.md)；本页说明本地安装、源码更新与调试。

Pi 不需要单独开启“开发者模式”。把本地包目录加入 Pi 配置即可，Pi直接读取这个目录，不复制源码。默认写用户配置；在目标项目里加 `-l` 则只写该项目配置。[官方包文档](https://github.com/earendil-works/pi/blob/v0.85.1/packages/coding-agent/docs/packages.md#local-paths)

```sh
cd /home/zaber/workspace/pi-evoresearch
pnpm install
pnpm build
pi install /home/zaber/workspace/pi-evoresearch
pi list
```

以上在插件仓库执行；本机需要Node.js 22.19+、pnpm、Git和已安装的Pi。`pnpm install`安装本框架及pi-subagents依赖，研究角色会加载依赖中的pi-subagents；无需再为研究角色单独安装一份。`pi list`应列出这个本地目录。

只需安装一次；源码仍在原仓库，修改后不用重复安装。若只想对单个项目启用，在用户项目根目录执行 `pi install -l /home/zaber/workspace/pi-evoresearch`，不要同时重复配置两种来源。

然后在**要优化的用户项目根目录**启动Pi（下列路径替换为实际路径）：

```sh
cd /absolute/path/to/your-project
pi
```

在Pi普通输入框执行 `/evoresearch help`，应能看到命令说明；输入 `/skill:prepare-evoresearch` 时应能补全。确认加载无需发送研究任务。真正准备项目时再执行该skill，它会修改项目并commit；开始研究另用 `/evoresearch check research.md` 和 `/evoresearch start research.md`。

若命令或skill缺失，先用 `pi list` 检查目录，再用 `pi config` 检查资源是否启用（项目安装用 `pi config -l`）；确认已构建 `dist/host.js`，并查看Pi启动时的扩展加载错误。项目安装还需按Pi提示信任该项目。

包内skill的路径是 `skills/prepare-evoresearch/SKILL.md`，由 `package.json` 的 `pi.skills: ["./skills"]` 声明。它是包资源，不必搬到 `extensions/`。直接放在用户项目中的skill才使用 `.pi/skills/`，全局独立skill使用 `~/.pi/agent/skills/`。[Pi skill文档](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/skills.md)

## 修改后构建与更新

更新本地源码后，按以下顺序操作。先在Pi面板按Esc回到普通输入框，用 `/quit` 正常退出持有研究的Pi；然后在终端运行：

```sh
cd /home/zaber/workspace/pi-evoresearch
pnpm install --frozen-lockfile
pnpm check
pnpm build
cd /absolute/path/to/your-project
pi
```

依赖未变时可省略install；构建成功后才重新启动Pi。安装目录没有变化就不需要再次 `pi install`，也不用 `pi update` 更新本地源码。已有研究可先用 `/evoresearch attach` 列出ID，再用 `/evoresearch attach <research-id>` 连接；中断的Worker需要检查处理，attach不会自动续跑训练。

普通TypeScript扩展可由Pi加载，自动发现/配置中的资源支持 `/reload`。[官方扩展文档](https://github.com/earendil-works/pi/blob/v0.85.1/packages/coding-agent/docs/extensions.md)

本项目入口 `extensions/evoresearch.ts` 动态导入 `dist/host.js`，因此：

- 改 `src/` 后先运行 `pnpm build:runtime`；修改网页运行 `pnpm build:web`，全部构建用 `pnpm build`。
- TypeScript连续编译可用 `pnpm exec tsc -p tsconfig.build.json --watch`；修改角色Markdown后需再运行 `pnpm build:runtime`，复制更新后的prompt。网页开发用 `pnpm dev:web`。
- `/reload`不编译源码，也不能保证清掉原生ESM依赖缓存。运行时代码修改后，重新编译并重启Pi最可靠。
- 退出Pi会停止它持有的研究；不要在重要实验运行中替换编译产物。重新attach恢复记录，不会让已停止的训练自动续跑。
- `/reload`本身只重载宿主扩展资源、解除旧视图，研究管理对象仍在内存中；它不是研究代码热升级。

快速检查单个入口可用 `pi -e /home/zaber/workspace/pi-evoresearch/extensions/evoresearch.ts`。这不等于安装整个包：完整skill资源及助手对框架桥接扩展的发现应使用上面的本地包安装方式。

## 网页调试

在插件仓库运行一个命令：

```sh
pnpm dev:fixtures
```

它同时启动演示数据服务和Vite，无需启动Pi、构建网页或再运行 `pnpm dev:web`。服务就绪后打印一个带认证信息的完整链接，直接打开；网页代码修改后自动更新，Ctrl+C同时关闭两个服务。演示数据只存在临时目录，不调用模型、不训练。

默认尝试5173端口，占用时自动选其他端口；始终使用本次打印的链接。开发认证允许该端口的127.0.0.1和localhost，重启命令后需使用新链接。只打开不带token的根地址不能建立首次认证。

`pnpm dev:web`保留给连接已有真实研究的前端调试，只启动Vite；连接方式见[WEB_STACK](WEB_STACK.md)。正常研究的dashboard仍由Supervisor提供，与这个演示命令无关。

## Windows运行

Windows使用Pi可发现的Git Bash或 `shellPath` 配置，并用系统PowerShell读取进程创建时间。启动、普通执行、取消和超时走best-effort路径；退出时尝试用 `taskkill /T /F` 清理进程树。强杀以及shell结束后仍独立存活的后代可能残留，Job Objects尚未实现。当前通过模拟Windows分支和真实Bash回归，仍需Windows真机验收。

## 断点调试

需要断点时，可以直接用Node inspector启动项目固定版本的Pi，在目标项目目录执行：

```sh
node --inspect-brk=127.0.0.1:9229 /home/zaber/workspace/pi-evoresearch/node_modules/@earendil-works/pi-coding-agent/dist/cli.js
```

随后用编辑器的Node Attach连接9229端口并继续运行。构建已生成source map，可在本项目src中设置断点；这条命令调试的是项目Pi 0.85.1。普通开发无需开启inspector。[Node调试文档](https://nodejs.org/en/learn/getting-started/debugging)

## 以前没有全局 Pi，为什么仍能测试

既有TUI测试通过Python PTY直接启动项目依赖里的 `node_modules/@earendil-works/pi-coding-agent/dist/cli.js`，不查PATH，也不要求全局安装。它是真实Pi终端，验证面板切换、退出及普通宿主插件共存；使用offline模式，不调用真实LLM或运行训练。

当前项目锁定Pi **0.85.1**；全局Pi可能独立更新。在插件仓库分别检查实际版本：

```sh
pnpm exec pi --version
pi --version
```

原先项目Pi 0.84.2和全局0.85.1均跑过真实PTY检查；2026-09-14项目SDK也已升级到0.85.1。PTY检查不调用真实LLM，不代表所有插件UI兼容。测试可用`EVORESEARCH_TEST_PI_CLI`指定另一CLI入口；完整范围见[TESTING](TESTING.md)。

## 验证命令

```sh
pnpm check
pnpm test
pnpm test:ui
pnpm test:browser
pnpm check:pack
```

测试使用临时仓库、Pi目录及本地测试provider，不需要消费付费API。TUI PTY测试需要Python 3；网页开发与浏览器测试见[WEB_STACK](WEB_STACK.md)。

## 更新 Pi 依赖

更新时使用当前最新发布版，通过检查后保留精确版本和锁文件，保证安装可复现：

```sh
pnpm add --save-exact @earendil-works/pi-ai@latest @earendil-works/pi-coding-agent@latest @earendil-works/pi-tui@latest @tintinweb/pi-subagents@latest
```
