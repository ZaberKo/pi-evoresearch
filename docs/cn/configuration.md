# 配置与请求调度

[文档入口](README.md) · [任务限制](tasks.md) · [上下文设计](context.md)

框架配置管理模型调用、上下文策略和 worktree 回收。任务 YAML 管理 Worker 数量、研究预算和实验限制。两者都只作用于单项 Research，没有跨 Research 共享的 LLM 并发上限。

## 配置来源与默认值

按“内置默认值 → 用户级配置 → 项目配置”逐层合并：

| 文件                                                                   | 用途                                                         |
| ---------------------------------------------------------------------- | ------------------------------------------------------------ |
| `~/.pi/agent/evoresearch/config.json` 或 `config.jsonc`                | 为每项研究提供用户级默认值                                   |
| `<repo>/.pi/evoresearch/config.json` 或 `.pi/evoresearch/config.jsonc` | 目标项目的覆盖项，仓库根目录在启动时根据 Pi 当前工作目录确定 |

同一位置只保留一个文件。`.jsonc` 可以写 `//`、`/* */` 注释和尾随逗号；`.json` 不能带注释。设置 `PI_CODING_AGENT_DIR` 后，全局文件位于该目录的 `evoresearch/config.jsonc` 或 `config.json`。未知字段会报错。带字段说明的参考文件见 [example_config.jsonc](../../examples/example_config.jsonc)。准备项目时，技能会把 `roles` 整段注释掉的一份写到 `.pi/evoresearch/config.jsonc`。

| 配置字段                                           | 内置默认    | 含义                                                                |
| -------------------------------------------------- | ----------- | ------------------------------------------------------------------- |
| `dashboard.host`                                   | `127.0.0.1` | Dashboard 监听 IP 或解析到本机的域名；`0.0.0.0` / `::` 监听所有网卡 |
| `dashboard.port`                                   | `40233`     | 监听端口，`0` 表示由系统分配可用端口                                |
| `dashboard.tls`                                    | `null`      | 可选的 HTTPS 证书与私钥绝对路径；省略时自动生成进程内自签名证书     |
| `dashboard.strict_host_check`                      | `false`     | 开启后检查访问地址的主机名和端口                                   |
| `dashboard.basic_auth`                             | `null`      | 可选用户名与密码，启用后仍须通过 URL token 验证                     |
| `worktree_gc.enabled`                            | `true`      | 自动回收本研究已结束 Worker 的干净 worktree |
| `worktree_gc.keep_last`                          | `50`        | 按结束时间保留最近 N 个符合条件的 worktree，接受非负安全整数 |
| `llm.max_concurrent_requests`                      | `4`         | 每项研究同时进行的模型响应流数量；正安全整数或 `null`（不限并发）   |
| `llm.request_timeout_seconds`                      | `600`       | 每次请求实际开始后的秒数上限，不含排队                              |
| `roles.<role>.model`、`roles.<role>.thinkingLevel` | 不覆盖      | 分别继承研究启动时捕获的 Pi 模型和 thinking                         |
| `roles.<role>.compaction`                          | 不覆盖      | 沿用 Pi 原生字段，覆盖该角色的压缩设置                              |

项目配置可以提高或降低用户级的并发值。启动时合并后的配置保存在数据库 `config.effective`，来源保存在 `config.sources`；Dashboard 登录凭据不写入数据库。`dashboard` 按字段合并，`tls` 和 `basic_auth` 各自作为完整对象覆盖，`null` 可取消全局设置。

`worktree_gc` 按字段合并。每次 `start` 读取并保存本次设置，暂停、恢复和重新 attach 沿用原值。设置 `keep_last: 0` 时，所有符合条件的 worktree 都可以回收。设置 `enabled: false` 时全部保留。新研究独立计数，即使从旧研究派生也不会清理旧目录。详见[回收规则](storage.md#清理与备份)。

`llm.max_concurrent_requests` 省略时默认 `4`，显式设为 `null` 时不限制模型请求并发；`0`、负数和非整数无效。项目级 `null` 可以取消用户级并发上限，项目级正整数也可以覆盖用户级 `null`。例如：

```json
{
  "llm": { "max_concurrent_requests": null }
}
```

不限并发时仍记录活动请求，并执行请求超时、取消与故障清理；它不改变 provider 自身的 API 限额，也不取消任务的 Worker 和实验并发限制。

## 模型和 thinking 在启动时确定

`model` 与 `thinkingLevel` 各自按“角色显式配置 → 启动时冻结的 Pi 默认设置”解析：

- `/evoresearch start` 保存当时宿主 Pi 的模型和 thinking。
- 没有可用默认模型、且有角色未显式指定模型时，启动报错；不可用的显式模型也会报错。

冻结值存入 `config.pi_model_defaults`。每次 `start` 都重新保存框架配置、来源文件 hash 和 Pi 默认模型，包括从旧研究派生。运行期间的 `/model`、thinking 切换、pause/resume 和 refresh 沿用本次启动的快照。Dashboard 登录凭据只用于前台 Pi，读取规则见下文。

研究启动时捕获的模型默认值与角色覆盖只在创建会话时合并，不随宿主后续选择重复同步，也不轮询配置切换模型。角色插件通过 Pi 原生接口改变本会话模型时，仍由原生会话保存模型记录，定制摘要也使用会话当前的模型和 thinking。

模型名使用 Pi 可用的 `provider/model`。`thinkingLevel` 可选 `off/minimal/low/medium/high/xhigh/max`。凭据沿用 Pi 的 `auth.json`、`models.json`、环境变量和可发现插件 provider，不复制密钥进研究配置或数据库。

子 Agent 的模型和思考等级按以下优先级分别选择。调用参数 `model`、`effort` 优先，其次使用 Agent Markdown 中的设置，未指定时继承父会话。内置预设和 `research-explorer` 均不固定模型或思考等级。在 `subagents.json` 中设置[子 Agent 数量和递归深度上限](pi-subagents.md#配置)。

Shell 的 `shellPath`、`shellCommandPrefix` 属于 Pi 自身的 `settings.json`，不属于这里冻结的框架配置。文件位置及执行行为见[后台 Shell 配置](pi-background-bash.md#shell-配置和环境)。

## OpenAI 网页搜索

以下设置仅适用于可选插件 `pi-web-access`。不需要网页搜索时可以跳过本节。

`pi-web-access` 单独选择模型来调用 OpenAI 网页搜索并整理带引用的回答。即使 Agent 能正常对话，搜索也可能失败。例如，插件 0.48.0 和 0.49.0 可能自动选中 `gpt-6-luna-healthcare`，导致通过 ChatGPT 登录的账号收到 `400 model_not_found`。自动模式下，插件还可能改用 Exa，因此有搜索结果也不代表 OpenAI 搜索成功。

在运行 Pi 的环境中编辑 `~/.pi/agent/web-search.json`，使用 Docker 时请在容器内编辑。将 `openaiSearchModel` 设为账号可用且支持网页搜索的模型，保留已有的代理和 Fake-IP 等配置。下面的设置只影响 OpenAI 搜索，不改变各个 Agent 使用的模型。

```json
{
  "openaiSearchModel": "gpt-6-luna"
}
```

**验证配置**时，重启 Pi，让它用 `web_search` 搜索 Git 官方手册，指定 `provider: "openai"` 并省略 `model`。这样会使用配置中的模型，搜索失败时也不会切换到其他服务。检查工具返回的服务名是否为 `openai`，并确认有官方文档链接。

已加载旧配置的后台 Agent 会继续使用缓存，重启前台 Pi 或执行 `/evoresearch resume` 都不会刷新它们的配置。新启动的 Agent 会读取新配置。研究进行中，可让 Researcher 在调用 `web_search` 时同时指定 `provider: "openai"` 和 `model: "gpt-6-luna"`，仅覆盖当次搜索。

## 模型和联网工具的代理

如果访问模型 API 或搜索服务需要 HTTP 代理，请将 `<proxy-host>` 和 `<proxy-port>` 替换为代理主机和端口，然后在目标项目根目录执行以下命令。

```sh
export http_proxy="http://<proxy-host>:<proxy-port>"
export https_proxy="$http_proxy"
export NODE_USE_ENV_PROXY=1
pi
```

仅设置 `http_proxy` 和 `https_proxy` 时，即使前台 Pi 能联网，后台 Agent 仍可能直连。`NODE_USE_ENV_PROXY=1` 让 Node.js 主动使用环境变量中的代理设置。

> [!NOTE]
> 在 Node.js 26.13.0 上使用模拟接口验证时，后台的 OpenAI Responses 请求和 `pi-web-access` 的 OpenAI 搜索请求都经过了代理。在 Node.js 24.14.0 上，同样配置下的后台 OpenAI Responses 请求仍然直连。

`/evoresearch start` 启动的 Supervisor 会继承 Pi 的环境变量，之后启动的 Researcher、Worker 和 Reviewer 都从 Supervisor 继承。关闭终端不会清除这些变量，但代理服务需要保持运行。修改配置后，请从新环境启动 Pi 和新研究。`/evoresearch attach` 不会更新已有研究的环境。

EvoResearch 的本机控制请求始终直连，无需为它们设置 `NO_PROXY`。

## 按角色覆盖 Pi 压缩设置

三个角色分别支持 `roles.<role>.compaction`，字段与 Pi 原生设置一致。省略或 `{}` 表示继承 Pi 的 `~/.pi/agent/settings.json` 和项目 `.pi/settings.json`；不是重新应用框架默认值。Pi 未配置时的默认值为 `enabled: true`、`reserveTokens: 16384`、`keepRecentTokens: 20000`。

```jsonc
{
  "roles": {
    "researcher": {
      "compaction": {
        "reserveTokens": 32768,
        "keepRecentTokens": 20000,
      },
    },
    "worker": {
      "compaction": {},
    },
    "reviewer": { "compaction": {} },
  },
}
```

框架全局和项目配置先按角色、字段合并。创建角色时，再将其覆盖项合并到该角色内存中的 Pi 项目设置，保留未覆盖的字段，不写回磁盘。解析优先级沿用 Pi；如果继承的 Pi 配置已有模型专属预算，它仍优先于普通预算。

`enabled` 必须为布尔值；`reserveTokens`、`keepRecentTokens` 与模型专属的两个 token 字段接受非负安全整数。`enabled: false` 仅关闭自动压缩，不跳过初始化摘要、显式 compact 或 refresh。`reserveTokens` 控制自动压缩触发点，不限制摘要请求的输出。

Researcher 的自动、手动和溢出压缩仍生成研究专用摘要，compact 保留近期原文、refresh 不继承尾部。摘要请求沿用 Pi 的模型输出上限。Reviewer 对固定派发快照的全部有效上下文（包含近期对话）生成摘要，采用相同规则；另外附上的近期消息使用 Pi 的 `keepRecentTokens` 切分边界，完整保留会话中记录的文本，包括超过 2,000 字符的工具结果。初始化为独立会话加 XML 参考材料，不创建 compaction，后续压缩才采用原生 Pi compact。Worker 首次继承摘要也使用实际模型的输出上限，不保留父对话尾部；从 baseline 开始不生成继承摘要。

Reviewer 的 `keepRecentTokens` 只控制附带的近期摘录，摘要覆盖全部有效上下文。三个角色直接向 Pi 发送待摘要内容，沿用实际摘要模型的输出上限，由 Pi 按请求的剩余上下文容量调整。框架不另设输入预算、递归分片或摘要输出预算；Reviewer 首次输入也交给 Pi 处理容量，不提前估算拒绝或截断。

专用摘要输出还受实际模型输出上限和可用窗口约束，不能保证写满预算；程序追加的文件引用及在途 Worker 信息不计入模型生成预算。完整工具交互校验仍保留，请求的窗口限制由 Pi 处理。具体上下文构成见[上下文设计](context.md)。

框架只冻结角色覆盖项；未覆盖的 Pi 设置在各角色会话创建时读取，当前会话使用自己的内存副本。这与启动时冻结的模型/thinking 默认值不同。

## 三种容量限制

| 限制             | 来源                               | 占用与释放                                           |
| ---------------- | ---------------------------------- | ---------------------------------------------------- |
| 角色与子 Agent 的模型请求并发 | 配置 `llm.max_concurrent_requests` | 对话和摘要响应期间占用，结束后释放                     |
| 在途 Worker 数量 | 任务 `max_concurrent_workers`      | 从接受 proposal 到 Worker 进入终态且相关进程清理完成。默认 8   |
| 正式实验并行数   | 任务 `max_parallel_evaluations`    | 实际执行期间占用；省略或为 `null` 时沿用 Worker 上限 |

等待 shell、Reviewer 或助手结果不会持续占用模型槽，但 Worker 仍然在途。Reviewer 不另设驻留数量上限，每个 Worker 同时最多一个活动审查。正式实验满额时按接纳顺序等待；pause 阻止角色及其子 Agent 的新对话和摘要请求，已接纳的实验工具和后台任务仍可运行或完成。`api_error` Worker 仍占原 Worker 名额，Reviewer 不另占一个 Worker 名额。

`max_proposals` 和 `max_walltime` 控制是否还能接受新 proposal，不负责取消已有 Worker。任务所有限制见[任务约定](tasks.md)。硬件安排写在任务和 assignment，由 Worker 在命令中执行；框架不自动发现或预约 GPU，也不设置设备环境变量。

## LLM 调度范围

每个研究的 Supervisor 在内存中统一分配 LLM 请求名额。限额包含 Researcher、Worker、Reviewer 及其子 Agent 的对话和摘要请求。Pi 的缓存预热和插件自行发起的请求走各自的原生流程。

名额已满时，新请求排队，已经开始的请求不会被抢占。每次有空位时，按以下顺序分配。

1. 优先处理 Reviewer，其次是 Worker，最后是 Researcher。子 Agent 沿用所属角色的优先级。
2. 同级角色实例轮流获得名额。优先选择最久没有获得名额的实例，同等条件下按入队顺序选择。
3. 同一实例内，子 Agent 优先于主 Agent。所有层级的子 Agent 按创建顺序从新到旧处理，追问不改变顺序。同一会话内的请求按入队顺序处理。

等待时间不会提升优先级。高优先级请求持续排队时，Researcher 处理用户消息也可能延迟。

对话、初始化摘要和三个角色的压缩摘要都使用 Pi 会话的 retry 设置与原生错误分类。Pi 不再重试的模型请求错误进入 api_error，保留原会话和后台任务；用户 resume 后继续原模型操作，重新使用 Pi 原生重试预算，不增加一套框架重试次数或退避策略。已经开始的摘要和压缩继续原操作。Researcher 的 API 错误或内部故障全局暂停，Worker／Reviewer 单独错误只报告，不根据 429 等错误文字推断所有 provider 的状态。上下文溢出仍由 Pi 原生处理；取消、存储和调度基础设施故障不归入 API 等待。

如果角色与 Supervisor 通信失败，无法申请或归还名额，该角色会停止发起新请求、取消在途请求并收尾。此类故障不会触发模型 API 重试。已返回的内容、原始错误和用量会保留。Supervisor 确认角色进程退出后会收回剩余名额。

请求超时会先发出取消信号；provider 若在取消后 5 秒仍未结束，runner 报告角色失败，由 Supervisor 关闭该角色并执行进程退出期限。传输实际结束或拥有者确认退出前保留请求槽，不把“已请求取消”当作“已释放”。已有后台实验是否停止取决于其所属 Worker 是否发生内部故障；API 等待不终止实验。Researcher 出错会暂停三个角色的新对话和摘要请求，但不连带终止正常 Worker 的当前工具或实验。

例如两项 Research 都设置上限 4，它们可以各有 4 个活动请求。即使共用用户级 SQLite，也不存在一个总额度 4。

第三方插件直接使用其他 SDK/HTTP 调模型，不会自动进入该调度器。长 shell 的超时由进程管理负责；正式实验同时受到 `background_bash.timeout` 和任务 `evaluation_timeout_seconds` 限制，取较小值，执行开始后才计时。

## 配置快照与生效时机

每次 `start` 时，数据库保存合并后的有效配置，以及各来源文件的路径、作用域和 hash。两种 Settings 的角色、LLM 设置和配置来源来自启动快照。TUI 的 Dashboard 一栏显示本次 attach 读取并合并后的配置；网页同时显示当前 server 的实际地址。

所有角色使用本次启动的研究配置，包括之后启动的 Worker、Reviewer。要应用修改后的角色或 LLM 配置，先停止当前研究，再用 `start` 从旧研究派生或新建独立研究。旧研究仍可用原配置查看和回放。

框架配置与任务 YAML 中的预算限制分开。`resume` 读取 `research.md`，限制有变化时更新任务限制，但不重新读取框架配置；`pause` 也不会重新加载配置。

更新任务限制时，启动原文保持不变，当前限制及其变更来源另存数据库。`resume` 不清零已用预算。配置和存储字段见[数据库设计](database.md)，命令语义见[人工命令](commands.md)。

实现入口：[config/index.ts](../../src/config/index.ts)、[llm/request.ts](../../src/llm/request.ts)、[pi/context.ts](../../src/pi/context.ts)。

## Dashboard 地址

`dashboard` 可以省略或设为 `{}`，默认使用 `https://127.0.0.1:40233`。Dashboard 始终使用 HTTPS；默认自签名证书仅在当前 Pi 进程内保存，浏览器首次访问会显示证书警告。跳过警告能加密流量，但不能防止主动冒充服务器；局域网访问应配置受浏览器信任的证书。

例如 `.pi/evoresearch/config.json`：

```json
{
  "dashboard": {
    "host": "127.0.0.1",
    "port": 40233
  }
}
```

也可在用户级 `~/.pi/agent/evoresearch/config.json`（或 `.jsonc`）中提供证书，供该用户启动的 Dashboard 使用；项目配置可以覆盖它：

```json
{
  "dashboard": {
    "tls": {
      "cert_path": "/absolute/path/to/dashboard.crt",
      "key_path": "/absolute/path/to/dashboard.key"
    }
  }
}
```

证书需覆盖浏览器实际访问的主机名或 IP；私钥文件只应由运行 Pi 的用户读取。设置 `dashboard.tls: null` 可在项目级覆盖全局证书，重新使用自动生成的自签名证书。

Pi 在建立新连接时读取全局与目标项目的配置文件，按默认值 → 全局 → 项目合并，保存本次 attachment 的 `dashboard` 设置。新启动的 Pi 在 attach 时读取当前设置，适用于运行中、暂停中和已停止的研究。TUI 和之后创建的 Dashboard server 共用这份设置。重复执行 `dashboard` 复用同一个 server 和 URL。也可以在当前 Pi 里先 detach，再 attach 并打开 dashboard 来应用修改。Pi 的 `/reload`、pause/resume 以及同一连接转为只读时都保留这份设置。若配置端口已占用，改用系统分配端口。Supervisor 内部 API 始终使用随机回环端口。

`host` 填裸 IP 或主机名，例如 `"research.example.com"`，不带 `https://`、端口或路径。域名必须解析到本机可监听的地址；它不会替你创建 DNS 记录、申请证书或配置反向代理。默认自签名证书包含配置的域名；自备证书也应覆盖该域名。

`strict_host_check` 默认关闭，浏览器可以通过不同端口的 SSH 转发或通过反向代理访问。设为 `true` 后，浏览器访问地址的主机名或 IP 必须匹配配置值或实际监听地址，端口必须匹配实际监听端口。监听所有网卡时，也接受本机网卡 IP。该设置独立于证书配置。通过反向代理访问时，保留浏览器发送的 Host 请求头，以便 Dashboard 核对浏览器请求的来源。

可选的额外浏览器登录：

```json
{
  "dashboard": {
    "basic_auth": { "username": "research", "password": "your-password" }
  }
}
```

省略或设为 `null` 时关闭。启用后，浏览器通过原生登录框提供用户名与密码，API 仍要求链接中的 token；两者缺一不可。网页 token 始终由 `X-Evoresearch-Token` 请求头发送，Basic Auth 使用浏览器原生的 `Authorization` 请求头，Supervisor 内部认证不变。凭据只保留在配置文件和当前 Pi 的内存中，不复制到 SQLite、历史 events 或页面数据；Settings 仅显示是否启用。配置文件应只允许受信任的本机用户读取。

运行中和已停止研究都使用相同的网页服务生命周期：stop、detach、切换 attachment 或退出 Pi 会关闭服务；stop 后可再次执行 `dashboard` 打开只读网页。应使用命令返回的实际链接。监听所有网卡时，本机链接仍使用回环地址；从其他设备访问时改为该主机的局域网 IP，并保留原始认证 fragment。浏览器来源和 token 校验仍然生效。

宿主连接支持本机 IPv4、IPv6 回环及本机网卡地址；不会连接任意远端地址。使用 `0.0.0.0` / `::` 监听时，本机链接分别使用 `127.0.0.1` / `[::1]`。局域网 HTTPS 页面也支持发送消息、暂停、恢复和 `/compact`，仍需认证并通过浏览器来源校验。
