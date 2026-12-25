---
title: 快速开始
status: canonical
audience: user, operator
last_verified: 2026-12-25
category: get-started
source_paths:
  - README.md
  - package.json
  - scripts/run-ng.cjs
  - scripts/dev-server-port.cjs
  - scripts/set-env.cjs
---

# 快速开始

这篇文档只解决一件事：让你尽快把 NanoFlow 在本机打开，并确认“本地使用路径”是通的。这里不会一次性配置登录、云同步、附件、语音转写或 Android 小组件，那些属于后续步骤。

## 本文内容

- [运行前准备](#运行前准备)
- [安装依赖](#安装依赖)
- [启动应用](#启动应用)
- [打开后怎么验收](#打开后怎么验收)
- [常见问题](#常见问题)
- [下一步](#下一步)

## 运行前准备

你需要准备：

| 项目 | 要求 | 为什么需要 |
| --- | --- | --- |
| Node.js | `>= 22.14.0` | 当前脚本、Angular 构建和测试工具按这个版本线维护 |
| npm | 使用仓库锁文件安装 | 保证依赖版本和项目当前状态一致 |
| 浏览器 | 推荐 Chrome 或 Chromium | PWA、桌面本地备份和部分文件能力在 Chromium 系浏览器上最完整 |
| 终端目录 | `D:\Code\dde` 或你的仓库根目录 | 后续命令都假设从仓库根目录执行 |

如果你只是想体验本地功能，不需要先准备 Supabase。没有 Supabase 时，NanoFlow 仍然可以创建项目、编辑任务、使用文本视图、Parking Dock、Focus、Black Box 文字记录、导出导入和本地备份。

## 安装依赖

在仓库根目录运行：

```bash
npm install
```

安装完成后，先不要急着导入真实数据。第一步只需要确认依赖安装没有报错。

如果安装失败，按这个顺序检查：

1. 确认 Node.js 版本满足 `>= 22.14.0`。
2. 确认当前目录是仓库根目录，能看到 `package.json`。
3. 确认网络能访问 npm registry。
4. 不要手动删除或重写 `package-lock.json`，除非你明确是在做依赖维护。

## 启动应用

运行：

```bash
npm start
```

这个命令会先执行环境准备，再通过项目脚本启动 Angular 开发服务器。默认优先使用 `3000` 端口；如果端口被占用，项目脚本会在终端说明实际使用或需要你指定的端口。终端输出里的 URL 才是当前应打开的地址。

如果你必须固定端口，使用 npm 参数而不是直接复制只适用于 POSIX shell 的 `PORT=3000` 写法：

```bash
npm start -- --port 3000
```

启动脚本会尊重显式的 `--port` 参数。该端口不可用时，先选择一个空闲端口或停止自己启动的旧开发服务器，再重新运行命令；不要只凭浏览器里仍然打开的旧页面判断新服务器已启动。

## 打开后怎么验收

应用打开后，不要只看“页面有东西”就算成功。请按下面步骤验收：

1. 页面能进入主界面，没有一直停在白屏或加载中。
2. 能创建或看到一个项目入口。
3. 能创建一个测试任务。
4. 修改测试任务标题后，界面立即更新。
5. 刷新浏览器后，测试任务仍然存在。
6. 删除一个测试任务后，能从恢复或回收入口找回。
7. 打开 Focus 或 Parking Dock，确认主界面以外的核心功能能加载。

完成这些检查，才说明本地基础路径可用。

## 常见问题

| 问题 | 先检查什么 | 处理建议 |
| --- | --- | --- |
| `npm install` 失败 | Node 版本、网络、当前目录 | 先修环境，不要改业务代码 |
| `npm start` 后端口不是 3000 | 端口可能被占用 | 以终端实际输出的 URL 为准 |
| 页面打开但没有云同步 | 这是正常的 | 云同步需要额外 Supabase 配置 |
| 刷新后测试任务不见了 | 本地持久化可能没写入或浏览器隔离 | 换 Chromium 浏览器重试，并检查是否在隐身模式 |
| 想上传附件但失败 | Storage 还没配置 | 先读云同步和 Supabase 运维文档 |

## 下一步

- 不打算马上配置云服务：继续读 [本地离线模式](02-local-only-mode.md)。
- 想理解实际操作流程：继续读 [第一个项目演练](03-first-project.md)。
- 准备登录和跨设备：继续读 [云同步配置](04-cloud-sync-setup.md)。
## 2026-11-26 启动环境说明

开发环境生成与端口输出只用于本地验证。检查启动故障时记录实际 URL、构建版本和浏览器缓存路径，不要把本地服务结果当作生产证明。

## 开发工作区与组件预览

`npm start` 默认进入隔离的开发演示。需要原有工作区时使用 `http://localhost:<实际端口>/?workspace=real#/projects`；不要把演示地址当作生产账号。独立示例使用 `/#/dev-preview/<widget>/<state>`，页面内存数据每次打开重建。“所有界面示例”只打开目录，不把全部示例加载进工作区。

## 托管预览的写入保护

构建目标为 `preview` 或 `preview-*` 时，环境准备和构建默认启用只读保护；打开预览不代表可以把本地修改同步到云端。缺省配置为 `NG_APP_ORIGIN_GATE_MODE=read-only`、`NG_APP_READ_ONLY_PREVIEW=true`，非法配置会在生成环境文件前报错。需要验证登录或小组件绑定时，还应核对预览连接的 Supabase 项目和允许访问的域名；使用 `dryrun.invalid` 的演练构建不能完成真实绑定。

受控演练可以显式使用 `NG_APP_ORIGIN_GATE_MODE=off`，但必须同时显式设置 `NG_APP_READ_ONLY_PREVIEW=true`。不要通过关闭写入保护排查连接问题。本地默认构建与正式构建保留原有配置行为。

> **Sentry release identity**
> Cloudflare Pages builds prefer `CF_PAGES_COMMIT_SHA` as the release identity, while Actions production builds use the exact deployed `GITHUB_SHA`. Do not rely on a stale project-level `NG_APP_SENTRY_RELEASE`; the generated `version.json` must report `sentryRelease` equal to `gitSha` for production.

> **本地 Sentry DSN 隔离**
> 本地开发只读取 `NG_APP_DEV_SENTRY_DSN` 或 `.env.local` 中的 `DEV_SENTRY_DSN`。未配置时开发环境关闭 Sentry 上报，不会回退到线上 `SENTRY_DSN`。生产构建仍读取线上浏览器 DSN，并在生成的页头 CSP 中加入对应 Sentry ingest 域名。需要单独验证本地上报时使用开发项目的浏览器 DSN，不要复用上传 Release/Source Map 的 auth token。
