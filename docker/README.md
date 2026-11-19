# Pi 研究开发镜像

基于 Debian 精简镜像，预装 Pi、[pi-subagents](https://github.com/nicobailon/pi-subagents)、[pi-web-access](https://github.com/nicobailon/pi-web-access)、pi-powerline-footer，以及从当前工作区构建的 pi-evoresearch（runtime、dashboard、扩展和 skills）。提供两个版本，默认打开交互式 Bash：

- [Dockerfile_podman](Dockerfile_podman)：主要用于 Linux rootless Podman，容器内以 root 运行，开发工具安装在 `/root`，Pi 状态挂载点为 `/root/.pi`。
- [Dockerfile](Dockerfile)：用于普通 Docker，默认以非 root 用户 `pi` 运行，支持免密码 `sudo`。

开发环境包括 Node.js LTS、pnpm、Python/uv、Rust/rustup、GCC/G++、Clang/LLVM、CMake、Ninja、GDB、pkg-config，以及 Git、Git LFS、SSH 客户端、curl、jq、ripgrep。工具路径由 fnm 和官方安装器生成的 Bash 配置加载。Pi 和外部插件的安装参数统一由 Dockerfile 的 ARG 控制，本项目的依赖遵循 `package.json` 和 `pnpm-lock.yaml`。

## Podman 构建和运行

在本仓库根目录，以普通用户构建：

```sh
podman build -f docker/Dockerfile_podman \
  --ignorefile docker/Dockerfile_podman.dockerignore \
  -t pi-evoresearch:podman .
```

Podman 使用 `--ignorefile` 显式读取该文件，不依赖 Docker 对 `<Dockerfile>.dockerignore` 的自动识别。构建上下文必须是仓库根目录；忽略规则只纳入项目源码、构建文件和文档，排除 `tmp/`、宿主机依赖、构建产物、Git 元数据、Pi 状态和 `.env*`。镜像内会重新安装依赖并构建，包含当前工作区尚未提交的源码修改。参见 [Podman 构建文档](https://docs.podman.io/en/latest/markdown/podman-build.1.html#containerignore-dockerignore)。

在需要研究的 Git 仓库目录中执行：

```sh
podman run -it -v "$PWD:/workspace" \
  -p 127.0.0.1:40233:40233 \
  localhost/pi-evoresearch:podman
```

在 Linux rootless Podman 的默认用户命名空间配置下，容器内 `0:0` 映射为运行 Podman 的宿主用户 UID/GID，因此无需在构建时指定 UID/GID，root 在项目目录中新建的文件通常也归宿主当前用户。这是用户命名空间的效果，`-v` 负责挂载目录。使用普通用户执行上述命令；`sudo podman` 或自定义 `--userns` 的行为不同。参见 [Podman 用户映射文档](https://docs.podman.io/en/latest/markdown/podman-run.1.html#userns-mode)。

启用 SELinux 的系统可能需要把挂载改为 `-v "$PWD:/workspace:Z"`，为单个容器设置目录标签。详见 [Podman 挂载选项](https://docs.podman.io/en/latest/markdown/podman-run.1.html#volume-v-source-volume-host-dir-container-dir-options)。

## Docker 构建和运行

在本仓库根目录执行：

```sh
docker build -f docker/Dockerfile -t pi-evoresearch:dev \
  --build-arg USER_UID="$(id -u)" \
  --build-arg USER_GID="$(id -g)" .
```

以上命令适用于 Linux 非 root 用户，使容器用户与宿主机文件权限匹配。`USER_UID` / `USER_GID` 默认均为 `1000`，构建使用 `Dockerfile.dockerignore`。

在需要研究的 Git 仓库目录中执行：

```sh
docker run -it -v "$PWD:/workspace" \
  -p 127.0.0.1:40233:40233 \
  pi-evoresearch:dev
```

`Dockerfile_podman` 也可用 Docker 构建和运行，但普通 rootful Docker 默认不会把容器 root 映射为宿主当前用户。`--user "$(id -u):$(id -g)"` 会改变进程身份，而工具和 Bash 配置位于 `/root`，因此不能仅追加该参数就作为任意用户的完整开发环境。若需要保留容器内 root 并映射到宿主用户，可使用 [Rootless Docker](https://docs.docker.com/engine/security/rootless/uid-gid-mapping/)。

两个版本使用相同的 Python、Pi 和插件版本参数，可通过 `--build-arg` 覆盖。重新构建时增加 `--pull --no-cache` 会重新下载和安装，但不会改变已设置的 ARG。

## 容器内配置

进入 Bash 后，自行配置 Git、模型和项目环境，再运行 Pi：

```sh
git config --global user.name 'Your Name'
git config --global user.email 'you@example.com'
# 按需设置模型 API key、编辑 ~/.pi/agent/models.json 等配置。
pi
```

也可以在 Pi 内使用 `/login` 登录 (eg: `/login zai`)，在 Bash 中用 `uv venv`、`uv sync` 等准备项目依赖。网页搜索配置位于 `~/.pi/agent/web-search.json`，详见 [pi-web-access 文档](https://github.com/nicobailon/pi-web-access#install)。退出 Pi 返回 Bash；退出 Bash 结束容器。

项目目录可被容器内的 Agent 修改。优先挂载完整 Git 仓库；若挂载已有 worktree，其 `.git` 指向的主仓库路径也必须在容器内有效。插件位于 `/opt/pi-evoresearch`。准备和研究流程见 [使用指南](../docs/cn/USAGE.md)，PyTorch 示例见 [nas-guide.md](../examples/nas-guide.md)。

Podman 和普通 Docker 版本已声明 Pi 状态的 `VOLUME`：分别为 `/root/.pi` 和 `/home/pi/.pi`。上述 Podman/Docker 运行命令会自动创建匿名卷，并填入镜像中的 Pi 配置和插件。配置、登录、会话和研究数据库保存在这个卷中；每次 `run` 创建新的匿名卷，重启同一容器则继续使用原卷。如果添加 `--rm`，容器退出时匿名卷也会被删除。更新 Pi 和插件时调整相应 ARG 并重建镜像；已有卷中的插件不会被新镜像自动替换。

## 保留已有研究

更换镜像前，在原容器里用旧版 EvoResearch 停止共用数据库的所有研究，再退出 Pi。新容器沿用原来的 Pi 状态卷和项目挂载路径，以便数据库中的工作目录和会话路径仍然可用。如果更新后的扩展提示升级数据库，在该容器里执行 `/evoresearch migrate-db`，命令会把备份保存在同一个状态卷里并打印路径。[数据库迁移](../docs/cn/DATABASE.md#数据库迁移)

## Dashboard 和 GPU

Docker/Podman 的运行命令已映射 dashboard 端口。Dashboard 默认监听容器内 `127.0.0.1:40233`；这两种方式需要从宿主机访问时，在 attach 前将项目 `.pi/evoresearch/config.jsonc` 配置为：

```jsonc
{
  "dashboard": { "host": "0.0.0.0", "port": 40233 },
}
```

然后打开 `/evoresearch dashboard` 给出的完整认证 URL。端口被占用而分配到其他端口时，需要调整映射。

Docker/Podman 使用 NVIDIA GPU 时，宿主机安装驱动和 [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/install-guide.html)。Docker 运行命令增加 `--gpus all`；Podman 按 [NVIDIA CDI 文档](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/cdi-support.html) 配置设备后，运行命令增加 `--device nvidia.com/gpu=all`，SELinux 设置也遵循该文档。进入 Bash 后自行安装项目的 PyTorch/CUDA 用户态依赖。领域指南位于 `/opt/pi-evoresearch/examples/domain-preparation-guide/pytorch-training-optimization`。
