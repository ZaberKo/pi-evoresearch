# PyTorch 训练与推理优化：快速上手

目标：将推理延迟降到原始 baseline 的 **75% 或以下**，同时改善项目任务指标。

## 1. 用 Docker 启动

Pi 会直接修改项目文件，建议在 Docker 中运行。以下以 Linux + NVIDIA GPU 为例，宿主机需安装 Docker、NVIDIA 驱动和 [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/install-guide.html)。

在本插件仓库根目录，以项目文件所属的非 root 用户构建，匹配容器的文件权限：

```sh
docker build --pull --no-cache -f docker/Dockerfile -t pi-evoresearch:dev \
  --build-arg USER_UID="$(id -u)" \
  --build-arg USER_GID="$(id -g)" .
```

将路径换成要优化的完整 Git 仓库，启动容器并进入 Pi：

```sh
docker run -it --init --name evo-nas \
  --gpus all \
  -v "/absolute/path/to/your-pytorch-project:/workspace" \
  -p 127.0.0.1:40233:40233 \
  pi-evoresearch:dev
```

首次用 `/login` 登录 Z.ai。项目需配置 Git 用户名/邮箱，并在容器内准备好 uv `.venv` 和依赖；镜像不预装 PyTorch。项目文件保存在宿主机，Pi 登录与研究记录保存在容器中。

## 2. 准备项目

在项目根目录的 Pi 普通输入框中输入，例如只用 GPU 0、2：

```text
/skill:prepare-evoresearch

Prepare this project with domain knowledge from /opt/pi-evoresearch/examples/domain-preparation-guide/pytorch-training-optimization.
Cut latency to ≤75% of the original baseline while improving the project's task metric.
Use uv (.venv is already configured with all packages installed); use only GPUs 0 and 2 and set max_concurrent_workers to 2.
```

领域指南已包含在镜像的上述路径中。使用全部 GPU 时，将设备要求改为 `use all GPUs on this node and set max_concurrent_workers to the GPU count`。

准备阶段会生成任务文件、测量 baseline 并提交准备分支。

## 3. 配置 GLM-5.3 并开始研究

**推荐模型请求并发设为 2，并在约 256K 上下文时自动压缩，以保持长会话性能。** Pi 的 `zai/glm-5.3` 窗口为 1,000,000 tokens；触发点为 `contextWindow - reserveTokens`，因此设置 `reserveTokens: 744000`。

将以下字段合并到项目 `.pi/evoresearch/config.jsonc`，保留其他配置：

```jsonc
{
  "dashboard_ip": "0.0.0.0",
  "dashboard_port": 40233,
  "llm": { "max_concurrent_requests": 2 },
  "roles": {
    "researcher": {
      "model": "zai/glm-5.3",
      "thinkingLevel": "max",
      "compaction": {
        "enabled": true,
        "reserveTokens": 744000,
        "keepRecentTokens": 32768
      }
    },
    "worker": {
      "model": "zai/glm-5.3",
      "thinkingLevel": "max",
      "compaction": {
        "enabled": true,
        "reserveTokens": 744000,
        "keepRecentTokens": 32768
      },
      "inheritance_summary_tokens": 16384
    },
    "reviewer": {
      "model": "zai/glm-5.3",
      "thinkingLevel": "max",
      "compaction": {
        "enabled": true,
        "reserveTokens": 744000,
        "keepRecentTokens": 32768
      }
    }
  }
}
```

`0.0.0.0:40233` 配合上方 Docker 端口映射。

启动研究：

```text
/evoresearch start
```

## 4. 常用命令

管理命令在普通 Pi 输入框执行；在面板中先按 Esc 返回。

| 命令 | 用途 |
| --- | --- |
| `/evoresearch` / `/evoresearch help` | 打开已连接研究的面板／显示帮助 |
| `/evoresearch check` | 检查准备结果 |
| `/evoresearch start` | 启动研究，或选择加载已停止的进度 |
| `/evoresearch attach [research_id]` | 无参数时选择当前项目的研究；传 ID 时直接连接 |
| `/evoresearch detach` | 断开当前 Pi 的连接，后台研究继续运行 |
| `/evoresearch view` | 打开已连接研究的 TUI |
| `/evoresearch dashboard` | 打开已连接研究的网页或输出完整访问链接 |
| `/evoresearch pause` | 暂停新 proposal；已接受及排队中的 Worker 继续执行 |
| `/evoresearch resume` | 恢复派发，或请求重建失败的 Researcher |
| `/evoresearch compact [researcher]` | 压缩 Researcher；忙时等待当前操作结束 |
| `/evoresearch config` | 已连接时查看保存的配置，未连接时查看当前文件配置 |
| `/evoresearch stop` | 停止角色和托管实验，保存记录，Pi 保持运行 |

Docker 中将 `dashboard` 给出的完整链接复制到宿主机浏览器。

TUI 中选中 Researcher，按 Enter 查看对话，再按 Enter 开启输入；Esc 返回。也可通过 Dashboard 发消息。在 Researcher 输入框使用 `/compact` 可附加摘要要求。

## 非 Docker 安装：清理旧 SQLite

仅升级后需要丢弃旧数据时使用。先停止所有研究并退出 Pi，再执行：

```sh
evo_agent_dir="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
rm -f -- "$evo_agent_dir/evoresearch/state.sqlite" \
  "$evo_agent_dir/evoresearch/state.sqlite-wal" \
  "$evo_agent_dir/evoresearch/state.sqlite-shm"
```

这会清空该 Pi 目录下所有项目的研究数据库，保留项目文件、Git 分支和原生会话。
