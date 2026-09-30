# PyTorch 训练与推理优化：快速上手

使用 [PyTorch 领域指南](domain-preparation-guide/pytorch-training-optimization/PREPARE.md)，将推理延迟降到原始 baseline 的 **75% 或以下**，同时改善任务指标。

## 1. 用 Docker 启动

当前 Pi 没有工具执行沙盒，也不逐次审批命令，属于 **YOLO 模式**，推荐在 Docker 中运行。只挂载需要优化的项目；挂载内容仍会被 Agent 修改。

以下以 Linux + NVIDIA GPU 为例，宿主机需安装 Docker、NVIDIA 驱动和 [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/install-guide.html)。在本插件仓库根目录，以拥有项目文件的非 root 用户构建：

```sh
docker build --pull --no-cache -f docker/Dockerfile -t pi-evoresearch:dev \
  --build-arg USER_UID="$(id -u)" \
  --build-arg USER_GID="$(id -g)" .
```

镜像安装最新 Pi、pi-subagents、pi-web-access、pi-powerline-footer，以及当前源码构建的 pi-evoresearch。容器用户 `pi` 的 UID/GID 与宿主机匹配，避免 bind mount 的文件权限问题，无需额外指定 `--user`。

将下方路径换成要优化的完整 Git 仓库，启动后直接进入 Pi：

```sh
docker run -it --init --name evo-nas \
  --gpus all \
  -v "/absolute/path/to/your-pytorch-project:/workspace" \
  -p 127.0.0.1:40233:40233 \
  pi-evoresearch:dev
```

首次用 `/login` 配置模型。项目需要有效的 Git 用户名/邮箱，以及在容器内配置好的 uv `.venv`；镜像不预装 PyTorch，宿主机虚拟环境也不一定能直接复用。

此示例将 Pi 配置和研究记录保存在容器中，项目文件保存在宿主机。退出 Pi 会停止该容器及其中的后台研究；用 `docker start -ai evo-nas` 可重新打开同一容器，研究需显式加载。需要退出 Pi 后仍持续运行的方式，见 [Docker 后台运行说明](../docker/README.md#运行)。

升级时推荐重新构建镜像、用新名称创建容器，不沿用旧研究数据库。**仅重建镜像不会更新已有容器；复用旧状态 volume 也仍会读到旧数据库。** 本例不挂载 Pi 状态 volume，无需手动清空 SQLite。

## 2. 准备项目

在 Pi 中输入，例如只用 GPU 0、2：

```text
/skill:prepare-evoresearch

Prepare this project with domain knowledge from /opt/pi-evoresearch/examples/domain-preparation-guide/pytorch-training-optimization.
Cut latency to ≤75% of the original baseline while improving the project's task metric.
Use uv (.venv is already configured with all packages installed); use only GPUs 0 and 2 and set max_concurrent_workers to 2.
```

该领域指南已包含在镜像的上述路径中。使用全部 GPU 时，将最后一句的设备要求改为 `use all GPUs on this node and set max_concurrent_workers to the GPU count`。

准备阶段会生成任务文件、测量 baseline 并提交准备分支，不会自动开始搜索。

## 3. 设置并发并开始研究

**GLM-5.3 的可用请求并发较少，建议将模型请求并发设为 2。** 修改项目 `.pi/evoresearch/config.jsonc` 的对应字段，保留其他配置：

```jsonc
{
  "dashboard_ip": "0.0.0.0",
  "dashboard_port": 40233,
  "llm": { "max_concurrent_requests": 2 }
}
```

`0.0.0.0:40233` 配合容器端口映射。`research.md` 顶部的 `max_concurrent_workers` 设为本次允许使用的 GPU 数量；`max_parallel_evaluations` 保持 `null`，默认跟随 Worker 上限。

在 Pi 中选好模型与 thinking，提交人工修改后的配置，然后使用：

| 命令 | 用途 |
| --- | --- |
| `/evoresearch check` | 检查准备结果，不运行模型或训练 |
| `/evoresearch start` | 开始研究并自动 attach；也可加载已停止的研究 |
| `/evoresearch view` | 查看 TUI 中的 Agent、候选和结果 |
| `/evoresearch dashboard` | 获取网页地址，查看曲线、结果和对话 |
| `/evoresearch attach [research_id]` | 新开 Pi 后连接已有研究 |
| `/evoresearch pause` / `resume` | 暂停／恢复新 proposal；已接受的 Worker 继续运行 |
| `/evoresearch stop` | 停止角色和实验，保留记录 |

先 `check`，再 `start`。TUI 中选中 Researcher 后按 Enter 查看对话，再按 Enter 输入；Esc 返回。Dashboard 也可向 Researcher 发消息。结束时先执行 `stop`，再退出 Pi。

更多细节见 [命令参考](../docs/cn/COMMANDS.md) 和 [配置说明](../docs/cn/CONFIGURATION.md)。

## 非 Docker 安装：清理旧 SQLite

仅此前直接安装、升级后需要丢弃旧数据时使用。先停止所有研究并退出 Pi，再执行：

```sh
evo_agent_dir="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
rm -f -- "$evo_agent_dir/evoresearch/state.sqlite" \
  "$evo_agent_dir/evoresearch/state.sqlite-wal" \
  "$evo_agent_dir/evoresearch/state.sqlite-shm"
```

这会清空该 Pi 目录下所有项目的研究数据库，不删除项目文件、Git 分支或原生会话。
