---
title: 私有部署
status: canonical
audience: operator
last_verified: 2026-11-09
category: deploy-operate
source_paths:
  - README.md
  - docs/deploy-private-instance.md
  - docs/cloudflare-migration-plan.md
  - .env.template
  - scripts/set-env.cjs
  - scripts/validate-env.cjs
  - src/app/shared/modals/config-help-modal.component.ts
  - src/services/supabase-client-configuration.ts
  - vercel.json
  - .github/workflows/vercel-prebuilt-recovery.yml
  - netlify.toml
  - railway.json
---

# 私有部署

NanoFlow 当前主线适合部署成私人使用的 PWA。前端可以部署到静态托管平台，云端数据和函数能力由 Supabase 提供。

## 本文内容

- [选择部署平台](#选择部署平台)
- [暂停 Vercel Git 自动部署](#暂停-vercel-git-自动部署)
- [先确认谁该修复配置](#先确认谁该修复配置)
- [配置前端环境](#配置前端环境)
- [配置错误的排查顺序](#配置错误的排查顺序)
- [构建前检查](#构建前检查)
- [文档随功能更新的门禁](#文档随功能更新的门禁)
- [部署后验收](#部署后验收)
- [回滚时注意什么](#回滚时注意什么)
- [下一步](#下一步)

## 选择部署平台

| 平台 | 当前定位 | 适合情况 |
| --- | --- | --- |
| Cloudflare Pages | 推荐主路径 | 想用稳定静态托管和现有迁移方案 |
| Vercel | 回滚或备选 | 已经有 Vercel 项目或需要快速恢复 |
| Netlify | 备选静态托管 | 已熟悉 Netlify 配置 |
| Railway | 特定部署备选 | 需要沿用已有 Railway 配置 |

建议只选一个主平台长期维护。多个平台同时跑会让环境变量、缓存、域名和回滚排查更复杂。

## 暂停 Vercel Git 自动部署

当前仓库在 `vercel.json` 中设置 `git.deploymentEnabled: false`，暂停
Vercel Git integration 对所有分支的自动部署。这个开关不会删除 Vercel
项目，也不会阻止手动 CLI 发布或 Dashboard 发布。

需要恢复 Vercel 时，优先使用 `.github/workflows/vercel-prebuilt-recovery.yml`
的手动运行入口：选择 `deploy=true`，并将确认值设为
`DEPLOY_VERCEL_PREBUILT`。workflow 会先构建和校验 prebuilt artifact，随后
执行 `vercel deploy --prebuilt --prod`。不要把
`scripts/vercel-ignore-step.sh` 当成关闭 Git 自动部署的开关；它只决定一次
构建是否可以被 Vercel 忽略。

## 先确认谁该修复配置

应用里的“Supabase 配置指南”是给实例操作者的诊断入口，不是普通使用者的自助密钥配置工具。它在前端发现敏感密钥或 URL/key 项目不一致，并进入本地离线回退时出现。使用者只能保护当前浏览器中的本地数据并联系你；真正的修复必须在仓库或托管平台的环境变量边界完成。

处理这类报告时，先向使用者确认三件事：访问的是哪个域名、提示何时出现、当前浏览器是否有未导出的本地工作。不要让使用者粘贴密钥或清除浏览器缓存来“试试”。对使用者的安全操作说明见 [云同步配置](../01-get-started/04-cloud-sync-setup.md#出现配置帮助时先判断角色)。

## 配置前端环境

前端部署环境只需要同一个 Supabase 项目的两项公开连接值：

```bash
NG_APP_SUPABASE_URL=https://your-project.supabase.co
NG_APP_SUPABASE_ANON_KEY=your-anon-key
```

本地验证时，把它们放进 `.env.local`，然后运行：

```bash
npm run config
npm start
```

发布到托管平台时，在平台项目的构建环境中设置同名变量，并触发新的构建和部署。NanoFlow 是静态前端，发布完成的 JavaScript 不会读取你之后才修改的本地 `.env.local`；部署面板里更新变量后也需要重新构建。

前端环境中不要配置：

- service role key；
- Groq API Key；
- FCM private key；
- Sentry auth token；
- 其他服务端密钥。

这些值必须进入 Supabase Secrets 或平台服务端 Secret。

Supabase anon key 可以公开给浏览器，但不是安全边界。它必须与 URL 来自同一个 Supabase 项目，数据库和 Storage bucket 必须保持 RLS/policy 隔离。任何能绕过 RLS 的 service role 或 secret key 一旦进入前端构建，都应视为已暴露：移除、撤销或轮换、重新发布，然后检查访问日志和策略。

## 配置错误的排查顺序

构建提示缺少部署环境变量时，检查实际执行构建的位置。GitHub Actions 生产发布使用仓库的 Actions 配置，Cloudflare Pages 预览构建使用 Pages 项目的预览环境变量。

不要只替换一项变量就立即让真实用户重试。按下面顺序处理，能避免把本地离线状态误认为云端数据问题。

1. 在 Supabase 项目设置中复制 Project URL 和 anon public key，确认两者来自同一个项目。
2. 检查值不是 `YOUR_SUPABASE_URL`、`YOUR_SUPABASE_ANON_KEY` 之类的占位符，也不是 service role、secret、private 或 admin 类型的敏感 key。
3. 在本地 `.env.local` 中运行 `npm run config` 和 `npm start`；确认应用不再进入配置错误的离线回退。
4. 将同一对公开值写入目标托管平台的构建环境，触发新构建，记录部署版本和时间。
5. 用无缓存窗口或新的浏览器资料打开该部署；不要用仍持有旧资源的单一标签页作为唯一证据。
6. 完成 [云同步配置](../01-get-started/04-cloud-sync-setup.md#第一次同步验收) 中的双设备验收，再通知使用者恢复正常编辑。

| 现象 | 首先检查什么 | 不要怎么做 |
| --- | --- | --- |
| 本地开发进入离线模式 | `.env.local` 是否缺失、仍为占位符；开发服务器是否已重启 | 不要把 service role key 当作“更有效的 key”粘进去 |
| 应用提示 URL 与 anon key 不一致 | 两项是否来自同一 Supabase 项目 | 不要混用测试项目 URL 和生产项目 key |
| 应用提示敏感密钥 | 立即移除前端中的 service/secret key，轮换已暴露凭据 | 不要仅把变量重命名为 `ANON_KEY` |
| 托管变量已改但页面仍异常 | 是否真的触发了新构建、是否仍加载旧部署或缓存资源 | 不要要求使用者清浏览器数据作为部署修复 |

## 构建前检查

本地先跑：

```bash
npm run build
```

如果你维护的是生产环境配置，并且本地有完整生产变量，可进一步跑：

```bash
npm run build:strict
```

Cloudflare Pages 的 workflow 测试任务使用 `npm run test:run:deploy`。它保留 contracts 和本地矩阵，但不运行需要本地 CodeGraph 索引的 `src/tests/scripts/*codegraph*.spec.ts`；这些原生/overlay 套件由专用 Windows CodeGraph 门禁覆盖。

构建前确认：

1. 环境变量指向正确 Supabase 项目。
2. 当前分支没有不确定的实验改动。
3. `context7` 和使用手册文档门禁已通过。
4. 如果本次包含 schema 变化，迁移和类型也已处理。

生产构建还必须通过 AOT 和无 JIT 产物检查；如果门禁报告运行时 Angular 装饰器，先修复构建输入，再继续部署，不要把门禁改成跳过。

## 文档随功能更新的门禁

部署前应运行：

```bash
npm run docs:validate
```

这个命令现在同时检查三件事：

1. Context7 机器文档是否仍然完整。
2. 中文使用手册的目录、链接、标题和正文质量是否合格。
3. 当前代码改动是否同步更新了覆盖表中绑定的用户文章。

如果最后一项失败，不要只改命令或跳过检查。根据错误输出找到对应的 handbook 页面，补充用户能观察到的行为、限制、恢复方法和验收步骤。

## 部署后验收

部署完成后，不要只看首页能打开。按顺序验收：

1. 打开根路径。
2. 刷新任意应用内路由，确认不会 404。
3. 登录测试用户。
4. 创建测试项目和任务。
5. 刷新浏览器确认仍能看到。
6. 在另一台设备或浏览器资料里登录同一账户。
7. 确认同步出现。
8. 测试附件和 Edge Function 功能。
9. 检查浏览器控制台和平台日志。

## 回滚时注意什么

回滚不只是重新部署旧前端。你还要确认：

- 数据库迁移是否已经执行；
- 新前端是否写入了旧版本不认识的字段；
- Edge Function 是否也需要回滚；
- Storage policy 是否变化；
- 用户是否已经创建了新格式数据。

如果只是前端样式或小功能问题，回滚前端通常够用。如果涉及 schema 或同步，先导出数据再做回滚决策。

## 只读恢复证据入口（2026-12-14）

`npm run build` 和 `npm start` 会在读取环境配置后生成 `public/recovery-evidence.html` 与内容指纹命名的 `public/recovery-assets/recovery-evidence-<hash>.js`，并把恢复页使用的 auth canonical bootstrap 复制为 `public/recovery-assets/auth-canonical-storage-bootstrap-<hash>.js`。入口 HTML 使用 `no-store`，每次引用精确的指纹脚本，避免浏览器继续执行旧版静态入口。上线后可在同一浏览器打开 `/recovery-evidence.html?ngsw-bypass`，只读检查 RetryQueue 的 IndexedDB 与 localStorage 两处持久化面。

恢复页只使用专用 `/recovery-assets/` 指纹文件；旧指纹文件只是本地构建残留，不作为跨部署保留承诺，已执行的旧页面不会被重写，跨发布后的延迟请求也不保证仍可取得旧文件。该页面不加载 `index.html`、`main.ts`、Angular 工作区，不启动 Service Worker，也不重放队列。`public/_headers` 对这个精确路径发送 `X-Frame-Options: DENY` 和 `Cache-Control: no-store`。它用现有已存会话执行一次 `/auth/v1/user` 校验，然后调用只读 raw evidence reader；导出件是 `restorable:false` 的检查材料，不是恢复包。

检查材料可以为本账号无法投影的记录提供字段路径、类型、次数与截断原因，不包含该字段的值。单条记录超出节点、深度或路径上限时仍保留在原存储中，导出标为不完整；不会静默丢字段后冒充可恢复。其他账号或归属未知的记录只计数，不遍历其载荷。正常队列契约中已知的顶层可选字段若为 `undefined`，会在 `normalizedOptionalUndefinedPaths` 中列出，因为 JSON 下载会省略这些键；任务载荷和数组中的 `undefined` 仍会被标为不完整。`ownerItemCount` 是成功投影数，`unsupportedItemCount` 是本账号未能投影的记录数。独立恢复标签页的 sessionStorage 检查只代表该标签页，不能推断其他业务标签页的状态。

预览用 `?preview=fixture&state=before` 或 `?preview=fixture&state=result`，只使用合成数据，不读取真实会话或队列。不要把导出件当作完整恢复包，也不要据此清空或合并任一侧队列。
## 下一步

- 准备 Supabase：[Supabase 运维](02-supabase-operations.md)。
- 部署函数：[Edge Functions](03-edge-functions.md)。
## 2026-11-26 发布证据边界

构建或 Preview 成功不等于生产修复完成。生产发布前必须有候选 SHA、迁移演练、artifact 校验和回滚证据；发布后还要读回版本、headers、登录、同步重放和账号隔离结果。

## 开发演示开关不是上线配置

`NG_APP_DEMO_WORKSPACE=1` 只在本地开发目标生效；生产环境、严格构建或非本地部署目标不会启用 Demo 启动脚本。开发预览不提供生产验收证据。首次 SQL 初始化可用 `psql -f scripts/init-supabase-checked.sql`：先检查平台依赖，再按原字节加载初始化脚本；不要在已有生产库重复执行初始化来代替迁移。

## 2026-12-07 PWA 更新与刷新

构建命令会生成 `dist/stats.json`，用于核对首页路由包、文本外壳及预加载依赖。发布前运行 `npm run build:strict` 和 `npm run perf:guard:startup`；必须使用本次构建的统计文件，旧文件或仅合成测试通过不能证明启动体积合格。主页外壳应被预加载，流程图仍保持按需加载，小组件轻量入口继续独立。

版本更新先等待 Service Worker 激活，激活阶段有超时上限；超时不会阻塞页面，也不会删除离线缓存或本地队列。正常更新使用普通页面刷新，只有用户明确选择缓存修复时才走清缓存路径。部署验收应核对实际服务版本和更新后的页面状态，不能只凭按钮消失判断成功。

> **Sentry release identity**
> Git-backed Cloudflare Pages builds use `CF_PAGES_COMMIT_SHA` as the release identity. Do not rely on a stale project-level `NG_APP_SENTRY_RELEASE`; the generated `version.json` must report `sentryRelease` equal to `gitSha` for production.

> 生产 `main` push 由 GitHub Actions 构建并通过 Cloudflare Pages Direct Upload 发布同一份产物；Cloudflare Git 集成只用于 preview。这样私有 Source Map、Debug ID、公开 JavaScript 与部署 URL 都绑定同一 receipt，避免两套生产构建产生不同字节。
>
> Actions 会校验暂存 receipt 与公开 JavaScript，上传 release commit 和私有地图，记录 deploy 并 finalize，再运行受控浏览器 probe、读取 Sentry API 验证源码还原、Span/日志/指标关联、核心 Web Vitals、dropped policy 与告警触发。生产验收 receipt 保留为 Actions artifact；缺少任一项时工作流失败。
