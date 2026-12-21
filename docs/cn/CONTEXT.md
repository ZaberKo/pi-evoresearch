# 三个 Agent 的上下文、compact 与 refresh

[文档目录](README.md) · [角色调用关系](ARCHITECTURE.md) · [工具](TOOLS.md)

三个角色分别持有 Pi 原生会话。这里区分三件事：system prompt 的规则、初始化带入的历史和任务信息、运行中新增的消息。数据库里存有某份数据，不代表程序会把它全部放进每个 Agent 的上下文。

## 公共基础

每个角色通过 Pi ResourceLoader 加载目标项目和用户启用的扩展、skills、模板和 provider。资源发现以研究主工作区为起点。Worker 和 Reviewer 的执行目录是该 Worker 的 worktree，Pi 自动加载的项目 `AGENTS.md` 来自研究主工作区当前检出的版本。角色仍可按需读取自己工作区内的文件。

Pi 构建基础 system prompt 和工具说明，框架追加各角色的英文规则。

- [researcher.md](../../src/roles/instructions/researcher.md)
- [worker.md](../../src/roles/instructions/worker.md)
- [reviewer.md](../../src/roles/instructions/reviewer.md)

角色 Markdown 规则是静态文件，文件树使用默认文件名。真实绝对路径和自定义任务文件名通过消息或 summary 提供，不由程序拼入角色规则文件。Worker 和 Reviewer 的初始化消息给出本 Worker 工作区内的任务/spec 路径，避免沿用 Researcher 所在原仓库的路径。

原生会话中可见的 custom message 在发送给模型时转换为 user 消息；这并不是来自真人的新指令。其框架来源、Worker 身份和消息内容会明确说明。工具结果仍是与 tool call 对应的原生 tool result。

### 摘要生成

Researcher compact/refresh、派生时选择从摘要继续、子 Worker 的继承摘要，以及 Reviewer 初始背景摘要，统一调用 Pi 公开的 `generateSummary()`。输入为当前有效上下文的原生消息；Pi 负责序列化历史、使用摘要专用 system、将材料放进 `<conversation>`，并附加原生摘要格式和已有摘要的更新要求。各用途的说明通过 `customInstructions` 追加到同一条 user 消息末尾的 `Additional focus`，不替换原生摘要 system。Worker 的说明将父任务定位为新 assignment 的历史背景；Reviewer 的说明将 Researcher 讨论定位为独立审查任务的参考。

摘要请求独立于 Agent 的工作请求，不改变角色日常使用的 system prompt。Worker / Reviewer 后续普通压缩继续使用 Pi 原生 `compact()`，包括其跨轮次切分处理。两条路径共用独立的 [summary-request](../../src/pi/summary-request.ts) 模块：沿用 ModelRuntime 的凭据和调度，保留 API 错误恢复、取消和逐次用量记录，并对无效摘要追加反馈。只有完整摘要及后续消息准备成功后才更新上下文；请求失败、取消或纠错耗尽都不保存不完整摘要。普通文本中的工具协议标记不属于结构化工具调用，原生摘要函数并不保证识别这类异常内容。

## 初始化一览

下表描述框架主动放入的上下文；Agent 后续自行读文件产生的工具结果不在此表内。

| 会话                            | 继承的历史                                                                  | 当前任务信息                                                         | 自动附加数据库事实         |
| ------------------------------- | --------------------------------------------------------------------------- | -------------------------------------------------------------------- | -------------------------- |
| 首次 Researcher                 | 无                                                                          | 任务 Markdown/spec 与 baseline 结果目录、仓库根、Research 目录       | 无 Worker 表、无任务全文   |
| 从 baseline 创建的 Worker       | 无父会话                                                                    | assignment 全文、Worker ID、分支、父提交、工作区、任务路径及实验目录 | 无全研究状态               |
| 从已完成 Worker 创建的子 Worker | 独立会话仅存父 Worker 当前有效上下文的摘要，不复制父原文                    | 与 baseline Worker 相同                                              | 无全研究状态               |
| 新建 Reviewer                   | 独立会话；派发时 Researcher 的摘要 + 近期对话文字摘录，包含最后派发工具批次 | assignment 全文、Worker ID、分支、父提交、待审提交、工作区及任务路径 | 不附研究状态总表或 inbox   |
| 复用 Reviewer                   | 自身当前保留的审查上下文                                                    | 与首次审查相同，改用 assignment.md 路径代替全文                      | 不附研究状态总表或 inbox   |
| refresh 后的 Researcher         | 原会话追加旧有效上下文的摘要                                                | 继续说明、任务与项目路径，可附 handoff                               | 当前尚未结束的 Worker 简表 |
| 从已停止研究派生的 Researcher   | 有来源对话时，新会话可从摘要或保存的原对话继续                              | 派生说明、本次可选输入、任务与项目路径，可附来源 handoff             | 可查询来源研究的历史记录   |
| API 恢复的角色                  | 原进程、原会话的有效上下文                                                  | 不新增 Continue 或初始化任务；Researcher 可接收本次恢复状态通知      | 未交付通知按既有队列保存   |

三个角色都将当前任务和开始工作的说明合并为一条首次 user 消息，通过 Pi 原生 `prompt()` 写入和执行，不预先追加独立的任务消息。子 Worker 的继承摘要仍由 Pi compaction 承载，然后追加这一条当前任务消息。框架不自动恢复因内部故障退出的 Worker。API 错误保留原角色和会话，恢复时继续 Pi 原生请求，不追加启动输入。Researcher refresh 在同一会话内追加不保留旧对话原文的摘要。从已停止研究派生时，启动说明写入新的会话。Researcher 内部故障后的 resume 重新打开原会话，不用摘要替代旧对话。

三者的首次 user 消息都先说明当前要做什么，再给出 assignment（如有）、身份与文件路径。Reviewer 另外将 Researcher 的历史参考材料放在本轮任务之后，并明确说明它不是待续接的对话或当前指令。

## Researcher 首次启动

首次会话没有历史摘要，也不自动展开 `research.md`、`research_spec.json` 或 baseline 全文。初始化消息形如：

```text
Read the research instructions, research specification and baseline results at the paths below, then begin directing the research.

Research instructions: /project/research.md
Research specification: /project/research_spec.json
Baseline directory: /project/evo-baseline-<commit>
Repository root: /project
Research directory: /project/.evoresearch/<research-id>
```

路径说明与开始指令属于同一条 user 消息，没有嵌入任务 Markdown/spec 正文，因此不额外加 XML 引用层。system prompt 要求 Researcher 先读任务 Markdown、spec 和 baseline 结果，再开始研究。文件名可自定义；消息中的实际路径用于定位文件。已完成 Worker 的证据通过文件或查询工具按需读取。

`/evoresearch start <user_prompt>` 可为本次启动补充任意用户输入。在上述开场说明与文件路径之间插入：

```text
The user provided the following message when starting this research:

<user_message>
{用户输入}
</user_message>
```

用户输入与路径属于同一条首轮 user 消息，不预设为探索方向或仅适用于首批 proposal。不输入或只输入空白时，说明和标签块整体省略。命令后的正文原样保留，包括引号、反斜杠、换行和 `&`、`<`、`>`。派生时按所选方式继承历史，首条新消息使用本次输入。API 恢复和内部故障 resume 不重复追加启动输入。

## Researcher 的摘要与程序消息

Researcher 的普通 compact、refresh 和派生时的摘要共用 `researcherSummary()`，保留历史讨论中的假设、决策、实测观察、相关 Worker/run/commit、文件引用和未解决问题，精简重复日志及过时状态。摘要保存为 Pi 原生 compaction，由 Pi 包在 `<summary>...</summary>` 中发送。文件路径、数据库状态和启动说明通过程序消息提供。

程序消息由角色消息模板构造，与摘要分开：

- 首次启动和从旧研究派生，共用初始消息结构：对应场景的开场说明、可选的本次 start 用户输入、任务/spec/baseline/仓库/研究目录路径。
- refresh 后使用继续消息：从摘要继续研究的说明，以及相同的文件路径；不重新发送 start 的用户输入。
- 存在 `researcher_handoff.md` 时，这些消息附上路径与读取说明，不展开正文。存在尚未结束的 Worker 时附上 ID、描述、状态简表，提示用 `get_worker` 查询更新；没有则省略。包括 queued/running/reviewing/evaluating/api_error/cancelling，排除 completed/abandoned/cancelled/failed/interrupted。不附完整 assignment、全部历史结果或 inbox。
- 从摘要继续时，首条 user 消息以这段派生说明开头，后接本次追加内容：

  ```text
  The user started a new branch of research from a stopped research. Continue from the summary and saved results. The previous Workers and Reviewers remain available as historical records.
  ```

  沿用原对话时，说明改为继续继承的对话和已保存的结果。源研究如果有 `researcher_handoff.md`，两种方式都会在启动消息附上原文件路径。退出时间、详细错误和中断任务仍可从原研究查看。

### 派生时继承原对话

**从摘要继续**是默认选项。框架总结旧会话的有效上下文，再在新会话发送启动消息。**沿用原对话**使用源研究保存的 `SessionRef`，将对话、工具结果、压缩摘要和分支关系复制到带新 ID 和工作目录的 Pi JSONL。旧扩展的内部记录与系统消息作为历史元数据保存。新系统提示和工具由本次配置初始化，继承的压缩摘要只提供历史上下文。Pi 打开新文件、按记录的 leaf 恢复对话，框架随即提交本次启动消息。

沿用原对话时，**Full History** 包含复制的原文，**Context** 由 Pi 根据最后登记的对话位置及已有摘要重建。强杀后也使用这一位置，未登记的文件尾部留在源 JSONL。派生阶段跳过摘要请求，普通压缩仍按 Pi 的上下文规则触发。源 JSONL 保持只读，新会话用自己的标记统计用量。没有来源对话时，Researcher 根据已有研究记录启动。

### compact：同一会话保留近期对话

```text
角色 system prompt
Pi compaction：仅较早讨论摘要
Pi 保留边界之后的近期原始对话及工具结果
程序上下文消息：文件路径、handoff 路径、在途 Worker（如有）
后续新消息
```

手动 `/compact`、自动阈值触发和溢出压缩都走 Researcher 的 `session_before_compact` 扩展。Pi 决定保留边界；程序总结待压缩消息及跨边界的 turn prefix，并把已有 summary 一起提供给模型。原始 JSONL 历史不删除。成功压缩后，程序通过独立的普通 user 消息记录文件路径和当前工作信息，再重建上下文；这条消息不会自行触发模型请求，失败或取消的压缩不会追加它。

压缩后继续使用 Pi 决定的近期对话保留边界，不额外估算摘要与保留消息的总容量。正式请求的模型选择、上下文容量和溢出处理由 Pi 负责。

三个角色的压缩参数均继承 Pi 用户/项目设置，再合并各自的 `roles.<role>.compaction` 覆盖；按模型配置遵循 Pi 原生优先级。Researcher 不强制开启自动压缩或固定阈值。覆盖只存在于角色内存设置，不写回用户配置。摘要沿用 Pi 的模型输出上限及按实际输入调整的机制；`reserveTokens` 控制原生压缩触发，不作为摘要输出预算。虚拟模型通过 Pi 公开路由接口确定本次摘要的实际模型。三个角色的自动压缩摘要遇到 API 错误时，也保留原会话和压缩操作，等待恢复后继续。

TUI 和 Dashboard 的 Researcher 输入框输入 `/compact` 共用压缩入口：先等待会话空闲和辅助任务交付结束，再生成摘要，不用 compact 中断正在运行的工具。研究暂停或角色处于错误状态时拒绝新的手动压缩，提示先恢复。已经开始的摘要遇到 API 错误时等待恢复后重试原模型操作；摘要为空、被截断或含工具调用时，先在独立的临时摘要会话中纠错；三次纠错后仍失败才报告具体原因，不退回通用摘要。

自定义压缩 hook 的 `cancel` 只用于阻止 Pi 再请求默认摘要。框架通过 `CompactionErrors` 保留实际异常：手动 `compactWhenIdle()` 向调用方抛出摘要操作的详细错误；`ResearchSession.subscribe()` 为自动和手动压缩的失败事件补上详细 `errorMessage`，按失败而非主动取消报告。runner 和跨进程事件转发使用这一框架入口。Pi 原生事件不被修改；用户实际取消或角色停止仍报告取消，后续压缩不会复用上一次的错误。这层错误转发不改变 Agent 的失败处理策略；摘要纠错由共用请求模块负责。

### refresh：保留历史，上下文只保留 summary

```text
角色 system prompt
Pi compaction：仅全部旧有效上下文的摘要
程序继续消息：继续说明、文件路径、handoff 路径、在途 Worker（如有）
后续正常消息
```

具体顺序：

1. Researcher 调用 `refresh_researcher({handoff})`，覆盖保存一份 `researcher_handoff.md`。当前完整工具批次结束后停止本轮生成。
2. 原 runner 等待输入处理和工具结果落盘，在同一个 Agent、同一个 session JSONL 中总结全部旧保留上下文。已经 compact 的历史以旧摘要参与；尚未压缩的消息全部参与。
3. 通过 Pi 公开的 `SessionManager.appendCompaction(summary, null, ...)` 追加摘要，`null` 指定不保留旧对话原文，再用 `AgentSession.refreshContext()` 重建模型上下文。这里不调用默认 compact 的保留近期对话策略，也不受普通 compact 的最小可压缩历史限制；不是将 `keepRecentTokens` 设为 0。
4. 原 Researcher 从新摘要继续。Full History 保留完整记录，Context 不保留任何旧对话原文；handoff 只作为路径和读取说明放在继续消息中。刷新完成且新会话位置已保存后，才增加 `researcher_refresh_count`。

refresh 完成后通过内部 IPC 的 `session_reset` 通知实时查看端重新读取快照，保留原运行身份，及时更新 Context 和 Full History。

refresh 不退出进程、不重建 Agent，也不等待或重启 Worker。刷新与普通输入、手动 compact 共用串行入口；期间新输入等待，系统通知保留在 SQLite inbox，刷新后正常交付。摘要请求的 API 错误保留原上下文并等待恢复，成功后继续这次原本已请求的刷新；它不是由 API 恢复额外触发的新 compact。内部故障仍按角色失败流程处理。

## Worker：继承实现背景

### 从 baseline 开始

没有父 Worker 会话。初始任务消息包含 assignment 全文、Worker ID、分支、`parent_commit`、worktree、工作区内 research instructions / research specification 的路径和实验记录目录。worktree 和任务文件使用绝对路径，实验记录目录相对于 worktree。Worker 先读这两个任务文件，再调查和修改实现；首轮输入不重复嵌入文件全文。

首次输入将开始工作的说明与这些资料合在一条普通 user 消息中。只有 assignment 正文用 `<assignment>` 包住，保留原始 Markdown 和代码。身份和路径以普通文本放在 assignment 后，不转换为 JSON 字符串，也不反向解析拼好的消息：

```text
Read the research instructions and specification at the paths below, then carry out your assignment within their constraints.

<assignment>
Researcher 分配的 assignment 全文
</assignment>

Worker ID: <worker-id>
Branch: <branch>
Parent commit: <parent-commit>
Worktree: <worktree>
Research instructions in this worktree: <worktree>/research.md
Research specification in this worktree: <worktree>/research_spec.json
Experiment directory: evo-<worker-id>
```

### 从已完成父 Worker 开始

通过 Pi 的 `SessionManager.create()` 新建独立 Worker 会话；父 Worker 的固定 `SessionRef` 只用于只读检查来源身份、分支内容和工具交互闭合，并读取当时有效的上下文。首次运行前生成继承摘要，总结父实现、实验、调试发现、结果路径和不确定性，明确当前是新 assignment。摘要的模型路由使用这些父材料，不把父材料安装到子 Worker 的工作上下文中。

使用 `appendCompaction(summary, null, ...)` 将摘要写入新会话，Pi 将保留边界记录为该摘要自身的 ID。它是第一条对话内容；文件头、模型选择和本会话用量等元数据仍正常记录。Pi 在首次任务消息写入时将已有记录一并落盘；随后运行该任务，不补造其他启动消息。子会话不 fork、不复制父消息、旧 compaction、system prompt、助手引用或用量。父 Worker 的原始历史留在父文件中；子会话成功初始化后，打开、恢复和查看它都不再读取父文件。没有父 Worker 的首代直接从任务消息开始。

Worker 不再附加种群列表、全研究状态或待处理 inbox。子 Worker 的继承摘要聚焦父实现、实验与本地证据，并要求省略无关 Worker 和研究收件箱内容。Worker 及其助手没有研究查询工具；正式 `background_bash` 结果与完成通知在分配后提供本次 run 编号和目录。

Worker 首次继承摘要使用本次实际摘要模型的输出上限，不设置独立输出预算。此后使用 Pi 普通 compact，包括用户插件正常参与的流程；框架没有手动压缩指定 Worker 的命令。

## Reviewer：继承派发意图

### 固定派发会话

`launch_worker` 记录 `researcher_session_snapshot`。它指向发起本次派发的 assistant 消息；程序只等待这次派发批次的返回，再将引用固定到该批次结束位置；历史中缺失返回的旧调用不参与这次等待。

Supervisor 分别跟踪尚未确认返回的调用和等待固定的会话快照。每个 Worker 在自己的成功返回落盘后即可启动。Researcher 发布会话时只检查该会话里尚未完成的派发，已经固定的快照不再重复处理。

因此 Reviewer 能看到“Researcher 为什么这样派发”和实际返回的 Worker ID，不会只继承到派发前。若同一回复派发多个 Worker，它们可以共享同一个完整工具批次边界。本次批次仍执行时，创建 Reviewer 会等待；来源已退出或进入下一轮时，使用已经保存的本批参考文字，不等待永远缺失的结果，也不伪造 tool result。

### 构造本次审查上下文

Worker 调用 `request_review()` 时创建或复用 Reviewer。新 Reviewer 通过 Pi 原生 `SessionManager.create()` 新建独立会话，使用自己的 system prompt、工作目录和工具；不复制 Researcher 的原生消息、system 记录或工具定义，也不通过 compaction 初始化。

程序验证固定的 Researcher 快照，使用 Pi 原生 `findCutPoint()` 和该 Reviewer 的 `compaction.keepRecentTokens` 从最新消息向前选择近期范围。这个字段是 token 目标，不是固定轮数；按 Pi 的合法消息边界切分，保留工具调用及其结果，不另加一套“最近 N 轮”规则。摘要覆盖固定派发快照中的全部有效上下文，包括选中的近期对话；近期范围内的完整文本再单独附上，补充摘要可能省略的细节。`keepRecentTokens` 只决定附带摘录的范围，不影响摘要输入。若 Researcher 已经 compact，则使用已有摘要加保留消息，不重新读取已压缩掉的原始历史。

消息先由 Pi 原生 `convertToLlm()` 转换；近期的 user、assistant、thinking 与工具参数沿用 Pi 的序列化格式，tool result 用 Pi 的 `contentText()` 读取完整文字，避免摘要专用 `serializeConversation()` 的每条 2,000 字符截断。程序操作原生消息对象，不解析拼好的字符串，也不修改 Pi 实现。整份有效上下文的摘要输入仍沿用 Pi 的摘要序列化。文字摘录不包含图片等非文本数据；若原始工具输出在写入会话前已被截断，这里不会凭空恢复未记录内容。

首次 user 消息是完整的一条输入：

```text
审查指令
<review_task>
<assignment>当前 assignment 全文</assignment>
Worker ID: <worker-id>
Branch: <branch>
Parent commit: <parent-commit>
Commit to review: <reviewed-commit>
Worktree: <worktree>
Research instructions in this worktree: <worktree>/research.md
Research specification in this worktree: <worktree>/research_spec.json
</review_task>

说明：以下为 Researcher 的对话摘要及近期对话，是历史参考材料。
<researcher_context>
<summary>Researcher 全部有效上下文摘要，包含近期对话</summary>
<recent_conversation>Pi 序列化的近期对话文字</recent_conversation>
</researcher_context>
```

审查任务使用本轮请求登记的待审提交。缺少审查记录或待审提交时，程序在向 Reviewer 发送任务前报错。实际提示使用英文。资料正文和路径按原文插入，保留代码、Markdown 和换行。角色 system prompt 明确历史材料不是 Reviewer 自己的对话或待续接指令；引用标记不构成模型行为的绝对隔离。

不自动拼接同一 commit 的既有审查反馈。新 Reviewer 独立检查；复用同一个 Reviewer 时，它自己的历史已包含先前反馈。每轮仍需针对当前 commit 作出新决定。也不预先注入完整 diff 或文件清单：Reviewer 通过 Git 先查看变更摘要和路径，再按需读取，避免大型执行日志撑爆启动缓冲区或上下文。

同一 Worker 新建多个 Reviewer 时，Supervisor 按 Worker ID 在内存中保存背景摘要和近期对话文字，通过进程 IPC 传给新的 Reviewer。缓存不包含本轮任务或其他 Reviewer 的判断。每次将这份背景与当前 commit、assignment 拼成一条首次 user 消息；不从消息中解析 XML 或提取缓存，不新增 JSONL 元数据、缓存文件或数据库字段。首次 user 消息仍由 Pi 正常记录到会话历史。

Worker 结束或 Supervisor 关闭时释放缓存；进程重启后不恢复缓存，需要时从固定的 Researcher 快照重新生成，生成前仍验证来源文件。缓存可直接使用时不再次调用摘要模型，也不复制先前摘要的用量；不依赖 Reviewer 首次对话是否已落盘。

Reviewer 首次输入保留完整任务与近期对话摘录，不按框架估算的容量提前拒绝或截断。正式请求的模型选择、上下文容量和溢出处理交给 Pi；缓存命中也走同一流程。

复用 Reviewer 时，从该 Worker 最近一次由此 Reviewer 完成的审查继续。如果中间有失败或中断的轮次，只复制到上次完成审查时记录的会话位置，保留失败轮次的原始记录。没有可恢复的已完成记录时，需要新建 Reviewer。开头要求针对本轮 commit 重新核对先前发现并作出新判断，提示需要回顾 assignment 时可读取文件。`<review_task>` 提供 assignment.md 路径、Worker ID、分支、父提交、本轮待审提交、工作区和任务文件路径，不重复 assignment 全文，也不再次附加或重新生成 Researcher 背景。Reviewer 自身的审查上下文仍可由 Pi 普通 compact 压缩；复用会话不保证 assignment 原文仍在模型当前上下文中。

Reviewer 不读取 Researcher 派发之后的新对话，不继承 Worker 的实现对话，也不额外注入研究状态总表、待处理通知或冻结任务全文。当前 assignment 和身份仍从记录中取得，具体任务规则按需读文件。

首次背景整理的摘要请求沿用 Pi 的模型输出上限，近期消息范围由 Reviewer 解析后的 `compaction.keepRecentTokens` 决定。`reserveTokens` 不限制摘要输出；初始化仍不创建 compaction。

## 通知如何进入上下文

### 框架通知批次

`NotificationInbox` 借助 Pi 的原生会话边界，统一投递 Worker 更新和必要的恢复状态通知：

1. Supervisor 将通知写入 SQLite inbox；按 SQLite rowid 的实际入库顺序读取，不依赖时间戳或随机 ID 排序。Researcher 忙碌时不提前排入占位通知。
2. 本轮收尾时固定当时尚未交付的通知批次。所有 Worker 完成、放弃、取消及故障通知合并成第一条 `evoresearch-inbox` 消息；其他通知保持相互顺序，每条单独作为一条消息，放在 Worker 汇总之后。单条 Worker 更新直接显示内容，多条以 `Worker updates (n)` 开头，每条标记 `[序号/总数]`，条目间用空行分隔。
3. 在安全会话边界将整批消息交给 Pi 保存，再请求模型。模型一次收到整批连续 user 消息；不会为了每条通知分别请求 API。恢复错误流程也必须在第一次恢复请求前完成这批交付。
4. 空闲时采用相同批次构造逻辑，在串行输入入口中先追加前面的消息，最后一条才触发模型。批次确定后新到的通知留给下一批。
5. 消息及其 ID 持久写入原生会话后才确认 inbox。加载失败、取消或其他插件撤销的事件提案不算已交付。未恢复的模型错误或取消不会因为通知到达自动继续。

这里明确采用“本批 Worker 汇总在前，其他通知在后”的规则，不是所有消息之间的严格 FIFO。批次内部的 Worker 和其他通知分别保持入队顺序。框架不更改会话的 `followUpMode`；即使 Pi 使用 one-at-a-time，整批框架通知也在同一次模型请求前进入上下文。人工输入及其他插件的队列仍遵循 Pi 设置，已有人工排队消息先处理。

### Worker 通知内容

Supervisor 在写入 inbox 时生成通知正文。每条通知以 Worker ID 和本次状态开头，依次列出 `Description`、`Branch` 和 `Final commit`。没有交付提交时，最后一项改为分配的 `Worktree` 路径。分支和路径在排队时就已分配，启动前取消或启动失败时可能尚未创建。

| 情况                              | 接下来的内容                                                                         |
| --------------------------------- | ------------------------------------------------------------------------------------ |
| 完成                              | `Report` Git 引用、`Result` 或超长结果文件的 Git 引用                                      |
| 主动放弃                          | `Report` Git 引用                                                                    |
| 取消                              | `Reason` 取消原因                                                                    |
| 失败或中断                        | `Stage`、`Reason`，如有 Worker 最后回复则附在 `<last_response>` 内                   |
| 审查失败，Worker 继续运行         | `Stage`、`Reason`。Worker 也会收到审查错误                                           |
| Worker 或 Reviewer 的模型请求失败 | 说明名额仍被占用及如何恢复，最后给出 `Reason`。Reviewer 出错时首行也标明 Reviewer ID |

单条通知超过 500,000 字符时改给结果路径。合并通知超限时优先省略最大的内联结果，达到上限以内后停止。即使省略结果后仍超限，也保留所有通知并按原顺序交付。错误原因和最后回复各预览至多 1,600 个原文字符。

Researcher 用 `git show <final_commit>:evo-<worker-id>/report.md` 按需读取报告正文，即使原 worktree 已回收也可查看。收到故障通知时，可通过 `get_worker` 核对当前状态，避免重复派发仍在运行或等待恢复的任务。

### 其他消息与 Subagent

人工输入先由 Supervisor 写入 inbox，再由 Researcher 的原生 Pi 会话处理；queue 消息走 follow-up，steer 按 Pi 的边界进入当前工作，不会强杀 shell。输入派发前，会话写入 `evoresearch.input_delivery` 元数据并确认 inbox，避免 refresh 或进程退出后重复执行命令；这条元数据不会作为第二条用户消息进入模型上下文。该记录代表已开始派发，不证明模型完成处理；中途崩溃后的不确定输入不会自动重放。暂停是程序对请求入口的控制，不靠投递一条指令要求模型停下。预算耗尽通过派发工具的返回说明，不生成暂停指令。API 恢复时，Researcher 本次需要的恢复状态通知排在积压 Worker 更新之后，同一批进入恢复后的第一次模型请求，避免旧 API 错误通知被当成仍需替换 Worker 的当前状态。普通暂停解除不额外发送 Continue；Worker／Reviewer 的 API 恢复也不追加 user 消息。

nicobailon/pi-subagents 把后台结果格式化为 `subagent-notify` custom message，相邻成功结果可由上游短暂合并。父角色忙时使用 Pi 默认 steer；空闲时由通知本身通过 `triggerTurn` 启动新一轮，保留完整 system prompt，不额外追加用户唤醒消息。用户取消父会话后，通知只保存到会话，等待下一次人工输入，不自动唤醒。这不是正式 Worker 的结束前汇总机制。框架保留上游机制，不解析报告文字来猜测运行身份。详见 [SUBAGENTS.md](SUBAGENTS.md)。

## 历史、恢复与查看

Agent 从自己的 Pi SessionManager 捕获会话引用，确认文件已持久化后提交给 Supervisor。只读读取按引用中的 `last_entry_id` 找到完整记录即停止，之后追加的内容不参与该历史快照；使用 Pi 的 `SessionManager.inMemory()` 构建原生上下文投影，避免文件打开 API 修整写入中的源文件。边界缺失、选中分支缺失或其哈希不匹配时明确报错。Researcher 派发工具批次尚未闭合时，专门读取后来已完成的记录以寻找闭合节点，再冻结新的记录 ID；实际恢复自己的会话时，要求源文件完整且当前分支仍包含已记录位置，再使用原生打开 API；继承父 Worker 只读取固定记录范围，不打开父文件写入，也不要求其后追加的尾部完整。

`SessionRef` 保存原生 JSONL 路径、session ID、leaf ID、last entry ID、branch hash。`leaf_id` 确定当前上下文分支，`last_entry_id` 确定 Full History 的最后一条记录；切回早期分支时两者可以不同。引用随 Research/Worker/Review 的事件历史保存，不另存会话字节边界；它是定位引用，不是完整对话副本。compact 改变后续选取的上下文；refresh 也在同一文件追加 compaction，但不保留任何旧对话原文。刷新前的历史引用仍按原 leaf/last entry 读取，不会包含后续摘要和消息。

读取记录的分支时，缺失 leaf/祖先、重复 entry ID 或循环父引用会明确报错；不会因位置缺失而回退到最新对话，也不会继续遍历损坏的循环。模型上下文仍由 Pi 原生投影构建。历史页面的基础 system prompt 和模型信息取自选中的分支，不取文件中其他分支的最后一条记录。

Pi 的 `context_edit` 可以排除或替换模型看到的消息，例如排除重试中废弃的回复。继承、refresh 摘要及“当前上下文”视图通过 Pi 原生投影读取这些调整后的内容；“历史”视图和分支 hash 仍使用原始记录。

TUI 浏览状态的 c 键和 Dashboard 的 Full History / Context 均只查看选中 Agent 自己的会话。Full History 包含其初始继承摘要、压缩前后的自身消息和后续摘要，不拼接父 Worker 历史；Context 按 Pi 规则显示最近一次 compaction 摘要、保留的近期消息及后续对话。尚未再次压缩的子 Worker 显示初始继承摘要加自身对话，两种模式不需要额外按祖先或启动时点过滤。基础 system prompt 另存为原生 custom entry；界面不是每次 API 请求的完整抓包，用户插件临时改写的最终 payload 没有全部记录。

refresh 是主动的上下文整理，与错误恢复分开。API 重试耗尽后，原 Pi 执行流程等待恢复；resume 后从原有效上下文重新请求模型。失败回复仍完整保存在原始 JSONL，Pi 的原生上下文编辑排除本次失败尝试，既有成功对话和工具结果不变。这里依据原生错误状态和来源，不判断正文是不是“半截”，也不复制原 HTTP 请求。恢复重新使用 Pi 的重试预算；再次失败则继续等待，不自行无限重试。

Researcher 内部故障后先结束旧角色和资源。resume 将研究设为 running 并恢复其他当前 API 等待角色，同时重新打开 Researcher 原会话的实际当前分支。runner 先将当前积压的框架通知写入原会话：Worker 更新合并在前，其他通知逐条在后；最后直接追加唯一一条 `Research has resumed. Continue the research.` user 消息，再发出第一次模型请求。这条继续消息不经过 SQLite inbox，也不要求模型处理框架内部恢复；准备期间新到的通知留给后续请求。限制变更或其他 Agent 的 API 恢复信息仍作为普通状态更新保存在 inbox。

JSONL 损坏、会话身份或分支内容不符时仍明确失败。仅缺少工具返回不再阻止恢复：Pi 在构造请求时为正常调用补入 `No result provided` 错误结果，error/aborted 回复沿用 Pi 的省略规则；占位不写回 JSONL。框架不恢复原请求或逐工具回滚副作用。内部故障的 Worker／Reviewer 不自动恢复，Supervisor 仍保存其错误、会话和实验记录。错误恢复不增加刷新计数。

从已停止研究派生时，源研究的退出原因和实验记录仍可查询。旧工具调用只作为历史消息处理，缺少返回时沿用 Pi 的原生上下文处理。派生研究的刷新计数从零开始。命令入口的状态核对不创建 Agent，详见 [STORAGE.md](STORAGE.md)。

正常 stop 或后台 Supervisor 收到退出信号时，角色先中断会话和辅助任务，等待当前工具与压缩请求收尾，再提交最终会话引用，等待所属进程的统一退出流程收尾，不另设短超时。这样最后产生的工具结果也能进入已记录历史；收尾提交不会因为普通任务的取消信号而被立即拒绝。强制结束进程仍可能缺少这一最后提交。退出前台 Pi 不停止后台 Supervisor 或角色；新 Pi 可通过 `/evoresearch attach` 重新连接。

实现：[prompts.ts](../../src/roles/prompts.ts)、[context.ts](../../src/pi/context.ts)、[session.ts](../../src/pi/session.ts)、[runner](../../src/runner/main.ts)、[notification-inbox.ts](../../src/runner/notification-inbox.ts)。

## 程序构造的消息

初始化任务、审查材料、完成通知、摘要说明和控制通知由相应 TypeScript 代码直接组合。短消息与调用逻辑放在一起，条件由代码判断；不使用额外模板库，也不为每句话建立 Markdown 文件。Worker 首次消息只为 assignment 使用 XML 引用边界；Reviewer 首次消息及后续任务也使用 XML 引用边界。标签仅用于帮助模型区分各段文字。程序不解析 XML，也不转义正文中出现的同名标签。Researcher 首次消息包含文件引用、开始指令和可选的启动用户输入，不嵌入任务文件正文。报告、审查反馈等其他普通通知仍按各自用途构造。程序不解释正文中的 `$1`、`{{...}}` 等字符；原生 `prompt()` 是否展开模板遵循该调用的 Pi 设置。

完整角色规则仍保存在 `src/roles/instructions/*.md`，`research-explorer` 定义仍保存在 `src/roles/agents/research-explorer.md`。它们承担独立的角色说明，和程序生成的短通知用途不同。

编写这些内容时，以接收它的 Agent 为准：角色规则解释职责、决策依据和约束，工具描述说明参数与操作效果，运行消息提供当前事实与可执行的下一步。不在普通提示中解释 SQLite、会话 leaf、工具结果持久化等存储细节。错误说明保留必要原因和证据入口，但不能要求 Researcher 修复 Git 分支，或要求 Worker 修复 Researcher 会话；这类问题应改为选择可用方案、报告阻碍或请用户处理。

摘要同样按接收角色取舍：Researcher 保留研究决策和待办；Worker 保留父实现与实验证据，不把父任务的收尾指令当成新任务；Reviewer 保留审查所需的目标、约束和提案背景，不继承调度职责。历史状态明确标注为摘要生成时的快照；不自动注入其他 Reviewer 的既有结论或无操作用途的审查轮次 ID。

Pi 原生 prompt template 仍按 Pi 自己的机制加载，面向人工 `/模板名 参数`，使用 `$1`、`$2`、`$ARGUMENTS` 等参数。它不参与框架内部消息的构造。

`complete_worker` 成功和 `refresh_researcher` 成功都在当前工具批次完整返回后停止后续模型请求。结构化工具结果仍正常写入会话，保存、通知和关闭由程序处理；工具失败时则正常交还 Agent 修复。

## 后台命令完成消息

每个需通知的 `background_bash` 任务对应一条 `evoresearch-background-jobs` 自定义消息，按所属会话交付任务说明、状态、退出信息、必要错误原因和日志路径，不附带日志正文。它与 Worker 更新复用 `CompletionInbox` 的结束边界交付及正常空闲唤醒逻辑；工具已返回最终结果时不再重复通知。Agent 可用 `read` 分段读取日志，或在允许使用 `bash` 时搜索日志；通知送达与日志是否已读无关。普通后台命令与正式实验共用这套通知。默认等待自动完成通知；get 的正数 wait 用于主动观察进展，不额外安排周期提醒。后台命令投递由完成事件与 Agent 结束事件触发，仅在存在未交付完成结果时重试，不再为每个会话持续轮询。具体接口及中止行为见 [后台 Shell 任务](BACKGROUND.md)。

## 输入容量与调用入口

框架的摘要通过 Pi 公开的 `generateSummary()` 发送全部待摘要消息，序列化遵循 Pi 原生规则，包括省略 thinking、截短过长的工具返回；框架不另行裁切输入、预留输入容量或递归分片。输出容量由 Pi 根据实际模型和输入调整；输入超过上下文窗口或请求大小限制时不追加纠错对话，直接报告实际摘要模型、配置的上下文窗口及服务返回的原因，建议使用更大窗口的模型或修正偏低的模型／服务配置；仅增加输出 token 上限不能解决输入过大。原上下文保留。服务成功返回完整摘要时，不凭本地窗口设置拒绝结果。Reviewer 另附的近期文字摘录仍保留完整工具结果。摘要调用沿用 Pi 的无缓存策略、会话标识，以及公开 `retryAssistantCall()` 的会话重试设置与错误分类，并接受角色取消信号。重试由框架的共用请求适配执行，不再向外层原生摘要函数另配一轮重试。每个返回的尝试分别记录原生用量，包括失败的尝试；Pi 不再重试的模型请求错误进入 API 等待；用户恢复后重新尝试原模型操作，未获恢复授权时不继续请求。

摘要纠错保留 Pi 生成的第一轮 system 与 user 消息，然后追加实际 assistant 返回和一条 user 反馈。输出被截断时要求重新生成更精简的完整摘要，不续写残片；结构化工具调用逐个收到匹配调用 ID 的错误 tool result，说明压缩期间不能执行工具，再请求完整摘要；空白或只有 thinking 的返回要求补上摘要正文。工具不会执行，普通正文里的 DSML 等标记不另行处理。每个原生摘要请求最多纠错三次，合计四份摘要返回；普通 compact 的历史摘要与跨轮次前缀摘要分别使用自己的临时会话与次数限制。

临时摘要对话只保存在调用栈内存中，不写入 Agent JSONL、SQLite 或额外文件。纠错期间遇到 API 错误，沿用原重试及暂停／恢复流程：保留已成功的临时对话，恢复后重试当前失败请求，不重做前一轮摘要，也不把 API 错误回复追加进纠错对话；API 失败不消耗纠错次数。成功或操作结束后释放临时对话，所有已返回尝试的用量仍照常记录。模型配置、历史读取或保存等非输出问题不由纠错对话处理；stop 或角色取消终止当前操作，不继续纠错。TUI／Dashboard 没有新增取消压缩或回滚对话操作。

不会替换 Pi 的实例方法：prompt、消息投递、手动 compact 和 abort 经框架自己的会话入口保留角色作用域；取消运行、重试和摘要由原生 `abort()` 完成，Shell 另行取消。输入接收使用 Pi 的 `preflightResult` 回调：首条 prompt 仍在执行输入钩子或自动压缩时，后续输入等待准备完成；开始请求后恢复 Pi 原生 steer/follow-up 排队，避免同时启动两个请求。

手动 compact 与输入共用接收队列：等待输入准备及当前轮次结束，再检查助手结果是否已交付，然后开始压缩；排在压缩之后的输入使用压缩后的上下文。abort／dispose 会取消尚未开始的排队输入与 compact。第三方异步 `input` 钩子无法被框架强行结束；取消后新输入可以重新提交，旧钩子迟到返回时，最后一道输入检查会阻止它进入新一轮的 steer／follow-up 队列。Pi 在自动压缩和 `before_agent_start` 阶段已将会话标为忙碌；这一阶段通过原生 abort 等待钩子和运行收尾，不从已启动运行的 `preflightResult` 回调直接抛错。dispose 等实际开始的运行和压缩取消结束后才释放资源。

## 摘要用量记录

Researcher 定制 compact、refresh、Worker 继承、Reviewer 初始背景及 Worker / Reviewer 后续普通 compact 的摘要模型请求，均由共用请求适配通过 Pi 的 `SessionManager.appendUsage()` 将每次 API 返回用量记录到所属原生会话。Researcher 与子 Worker 的摘要仍写入 compaction；Reviewer 背景缓存在 Supervisor 内存，并作为首次 user 输入的一部分正常写入历史。同一用量不同时写进 usage 和 compaction，避免重复计数；普通 compact 跨轮次产生的多次摘要请求也分别只计一次。

usage 是统计元数据，不是 user/assistant 消息，不进入模型上下文。即使它早于新会话的首条回复，第一行也仍是 Pi 的 session 文件头。Pi 在首条 user 或 assistant 消息写入时创建会话文件，同时写入文件头及已有记录；只有初始化元数据、尚无对话消息时仍保留在内存中。初始化摘要或后续准备失败时，框架完成资源清理后保存该尝试：尚未落盘的会话通过原生 API 写入已接受的首次任务输入，保留已返回的用量和初始化错误元数据，不补造助手回复。随后提交诊断会话引用，纳入 SQLite 会话路径索引和研究总用量；等待受所属进程的统一退出流程约束，不另设确认超时。失败的 Worker / Reviewer 引用仍可用于查看；失败的 Researcher 尝试不替换最后可用的上下文，其会话引用作为事件的 `usage_session` 保存，使回放也能按当时的原生记录累计已消耗用量。它不将 refresh/reload 标记为已完成，重试仍从原来源整理背景。

当前跨进程研究总用量从持久会话文件汇总。如果进程在首次落盘和失败收尾前被强杀，这部分内存记录无法恢复，框架不为此创建第二份日志。

会话中的 `evoresearch.usage_scope` 元数据以当前 session ID 标明本会话计费范围；子 Worker 只记录自身的继承摘要请求与后续消耗，不复制父用量。`evoresearch.helper_session` 只记录助手原生 session 路径，供汇总时读取原始用量，不复制用量或对话。统计复用 Pi 原生 JSONL 解析，在服务内存中缓存未变动文件的用量记录；当前视图可复用合计，历史视图按事件时间筛选。缓存不保留完整提示、工具输出或摘要正文；SQLite 仅复用已有会话路径索引。

工具自身返回的原生 `usage` 也计入研究总量。Pi 会把嵌套工具用量合并到最外层工具结果，且不保存逐个嵌套调用的用量。`subagent`、`subagent_workflow`、`subagent_resume` 或 `subagent_wait` 返回用量时，框架通过公开事件在同一 JSONL 追加 `evoresearch.helper_tool_usage` 元数据，标明对应外层调用及应排除的助手汇总。统计先扣除这部分重复量，再读取助手会话；其余工具自身的模型用量保留。此记录不进入模型上下文，不改写原生工具结果，也不新增文件或数据库字段。

原生解析器跳过损坏行，或文件末尾尚有未写完的记录时，统计仍保留可读取的用量，但标记为不完整，不把已知小计表示成完整总量。

模型请求取消、超时或并发槽释放失败时，若 provider 已返回响应，保留其内容和 API 用量，只将响应状态标记为失败或中断。不会用零值覆盖已返回的计费用量；provider 没有提供的用量仍无法恢复。调度基础设施失败会取消所属调度器并通知角色关闭，后续请求不再排队，避免 API 重试等待无法释放的旧槽。取消后传输仍未结束时，独立看护触发所属角色关闭；请求槽保留到传输结束或拥有者确认退出，不凭超时补造结束结果。
