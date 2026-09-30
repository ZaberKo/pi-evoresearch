# Pi 研究开发镜像

基于 `debian:13-slim`，预装 Pi、[pi-subagents](https://github.com/nicobailon/pi-subagents)、[pi-web-access](https://github.com/nicobailon/pi-web-access)、pi-powerline-footer，以及从当前工作区构建的 pi-evoresearch（runtime、dashboard、扩展和 skills）。默认以非 root 用户 `pi` 运行，工作目录为 `/workspace`。镜像默认命令是 `bash -ic "exec pi"`；持续研究使用下方的后台容器方式，让 Pi 前台退出后容器仍保持运行。

当前运行方式没有启用 Pi 工具沙盒或逐次执行审批，可视为 YOLO 模式；Agent 能以容器用户权限执行命令。建议在容器中运行，并只挂载任务需要的目录。可写挂载的项目仍可被 Agent 修改或删除，容器不会保护这些挂载内容。PyTorch 场景的快速流程见 [nas-guide.md](../examples/nas-guide.md)。

开发工具参考 `~/docker_ws/genesis/Dockerfile`：Node.js LTS/fnm、pnpm、Python/uv、Rust/rustup、GCC/G++、Clang/LLVM、CMake、Ninja、GDB、pkg-config，以及 Git、Git LFS、SSH 客户端、curl、jq、ripgrep。Git LFS 已为容器用户配置。Python 项目可以使用 `uv venv`、`uv sync` 或 `uv pip`。镜像不预装 CUDA、PyTorch 或任务专属依赖。

## 构建

在本仓库根目录执行，构建上下文必须是仓库根目录：

```sh
docker build -f docker/Dockerfile -t pi-evoresearch:dev \
  --build-arg USER_UID="$(id -u)" \
  --build-arg USER_GID="$(id -g)" .
```

`Dockerfile.dockerignore` 使用白名单排除 `tmp/`、宿主机 `node_modules/`、`dist/`、`.git/`、`.pi/` 和 `.env*`。本插件通过锁文件安装依赖并在镜像内构建，不需要宿主机提前编译；会包含当前工作区尚未提交的源码修改。JavaScript 依赖均通过 pnpm 安装，Pi 的包管理命令也配置为 pnpm。Pi 管理的外部扩展采用 `node-linker=hoisted`，确保 Pi 加载 pi-web-access 时可解析其依赖；本项目仍采用锁文件和默认依赖布局。

工具链使用官方安装器的默认目录和 shell 配置：[fnm](https://github.com/Schniz/fnm#installation)、[pnpm](https://pnpm.io/installation#in-a-docker-container)、[uv](https://docs.astral.sh/uv/getting-started/installation/)、[rustup](https://rust-lang.org/tools/install/)。Dockerfile 不手写 PATH，也不覆盖这些工具的目录环境变量。构建命令和默认启动使用交互式 Bash，读取 `~/.bashrc`。

Node.js 使用 `fnm install --lts`；Pi、pnpm、pi-subagents、pi-web-access 和 pi-powerline-footer 不固定版本，安装时使用最新发行版，Rust 使用默认 stable 工具链。项目自身仍遵循 `package.json` 中的 `packageManager` 和 `pnpm-lock.yaml`。需要重新拉取最新工具和插件时，构建命令增加 `--pull --no-cache`。

可通过 `--build-arg NAME=VALUE` 覆盖：

| 参数 | 默认值 |
| --- | --- |
| `PYTHON_VERSION` | `3.12` |
| `USER_UID` / `USER_GID` | `1000` / `1000` |

上面的命令适用于 Linux，需由拥有项目文件的非 root 用户执行。Dockerfile 已设置 `USER pi:pi`；构建时匹配宿主机 UID/GID 后，运行时无需再加 `--user`。项目目录仍需允许该用户写入；共享目录有额外组权限要求时可给 `docker run` 添加 `--group-add <GID>`。

## 运行

在需要研究的 Git 仓库目录中执行：

```sh
docker run -d --init --name pi-research \
  --mount type=bind,src="$PWD",dst=/workspace \
  --mount type=volume,src=pi-evoresearch-state,dst=/home/pi/.pi \
  pi-evoresearch:dev sleep infinity
docker exec -it pi-research bash -ic 'exec pi'
```

`sleep infinity` 保持容器运行，`--init` 回收已退出的子进程。关闭 Pi 只结束这个前台；Supervisor 和角色进程继续执行。再次运行 `docker exec` 打开 Pi，用 `/evoresearch attach` 连接已有研究。使用默认命令直接运行 Pi 的临时容器，会在 Pi 退出时停止整个容器，不适合这个用法。

新建的命名 volume 会由 Docker 填入镜像中的 Pi 配置和插件，之后保留登录、会话和研究数据库。在 Pi 内通过 `/login` 配置模型，或在启动时传递已有环境变量，例如 `-e ANTHROPIC_API_KEY`。需要自定义模型和网页搜索配置时，分别编辑 volume 内的 `agent/models.json` 和 `agent/web-search.json`。搜索提供方配置见 [pi-web-access 文档](https://github.com/nicobailon/pi-web-access#install)。

已有 volume 会保留原来的配置、外部插件和研究数据库；重建镜像不会更新或清空它们。框架升级后不兼容旧数据时，推荐重建镜像、创建新容器，并使用新的状态 volume 名称（或不挂载状态 volume）；首次需重新登录。`pi update` 只更新外部插件，不清理数据库。不要把宿主机整个 `~/.pi` 直接覆盖到这个目录：其中的安装路径可能只对宿主机有效。只挂载 `.pi` 状态目录，避免覆盖 `/home/pi` 下的工具链。

插件源码和构建产物位于 `/opt/pi-evoresearch`，因此挂载研究项目不会隐藏插件。项目挂载目录需要允许容器用户写入。研究会修改 Git 仓库并创建分支、worktree 和实验文件；挂载的仓库应具有有效的 Git 用户名、邮箱，或通过环境变量传入：

```sh
docker run -d --init --name pi-research \
  -e GIT_CONFIG_COUNT=2 \
  -e GIT_CONFIG_KEY_0=user.name -e GIT_CONFIG_VALUE_0='Your Name' \
  -e GIT_CONFIG_KEY_1=user.email -e GIT_CONFIG_VALUE_1='you@example.com' \
  --mount type=bind,src="$PWD",dst=/workspace \
  --mount type=volume,src=pi-evoresearch-state,dst=/home/pi/.pi \
  pi-evoresearch:dev sleep infinity
docker exec -it pi-research bash -ic 'exec pi'
```

这个示例替代前一个创建命令；已有同名容器时不要重复创建。优先挂载完整 Git 仓库；若挂载已有 worktree，其 `.git` 指向的主仓库路径也必须在容器内有效。准备任务后，使用 `/evoresearch help`、`/evoresearch check` 和 `/evoresearch start`。后两条读取当前目录的 `research.md`。

需要关闭容器时，先对其中的研究执行 `/evoresearch stop`，再在宿主机执行 `docker stop pi-research`。之后 `docker start pi-research` 可以重开容器；已有停止研究需显式 start 加载，不会自动续跑。项目和命名 volume 保留，但容器停止期间没有后台进程继续运行。

进入开发 shell 或检查安装（覆盖默认命令时，使用 `bash -ic` 加载工具环境）：

```sh
docker run --rm -it pi-evoresearch:dev bash
docker run --rm pi-evoresearch:dev bash -ic 'pi list'
docker run --rm pi-evoresearch:dev bash -ic \
  'node --version && pnpm --version && python --version && uv --version && rustc --version && cargo --version && git lfs version'
```

## Dashboard 网络

Dashboard 默认监听容器内 `127.0.0.1:40233`。使用 bridge 网络和端口映射时，在启动新研究前将项目 `.pi/evoresearch/config.jsonc` 设置为 `"dashboard_ip": "0.0.0.0"`、`"dashboard_port": 40233`，并给 `docker run` 增加 `-p 127.0.0.1:40233:40233`。然后从宿主机浏览器打开 `/evoresearch dashboard` 给出的完整认证 URL。只设置 `-p` 而不改变容器内监听地址是不够的。运行中和已停止研究的网页服务都由当前 Pi 按需启动，stop 或退出 Pi 会关闭；停止后再次执行 `dashboard` 可打开只读网页，同一映射可继续使用。配置端口被其他服务占用时会分配其他端口，此时固定的 40233 映射不适用。后台 Supervisor 只保留随机回环端口的内部控制 API。

## NVIDIA GPU

宿主机需有 NVIDIA 驱动并配置 [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/install-guide.html)。Docker 参数是 [`--gpus all`](https://docs.docker.com/engine/containers/gpu/)（不是 `--gpu all`）。例如：

```sh
docker run -d --init --name pi-research --gpus all \
  -v "$PWD:/workspace" \
  -v pi-evoresearch-state:/home/pi/.pi \
  -p 127.0.0.1:40233:40233 \
  pi-evoresearch:dev sleep infinity
docker exec -it pi-research bash -ic 'exec pi'
```

GPU 透传不负责安装项目的 PyTorch/CUDA 用户态依赖，也不独占 GPU；实验环境及设备分配仍需配置。领域指南在容器中的路径是 `/opt/pi-evoresearch/examples/domain-preparation-guide/pytorch-training-optimization`。不要在容器内的 prepare prompt 中使用仅存在于宿主机的插件路径。
