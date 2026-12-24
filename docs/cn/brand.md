# 标志与品牌

[文档入口](README.md) · [界面与数据含义](ui.md)

pi-evoresearch 的标志是一棵由正方形搭成的分形树：从基线长出一条绿色谱系，灰色分枝从谱系上分出。它对应种群研究中的代码继承：每个 Worker 建立在 baseline 或较早的 Worker 之上，Researcher 沿较好的结果继续扩展，其余方向作为分枝保留。

![evoresearch banner](../assets/evoresearch-banner.svg)

## 构造

标志是一棵毕达哥拉斯树：以方块的上边为斜边作直角三角形，在两条直角边上各长出一个子方块，子方块再按同一规则生长。

直角三角形取开普勒三角形，左下角 α = arccos(1/φ) ≈ 51.83°，其中 φ = (1 + √5) / 2：

- 两个子方块的边长分别是父方块的 1/√φ 和 1/φ，三个方块的面积之比为 φ² : φ : 1。勾股定理在这里就是黄金比例的定义式 φ² = φ + 1。
- 每个方块的边长都是基线方块的 (1/√φ)ⁿ，n 为整数，整棵树只使用一组黄金比例尺寸。例如左侧第一根分枝与谱系第三块大小相同。

![构造示意](../assets/evoresearch-construction.svg)

左图按层着色，数字为 n；右图是单次分叉，三个方块面积为 φ²、φ、1。

## 分层

| 层       | 内容                                       | 颜色 |
| -------- | ------------------------------------------ | ---- |
| 1        | 谱系：从基线方块起，每次取较大的子方块     | 绿色 |
| 2        | 谱系方块分出的较小子方块；谱系末端不再分叉 | 灰色 |
| 3 及以后 | 上一层的每个方块再分出两个子方块           | 灰色 |

每一层只在上一层的末端生长，靠近基线的分枝不会额外细分。

- 标志：谱系 3 块，共 3 层，9 个方块。
- README banner：谱系 4 块，共 4 层，25 个方块；第 2、3、4 层透明度依次为 0.9、0.68、0.48。
- 这个角度下长到第 5 层会出现方块重叠，因此最多使用 4 层。

## 颜色

| 用途 | 深色主题                          | 浅色主题                          |
| ---- | --------------------------------- | --------------------------------- |
| 谱系 | `--color-accent`（#70e5bb）       | `--color-accent`（#16a878）       |
| 分枝 | `--color-brand-branch`（#465456） | `--color-brand-branch`（#c3cdcd） |

favicon 跟随系统主题：浅色为 #16a878 / #a9b6b7，深色为 #70e5bb / #5e6d6f，分枝比界面中稍亮，以便在浏览器标签栏上辨认。README 横幅和流程图通过 `prefers-color-scheme` 跟随浏览器的配色偏好，深色背景为 #0c1011，浅色背景为 #f4f7f7。流程图沿用 Dashboard 的角色配色，Researcher 为绿色，Worker 为蓝色，Reviewer 为紫色。

## 字体

标志文字使用 Inter Variable（`@fontsource-variable/inter`，SIL Open Font License 1.1），与 Dashboard 界面字体相同。

| 位置           | 字号 | 字重（`evo` / `research`） | 字距    | 深色主题（`evo` / `research`） |
| -------------- | ---- | -------------------------- | ------- | -------------------------- |
| Dashboard 侧栏 | 16px | 600 / 420                  | −0.02em | 主文字色 / 次要文字色      |
| banner 字标    | 62px | 600 / 420                  | −2.2px  | #ffffff / #869597          |
| banner 副标题  | 22px | 420                        | 0       | #869597                    |

浅色横幅的字标使用 #172021 / #536568，副标题使用 #536568。

字标始终为小写 `evoresearch`。banner 副标题为 “Evolutionary AutoResearch for Pi”，其中 `AutoResearch` 的 A 和 R 大写。代码等宽字体 JetBrains Mono 不用于标志。

banner 中的文字已转为轮廓路径，因为 GitHub 以图片显示 SVG 时不加载网页字体。轮廓由 Inter Variable 在对应字重下导出，字距沿用浏览器的排版结果；修改文字后需要重新导出轮廓。

## 使用

- Dashboard 侧栏：28px，不加底板；侧栏折叠时只显示标志。
- 启动页：72px。
- favicon：同一标志，最小 16px。
- 方块之间只在角点相接。不要加圆角、描边、阴影、渐变或底板：圆角会让方块失去接触，树形随之散开。
- 绿色只表示谱系，不要改变两种颜色的分工。

## 文件

| 文件                                       | 内容                                              |
| ------------------------------------------ | ------------------------------------------------- |
| `web/src/app/Shell.tsx`（`BrandMark`）     | Dashboard 内联标志，48 单位网格，颜色取自主题 token |
| `web/src/theme/tokens.css`                 | `--color-brand-branch`                            |
| `web/src/assets/favicon.svg`               | favicon                                           |
| `docs/assets/evoresearch-banner.svg`       | README banner，1280 × 320                         |
| `docs/assets/agent-workflow.svg`           | 三类 Agent 的异步研究流程图                       |
| `docs/assets/evoresearch-construction.svg` | 本页构造示意图                                    |

标志路径按上述构造计算，放入 48 × 48 网格并四周留 1 个单位，坐标保留两位小数。
