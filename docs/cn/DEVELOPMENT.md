# 安装、更新与开发

[文档入口](README.md) · [架构与代码导航](ARCHITECTURE.md) · [测试](TESTING.md)

日常使用见[使用指南](USAGE.md)。本项目需要 Node.js 22.19+、Git、Git LFS、pnpm，以及已配置模型的 Pi；JavaScript/TypeScript 开发统一使用 pnpm。

## 本地安装

在插件仓库执行，将下列路径替换为实际绝对路径：

```sh
cd /absolute/path/to/pi-evoresearch
pnpm install
pnpm build
pi install /absolute/path/to/pi-evoresearch
pi list
```

Pi 不需要单独开启开发者模式，本地安装直接引用该目录，只安装一次即可。当前完整研究流程需要上述用户级安装，不使用 `-l`：Researcher 和 Subagent 会从各自工作目录发现桥接扩展，仅项目根的 `.pi/settings.json` 安装声明不会传到这些目录。`pi install -l` 可以让外层命令加载，但不能保证内部 Explore 可用。

随后在要优化的项目根目录启动 Pi，执行 `/evoresearch help`，并检查 `/skill:prepare-evoresearch` 可以补全。安装本包会带上研究角色需要的 pi-subagents，不要求用户再单独安装一份。

若资源缺失：用 `pi list` 检查安装目录、`pi config` 检查资源是否启用，确认构建生成了 `dist/host.js`，查看 Pi 的加载错误。项目安装可能需要按 Pi 提示信任项目。

包内包含 [prepare-evoresearch](../../skills/prepare-evoresearch/SKILL.md) 和 [create-evoresearch-domain](../../skills/create-evoresearch-domain/SKILL.md)，分别用于准备具体研究和编写领域准备指南。它们由 `package.json` 的 `pi.skills` 声明；不是放进 extensions。用户独立 skill 的路径才是 `.pi/skills/` 或 `~/.pi/agent/skills/`。Pi 的公开说明见[本地包](https://github.com/earendil-works/pi/blob/v0.85.1/packages/coding-agent/docs/packages.md#local-paths)和[扩展](https://github.com/earendil-works/pi/blob/v0.85.1/packages/coding-agent/docs/extensions.md)。

## 命令含义

| 命令                                     | 做什么                                                                     |
| ---------------------------------------- | -------------------------------------------------------------------------- |
| `pnpm install`                           | 安装依赖；已有锁文件的可复现安装用 `--frozen-lockfile`                     |
| `pnpm build:runtime`                     | 编译扩展后端 TypeScript，并复制英文角色 prompt；执行一次后结束，不监控文件 |
| `pnpm build:web`                         | 构建浏览器页面到 `dist/web`；执行一次后结束                                |
| `pnpm build`                             | 顺序构建 runtime 和 web                                                    |
| `pnpm dev:fixtures`                      | 同时启动临时演示 API 和 Vite，脱离 Pi 开发网页，不调用模型                 |
| `pnpm dev:web`                           | 仅启动 Vite，用于连接已有研究 API                                          |
| `pnpm check`                             | 检查运行时与网页 TypeScript                                                |
| `pnpm test` / `test:ui` / `test:browser` | 核心、图表单元、浏览器测试；范围见[测试](TESTING.md)                       |
| `pnpm check:pack`                        | 构建打包并在干净 pnpm 项目验证安装与资源发现                               |

命令名中的 `:runtime`、`:web` 只是 scripts 的命名，分别表示 Pi 中运行的部分和浏览器部分。

## 修改与更新

本地目录不变就不需重新 `pi install`。运行时代码变更后，应正常退出持有研究的 Pi，再构建并启动：

```sh
pnpm install --frozen-lockfile   # 依赖未变时可省略
pnpm check
pnpm build
```

退出 Pi 会中断它持有的研究。重启后用 `/evoresearch attach` 找到 ID，再 attach；恢复不会自动续跑已中断训练。

入口 `extensions/evoresearch.ts` 导入编译后的 `dist/host.js`。`/reload` 不会编译，也不能替换已在运行的 Supervisor 或保证清除 ESM 缓存；它不是 runtime 热升级。不要在重要实验运行中替换运行时代码。

仅改网页时，运行 `pnpm build:web`，刷新已由 `/evoresearch dashboard` 打开的浏览器即可；不用重新安装或启动 Vite。开发网页的自动更新则用下节命令。

连续编译 TypeScript 可用 `pnpm exec tsc -p tsconfig.build.json --watch`；它不复制 Markdown prompt，改 prompt 后仍需 `pnpm build:runtime`。单入口排错可用 `pi -e /absolute/path/to/pi-evoresearch/extensions/evoresearch.ts`，但完整 skill 和桥接资源发现应以包安装验证。

## 网页调试

最简单的方式是在插件仓库执行：

```sh
pnpm dev:fixtures
```

一个命令启动演示数据 API 和 Vite，打印带认证 fragment 的完整链接。按这个链接打开，前端改动自动更新，Ctrl+C 关闭两个服务。数据位于临时目录，不连接真实研究，也不执行训练。

默认尝试 5173 端口，占用时换端口；不要自行猜地址。首次只打开不带 token 的根地址会缺少认证，重启服务后需使用新链接。

连接真实研究开发页面时：

1. 启动持有研究的 Pi 时设置 `EVORESEARCH_DEV_ORIGIN=http://127.0.0.1:5173`。
2. 从 `/evoresearch dashboard` 取得服务地址和认证 fragment。
3. 在插件仓库执行 `EVORESEARCH_SERVER=http://127.0.0.1:<实际端口> pnpm dev:web`。
4. 打开 Vite 的地址，并在其后附上同一个 `/#token=…`。若 Vite 换了端口，允许的 Origin 也必须一致。

Vite 代理 `/api` 到 Supervisor；生产使用时 HTTP 服务直接提供预构建页面、API 和 SSE，不需要这套开发代理。

## 断点与依赖

可在目标项目目录用 Node inspector 启动项目固定版本的 Pi：

```sh
node --inspect-brk=127.0.0.1:9229 /absolute/path/to/pi-evoresearch/node_modules/@earendil-works/pi-coding-agent/dist/cli.js
```

编辑器通过 Node Attach 连接 9229，继续运行；构建包含 source map，可在 `src` 设置断点。普通开发无需 inspector。

项目锁定 Pi 0.85.1 和 pi-subagents 0.19.0；全局 Pi 可独立更新。分别用 `pnpm exec pi --version` 和 `pi --version` 查看。更新依赖需保留精确版本和锁文件，并运行[测试](TESTING.md)中的集成检查；用户其他项目的插件配置不随本包变更。

`web/` 是内部 pnpm 子项目，共用根锁文件；`tmp/` 中的参考仓库不进入 workspace 或发行包。

## 平台

Linux/WSL 已有真实 shell 和 PTY 测试。macOS 有进程看护实现，仍需真机验证。Windows 使用 Pi 可发现的 Git Bash/配置 shell，以及 PowerShell 进程身份检查，退出尝试 `taskkill /T /F`。允许 best-effort 运行；强杀和逃离的后代可能残留，Job Objects 与 Windows 真机验证尚未完成。
