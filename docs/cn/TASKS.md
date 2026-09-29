# 研究任务与测量约定

[文档入口](README.md) · [准备和启动](USAGE.md) · [Agent 工具](TOOLS.md)

框架不内置某种优化目标或实验方法。一项研究由两个文件定义：Markdown 告诉 Agent 要研究什么、允许怎样做；配套 JSON 告诉程序如何校验测量和比较结果。

## 两个任务文件

以默认文件名为例：

| 文件                 | 内容                                                                              | 使用方式                                          |
| -------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------- |
| `research.md`        | YAML 中的仓库、baseline 和任务限制；正文中的目标、约束、研究策略、setup、评估方法 | 程序解析 YAML；Agent 阅读正文                     |
| `research_spec.json` | `directions`、`metrics_schema`、`result_schema`                                   | 程序验证 JSON、计算结果和前沿；Agent 据此准备输出 |

`/evoresearch check` 和 `start` 读取当前目录的 `research.md` 与 `research_spec.json`，不接受路径参数。准备和新建研究时，两个文件都须位于目标 Git 仓库根目录并已提交；在该目录执行命令。`resume` 同样不接受路径参数，但读取已连接研究保存的任务原路径，因此从其他目录 attach 后仍可使用；只修改任务限制时不要求先提交，仓库、baseline、任务正文和 spec 必须保持一致。

运行时保存启动时两份文件的原文。修改磁盘文件不会自动改变已运行研究；`resume` 发现 `research.md` 里的限制与当前生效限制不同时更新任务限制，数据库另外记录限制来源，启动原文继续保留。详情见[数据库设计](DATABASE.md)。

## Markdown 的 YAML 与正文

下面只是格式示例，正文应按实际研究填写：

```markdown
---
repo: /absolute/path/to/project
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

`repo` 是目标仓库绝对路径。`base_branch` 必须符合 `evo-baseline-<7 位小写十六进制>`，对应准备阶段创建的分支。`title` 是可选显示名，省略时使用任务文件名。

| 可选限制                     | 类型与含义                                                                                         |
| ---------------------------- | -------------------------------------------------------------------------------------------------- |
| `max_concurrent_workers`     | 正整数；已接受、尚未进入终态的 Worker 数量上限；省略时默认 8，显式 `null` 不限量                   |
| `max_proposals`              | 正整数；研究累计接受的 proposal 数量上限                                                           |
| `max_walltime`               | 正秒数或时长字符串，如 `12h`、`1h30min`；至少 1 毫秒；从研究创建开始计算接收新 proposal 的时间窗口 |
| `max_parallel_evaluations`   | 正整数；本研究同时运行的正式实验数；省略或为 `null` 时沿用 `max_concurrent_workers`                 |
| `evaluation_timeout_seconds` | 正秒数；单次正式实验执行时限，不含排队                                                             |

除上表说明的默认值外，限制省略或为 `null` 表示不设该项限制。若两个并发字段均为 `null`，正式实验也不限量。达到 proposal 总数或时间预算后停止新派发，已有 Worker 继续工作；在途 Worker 数量满时拒绝新的派发，Researcher 等空位后再尝试；正式实验容量满时，`background_bash` 任务在队列中等待，获得名额后自动开始。所有限制只作用于本项 Research。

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
- `auxiliary` 可以为空，可以声明字符串、布尔值、数组、对象等观察内容；是否必填由 Schema 决定。声明为数值的辅助观测必须有方向，但不参与前沿计算。
- `result_schema` 额外要求 `selected_runs`：非空、无重复、元素为正整数的数组。运行时进一步检查顺序和所选运行是否符合证据规则。

Schema 使用 TypeBox 编译验证，采用受限的 JSON Schema 词汇，不自动转换类型或补默认值。支持类型、对象属性、必填、数组元素、枚举、数值/长度范围、正则 `pattern` 以及 `anyOf/oneOf/allOf/not` 等；`$ref`、方言切换、`format`、默认值和未知关键字会报错。精确支持范围由 [spec.ts](../../src/task/spec.ts) 的 `KEYWORDS` 定义。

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

汇总规则固定如下：

1. 单次运行时复制该次 `primary` 和 `auxiliary`；`result.json` 只放测量数据。Worker 在完成报告中解释结果；baseline 没有报告文件，准备 Agent 在交付说明中交代运行与筛选依据。
2. 多次运行时，主指标取算术均值；每次都有数值的辅助观测也取均值。非数值或不完整的观察按 Schema 如实汇总，不能冒充数值均值。
3. Worker 必须计入最终实现的全部有效成功运行，不能按成绩挑选 best 或 last。失败运行、更早实现的运行留档，但不计入当前结果。
4. 修改实现后需重新测量。即使后来把代码改回某个旧版本，也不能任意复用中间已经被其他实现隔开的旧测量。

Worker 完成时，程序核对运行登记、退出状态、代码历史、磁盘及提交中的指标、所选运行和均值；排名采用程序复算后的数值。浮点核对有相对容差，但不能借文件中的舍入值绕开最终 Schema 校验。

baseline 使用相同的结果格式与算术规则，不过它在研究启动前由准备流程运行，没有 Worker 的运行时执行登记。`check` 能核对文件和汇总，不能反向证明准备阶段所有命令的退出状态或测量时的代码版本。

## 正式实验的文件交接

Worker 通过 `background_bash({command, evaluation: true})` 声明正式实验。返回时可能仍是排队或执行中，需等待最终结果；具体见 [后台 Shell 任务](BACKGROUND.md)。框架根据 SQLite 分配下一个 `run-<n>/`，在执行 command 前创建输出目录；评估脚本接收这个已存在的目录，并把 `metrics.json` 写进去。失败运行保留编号。

框架不根据命令字符串猜测是否为实验，也不自动发现或预约 GPU。设备、线程、固定输入和 setup 由任务及 assignment 约定，Worker 在命令中落实。具体参数和失败处理见[工具参考](TOOLS.md)。

重要运行产物和测量应随 Git 留档，大文件使用 Git LFS。任务正文还应说明需要保留哪些证据、如何复现、哪些外部输入可以通过固定路径或 setup 获得。文件布局见[存储与恢复](STORAGE.md)。

启动检查确认 Git/LFS 可用、LFS clean filter 已配置，并通过 Git LFS 原生 `fsck --pointers --objects` 校验提交中的指针和本地 LFS 对象内容，遵循 Git 的属性宏、嵌套规则和覆盖语义，不再自行解析 `.gitattributes`。尚未产生大文件时不会用示例文件名推测规则；准备阶段必须为实际 checkpoint 等大文件配置 LFS 并核对归档结果。
