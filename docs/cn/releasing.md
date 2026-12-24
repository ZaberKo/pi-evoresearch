# 发布到 npm

`@zaberchann/pi-evoresearch`、`@zaberchann/pi-subagents` 和 `@zaberchann/pi-background-bash` 共用一个版本和 Git tag。根包依赖两个插件的精确版本。只安装根包时，Pi 就能加载这两个插件。Dashboard 随根包分发，不单独发布。

## 检查与打包

推送到 `main` 或提交 PR 会触发 [CI](../../.github/workflows/ci.yml)。CI 安装锁定的依赖，检查类型，构建并运行三个包和 Dashboard 的测试，再用 Chromium 验证网页交互。

最后一步 `pnpm check:pack` 将三个包打成 tarball，核对包名、版本、变更日志和依赖，在临时目录中使用独立的 Pi 宿主验证安装、数据库迁移和工具加载。需要在本机保留这三个安装包时，从仓库根目录运行以下命令。

```sh
EVORESEARCH_PACK_DIR="$(mktemp -d)"
export EVORESEARCH_PACK_DIR
pnpm check:pack
ls "$EVORESEARCH_PACK_DIR"
```

## 首次发布

1. 确认 GitHub Actions 已启用，仓库变量 `NPM_PUBLISH` 保持未设置。在 GitHub 创建正式 Release，tag 使用 `v<版本号>`，指向通过 CI 的提交。
2. [Release](../../.github/workflows/release.yml) 会在该 tag 上重新运行 CI 并校验版本。检查完成后，从该次 Actions 运行下载 `npm-packages`，解压并进入包含三个 `.tgz` 文件的目录。此时自动发布任务应显示为跳过。
3. 使用拥有 `@zaberchann` 的 npm 账号登录，确认邮箱已验证、已启用 2FA。核对账号和包名后依次发布。以下命令用于 0.1.0。

```sh
pnpm login --registry=https://registry.npmjs.org/
pnpm whoami --registry=https://registry.npmjs.org/
pnpm publish zaberchann-pi-background-bash-0.1.0.tgz --access public
pnpm publish zaberchann-pi-subagents-0.1.0.tgz --access public
pnpm publish zaberchann-pi-evoresearch-0.1.0.tgz --access public
```

如账号配置了其他默认 registry，发布时也要指定 `--registry=https://registry.npmjs.org/`。发布后在干净的 Pi 配置中按 README 的 npm 安装步骤验证 `/evoresearch help` 和两个技能。另用独立的 Pi 配置验证两个插件，避免重复注册。三个包都有 `pi-package` 关键词，可供 [Pi 插件市场](https://pi.dev/packages) 发现。

## 后续自动发布

在下一次正式发布前配置一次 [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/)。首次使用新配置需要在创建后 48 小时内完成一次成功发布。若已过期，删除失效配置后重新添加。

- **GitHub** 在仓库 Settings → Environments 创建 `npm` 环境，建议只允许 `v*` 标签部署。需要人工审核时，可在环境中指定审核人。
- **npm** 在三个包各自的 Settings → Trusted publishing 中选择 GitHub Actions，允许直接发布。三个包的配置相同。

| npm 字段 | 值 |
| --- | --- |
| Organization or user | `ZaberKo` |
| Repository | `pi-evoresearch` |
| Workflow filename | `release.yml` |
| Environment | `npm` |

在 GitHub 仓库 Settings → Secrets and variables → Actions → Variables 创建**仓库变量** `NPM_PUBLISH`，值设为 `true`。无需保存 npm token。该开关只影响发布任务，移除后仍可打包和下载。

每次发版时，同步修改三个 `package.json` 的版本，只为有用户可见变化的包更新 `CHANGELOG.md`。将 `## [Unreleased]` 替换为 `## [版本号]`，或直接在文件顶部添加版本标题和说明。仅同步版本号的包无需新增条目。合入后从对应提交发布正式 GitHub Release。草稿、预发布和单独推送 tag 都不会发布到 npm。

只有发布任务拥有 OIDC 权限。它下载本次 CI 验证过的安装包，先发两个插件，再发主包。每个包上传后最多等待 10 分钟，确认该版本在 npm 上可用。

## 发布失败时

- 网络故障或 npm 上线延迟时，在原 Release 的 GitHub Actions 页面选择 **Re-run failed jobs**。若 npm 已接受上传，先等该版本可查询再重跑。脚本会核对已发布版本与原安装包的 SHA-512，内容一致就跳过，不一致就停止。只有 npm 返回 404 时才上传。
- 如果是发布脚本本身的问题，修复后发布下一个补丁版本。重跑旧任务仍会执行旧脚本。保留原标签和已发布的版本。
