# PyTorch 训练与推理优化：快速上手

使用 [pytorch-training-optimization 领域指南](examples/domain-preparation-guide/pytorch-training-optimization/PREPARE.md)，将推理延迟降到原始 baseline 的 **75% 或以下**，同时改善任务指标。

## 1. 用 Docker 启动环境

当前 Pi 运行方式没有工具执行沙盒，也不逐次审批命令，属于 **YOLO 模式**，推荐在 Docker 中运行。只挂载研究需要的目录；**可写挂载的项目仍会被 Agent 真实修改**。

以下以 Linux + NVIDIA GPU 为例，宿主机需安装 Docker、NVIDIA 驱动和 [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/install-guide.html)。

在宿主机构建镜像：

```sh
cd /home/zaber/workspace/pi-evoresearch
docker build -f docker/Dockerfile -t pi-evoresearch:dev .
```

镜像已安装 Pi、pi-subagents、pi-web-access、pi-powerline-footer、pi-evoresearch 和 uv 等工具。挂载要优化的完整 Git 仓库：

```sh
docker run -d --init --name evo-nas \
  --gpus all \
  -v "/absolute/path/to/your-pytorch-project:/workspace" \
  -v pi-evoresearch-state:/home/pi/.pi \
  -p 127.0.0.1:40233:40233 \
  pi-evoresearch:dev sleep infinity
```

项目在容器内为 `/workspace`；命名 volume 保存 Pi 配置、登录和研究记录。容器在后台保持运行，`--init` 负责回收退出的子进程。外部数据可额外挂载 `-v "/host/dataset:/datasets:ro"`。

确认 GPU、容器内 PyTorch 环境和 Git 用户名/邮箱已配置，再打开 Pi：

```sh
docker exec evo-nas nvidia-smi
docker exec -it evo-nas bash -ic 'exec pi'
```

退出 Pi 后研究和容器继续运行；再次执行最后一条命令打开新的 Pi，再用 `/evoresearch attach` 连接。需要容器 shell 时使用 `docker exec -it evo-nas bash`。首次通过 `/login` 或 provider 支持的凭据方式配置模型。下文假设 `.venv` 已在**容器内**配置好；宿主机虚拟环境不一定能直接复用。镜像默认 UID/GID 为 1000，挂载权限或旧 volume 的插件更新问题见 [Docker 说明](docker/README.md)。

## 2. 清空旧 SQLite（新版本evoresearch不兼容）

仅升级清理旧数据时执行：先对该 volume 中所有运行研究执行 `/evoresearch stop`，退出 Pi，再在**宿主机终端**停止容器后清理：

```sh
docker stop evo-nas
docker run --rm \
  -v pi-evoresearch-state:/home/pi/.pi \
  pi-evoresearch:dev bash -ic \
  'rm -f -- ~/.pi/agent/evoresearch/state.sqlite ~/.pi/agent/evoresearch/state.sqlite-wal ~/.pi/agent/evoresearch/state.sqlite-shm'
docker start evo-nas
docker exec -it evo-nas bash -ic 'exec pi'
```

这会清空该 volume 中**所有项目的研究记录**，不删除项目文件、分支或原生会话。日常启动不需要清理；重新 prepare 时，技能会另行询问旧 worktree、分支和 baseline 的清理。

如果要删除的是此前直接在宿主机运行 Pi 留下的数据库，先 stop 这些研究，再在宿主机执行：

```sh
evo_agent_dir="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
rm -f -- "$evo_agent_dir/evoresearch/state.sqlite" \
  "$evo_agent_dir/evoresearch/state.sqlite-wal" \
  "$evo_agent_dir/evoresearch/state.sqlite-shm"
```

## 3. 准备项目

在容器 `/workspace` 中的 Pi 输入以下 prompt。例如只用 GPU 0、2：

```text
/skill:prepare-evoresearch

Prepare this project with domain knowledge from /opt/pi-evoresearch/examples/domain-preparation-guide/pytorch-training-optimization.
Cut latency to ≤75% of the original baseline while improving the project's task metric.
Use uv (.venv is already configured with all packages installed); use only GPUs 0 and 2 and set max_concurrent_workers to 2.
```

使用全部 GPU 时，将最后一句的设备要求改为 `use all GPUs on this node and set max_concurrent_workers to the GPU count`。有额外的延迟口径、训练预算或数据路径要求，直接补充即可。

准备阶段会配置评估接口、生成 `research.md` 和 `research_spec.json`、实际测量 baseline，并提交准备分支；不会自动开始搜索。

## 4. 启动前配置

**GLM-5.3 可用的请求并发较少，因此建议设为 2**，避免多个 Agent 同时请求模型时触及并发限制。在准备生成的 `.pi/evoresearch/config.jsonc` 中修改对应字段：

```jsonc
{
  "dashboard_ip": "0.0.0.0",
  "dashboard_port": 40233,
  "llm": {
    "max_concurrent_requests": 2
  }
}
```

保留文件中其他需要的配置。`0.0.0.0:40233` 用于配合 Docker 端口映射，让宿主机浏览器访问 dashboard。

`research.md` 顶部的 **`max_concurrent_workers` 设为本次允许使用的 GPU 数量**：例如用两张卡就设 `2`。`max_parallel_evaluations` 保持 `null`，默认跟随 Worker 上限。模型请求并发和 GPU 实验并发是两个独立限制。

在 Pi 中选好模型与 thinking，并提交人工修改后的配置再启动。研究会保存启动时的框架配置和模型默认值，后续改文件或切换宿主模型不会自动更新已有研究。

## 5. 使用 /evoresearch

以下命令均在 **Pi 普通输入框**执行；在 view 中先按 Esc 返回。

| 命令 | 用途 |
| --- | --- |
| `/evoresearch check` | 检查准备结果，不调用模型或运行训练 |
| `/evoresearch start` | 开始搜索；已有停止记录时可选择加载旧进度 |
| `/evoresearch attach [research_id]` | 连接已有研究；不传 ID 时从当前项目列表选择 |
| `/evoresearch view` | 打开 TUI，查看 Agent 对话和 Population 结果 |
| `/evoresearch dashboard` | 获取网页链接，查看曲线、候选结果和会话 |
| `/evoresearch pause` | 暂停新 proposal；已接受的 Worker 继续运行 |
| `/evoresearch resume` | 恢复派发，不清零已用预算 |
| `/evoresearch stop` | 停止角色和托管实验，保留记录 |

准备好后先 `check`，再 `start`。TUI 中选 Researcher，Enter 打开会话，再按 Enter 启用输入；Ctrl+N 切换输入，Esc 返回。Dashboard 可直接向 Researcher 发消息，也支持 `/compact`；Worker 和 Reviewer 只读。

研究在后台运行，退出前台 Pi 不会停止。新开 Pi 后先 `attach`，再用 `view` 或 `dashboard` 查看和管理；未 attach 时这两个命令会报错提醒。`start` 成功后自动 attach。同项目不能重复启动研究；stop 后用 start 加载旧进度，不会自动重启旧 Worker 或继续训练。结束全部研究后可在宿主机运行 `docker stop evo-nas`；停止容器会终止其中的所有后台进程，重新启动容器不会自动续跑研究。

更多细节见 [命令参考](docs/cn/COMMANDS.md) 和 [配置说明](docs/cn/CONFIGURATION.md)。
