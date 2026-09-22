# Pi 研究开发镜像

基于 `debian:13-slim`，预装 Pi、[pi-subagents](https://github.com/nicobailon/pi-subagents)、[pi-web-access](https://github.com/nicobailon/pi-web-access)，以及从当前工作区构建的 pi-evoresearch（runtime、dashboard、扩展和 skills）。默认以非 root 用户 `pi` 运行，工作目录为 `/workspace`，通过 `bash -ic "exec pi"` 加载安装器生成的 Bash 配置后启动 Pi。

开发工具参考 `~/docker_ws/genesis/Dockerfile`：Node.js LTS/fnm、pnpm、Python/uv、Rust/rustup、GCC/G++、Clang/LLVM、CMake、Ninja、GDB、pkg-config，以及 Git、Git LFS、SSH 客户端、curl、jq、ripgrep。Git LFS 已为容器用户配置。Python 项目可以使用 `uv venv`、`uv sync` 或 `uv pip`。镜像不预装 CUDA、PyTorch 或任务专属依赖。

## 构建

在本仓库根目录执行，构建上下文必须是仓库根目录：

```sh
docker build -f docker/Dockerfile -t pi-evoresearch:dev .
```

`Dockerfile.dockerignore` 使用白名单排除 `tmp/`、宿主机 `node_modules/`、`dist/`、`.git/`、`.pi/` 和 `.env*`。本插件通过锁文件安装依赖并在镜像内构建，不需要宿主机提前编译；会包含当前工作区尚未提交的源码修改。JavaScript 依赖均通过 pnpm 安装，Pi 的包管理命令也配置为 pnpm。Pi 管理的外部扩展采用 `node-linker=hoisted`，确保 Pi 加载 pi-web-access 时可解析其依赖；本项目仍采用锁文件和默认依赖布局。

工具链使用官方安装器的默认目录和 shell 配置：[fnm](https://github.com/Schniz/fnm#installation)、[pnpm](https://pnpm.io/installation#in-a-docker-container)、[uv](https://docs.astral.sh/uv/getting-started/installation/)、[rustup](https://rust-lang.org/tools/install/)。Dockerfile 不手写 PATH，也不覆盖这些工具的目录环境变量。构建命令和默认启动使用交互式 Bash，读取 `~/.bashrc`。

Node.js 使用 `fnm install --lts`；pnpm、Pi、pi-subagents 和 pi-web-access 不固定版本，安装时使用最新发行版，Rust 使用默认 stable 工具链。项目自身仍遵循 `package.json` 中的 `packageManager` 和 `pnpm-lock.yaml`。需要重新拉取最新工具和插件时，构建命令增加 `--pull --no-cache`。

可通过 `--build-arg NAME=VALUE` 覆盖：

| 参数 | 默认值 |
| --- | --- |
| `PYTHON_VERSION` | `3.12` |
| `USER_UID` / `USER_GID` | `1000` / `1000` |

Linux bind mount 如需匹配宿主机文件权限，可在构建时增加 `--build-arg USER_UID="$(id -u)" --build-arg USER_GID="$(id -g)"`（使用非 root 账号）。

## 运行

在需要研究的 Git 仓库目录中执行：

```sh
docker run --rm -it \
  --mount type=bind,src="$PWD",dst=/workspace \
  --mount type=volume,src=pi-evoresearch-state,dst=/home/pi/.pi \
  pi-evoresearch:dev
```

新建的命名 volume 会由 Docker 填入镜像中的 Pi 配置和插件，之后保留登录、会话和研究数据库。在 Pi 内通过 `/login` 配置模型，或在启动时传递已有环境变量，例如 `-e ANTHROPIC_API_KEY`。需要自定义模型和网页搜索配置时，分别编辑 volume 内的 `agent/models.json` 和 `agent/web-search.json`。搜索提供方配置见 [pi-web-access 文档](https://github.com/nicobailon/pi-web-access#install)。

已有 volume 会保留原来的配置及外部插件版本；重建镜像不会更新这些文件。升级时在容器中用 `pi update` 更新外部插件。不要把宿主机整个 `~/.pi` 直接覆盖到这个目录：其中的安装路径可能只对宿主机有效。只挂载 `.pi` 状态目录，避免覆盖 `/home/pi` 下的工具链。

插件源码和构建产物位于 `/opt/pi-evoresearch`，因此挂载研究项目不会隐藏插件。项目挂载目录需要允许容器用户写入。研究会修改 Git 仓库并创建分支、worktree 和实验文件；挂载的仓库应具有有效的 Git 用户名、邮箱，或通过环境变量传入：

```sh
docker run --rm -it \
  -e GIT_CONFIG_COUNT=2 \
  -e GIT_CONFIG_KEY_0=user.name -e GIT_CONFIG_VALUE_0='Your Name' \
  -e GIT_CONFIG_KEY_1=user.email -e GIT_CONFIG_VALUE_1='you@example.com' \
  --mount type=bind,src="$PWD",dst=/workspace \
  --mount type=volume,src=pi-evoresearch-state,dst=/home/pi/.pi \
  pi-evoresearch:dev
```

优先挂载完整 Git 仓库；若挂载已有 worktree，其 `.git` 指向的主仓库路径也必须在容器内有效。准备任务后，使用 `/evoresearch help`、`/evoresearch check` 和 `/evoresearch start`。后两条读取当前目录的 `research.md`。退出 Pi 会停止其持有的研究。

进入开发 shell 或检查安装（覆盖默认命令时，使用 `bash -ic` 加载工具环境）：

```sh
docker run --rm -it pi-evoresearch:dev bash
docker run --rm pi-evoresearch:dev bash -ic 'pi list'
docker run --rm pi-evoresearch:dev bash -ic \
  'node --version && pnpm --version && python --version && uv --version && rustc --version && cargo --version && git lfs version'
```

## Dashboard 网络

当前 dashboard 只监听 Pi 所在网络命名空间的 `127.0.0.1`，端口动态分配，因此普通 `-p` 映射不能直接访问它。在 Linux 上可为上述启动命令增加 `--network host`，然后打开 `/evoresearch dashboard` 给出的完整认证 URL。Docker Desktop 的 host networking 需要其平台支持并手动启用；默认 bridge 模式下仍可使用 Pi TUI。镜像没有增加独立 dashboard 服务或修改现有监听行为。
