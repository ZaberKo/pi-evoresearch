# 研究任务与测量约定

[文档入口](README.md) · [准备和启动](usage.md) · [Agent 工具](tools.md)

框架不内置某种优化目标或实验方法。一项研究由两个文件定义：Markdown 告诉 Agent 要研究什么、允许怎样做；配套 JSON 告诉程序如何校验测量和比较结果。

## 两个任务文件

以默认文件名为例：

| 文件                 | 内容                                                                              | 使用方式                                          |
| -------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------- |
| `research.md`        | YAML 中的 baseline、显示名称和任务限制；正文中的目标、约束、研究策略、setup、评估方法 | 程序解析 YAML；Agent 阅读正文                     |
| `research_spec.json` | `directions`、`metrics_schema`、`result_schema`                                   | 程序验证 JSON、计算结果和前沿；Agent 据此准备输出 |

`/evoresearch check` 和 `start` 根据 Pi 当前工作目录确定 Git 仓库，再读取仓库根目录的 `research.md` 与 `research_spec.json`，不接受路径参数。`start` 的可选 `user_prompt` 是给 Researcher 的本次启动输入，不作为文件路径解析，也不改写任务文件。两个文件都须位于仓库根目录并已提交；命令也可从该仓库的子目录执行。`resume` 同样不接受路径参数，但读取已连接研究保存的任务原路径，因此从其他目录 attach 后仍可使用；只修改任务限制时不要求先提交，仓库、baseline、任务正文和 spec 必须保持一致。

运行时保存启动时两份文件的原文。修改磁盘文件不会自动改变已运行研究；`resume` 发现 `research.md` 里的限制与当前生效限制不同时更新任务限制，数据库另外记录限制来源，启动原文继续保留。详情见[数据库设计](database.md)。

## Markdown 的 YAML 与正文

下面只是格式示例，正文应按实际研究填写：

```markdown
---
base_branch: evo-baseline-a1b2c3d
title: 示例研究
max_concurrent_workers: 3
max_proposals: 30
max_walltime: 12h
max_parallel_evaluations: 2
evaluation_timeout_seconds: 3600
---

# 研究说明

在这里写实际目标、必须遵守的约束、允许修改的范围、
proposal 策略、环境准备、评估命令和重复测量要求。
```

仓库位置由 Pi 当前工作目录对应的 Git 根目录确定，无需在 YAML 中填写路径。`base_branch` 必须符合 `evo-baseline-<7 位小写十六进制>`，对应准备阶段创建的分支。`title` 是可选显示名，省略时使用任务文件名。

| 可选限制                     | 类型与含义                                                                                         |
| ---------------------------- | -------------------------------------------------------------------------------------------------- |
| `max_concurrent_workers`     | 正整数。Worker 从被接受到进入终态且相关进程清理完成，始终占用一个名额。默认 8，显式 `null` 不限量                   |
| `max_proposals`              | 正整数；研究累计接受的 proposal 数量上限                                                           |
| `max_walltime`               | 正秒数或时长字符串，如 `12h`、`1h30min`；至少 1 毫秒；从研究创建开始计算接收新 proposal 的时间窗口 |
| `max_parallel_evaluations`   | 正整数；本研究同时运行的正式实验数；省略或为 `null` 时沿用 `max_concurrent_workers`                 |
| `evaluation_timeout_seconds` | 正秒数；单次正式实验执行时限，不含排队                                                             |

除上表说明的默认值外，限制省略或为 `null` 表示不设该项限制。若两个并发字段均为 `null`，正式实验也不限量。达到 proposal 总数或时间预算后只停止接收新 Worker，不触发全局 pause，已有 Worker 继续工作；在途 Worker 数量满时拒绝新的派发，Researcher 等空位后再尝试；正式实验容量满时，`background_bash` 任务在队列中等待，获得名额后自动开始。所有限制只作用于本项 Research。

正文没有强制标题模板。程序不从 Markdown 提取 Goal、proposal 标题、审查结论或硬件指令，也不根据某个词是否出现决定任务是否合格。准备 skill 提供写作指导，YAML 和 JSON 提供需要机器校验的数据。

Researcher 负责提出高层方向、选择父代、比较证据和安排研究。assignment 是给 Worker 的研究委派；实现调查、具体代码方案与调试由 Worker 完成。`launch_worker.description` 是单独提供的一句方案概述，不从 assignment 的标题或正文提取。

## Research spec

顶层固定为三项：

| 字段             | 约定                                                                   |
| ---------------- | ---------------------------------------------------------------------- |
| `directions`     | 指标名到 `min` 或 `max` 的映射；每个主指标和数值辅助观测都必须声明方向 |
| `metrics_schema` | 每次正式运行写出的 `metrics.json` 的 JSON Schema                       |
| `result_schema`  | baseline 或 Worker 最终 `result.json` 的 JSON Schema                   |

完整示例见 [research_spec_example.json](../../skills/prepare-evoresearch/assets/research_spec_example.json)。示例中的目标属于示例任务，不是框架默认目标。

两份 Schema 都必须声明固定的顶层对象、所有顶层必填字段，以及 `additionalProperties: false`。内部的 `primary` 和 `auxiliary` 也需显式声明对象属性并禁止额外字段：

- `primary` 至少一个指标，全部必填。单次测量允许 `number` 或 `integer`；结果必须是 `number`，因为均值可能有小数。
- 两份 Schema 的主指标名必须相同，辅助观测名也必须相同；主指标与辅助观测不能重名。
- `auxiliary` 可以为空，可以声明字符串、布尔值、数组、对象等观察内容；非数值观测是否必填由 Schema 决定。数值辅助观测必须声明为 number 或 integer、必填且不可为 null，并声明方向，但不参与前沿计算。
- `result_schema` 额外要求 `selected_runs`：非空、无重复、元素为正整数的数组。运行时进一步检查顺序和所选运行是否符合证据规则。

prepare 同时设计评测脚本输出与 Schema。对象内部字段可以固定、使用动态键并约束值类型，或用 `{"type":"object","additionalProperties":true}` 允许任意对象内容。对于每个 run 都输出的动态对象，脚本在没有条目时写 `{}`，Schema 将该字段设为必填且不允许 null；漏写字段会校验失败。只有需要表达独立的缺失含义时，才设计为可选或可空。聚合原样保留空对象；可选观测缺失时，结果列表用 null 占位。

Schema 使用 TypeBox 编译验证，采用受限的 JSON Schema 词汇，不自动转换类型或补默认值。支持类型、对象属性、必填、数组元素、枚举、数值/长度范围、正则 `pattern` 以及 `anyOf/oneOf/allOf/not` 等；`$ref`、方言切换、`format`、默认值和未知关键字会报错。精确支持范围由 [spec.ts](../../src/task/spec.ts) 的 `KEYWORDS` 定义。

Schema 的范围约束描述合法测量值；性能验收目标写在任务 Markdown 中，由 Agent 根据证据判断。合法测量即使未达到目标也应能记录。额外的日志或测量代码须在任务允许的范围内添加，保持计算口径和规定的比较条件；其开销是否影响测量的有效性，依据任务的评测要求判断，不要求绝对零开销。动态对象在 Schema 允许范围内变化不属于修改输出契约。

## 单次测量与最终结果

例如某项任务只测量需要最小化的 `loss`，一次运行可以输出：

```json
{
  "primary": { "loss": 0.18 },
  "auxiliary": {}
}
```

两个有效运行分别测得 `0.18`、`0.22`，最终结果为：

```json
{
  "primary": { "loss": 0.2 },
  "auxiliary": {},
  "selected_runs": [1, 2]
}
```

`metrics.json` 描述一次测量，`result.json` 描述最终实现的汇总。数据库 Evaluation 的 `metrics` 保留前者；baseline 和 Worker 的 `result` 保存后者。列表、排序、图表和前沿使用最终结果，不用最新一次运行代替最终成绩。

prepare 应验证脚本输出与两份 Schema 的完整契约：实际单次测量符合 `metrics_schema`，按下述规则汇总单次和多次测量后符合 `result_schema`。动态对象要覆盖空对象与不同内部结构，可选观测要覆盖缺失或 null；这些契约检查样本与正式 baseline 证据分开保存。运行时在实验结束时校验 metrics，完成 Worker 时复核原始证据并校验生成的 result，不会为了通过 Schema 而修改测量值。

汇总规则固定如下：

1. 主指标和声明为数值的辅助观测取算术均值；每个 run 都必须提供有限数值，缺失或 null 会使测量校验失败。
2. 其他辅助观测按 `selected_runs` 顺序保存原值列表，单 run 同样使用列表。对象内部的数字不递归平均，原值为数组时保留嵌套数组。缺失字段用 `null` 占位；原始 `metrics.json` 保留缺失与实测 null 的区别。
3. `result_schema` 的数值字段声明为 number，其他观测声明为数组，可选观测的数组元素需允许 null。生成结果包含所有已声明的辅助字段。数组长度及顺序由程序与 selected_runs 对齐，不通过 prose 推断聚合策略。
4. Worker 必须计入最终实现的全部有效成功运行，不能按成绩挑选 best 或 last。失败运行、更早实现的运行留档，但不计入当前结果。
5. 聚合以完成时 HEAD 交付的实现为准：只选择 output_commit 仍为 HEAD 祖先、且 code_commit 等于当前适用的获批提交的成功 runs。自动输出提交不拆分重复测量；干净回退排除被撤回的 runs。自行提交后需重新审查和测量；同一 SHA 再次获批不拆分测量，批准不同 SHA 后使用该版本的新测量。
6. 每次正式运行结束且工作区检查通过后，框架自动提交该 run 的输出文件，记录获批提交 code_commit 和输出提交 output_commit。Worker 在工作区干净时调用 complete_worker；框架从符合条件的测量生成 result.json，并与报告一起提交。baseline 在准备阶段由脚本按相同数值规则生成并手动提交，启动时程序重新计算并校验。解释性总结放在报告或 baseline 的交付说明中。

## 正式实验的文件交接

Worker 通过 `background_bash({command, evaluation: true})` 声明正式实验。返回时可能仍是排队或执行中，需等待最终结果；具体见 [研究角色的后台命令与正式实验](experiments.md)。框架根据 SQLite 分配下一个 `run-<n>/`，在执行 command 前创建输出目录；评估脚本接收这个已存在的目录，并把 `metrics.json` 写进去。失败运行保留编号。

框架不根据命令字符串猜测是否为实验，也不自动发现或预约 GPU。设备、线程、固定输入和 setup 由任务及 assignment 约定，Worker 在命令中落实。具体参数和失败处理见[工具参考](tools.md)。

重要运行产物和测量应随 Git 留档，大文件使用 Git LFS。任务正文还应说明需要保留哪些证据、如何复现、哪些外部输入可以通过固定路径或 setup 获得。文件布局见[存储与恢复](storage.md)。

启动检查确认 Git/LFS 可用、LFS clean filter 已配置，并通过 Git LFS 原生 `fsck --pointers --objects` 校验提交中的指针和本地 LFS 对象内容，遵循 Git 的属性宏、嵌套规则和覆盖语义，不再自行解析 `.gitattributes`。尚未产生大文件时不会用示例文件名推测规则；准备阶段必须为实际 checkpoint 等大文件配置 LFS 并核对归档结果。
