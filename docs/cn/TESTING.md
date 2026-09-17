# 测试与验证范围

测试使用临时 Git 仓库、独立 Pi 目录、本地 HTTP 或确定性模型 provider，不需要付费 API。源码与角色 prompt 的修改应验证真实行为，测试通过不等于任意插件组合或平台均已覆盖。

## 运行

```sh
pnpm check
pnpm test
pnpm test:ui
pnpm exec playwright install chromium  # 首次浏览器测试需要
pnpm test:browser
pnpm check:pack
```

- `check`：运行时与网页的 TypeScript 检查。
- `test`：构建完整项目，再运行核心单元与集成测试。
- `test:ui`：图表数据、方向、Pareto 与历史展示的单元测试。
- `test:browser`：构建网页并运行 Chromium 交互、认证与重连测试。
- `check:pack`：打包后在干净 pnpm 项目安装，验证导入、CLI、Pi 资源发现及角色/skill 资源。

针对性验证可用 `pnpm exec vitest run tests/result.test.ts`。真实 TUI 测试需要 Python 3，通过 PTY 启动项目依赖中的 Pi CLI，不要求全局安装 Pi；可用 `EVORESEARCH_TEST_PI_CLI` 指向另一 CLI。

## 按流程覆盖

1. **prepare / check / start**：任务文件配对、两份 Schema 及其一致性、方向、时长、baseline 最终提交、聚合、启动前状态变化。
2. **派发与实现**：独立 worktree/branch、父代与上下文固定、研究状态与继承记录保护、用户资源加载和角色隔离。
3. **审查与执行**：允许未提交代码送审、结论协议、正式 Bash 标志、修复后重审、运行编号、FIFO 排队、排队不计执行超时、取消和进程清理。
4. **完成**：选中最终实现的全部成功运行、原始指标完整性、Schema 与均值、错误通过原生 tool result 返回后修正重试。
5. **协调与恢复**：SQLite 事务和历史分页、请求去重、结构化错误码、并发额度、owner 认领、未闭合会话和强杀后的进程处置。
6. **Pi 集成**：模型默认/覆盖/切换、普通与特殊 compact、真实 pi-subagents Agent/Workflow、原生 PTY 的宿主与面板共存。
7. **界面**：指标与 auxiliary、方向、历史时点、各角色会话、按键优先级、HTTP 认证和 SSE 重连。

具体测试在 `tests/` 和 `web/src/*.test.ts`；浏览器配置在 `web/playwright.config.ts`。固定依赖版本以 `package.json` 与锁文件为准，升级后需重新验证这些集成。

## 实际边界

- 进程测试主要运行于 Linux/WSL。macOS 有实现和平台分支测试，尚需真实 Mac 验证；Windows 有模拟分支与 best-effort 运行测试，尚需真机验证，Job Objects 为 TODO。
- ProcessGuard 覆盖其启动且仍在所属进程组内的程序；逃离进程组、第三方自行 spawn 和看护自身被强杀不在保证内。
- 本地 provider/PTY 测试不代表付费模型长期运行，也不证明所有第三方 UI 插件都兼容。
- 未覆盖真实 GPU/checkpoint 续算、全部崩溃时刻、文件系统损坏、超大数据库/种群及所有外部 SDK 请求。基于文件的 baseline 检查不能证明历史命令退出码。

开发和断点调试见[开发指南](DEVELOPMENT.md)，功能支持边界见[架构](ARCHITECTURE.md)与[插件集成](SUBAGENTS.md)。
