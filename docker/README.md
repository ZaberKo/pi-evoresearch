# Pi 研究开发镜像

基于 `debian:13-slim`，预装 Pi、[pi-subagents](https://github.com/nicobailon/pi-subagents)、[pi-web-access](https://github.com/nicobailon/pi-web-access)、pi-powerline-footer，以及从当前工作区构建的 pi-evoresearch（runtime、dashboard、扩展和 skills）。默认以非 root 用户 `pi` 在 `/workspace` 打开交互式 Bash，支持免密码 `sudo`。

开发环境包括 Node.js LTS/fnm、pnpm、Python/uv、Rust/rustup、GCC/G++、Clang/LLVM、CMake、Ninja、GDB、pkg-config，以及 Git、Git LFS、SSH 客户端、curl、jq、ripgrep。工具路径由官方安装器生成的 Bash 配置加载。Node.js 使用 LTS，pnpm 使用安装器当前版本；Pi 和外部插件使用 Dockerfile 中固定的版本 ARG，本项目的依赖遵循 `package.json` 和 `pnpm-lock.yaml`。

## 构建

在本仓库根目录执行：

```sh
docker build -f docker/Dockerfile -t pi-evoresearch:dev \
  --build-arg USER_UID="$(id -u)" \
  --build-arg USER_GID="$(id -g)" .
```

以上命令适用于 Linux 非 root 用户，使容器用户与宿主机文件权限匹配。`USER_UID` / `USER_GID` 默认均为 `1000`，`PYTHON_VERSION` 默认为 `3.12`。Pi 和插件的默认版本为：

| 构建 ARG                      | 默认版本 |
| ----------------------------- | -------- |
| `PI_VERSION`                  | `1.2.0`  |
| `PI_SUBAGENTS_VERSION`        | `0.78.0` |
| `PI_WEB_ACCESS_VERSION`       | `0.40.0` |
| `PI_POWERLINE_FOOTER_VERSION` | `0.20.1` |

可通过 `--build-arg PI_VERSION=1.2.0` 等参数覆盖。增加 `--pull --no-cache` 会重新下载和安装，但不会改变这些固定版本。

构建上下文必须是仓库根目录。`Dockerfile.dockerignore` 只纳入项目源码、构建文件和文档，排除 `tmp/`、宿主机依赖、构建产物、Git 元数据、Pi 状态和 `.env*`。镜像内会重新安装依赖并构建，包含当前工作区尚未提交的源码修改。

## 运行

在需要研究的 Git 仓库目录中执行：

```sh
docker run -it -v "$PWD:/workspace" \
  -p 127.0.0.1:40233:40233 \
  pi-evoresearch:dev
```

进入 Bash 后，自行配置 Git、模型和项目环境，再运行 Pi：

```sh
git config --global user.name 'Your Name'
git config --global user.email 'you@example.com'
# 按需设置模型 API key、编辑 ~/.pi/agent/models.json 等配置。
pi
```

也可以在 Pi 内使用 `/login` 登录 (eg: `/login zai`)，在 Bash 中用 `uv venv`、`uv sync` 等准备项目依赖。网页搜索配置位于 `~/.pi/agent/web-search.json`，详见 [pi-web-access 文档](https://github.com/nicobailon/pi-web-access#install)。退出 Pi 返回 Bash；退出 Bash 结束容器。

项目目录可被容器内的 Agent 修改。优先挂载完整 Git 仓库；若挂载已有 worktree，其 `.git` 指向的主仓库路径也必须在容器内有效。插件位于 `/opt/pi-evoresearch`。准备和研究流程见 [使用指南](../docs/cn/USAGE.md)，PyTorch 示例见 [nas-guide.md](../examples/nas-guide.md)。

Dockerfile 已声明 `VOLUME /home/pi/.pi`，Docker 自动创建匿名卷，并填入镜像中的 Pi 配置和插件。配置、登录、会话和研究数据库保存在这个卷中；每次 `docker run` 会创建新的匿名卷，重启同一容器则继续使用原卷。如果给运行命令添加 `--rm`，容器退出时匿名卷也会被删除。更新 Pi 和插件时修改版本 ARG 并重建镜像；已有卷中的插件不会被新镜像自动替换。

## Dashboard 和 GPU

上面的运行命令已映射 dashboard 端口。Dashboard 默认监听容器内 `127.0.0.1:40233`；需要从宿主机访问时，在 attach 前将项目 `.pi/evoresearch/config.jsonc` 配置为：

```jsonc
{
  "dashboard": { "host": "0.0.0.0", "port": 40233 },
}
```

然后打开 `/evoresearch dashboard` 给出的完整认证 URL。端口被占用而分配到其他端口时，需要调整映射。

需要 NVIDIA GPU 时，宿主机安装驱动并配置 [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/install-guide.html)，给上述 `docker run` 增加 `--gpus all`。进入 Bash 后自行安装项目的 PyTorch/CUDA 用户态依赖。领域指南位于 `/opt/pi-evoresearch/examples/domain-preparation-guide/pytorch-training-optimization`。
