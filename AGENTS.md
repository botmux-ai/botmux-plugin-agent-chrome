# AGENTS.md

Guidance for AI agents (and humans) working in this repository.

## What This Is

`@botmux-ai/plugin-agent-chrome` — the Agent Chrome Stack plugin for
[botmux](https://github.com/deepcoldy/botmux). It provides one shared headful
Chrome instance, per-session CDP isolation, and per-session noVNC views
(Follow / Free Browsing) for botmux CLI sessions.

- npm: https://www.npmjs.com/package/@botmux-ai/plugin-agent-chrome
- 插件运行时状态（profile、日志、密码等）不进仓库，生成在安装目录 / `ACS_DATA_ROOT` 下。

## Layout

| Path | Purpose |
| --- | --- |
| `bin/broker.js` | L3 broker 源码（CDP 隔离、窗口映射、per-session VNC）。Bun.build 打包进 `dist/`，**直接改这个文件** |
| `bin/*.sh` | L1 显示层 / L2 Chrome / 启停脚本 |
| `lib/cdp.js` | CDP 连接辅助 |
| `lib/admin-token.js` | broker 管理 token（远程访问 Dashboard / `/sessions` / `/s/*` 需带 `?token=`） |
| `src/mcp/` | MCP server（对 agent 暴露的工具） |
| `service/` | botmux 插件 service runner（拉起 broker、健康检查） |
| `dashboard/` | 插件面板（React，Bun.build browser bundle） |
| `skills/` | 交付给 botmux 的 skill 文档 |
| `test/` | 测试（见下） |
| `scripts/build.ts` | 构建：Bun.build bundle → `dist/`（Node 入口 target:node/CJS，浏览器入口 target:browser/ESM） |

## Build & Test

```bash
bun install --frozen-lockfile   # devDependencies（chrome-devtools-mcp / novnc / ws / react / types）
bun run build                    # 产物在 dist/
bun run validate                 # dist 结构与契约标记校验
bun run test                     # build + validate + hermetic 单元/集成（不需要真实 X/Chrome）
bun test                         # 同上，并收集 test/e2e（主机栈用例默认 skip）
```

`test/` 下三类测试：

- **hermetic**（`bun run test` 跑）：假 Chrome + 临时目录，CI 可跑，原生
  `bun:test`。如 `test/integration/broker-binding.test.ts`、
  `test/integration/vnc-password.test.ts`、`test/integration/packaging.test.ts`。
- **live**（需真实 Xvfb/Chrome/x11vnc 环境，手动跑）：`test/check-vnc.js`、
  `test/check-window-map.js`、`test/check-3session.js` 等；经
  `ACS_RUN_HOST_E2E=1 bun test test/e2e` 或 `test/run-all.sh` 执行。

改完 `bin/broker.js` 等源码后**必须 `bun run build`**，`dist/` 才是发布物。
CJS bundle 里的 `__dirname` 会在构建时改写为 `path.dirname(__filename)`，
避免 Bun 把构建机源码绝对路径烘焙进可重定位的产物。

## 发版流程（tag 触发 CI 自动发）

**只在 main 打 `v*` tag 才会发版**，workflow 见
`.github/workflows/publish.yml`：校验 tag 在 main 上 → 校验版本号一致 →
`bun install --frozen-lockfile && bun run test` → `npm publish`（OIDC）。

步骤：

```bash
# 1. 改版本号（走 PR，不能直推 main）
git checkout -b release/x.y.z
npm version x.y.z --no-git-tag-version   # 同步改 package.json（bun.lock 无需改版本）
git commit -am "chore: release x.y.z"
git push -u origin release/x.y.z
# 2. 开 PR，等 CODEOWNERS approve 后合并
# 3. 拉最新 main，打 tag 推送
git checkout main && git pull
git tag vx.y.z
git push origin vx.y.z
# 4. Actions 自动发版：https://github.com/botmux-ai/botmux-plugin-agent-chrome/actions
```

注意：

- tag 名必须是 `v` + 完整版本号（`v0.3.0` ↔ `package.json` 的 `0.3.0`），不一致 CI 会失败。
- 认证走 npm trusted publishing (OIDC)，无需长期 token；npmjs.com 包设置里
  Trusted Publishers 需指向本仓库 + `.github/workflows/publish.yml`。
  前提：发版用的 npm >= 11.5.1（workflow 里会升级），且 `package.json` 的
  `repository.url` 必须与本 GitHub 仓库完全一致。新建的 trusted publisher
  配置需在 2 天内完成首次发布，否则失效，建议配置后立即打 tag。
- 发版后各 npm 镜像站同步可能有延迟；验证安装可用
  `npm_config_registry=https://registry.npmjs.org botmux plugin install @botmux-ai/plugin-agent-chrome`。

## 约定

- 提交信息用 conventional commits（`feat:` / `fix:` / `chore:` / `ci:`）。
- main 是保护分支，一切改动走 PR，CODEOWNERS（@deepcoldy @TGGgbone）review。
- 运行时密钥/密码不进仓库；VNC 密码由 broker 首次启动随机生成，存
  `ACS_DATA_ROOT/private/`（0600），详见 README "VNC Access Control"。
