# 配置与请求调度

当前实现使用下列配置协议。全局／项目配置只管理模型调用与上下文策略；Worker 数量、研究停止条件和任务执行限制属于搜索任务 YAML。

## 两级配置

| 文件 | 用途 |
|---|---|
| `~/.pi/agent/evoresearch/config.json` | 全局默认值 |
| `<repo>/.pi/evoresearch.json` | 项目覆盖项；repo 取任务声明的绝对路径 |

如果设置了 `PI_CODING_AGENT_DIR`，全局配置位于该目录下的 `evoresearch/config.json`。

普通字段按“内置默认→全局→项目”合并。认证仍走 Pi，不保存密钥。任务限额单独写入 research.md，不在这里设置。

全局 llm.max_concurrent_requests 限制共用该全局目录的全部研究；项目同名项限制每项研究，实际请求同时受两者约束。项目不能提高全局总上限，未设置项目限制时允许竞争共享额度，不预留独占槽位。

## 配置示例

下面的模型标识需替换为 Pi 实际可用的 provider/model：

```json
{
  "llm": { "max_concurrent_requests": 4, "request_timeout_seconds": 600 },
  "roles": {
    "researcher": { "model": "provider/research-model", "thinking": "high" },
    "worker": { "model": "provider/coding-model", "thinking": "medium" },
    "reviewer": { "model": "provider/review-model", "thinking": "high" }
  },
  "context": {
    "researcher": {
      "compact_at": 0.7,
      "summary_tokens": 12000,
      "keep_recent_tokens": 20000
    },
    "worker_inheritance": { "summary_tokens": 12000 }
  }
}
```

无需重复配置 API：角色直接读取 Pi 的 `auth.json`、`models.json`、环境变量及可发现插件注册的 provider，遵循 Pi 的 agent 目录设置，不把密钥复制到研究数据库。[Pi 自定义模型配置](https://github.com/earendil-works/pi/blob/v0.85.1/packages/coding-agent/docs/models.md)

`roles` 可以完全省略。model/thinking 各字段按“角色显式配置 → 当前连接的 Pi 选择 → Pi 持久默认值”取值。角色显式 model 或当前宿主选择不可用时会报错；未作显式选择时由 Pi 自己解析持久默认值，包括 Pi 对失效默认模型的回退行为。

连接研究后，在宿主 Pi TUI 使用 `/model` 或切换 thinking，未显式配置的角色会跟随；attach 也会同步宿主当前选择。已有请求正常结束，下一次调用（含工具之后的下一轮、摘要及后续新角色）采用新值，不需要 refresh。显式角色配置不被覆盖。detach 后研究保留最后一次同步的选择。普通助手遵循 pi-subagents 的模型设置，缺省在创建时继承调用角色；已运行的独立助手不强制切换。

实际采用的模型/thinking写入Pi原生会话和角色状态；摘要预算随模型窗口调整。框架显式配置与Pi选择分开保存，避免把继承值误当成用户覆盖项。

context.researcher 管理 Researcher 的特殊 compact：达到阈值后保留近期对话，保护实验信息并压缩早期讨论；手动和溢出压缩也用这套策略。Reviewer仅初始化复用此策略及预算，之后使用普通Pi compact，配置在派发时固定。Worker 仅首次继承使用 worker_inheritance；后续使用普通 Pi compact 设置。摘要与近期原文预算需适应实际模型窗口，不能挤掉任务、受保护事实及输出空间。详见 [CONTEXT.md](CONTEXT.md)。

## 任务数量与 LLM 并发分开

| 限制 | 唯一来源与语义 |
|---|---|
| LLM 并发 | 配置中的 llm.max_concurrent_requests；只在模型响应流进行时占用 |
| 同时在途的 Worker 数 | 任务 YAML 的可选 max_workers；从接受 proposal 到终态计数 |
| 总 proposal／接收时间预算 | 任务 YAML 的可选 max_proposals、max_walltime |
| 任务特定执行限制 | 任务 YAML 的可选 `max_parallel_evaluations` 限制正式实验并行数，`evaluation_timeout_seconds` 限制单次执行时间（不含排队）；硬件安排写入任务正文 |

max_workers、max_proposals、max_walltime 省略／null即不限制，已设置条件任一达到就阻止新proposal。max_workers达到后等空位；总数或时间预算到限走pause并通知Researcher，已经接受的Worker继续收尾。

Reviewer 不另设驻留数量上限：每个 Worker 同时最多一个活动审查，请求受共享 LLM 上限控制。长 shell、等待审查或助手时不占 LLM 槽；已达到 max_workers 时仍需等待 Worker 完成，不能只凭 API 空位接受新 proposal。

调度覆盖三个角色、普通／特殊摘要及 pi-subagents 的受管理 Pi provider 请求。第三方插件直接用其他 SDK/HTTP 请求模型时，需接入调度接口才能计入。

`LLMScheduler` 是框架自己的请求排队器。全局上限为4、某项 Research 的上限为2时，该研究最多同时请求2次，全部研究合计最多4次。空位出现后，优先给较久未获得机会的 Research，再在该 Research 内选择较久未获得机会的请求来源。来源对应具体角色实例，其 Subagent 共享这个来源；同一来源按入队时间执行。Reviewer 没有额外优先级，也不会打断已经开始的 Worker 请求。

硬件资源通过任务正文和委派内容协调。领域准备指南指导准备 skill 确认实际资源，将规则写入 research.md；Researcher 在 assignment 中指定设备、线程或其他执行安排，Worker 自行在 Bash 中落实。框架不发现、预约或强制限制 CPU/GPU，也不自动设置 CUDA_VISIBLE_DEVICES。

LLMScheduler、任务数量预算和实验进程管理继续由代码负责。实验命令仍由 Worker 通过 `bash({command, evaluation: true})` 执行；代码分配 run 编号与目录，记录退出状态并负责托管进程清理。

正式实验满额时按请求提交顺序等待，Worker 无需重试。执行开始后才计时；原生 `bash.timeout` 与任务执行超时同时存在时取较小值。`pause` 不阻止已派发 Worker 排队或执行实验。

## 修改与恢复

`/evoresearch config` 查看已应用的有效值、来源与角色模型；`config reload` 更新当前研究的框架配置，`config reload --global` 明确更新共享 LLM 上限及全局默认。文件修改不自动生效，也不能借 reload 改变任务预算。

降低 LLM 上限只影响后续领取，不强杀活动请求。请求超时从实际开始计时，排队不计入，每次请求启动时固定。通过 config reload 修改的显式角色配置和 context 用于新角色；已派发 Worker 及其 Reviewer 保留这些显式配置，Researcher 在下次 refresh 后采用。上述 /model 同步是独立路径，未配置字段在现有角色中也会跟随。

有效配置与更新记录存 SQLite，恢复时复用并核对活动请求，不把并发计数清零。任务 YAML 的冻结值和预算调整另有来源记录；界面区分“框架配置”和“任务限制”。恢复行为见[存储](STORAGE.md#退出与恢复)。

任务限制需显式用 `/evoresearch resume <task.md>` 应用并恢复；不带文件的 resume 保留原限制。它只允许修改限制，不修改目标、baseline、proposal 策略或评估方法，也不清零已用预算。任务文件可先编辑后传入，不需要为了更新限制重新测量 baseline 或满足启动时的干净工作区检查。
