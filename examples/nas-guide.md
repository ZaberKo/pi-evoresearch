# PyTorch 训练与推理优化：快速上手

目标：降低推理延迟，同时改善项目任务指标。

## 1. 用 Docker 启动

Pi 没有对 Agent 操作进行权限管理，Agent 拥有运行用户的完整权限，可能误删或修改项目之外的内容。建议在 Docker 中运行，以限制影响范围；也方便通过镜像统一管理 Pi 及相关插件的运行环境。

以下以 Linux + NVIDIA GPU 为例，宿主机需安装 Docker、NVIDIA 驱动和 [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/install-guide.html)。

如果是华为NPU, 将 [Dockerfile](../docker/Dockerfile) 的base image修改为诸如 `FROM ascendai/torch-npu:2.12.0.post2-cann9.1.0-910b-ubuntu22.04-py3.12` 这类镜像即可.

在本插件仓库根目录，以项目文件所属的非 root 用户构建，匹配容器的文件权限：

```sh
docker build --pull --no-cache -f docker/Dockerfile -t pi-evoresearch:dev \
  --build-arg USER_UID="$(id -u)" \
  --build-arg USER_GID="$(id -g)" .
```

将路径换成要优化的完整 Git 仓库，启动容器并进入 Bash：

```sh
docker run -it --init --name evo-nas \
  --gpus all \
  -v "/absolute/path/to/your-pytorch-project:/workspace" \
  -p 127.0.0.1:40233:40233 \
  pi-evoresearch:dev
```

在 Bash 中配置 Git 用户名/邮箱，并准备好 uv `.venv` 和依赖，再运行 `pi`；镜像不预装 PyTorch。首次在 Pi 中用 `/login zai` 登录 Z.ai。项目文件保存在宿主机，Pi 登录与研究数据库保存在 Docker 自动创建的匿名卷中。

## 2. 准备项目

以下示例展示如何传入 domain knowledge，以及如何指定可用 GPU。示例领域指南已打包到容器中，路径为 `/opt/pi-evoresearch/examples/domain-preparation-guide/pytorch-training-optimization`。请按项目需求调整目标、领域指南和 GPU 安排。

例如只允许使用 GPU 0、2，在项目根目录的 Pi 普通输入框中输入：

```text
/skill:prepare-evoresearch

Prepare this project with domain knowledge from /opt/pi-evoresearch/examples/domain-preparation-guide/pytorch-training-optimization.
Reduce inference latency while improving the project's task metric.
Use uv (.venv is already configured with all packages installed); use only GPUs 0 and 2 and set max_concurrent_workers to 2.
Each run must use exactly one idle GPU from this set. Wait for a GPU to become available if neither is idle; do not share a GPU between concurrent runs.
```

也可以指定延迟约束，例如要求推理延迟不超过原始 baseline 的 75%，同时改善项目任务指标：

```text
/skill:prepare-evoresearch

Prepare this project with domain knowledge from /opt/pi-evoresearch/examples/domain-preparation-guide/pytorch-training-optimization.
Improve the project's task metric subject to inference latency being <= 75% of the original baseline.
Use uv (.venv is already configured with all packages installed); use only GPUs 0 and 2 and set max_concurrent_workers to 2.
Each run must use exactly one idle GPU from this set. Wait for a GPU to become available if neither is idle; do not share a GPU between concurrent runs.
```

允许使用全部 GPU 时，可将设备范围改为 `use all GPUs on this node and set max_concurrent_workers to the GPU count`，仍要求每个 run 只使用一张空闲 GPU。

准备阶段会生成任务文件、测量 baseline 并提交准备分支。

## 3. 配置 evoresearch 并开始研究

以下以 GLM-5.3 为例配置角色模型、LLM 请求并发和上下文压缩。GLM-5.3 API 通常提供的并发额度较少，因此示例将 `llm.max_concurrent_requests` 设为 2，以避免触发限流和 HTTP 429 等报错；实际值应按账号的 API 并发额度调整。使用 DeepSeek 时，不需要设置过小的 LLM 并发上限，可根据服务限流和实际需求提高此值。LLM 请求并发与上一节的 GPU/run 并发分别配置。

**建议在约 256K tokens 上下文时触发 compact，以改善长会话中的模型效果；使用 DeepSeek 时也保留这个压缩目标。** 触发点为 `contextWindow - reserveTokens`。下面的 GLM 示例按 1,000,000 tokens 的窗口计算，设置 `reserveTokens: 744000`；更换模型时，按 Pi 中该模型的实际窗口重新计算 `reserveTokens`。

`reserveTokens` 不限制摘要输出；三个角色的摘要请求均使用本次实际模型的输出上限，`keepRecentTokens` 设置压缩后保留的近期原始对话范围。

将以下字段合并到项目 `.pi/evoresearch/config.jsonc`，保留其他配置：

```jsonc
{
  "dashboard": { "host": "0.0.0.0", "port": 40233 },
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
      }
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
| `/evoresearch migrate-db` | 备份并升级研究数据库 |
| `/evoresearch start [user_prompt]` | 新建研究或从已停止的研究派生，可附本次启动的用户输入 |
| `/evoresearch attach [research_id]` | 选择当前工作区的研究，或指定 ID 跳过菜单。两种方式都要求本地研究目录存在 |
| `/evoresearch detach` | 断开当前 Pi 的连接，后台研究继续运行 |
| `/evoresearch view` | 打开已连接研究的 TUI |
| `/evoresearch dashboard` | 启动或复用已连接研究的网页服务，输出完整访问链接 |
| `/evoresearch pause` | 暂停所有 Agent 的新模型请求；当前请求、工具和实验可完成 |
| `/evoresearch resume` | 恢复暂停的研究和当前 API 等待角色；故障 Researcher 重新打开原会话 |
| `/evoresearch stop` | 停止角色和托管实验，保存记录，Pi 保持运行 |
| `/evoresearch clean` | 永久清理所选研究的本地文件和 Git 数据，清理后无法再连接或派生 |

Docker 中将 `dashboard` 给出的完整 HTTPS 链接复制到宿主机浏览器。默认自签名证书会显示浏览器警告；可在全局配置中用 `dashboard.tls` 指定受信任的证书和私钥。

TUI 中选中 Researcher，按 Enter 查看对话，再按 Enter 开启输入；Esc 返回。也可通过 Dashboard 发消息。在 Researcher 输入框使用 `/compact` 可附加摘要要求。

## 5. 更新与数据库

更新前，用旧版 EvoResearch 停止共用数据库的所有研究，并退出其他使用该库的 Pi。更换容器时，沿用原来的 Pi 状态卷和项目挂载路径。

启动更新后的 Pi 后，若提示升级数据库，运行 `/evoresearch migrate-db`，再连接或开始研究。如果提示没有迁移路径，又想从空库开始，可以退出 Pi 并备份后移走或删除旧库。[数据库迁移](../docs/cn/DATABASE.md#数据库迁移)
