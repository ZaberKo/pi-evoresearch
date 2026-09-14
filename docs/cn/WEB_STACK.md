# 网页技术栈与运行方式

当前实现使用 React、TypeScript、React Flow 和 SVG 图表；树的稳定位置由本框架计算。开发使用 pnpm 10.32.1，已在 Node 24.14.0 验证，最低要求 Node 22.19。

## 开发与运行

```text
开发：浏览器 → Vite → 本地 API
发行：浏览器 → Supervisor → 已构建的网页、API、SSE
```

Vite只负责开发和构建。发行包包含网页产物，用户通过 `/evoresearch dashboard` 打开，不需要另开前端服务。关闭网页、Pi面板或Vite不会终止研究。

| 命令 | 用途 |
|---|---|
| `pnpm dev:fixtures` | 一个命令启动演示数据API和Vite，打印完整认证链接；Ctrl+C同时关闭，不调用模型或实验 |
| `pnpm dev:web` | 单独启动Vite，用于连接已有研究；用EVORESEARCH_SERVER指定后端地址 |
| `pnpm build` | 构建运行时及生产网页 |
| `pnpm check` | 检查后端、扩展和网页类型 |
| `pnpm test` | 构建后运行模块与真实Pi/Git/shell集成测试 |
| `pnpm test:ui` | 验证图表、PF和历史语义 |
| `pnpm test:browser` | 构建网页并运行Chromium交互测试 |
| `pnpm check:pack` | 验证发布内容，并在干净pnpm项目中安装和运行CLI |

连接真实研究开发时，用 `EVORESEARCH_SERVER` 指定已有Supervisor地址；启动该Supervisor时设置 `EVORESEARCH_DEV_ORIGIN=http://127.0.0.1:5173`，允许开发页面来源。单命令演示自动按Vite实际端口配置来源，无需手动设置。首次浏览器验收需执行 `pnpm exec playwright install chromium`。

## 数据与图形

演化树按worker_id建立唯一代码父代连线，支持搜索、折叠、筛选、缩放和详情。当前页面获取完整状态快照；超大种群的局部加载与性能压测仍属于后续优化，不能假设任意节点数量都流畅。

主目标曲线可切换真实经过时间与有效完成数。两目标显示散点与PF；三目标及以上默认平行坐标，也可选择二维投影。雷达图只显示选中的一个Worker。树、图表、审查和各次执行日志共用历史序号，不混入未来结果。

本机持有研究的TUI直接读取AgentSession和工具定义，可使用插件工具渲染；其他进程连接只读取持久消息，采用通用工具显示。浏览器单独渲染研究数据，不运行Pi终端组件。

## 连接、维护与版本

每项研究有独立管理对象，运行于持有它的Pi进程；该对象提供本地HTTP服务，地址保存在全局SQLite。API只监听127.0.0.1；浏览器通过一次性URL片段引导会话认证，随后清除片段。控制请求检查来源，凭据不编入前端产物。SSE每批仅通知最新状态序号，网页合并刷新请求后读取完整Snapshot；重连先重读状态再订阅。完整事件保留在SQLite供历史查询。协议或研究身份不符时拒绝控制。

修改运行时代码后，先结束当前Pi，再构建并重启；不要让进行中的研究混用新旧编译产物。退出Pi会停止该进程持有的研究，重新attach按持久状态恢复。日常开发与热重载限制见[DEVELOPMENT](DEVELOPMENT.md)。

`web/`是内部pnpm子项目，共用根锁文件；`tmp/`不进入工作区或发布包。实际配置、入口与恢复范围见[配置](CONFIGURATION.md)、[命令](COMMANDS.md)和[存储](STORAGE.md)。
