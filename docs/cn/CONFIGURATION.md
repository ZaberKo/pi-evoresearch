# 配置与请求调度

[文档入口](README.md) · [任务限制](TASKS.md) · [上下文设计](CONTEXT.md)

框架配置管理模型调用和上下文策略；任务 YAML 管理 Worker 数量、研究预算和实验限制。两者都只作用于单项 Research，没有跨 Research 共享的 LLM 并发上限。

## 配置来源与默认值

按“内置默认值 → 用户级配置 → 项目配置”逐层合并：

| 文件                                  | 用途                                |
| ------------------------------------- | ----------------------------------- |
| `~/.pi/agent/evoresearch/config.json` | 为每项研究提供用户级默认值          |
| `<repo>/.pi/evoresearch.json`         | 目标项目的覆盖项，repo 来自任务文件 |

设置 `PI_CODING_AGENT_DIR` 后，全局文件位于该目录的 `evoresearch/config.json`。运行时使用 `JSON.parse` 读取无注释 JSON，未知字段会报错；带注释的参考文件见 [evoresearch.config.jsonc](../../examples/evoresearch.config.jsonc)，复制时去掉注释。

| 配置字段                                             | 内置默认 | 含义                                                            |
| ---------------------------------------------------- | -------- | --------------------------------------------------------------- |
| `llm.max_concurrent_requests`                        | `4`      | 每项研究同时进行的模型响应流数量                                |
| `llm.request_timeout_seconds`                        | `600`    | 每次请求实际开始后的秒数上限，不含排队                          |
| `roles.researcher`、`roles.worker`、`roles.reviewer` | `{}`     | 可分别指定 `model` 和 `thinking`                                |
| `context.researcher.compact_at`                      | `0.7`    | Researcher 上下文占模型窗口的压缩触发比例，必须介于 0 和 1 之间 |
| `context.researcher.summary_tokens`                  | `12000`  | Researcher 历史摘要预算                                         |
| `context.researcher.keep_recent_tokens`              | `20000`  | compact 保留近期原文的预算                                      |
| `context.worker_inheritance.summary_tokens`          | `12000`  | 子 Worker 初次继承父会话时的摘要预算                            |

项目配置可以提高或降低用户级的并发值。合并后的配置保存在数据库 `config.effective`，来源保存在 `config.sources`。

## 模型和 thinking 在启动时确定

`model` 与 `thinking` 各自按“角色显式配置 → 启动时冻结的 Pi 默认设置”解析：

- `/evoresearch start` 保存当时宿主 Pi 的模型和 thinking。
- CLI 启动读取 Pi 的持久设置。
- 没有可用默认模型、且有角色未显式指定模型时，启动报错；不可用的显式模型也会报错。

冻结值存入 `config.pi_model_defaults`。之后的 `/model`、thinking 切换、attach、恢复和 config reload 都不修改它。显式角色配置仍可以通过 reload 更新，生效时间见下文。

模型名使用 Pi 可用的 `provider/model`。thinking 可选 `off/minimal/low/medium/high/xhigh/max`。凭据沿用 Pi 的 `auth.json`、`models.json`、环境变量和可发现插件 provider，不复制密钥进研究配置或数据库。

实际角色会话记录最终采用的模型；Research 顶层没有另一份 role_models。普通 Subagent 按 pi-subagents 的配置选模型，未指定时在创建时继承调用角色。

## 上下文参数作用于哪里

Researcher 的自动阈值压缩、手动 `/compact` 和溢出压缩共用定制机制。compact 总结较早内容并保留近期对话；refresh 总结全部可用旧上下文，不继承原文尾部。两者使用同一 summary 构建机制。

Reviewer **仅初始化继承时**借用 Researcher 的摘要和近期原文预算，以保留派发指令及其完整工具结果；后续压缩使用普通 Pi 机制。Worker **仅首次继承父 Worker 时**使用 `worker_inheritance`；后续也使用普通 Pi 压缩。

预算按实际模型窗口和输出空间收缩，不等于无条件生成或保留指定数量的 token。不同角色具体加载什么文件、事实和消息，见[上下文设计](CONTEXT.md)。

## 三种独立的容量限制

| 限制             | 来源                               | 占用与释放                           |
| ---------------- | ---------------------------------- | ------------------------------------ |
| 模型请求并发     | 配置 `llm.max_concurrent_requests` | 实际响应流进行时占用，结束后释放     |
| 在途 Worker 数量 | 任务 `max_workers`                 | 从 proposal 接受直到 Worker 进入终态 |
| 正式实验并行数   | 任务 `max_parallel_evaluations`    | 正式实验实际执行期间占用，排队不占用 |

等待 shell、Reviewer 或助手结果不会持续占用模型槽，但 Worker 仍然在途。Reviewer 不另设驻留数量上限，每个 Worker 同时最多一个活动审查。正式实验满额时按接纳顺序等待；`pause` 不阻止已有 Worker 继续排队和运行实验。

`max_proposals` 和 `max_walltime` 控制是否还能接受新 proposal，不负责取消已有 Worker。任务所有限制见[任务约定](TASKS.md)。硬件安排写在任务和 assignment，由 Worker 在命令中执行；框架不自动发现或预约 GPU，也不设置设备环境变量。

## LLM 调度范围

LLMScheduler 覆盖三个角色、摘要请求和 pi-subagents 经受管理 Pi provider 发出的请求。空位出现时，在本 Research 内选择较久未获机会的请求来源；来源对应角色实例，其 Subagent 共享该来源。同一来源按入队顺序执行，Reviewer 没有额外优先级。

例如两项 Research 都设置上限 4，它们可以各有 4 个活动请求。即使共用用户级 SQLite，也不存在一个总额度 4。

第三方插件直接使用其他 SDK/HTTP 调模型，不会自动进入该调度器。长 shell 的超时由进程管理负责；正式实验同时受到 `bash.timeout` 和任务 `evaluation_timeout_seconds` 限制，取较小值，执行开始后才计时。

## 修改配置何时生效

先修改文件，再执行 `/evoresearch config reload`；文件修改不自动生效。用 `/evoresearch config` 查看已应用值、来源和角色模型。

| 修改项                         | 生效时间                                                                       |
| ------------------------------ | ------------------------------------------------------------------------------ |
| LLM 并发上限                   | 后续领取请求名额时；降低上限不强杀活动请求                                     |
| 请求超时                       | 后续请求实际启动时；已启动请求保留原超时                                       |
| 显式角色模型/thinking、context | 之后创建或恢复的角色会话；不热改已创建会话，Researcher 可在下一次 refresh 采用 |
| 启动时 Pi 默认值               | 固定不变，reload 不重新捕获宿主选择                                            |
| 任务 YAML 限制                 | 不由 config reload 更新；使用 `resume <task.md>` 应用                          |

已经派发但尚未创建会话的 Worker，以及之后启动的 Reviewer，会读取当时的有效配置。Worker 不另存配置副本。重新连接研究复用已保存的有效配置，并核对活动请求，不把计数简单清零。

更新任务限制时，启动原文保持不变，当前限制及其变更来源另存数据库。`resume` 不清零已用预算。配置和存储字段见[数据库设计](DATABASE.md)，命令语义见[人工命令](COMMANDS.md)。

实现入口：[config/index.ts](../../src/config/index.ts)、[llm/index.ts](../../src/llm/index.ts)、[pi/context.ts](../../src/pi/context.ts)。
