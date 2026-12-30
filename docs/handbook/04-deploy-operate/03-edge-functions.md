---
title: Edge Functions
status: canonical
audience: operator
last_verified: 2026-12-16
category: deploy-operate
source_paths:
  - package.json
  - scripts/supabase-cli.cjs
  - supabase/config.toml
  - supabase/functions/transcribe/index.ts
  - supabase/functions/_shared/widget-common.ts
  - supabase/functions/_shared/widget-fcm.ts
  - supabase/functions/widget-register/index.ts
  - supabase/functions/widget-uninstall/index.ts
  - supabase/functions/widget-summary/index.ts
  - supabase/functions/widget-notify/index.ts
  - supabase/functions/widget-focus-action/index.ts
  - supabase/functions/widget-black-box-action/index.ts
  - supabase/functions/virus-scan/index.ts
  - supabase/functions/cleanup-attachments/index.ts
  - src/config/focus.config.ts
  - src/services/speech-to-text-transcriber.ts
---

# Edge Functions

NanoFlow 当前真正需要运维的 Edge Functions 分成四组：语音转写、Android 小组件、附件扫描/清理、以及一个尚未纳入运行合同的占位目录。先确认你面对的是哪一组，再决定是正常操作、密钥变更，还是基础设施变更。

## 本文内容

- [当前实际在运维范围内的函数](#当前实际在运维范围内的函数)
- [鉴权、CORS 与配置边界](#鉴权cors-与配置边界)
- [正常操作和需要 secretsinfra 的边界](#正常操作和需要-secretsinfra-的边界)
- [安全部署流程](#安全部署流程)
- [按函数组做冒烟验收](#按函数组做冒烟验收)
- [常见失败信号与恢复](#常见失败信号与恢复)
- [日志与证据](#日志与证据)
- [回滚与事故安全](#回滚与事故安全)
- [未纳入运行册的目录](#未纳入运行册的目录)

## 当前实际在运维范围内的函数

`supabase/config.toml` 里当前显式配置并启用运行合同的函数是：

| 函数组 | 函数 | 主要调用方 | 主要成功信号 |
| --- | --- | --- | --- |
| 语音转写 | `transcribe` | 登录用户的浏览器/TWA | `200`，返回 `text`、`duration`、`language` |
| 小组件注册 | `widget-register` | 登录用户的浏览器/TWA | `200`，返回 `widgetToken`、`bindingGeneration`、`expiresAt` |
| 小组件摘要 | `widget-summary` | Android widget | `200`，`trustState: verified`，带 `summaryVersion` |
| 小组件通知 | `widget-notify` | 标准 webhook 或登录用户 JWT `directNotify` | `status: accepted` 且 `deliveryMode: fcm-v1`，或幂等重放时 `status: duplicate` |
| 小组件动作 | `widget-focus-action`、`widget-black-box-action` | Android widget | 实际动作生效，后续 `widget-summary` 反映新状态 |
| 附件扫描 | `virus-scan` | 登录用户或内部重扫调用方 | `health` 返回 `healthy/degraded/unhealthy`；`scan/rescan` 返回扫描结果 |
| 附件清理 | `cleanup-attachments` | 维护调用方 | `200`，返回 `deletedCount`、`storageDeletedCount`、`hasMore`、`nextCursor`、`scanWrapped` |

重要事实：

1. `backup-alert` 的零字节占位入口已由 B18 移除，仓库中没有该函数目录。
2. `supabase/config.toml` 里没有 `[functions.backup-alert]`。
3. 因此本页不把该 slug 当成可操作函数写运行步骤。

## 鉴权、CORS 与配置边界

转写、附件扫描和小组件写入函数的默认 CORS 来源使用当前 NanoFlow 域名。预览开关仅接受本项目的 Cloudflare Pages 预览域名。若实例设置了允许来源覆盖值，部署时也应核对实际允许的域名。

### 网关 JWT 边界

`supabase/config.toml` 里当前配置的活动函数都设置了 `verify_jwt = false`。这不等于“任何请求都能过”，只表示 Supabase 网关不替你做 JWT 拦截，真实的鉴权边界在函数源码里：

| 路径 | 网关层 | 函数内真实边界 |
| --- | --- | --- |
| `transcribe` | `verify_jwt = false` | 必须有 `Authorization: Bearer <user-jwt>`；函数内用 service-role client 调 `auth.getUser()` 校验 |
| `widget-register` | `verify_jwt = false` | 必须有用户 JWT；失败返回 `401 AUTH_REQUIRED` |
| `widget-uninstall` | `verify_jwt = false` | 校验 widget token、设备密钥、当前代际及精确实例。重复移除请求保留首次移除时间 |
| `widget-summary` | `verify_jwt = false` | 必须有 widget bearer token；失败时不仅看 HTTP 状态，还要看 `trustState` 和 `degradedReasons` |
| `widget-focus-action` / `widget-black-box-action` | `verify_jwt = false` | 必须有 widget bearer token，并校验 `token_hash` / `secret_hash` / `binding_generation` / `expires_at` |
| `widget-notify` | `verify_jwt = false` | 二选一：标准 webhook 签名头 + `WIDGET_NOTIFY_WEBHOOK_SECRET`，或用户 JWT + `directNotify: true` 请求体 |
| `virus-scan` 用户动作 | `verify_jwt = false` | `health`、`scan`、`status`、`verify-hash`、`rescan` 都需要用户 JWT |
| `virus-scan` 内部重扫 | `verify_jwt = false` | `action: "rescan-due"` 不用用户 JWT，改用 `x-virus-rescan-secret` 与 `VIRUS_RESCAN_CRON_SECRET` |
| `cleanup-attachments` | `verify_jwt = false` | 只接受维护 bearer secret；源码明确拒绝普通用户 JWT 和 service-role key 作为请求凭据 |

### CORS 边界

不是所有函数都应该接受浏览器跨域请求：

| 路径 | CORS 行为 |
| --- | --- |
| `transcribe` | 只允许白名单 origin；默认包含 `https://dde-eight.vercel.app`、`https://nanoflow.app`、`https://nanoflow.pages.dev`、本地开发地址；`ALLOW_PREVIEW_ORIGINS=true` 时接受受控 preview 域名 |
| `widget-register` / `widget-summary` / `widget-notify` / `widget-focus-action` / `widget-black-box-action` | 共用 `_shared/widget-common.ts` 的白名单和 preview 规则；响应带 `private, no-store` 头 |
| `virus-scan` | 自己维护白名单；允许头额外包含 `x-virus-rescan-secret` |
| `cleanup-attachments` | 没有浏览器 CORS 合同，只是纯 `POST` 维护入口 |

### 共享配置、Secrets 和运行时行为

| 配置或 Secret | 用在什么地方 | 缺失时你会看到什么 | 谁可以改 |
| --- | --- | --- | --- |
| `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` | 所有真实运行函数 | `503 SERVICE_NOT_CONFIGURED` 或等价错误 | Secret / Infra owner |
| `ALLOWED_ORIGINS` / `ALLOW_PREVIEW_ORIGINS` | `transcribe`、widget 系列、`virus-scan` | CORS 命中异常、预检失败、错误 origin 回退到默认 origin | Infra owner |
| `GROQ_API_KEY` | `transcribe` | `503 SERVICE_NOT_CONFIGURED`，日志里有 `[Transcribe] GROQ_API_KEY not configured` | Secret owner |
| `WIDGET_NOTIFY_WEBHOOK_SECRET` | `widget-notify` webhook 路径 | `503 WEBHOOK_SECRET_MISSING` 或 `401 INVALID_SIGNATURE` | Secret owner |
| `FCM_PROJECT_ID` / `FCM_CLIENT_EMAIL` / `FCM_PRIVATE_KEY` | `widget-notify` FCM v1 | 不会真正推送；返回 `202 accepted` 但 `deliveryMode: dry-run` | Secret owner |
| `CLAMAV_API_URL` | `virus-scan` | `health` 走 `degraded/unhealthy`，扫描路径失败 | Infra owner |
| `VIRUS_RESCAN_CRON_SECRET` | `virus-scan` 的 `rescan-due` | `401 INTERNAL_AUTH_REQUIRED` | Secret owner |
| `CLEANUP_ATTACHMENTS_SECRET` 或 `MAINTENANCE_CRON_SECRET` | `cleanup-attachments` | 缺失 `503`，错误 secret 得 `401` | Secret owner |

非 secret 但同样重要的运行时行为配置：

- `widget_limits` 从 app config 读取；默认值是注册 `10/20`、摘要 `30/60/120`、通知 `120/600`、封禁 `300s`、token TTL `30d`、新鲜阈值 `5min`、老化阈值 `60min`。
- `widget_capabilities` 也从 app config 读取；它不是 secret，但会直接改变 widget 行为，不能当成普通排障手段随手改。
- `transcribe` 和前端 `FOCUS_CONFIG.SPEECH_TO_TEXT` 约定一致：`EDGE_FUNCTION_NAME='transcribe'`、`MODEL='whisper-large-v3'`、`LANGUAGE='zh'`、`DAILY_QUOTA=50`、`MAX_FILE_SIZE=25MB`。

## 正常操作和需要 secrets/infra 的边界

### 正常 operator 可以做

- 用仓库脚本部署函数代码。
- 用真实 UI 流程做冒烟验收。
- 看 Network、函数响应 JSON、Supabase Edge Function logs。
- 在收到 `Retry-After` 时按函数给出的等待时间重试。
- 在 widget 或扫描路径出错时收集 `code`、`trustState`、`degradedReasons`、`retryAfterSeconds`、`webhookId`、`nextCursor` 之类的证据。

### 需要 Secret / Infra owner 的动作

- 设置或轮换任何 `supabase secrets set ...` 值。
- 修改 `ALLOWED_ORIGINS`、`ALLOW_PREVIEW_ORIGINS`。
- 修 ClamAV 可用性、修 FCM service account、修 webhook secret。
- 调用 `virus-scan` 的 `rescan-due`。
- 调用 `cleanup-attachments`。

这条边界要记清：缺 secret、缺 service-role、FCM 或 ClamAV 不可用时，单纯重发代码不会恢复服务。

## 安全部署流程

### 1. 先确认你连的是正确 Supabase 项目

仓库已经提供统一包装脚本，不要直接依赖系统里另一个版本的 `supabase` CLI。

```bash
npm run supabase:login
npm run supabase:link
npm run supabase:status
```

仓库脚本来源：

- `package.json` 暴露了 `supabase:*` 命令。
- `scripts/supabase-cli.cjs` 会走仓库里的本地 CLI，并读取 `.env.local`，避免全局环境漂移。

### 2. 先判断这是代码变更，还是 secret / infra 变更

- 只改函数源码：先部署代码，再做冒烟。
- 改 secret：设置 secret 后仍要重新部署对应函数，再做冒烟。
- 改 ClamAV、FCM、webhook、allowed origins：这是 infra 变更，不要混在“普通函数发布”里。

### 3. 部署时优先只动受影响的函数

单函数部署：

```bash
node scripts/supabase-cli.cjs functions deploy transcribe
node scripts/supabase-cli.cjs functions deploy widget-register
# 先部署并核对 apply_widget_uninstall_instance RPC，再发布原生 APK。
node scripts/supabase-cli.cjs functions deploy widget-uninstall
node scripts/supabase-cli.cjs functions deploy widget-summary
node scripts/supabase-cli.cjs functions deploy widget-notify
node scripts/supabase-cli.cjs functions deploy widget-focus-action
node scripts/supabase-cli.cjs functions deploy widget-black-box-action
node scripts/supabase-cli.cjs functions deploy virus-scan
node scripts/supabase-cli.cjs functions deploy cleanup-attachments
```

仓库也提供了统一入口：

```bash
npm run supabase:functions:deploy
```

本地联调入口：

```bash
npm run supabase:functions:serve
```

### 4. 涉及 secret 时，只在 Supabase 侧设置，不要写进仓库

仓库提供的是包装入口，不是把 secret 放进文档或代码里的许可：

```bash
node scripts/supabase-cli.cjs secrets set GROQ_API_KEY=...
node scripts/supabase-cli.cjs secrets set WIDGET_NOTIFY_WEBHOOK_SECRET=...
node scripts/supabase-cli.cjs secrets set FCM_PROJECT_ID=...
node scripts/supabase-cli.cjs secrets set FCM_CLIENT_EMAIL=...
node scripts/supabase-cli.cjs secrets set FCM_PRIVATE_KEY=...
node scripts/supabase-cli.cjs secrets set VIRUS_RESCAN_CRON_SECRET=...
node scripts/supabase-cli.cjs secrets set CLEANUP_ATTACHMENTS_SECRET=...
```

## 按函数组做冒烟验收

### `transcribe`

安全冒烟路径：

1. 用真实登录用户。
2. 通过应用发起一次很短的小音频转写，或构造一次真实 `multipart/form-data` 请求。
3. 观察 `/functions/v1/transcribe` 的响应。

健康信号：

- `200`。
- 返回体包含 `text`、`duration`、`language`。
- 前端会把 `Retry-After` 读出来做受控退避；所以如果服务标记 `retryable: true`，不要立刻狂点重试。

红灯信号：

- `401 AUTH_REQUIRED`：没带用户 JWT 或会话已失效。
- `503 SERVICE_NOT_CONFIGURED`：`SUPABASE_*` 或 `GROQ_API_KEY` 缺失。
- `503 QUOTA_UNAVAILABLE`：配额 RPC 不可用，且带 `Retry-After: 30`。
- `429 QUOTA_EXCEEDED`：当天配额到顶。
- `503 GROQ_TIMEOUT`：Groq 在 25 秒内没回，带 `Retry-After: 30`。
- `502 GROQ_UNREACHABLE`：上游网络不可达，带 `Retry-After: 30`。
- `429 GROQ_RATE_LIMITED`：Groq 自己限流，`Retry-After` 以 Groq 响应为准。
- `502 SERVICE_UNAVAILABLE`：Groq 返回非 429 的上游失败。
- `413 FILE_TOO_LARGE`：超过 25MB。

### `widget-register`

注册和轮换依赖数据库 RPC `apply_widget_register_binding`。发布先应用对应迁移并核对权限，再部署 Edge Function。验证同一次调用写入设备和目标实例，并更新同账号、同安装、原代际仍有效的实例。历史代际无法确认的实例通过重新绑定恢复。

安全冒烟路径：

1. 用真实登录用户完成 widget 绑定或重新绑定。
2. 看 `/functions/v1/widget-register` 的响应。

健康信号：

- `200`。
- 返回 `deviceId`、`bindingGeneration`、`expiresAt`、`widgetToken`、`summaryPath`。

红灯信号：

- `401 AUTH_REQUIRED`：用户 JWT 无效。
- `429 RATE_LIMITED`：看 `retryAfterSeconds`。
- `413 REQUEST_BODY_TOO_LARGE`。
- `400 INVALID_JSON` / `INVALID_ACTION`。

### `widget-summary`

这是 widget 运行期最关键的真相源，不要只看 HTTP `200`。

安全冒烟路径：

1. 完成一次 `widget-register`。
2. 触发 widget 刷新。
3. 看 `/functions/v1/widget-summary` 响应。

健康信号：

- `200`。
- `trustState: verified`。
- 有 `summaryVersion`。
- `freshnessState` 合理，且没有重要 `degradedReasons`。

重点观察字段：

- `trustState`: `verified` / `provisional` / `untrusted` / `auth-required`
- `degradedReasons`
- `summaryVersion`
- `cloudUpdatedAt`
- `freshnessState`

常见退化信号：

- `WIDGET_TOKEN_REQUIRED`
- `DEVICE_NOT_FOUND`
- `DEVICE_REVOKED`
- `TOKEN_INVALID`
- `BINDING_MISMATCH`
- `TOKEN_EXPIRED`
- `INSTANCE_BINDING_MISMATCH`
- `SUMMARY_TOUCH_FAILED`
- `RATE_LIMITED`
- `push-token-missing`
- `summary-version-regressed`
- `dock-count-drift`

如果 `trustState !== verified`，函数还会记 `widget_untrusted_render` 事件。这个比“前端看起来似乎还能用”更值得信。

#### 绑定收尾的原子化（2026-12-16）

`widget-summary` 在返回摘要前必须先确认设备与实例绑定仍然有效。发布调用 `finalize_widget_summary_binding` 的函数版本时，先应用 `supabase/migrations/20261216010000_widget_summary_binding_finalize.sql`；该迁移创建仅 `service_role` 可执行的 RPC，并在同一事务内按 device → instance 锁序重新核对 owner、平台、安装标识、token/secret hash、binding generation、撤销状态与过期时间，然后同时更新两行，或在任一侧不匹配时不产生部分写入。

部署后的验收应区分：

- `401 BINDING_MISMATCH`：设备绑定已在请求期间被撤销、轮换、过期或发生其他变化；让 widget 重新注册，不要手改 `binding_generation`、`token_hash` 或 `secret_hash`。
- `401 INSTANCE_BINDING_MISMATCH`：目标实例已卸载或与当前设备/宿主实例绑定不一致；先核对重新注册与卸载回执，不要通过改库强行恢复。
- `503 SUMMARY_TOUCH_FAILED`：原子 RPC 未执行成功或返回无效状态；先确认上述 migration 已应用、函数版本与数据库 RPC 匹配，再重试刷新。

### `widget-bootstrap-ticket`

排查绑定时，把票据签发、网页兑换和 Android 接收按时间对齐。新版 Edge 的 `widget_ticket_redeem_timing` 每次有效形状的兑换请求记录一行，字段包括阶段、处理步骤、HTTP 状态和总耗时。认证失败及票据尚未通过验证时，阶段为 `unknown`。事件不写入票据、账号、设备或实例标识，也不额外发往 Sentry。

| 观测 | 核对方式 |
| --- | --- |
| `context-settlement` 返回 200 | 核对账号确认回执，再看 Android 是否接收回跳并启动注册阶段 |
| `register-settlement` 或 `register-replay` 返回 200 | 按目标实例读回注册回执和活动绑定，再核对 Android 接收注册回跳及首次摘要 |
| 兑换返回 4xx 或 5xx | 根据阶段、步骤和 HTTP 状态收窄故障范围，用现有响应码核对拒绝原因 |

Edge 日志按阶段聚合，同一时间窗可能包含多台设备。实例归属以该实例的数据库回执与原生日志为准。

### `widget-notify`

这个函数有三种完全不同的输入边界：

1. 标准 webhook 签名头。
2. 登录用户 JWT + `directNotify: true`。
3. FCM fanout 出口。

安全冒烟路径：

1. 正常 operator 优先走真实应用流，而不是自己伪造 webhook。
2. Focus 变化或 Black Box 事件发生后，观察 `/functions/v1/widget-notify`。
3. 只有拥有 secret 的人，才应该验证标准 webhook 或直接改 FCM 凭据。

生产 webhook 仍使用旧版 Focus 投影时，先应用 `20261225150000`，再应用 `20261228050000`。队列激活时会校验预计时长投影的定义。

持久化通知按三步发布。先应用 [回执列迁移](../../../supabase/migrations/20261228055000_widget_notify_delivery_receipt.sql)，确认旧 webhook 与调度保持原状。再部署对应版本的 Edge，确认旧 webhook 仍可送达，并在受控环境验证持久化回执、临时限流和部分送达重试。最后应用 [outbox 激活迁移](../../../supabase/migrations/20261228060000_widget_notify_durable_outbox.sql)，读回触发器、每分钟调度和首批结算。

自托管实例缺少 pg_cron、未建立队列调度或调度已暂停时，新事件使用单次签名投递。已有队列记录会保留，待调度恢复后按原规则结算。

临时限流按 HTTP 响应时间和 Retry-After 计算。调度恢复时，等待期已结束的事件可立即重试。同一事件最多投递六次。经响应和回执确认的限流可把期限延长至首次入队后最多 24 小时。到期或耗尽尝试的事件在队列中保留失败状态和原始最小化载荷，供七天内排查。回退时先导出队列。如果存在调度任务，记录其 ID，暂停任务并确认当前执行已退出。用 [回退 SQL](../../../scripts/release-manifests/20261228-widget-notify-durable-outbox.rollback.sql) 恢复签名 webhook。脚本会核对当前函数和任务定义，移除已暂停的调度与队列处理入口，保留待处理事件和回执。确认原 webhook 已恢复后，再回退 Edge。重新启用时先部署兼容的 Edge，再应用队列激活迁移。保留的待处理记录按原重试时间继续处理，终态记录保留供核查。回退保留收紧后的 webhook 调用权限。

健康信号：

- `status: accepted` 且 `deliveryMode: fcm-v1`。
- 幂等重放可接受 `status: duplicate`。

需要立刻分流的信号：

- `503 WEBHOOK_SECRET_MISSING`
- `401 INVALID_SIGNATURE`
- `401 INVALID_JWT`
- `400 INVALID_PAYLOAD`
- `409 status: processing`，并带 `Retry-After`
- `202 status: accepted` 但 `deliveryMode: dry-run`
- `202 status: skipped` 且 `reason: push-provider-unavailable`
- `202 status: skipped` 且 `reason: notify-rate-limited`

`deliveryMode: dry-run` 的含义很明确：函数接受了事件，但没有真正把推送送进 FCM。最常见原因是 `FCM_PROJECT_ID`、`FCM_CLIENT_EMAIL`、`FCM_PRIVATE_KEY` 缺失。

### `widget-focus-action` 和 `widget-black-box-action`

这两条路径都不适合用“伪请求”做日常冒烟，最安全的验收方式是直接点真实 widget。

健康信号：

- 交互成功。
- 下一次 `widget-summary` 能反映这次动作。

关键失败码：

- `401 AUTH_REQUIRED`
- `401 TOKEN_INVALID`
- `401 DEVICE_REVOKED`
- `401 TOKEN_EXPIRED`
- `500 DEVICE_LOOKUP_FAILED`

Focus 发布涉及回执和数据库时，先部署能识别会话证明的 Edge，再应用对应的 RPC 迁移。回滚时先恢复 RPC，再恢复 Edge。迁移切换期间，指定会话的重放若遇到旧 RPC，可能返回 `503 RECEIPT_IDENTITY_LOOKUP_FAILED`。应核对两端版本，再使用原操作 ID 重试。跨会话返回 `409 OPERATION_ID_CONFLICT`，此时保留原回执。回执表继续维持原有权限。

真机验证时，准备一个等待中的任务和一个可接续的任务。完成或暂停当前任务后，检查摘要是否保留前者的等待时间并选中可接续任务。再断网提交一次操作，恢复网络后按同一操作 ID 核对唯一结算。

`widget-black-box-action` 的源码合同还明确了两点：

- `read` 不是永久消失，只是短时缄默，后续会在 cooldown 后重新出现。
- `complete` 会把条目标成完成，并在后续摘要里移出大门队列。

### `virus-scan`

最安全的生产冒烟是先做 `health`，再决定要不要碰真实文件。

安全冒烟路径：

1. 用真实用户 JWT 调 `action: "health"`。
2. 如果这次发布改到了真实扫描逻辑，再用一个专门的测试附件做 `scan` / `status` / `rescan`。
3. `rescan-due` 只属于拥有 `VIRUS_RESCAN_CRON_SECRET` 的内部调用方。

健康信号：

- `health` 返回 `status: healthy` 或 `status: degraded`，并带 `clamav` 布尔值。
- `scan` / `rescan` 正常返回扫描结果。
- `rescan-due` 正常返回 `{ scanned, deferred, requested }`。

关键失败信号：

- `401 AUTH_REQUIRED`：用户动作没过 JWT 校验。
- `401 INTERNAL_AUTH_REQUIRED`：`rescan-due` 的 secret 不对。
- `503 SERVICE_NOT_CONFIGURED`
- `413 File too large (max 10MB)`
- `404 Scan record not found`
- `429 Rescan rate limited`
- `409 Rescan already in progress`
- `404 File not found in storage`
- `502 Failed to download file for rescan`
- `409 Storage object changed during rescan`
- `409 Rescan result superseded`
- `500 Failed to claim due rescans`

### `cleanup-attachments`

这不是“顺手点一下”的函数。它没有 dry-run 分支，调用就会真的删除 Storage 文件并更新任务附件状态。

安全冒烟策略：

- 正常 operator 不在生产上做例行冒烟。
- 只有在明确维护窗口和明确目标下，才让 secret owner 调用。

调用后应看这些字段：

- `success`
- `message`
- `deletedCount`
- `storageDeletedCount`
- `dbUpdatedCount`
- `hasMore`
- `tasksProcessed`
- `nextCursor`
- `scanWrapped`

字段解释：

- `hasMore=true`：本轮没扫完，还需要下一次受控调用。
- `nextCursor`：下一轮继续的位置。
- `scanWrapped=true`：扫描游标已经从表尾绕回表头，这不是报错，只是轮转证据。

## 常见失败信号与恢复

### 转写故障

先看函数响应码，再看 logs：

| 信号 | 含义 | 恢复动作 |
| --- | --- | --- |
| `401 AUTH_REQUIRED` | 用户会话没带上 | 让用户重新登录后重试 |
| `503 SERVICE_NOT_CONFIGURED` | `SUPABASE_*` 或 `GROQ_API_KEY` 缺失 | 由 secret owner 修 secret，再重新部署对应函数 |
| `503 QUOTA_UNAVAILABLE` | 配额 RPC 暂时不可用 | 尊重 `Retry-After`，不要立即连点 |
| `429 QUOTA_EXCEEDED` | 用户当日配额用尽 | 不要继续重试 |
| `503 GROQ_TIMEOUT` / `502 GROQ_UNREACHABLE` / `429 GROQ_RATE_LIMITED` / `502 SERVICE_UNAVAILABLE` | Groq 上游问题 | 按 `Retry-After` 等待；代码回滚通常无效，先判定是不是上游或 secret 问题 |

### Widget 故障

先分清是注册、摘要、通知还是动作。

| 路径 | 第一观察点 | 第二观察点 |
| --- | --- | --- |
| `widget-register` | `401/429/413/400` | 是否返回了新的 `widgetToken` / `bindingGeneration` |
| `widget-summary` | `trustState` | `degradedReasons`、`summaryVersion`、`freshnessState` |
| `widget-notify` | `status` / `deliveryMode` | `webhookId`、`Retry-After`、`reason` |
| `widget-focus-action` / `widget-black-box-action` | `401/500` | 下一次 `widget-summary` 是否修正了状态 |

恢复原则：

1. `auth-required`、`token-mismatch`、`binding-mismatch`、`token-expired` 一类问题，优先让 widget 重新注册，不要先手改数据库。
2. `deliveryMode: dry-run`、`PUSH_PROVIDER_UNAVAILABLE` 先查 FCM 凭据，不要先怀疑摘要逻辑。
3. `status: processing` 或 `notify-rate-limited` 必须尊重返回的 `Retry-After`。
4. FCM 返回 `unregistered` / `invalid-token` 时，函数会自动把对应 `push_token` 清空；恢复路径是让设备重新注册，而不是继续盲推。

### 附件扫描和清理故障

| 信号 | 含义 | 恢复动作 |
| --- | --- | --- |
| `health => degraded/unhealthy` | ClamAV 或扫描链路异常 | 先恢复 `CLAMAV_API_URL` 指向的服务，再测 `health` |
| `rescan => 404 File not found in storage` | DB 里有记录，Storage 对象没了 | 先判定对象是否已被删除或路径漂移 |
| `rescan => 409 Storage object changed during rescan` | 对象版本变了 | 不要强推，等对象稳定后再重扫 |
| `rescan => 429/409` | 被最小间隔或并发占用保护住了 | 按返回的 `retryAfterSeconds` 再试 |
| `cleanup-attachments => success=false` 或大量 `storageErrors` / `dbErrors` | 真正的删除或回写失败 | 停止继续调用，先保留证据，再处理 |

## 日志与证据

排障时不要只记“失败了”，要记函数自己的证据。

### `transcribe`

重点搜这些日志前缀：

- `[Transcribe] No Authorization header`
- `[Transcribe] Quota reservation error`
- `[Transcribe] GROQ_API_KEY not configured`
- `[Transcribe] Groq API timed out after`
- `[Transcribe] Groq API fetch failed`
- `Transcribe Error:`

同时保留：

- HTTP 状态码
- `code`
- `retryable`
- `Retry-After`

### Widget 系列

widget 共用 `logWidgetEvent()`，日志前缀是：

```text
[WidgetTelemetry]
```

重点事件：

- `widget_register_failure`
- `widget_register_success`
- `widget_instance_install`
- `widget_untrusted_render`
- `widget_push_dirty_sent`
- `widget_push_dirty_dropped`

采证时至少保留：

- `trustState`
- `degradedReasons`
- `webhookId`
- `deliveryMode`
- `retryAfterSeconds`
- 相关 `userId/deviceId/instanceId` 的脱敏值

### `virus-scan`

重点证据：

- `status: healthy/degraded/unhealthy`
- `Unauthorized request for action`
- `Claimed rescan error`
- `Due rescan claim returned ...`
- `retryAfterSeconds`
- `scanned/deferred/requested`

### `cleanup-attachments`

重点证据：

- 响应里的 `deletedCount`、`storageDeletedCount`、`dbUpdatedCount`、`hasMore`、`nextCursor`、`scanWrapped`
- 运行时 `Cleanup error:`

注意：源码允许 `cleanup_logs` 表不存在；如果表不存在，只会警告，不会阻断清理本身。所以“没看到 `cleanup_logs` 记录”不能单独证明函数没跑。

## 回滚与事故安全

### 什么情况适合直接回滚代码

- 刚部署完代码，马上出现新的 `400/401/500` 行为回归。
- 响应结构变了，调用方立刻解析失败。
- widget 摘要、动作或扫描逻辑只在这次发布后开始坏。

做法：

1. 只回滚受影响函数。
2. 仍然使用同一个仓库包装脚本重新部署已知良好的源码版本。
3. 回滚后立刻做同一条冒烟路径，不要只看“部署成功”。

### 什么情况代码回滚通常没用

- `GROQ_API_KEY`、`SUPABASE_SERVICE_ROLE_KEY`、`WIDGET_NOTIFY_WEBHOOK_SECRET`、`FCM_*`、`VIRUS_RESCAN_CRON_SECRET`、`CLEANUP_ATTACHMENTS_SECRET` 缺失或错误。
- `CLAMAV_API_URL` 指向的服务本身不可用。
- `ALLOW_PREVIEW_ORIGINS` / `ALLOWED_ORIGINS` 配错导致 CORS 不通。

这些都应该先按 secret 或 infra 事故处理。

### 事故时先停哪条路径

- `widget-notify` 故障：先停 webhook 或 `directNotify` 的触发方，不要反复重发同一事件。
- `virus-scan` 的 `rescan-due` 故障：先停发 `x-virus-rescan-secret` 的内部调用方。
- `cleanup-attachments` 故障：先停维护调用方。它没有 dry-run，也不是“多试几次就安全”的函数。

### 事故时不要做什么

- 不要把 service-role key 塞进前端排障。
- 不要为了看 widget 是否恢复，手改 `binding_generation`、`token_hash` 或 `push_token`。
- 不要在 `Retry-After` 还没到时连续重试 `transcribe`、`widget-notify` 或 `virus-scan rescan`。
- 不要把 `cleanup-attachments` 当作普通健康检查。

## 未纳入运行册的目录

`backup-alert` 原先只有零字节占位入口；B18 已移除该文件，仓库中没有该函数目录：

- 仓库没有 `backup-alert` 入口文件。
- `supabase/config.toml` 没有对应 `[functions.backup-alert]`。

因此本运行册不提供该 slug 的部署、验收、回滚或事故步骤。若未来需要告警功能，应先定义真实入口、调用方、鉴权和配置合同，再另行实现与审查。

## 备份包的可选设备证据字段（2026-12-16）

云端备份的共享类型 `BackupLocalState` 增加可选字段 `legacyRetryReviewDevice`，用来原样透传客户端收集到的 unknown-owner 旧记录设备证据。

运维边界：

- Edge Function 只做透传：不按当前账号改写 owner，不并入 `legacyRetryReview`，也不据此排入重试。
- 不带该字段的旧客户端仍然兼容；服务端不得因为缺少字段而拒绝请求。
- 收到该字段时，其内容不是当前用户数据，不能出现在面向用户的查询结果里。

字段形状与恢复语义见 `docs/context7/contracts/legacy-retry-device-evidence.md`。

备份共享类型同时接受可选的 `retryQueueMemoryEvidence` 和 `retryQueueCoverage`。前者只保留当前账号可证明归属的内存原始证据，后者记录磁盘与内存读取的覆盖情况；未知或读取失败不能解释为队列为空。

这两个字段不改变 Edge 的执行行为，不需要新增数据库列或环境变量。恢复与重放仍只读取经过校验的 `retryQueue`，不得把内存证据合并进可执行队列。完整恢复材料缺少必要证据时会受阻，应先下载原始证据包核对，不能靠清空浏览器数据或重新提交请求绕过。旧备份没有这两个字段时，不能宣称其覆盖了内存中的待处理操作。

## Android 小组件重加与旧卸载请求

先依序应用实例安装标识、Gate 动作和 Focus 动作的迁移 `20261228020000`、`20261228030000`、`20261228040000`。读回 `widget_instances.activation_id`，确认 `apply_widget_uninstall_instance_v2`、`apply_widget_black_box_action_for_instance` 和 `apply_widget_focus_action_for_instance` 已进入 PostgREST schema cache，并核对函数执行权限。

按同一候选版本更新 `widget-bootstrap-ticket`、`widget-register`、`widget-uninstall`、`widget-black-box-action` 和 `widget-focus-action`。预先记录各入口的部署版本、入口文件和共享依赖 SHA-256。部署后从线上读回并复核这些文件，再发布配套网页与 Android 宿主。`widget-summary` 源码和依赖一致时可沿用线上版本，仍需验证首份摘要。推送按本章 `widget-notify` 的顺序接入。

新版重新注册后，旧卸载请求可能返回 HTTP 409 和 `WIDGET_ACTIVATION_MISMATCH`。保留原操作供核对，确认当前实例仍为活动状态并能刷新摘要。尚未完成新版注册的实例仍使用旧协议。

新版宿主的 Gate 已读和完成请求会携带实例与安装标识。发布宿主前，先应用 Gate 动作迁移并部署 `widget-black-box-action`。若收到 `WIDGET_ACTIVATION_MISMATCH`，核对在请求期间是否发生重绑或重加。

新版宿主的 Focus 完成、等待和切换请求也会携带安装标识。应用 Focus 动作迁移后更新 `widget-focus-action`。核对旧安装发出的写请求会返回 `WIDGET_ACTIVATION_MISMATCH`，并确认已结算的历史回执仍可查询。

## 2026-12-29 `widget-notify` 跨通道语义去重与 outbox 结算

`widget_notify_events.webhook_id` 记录首次声明该事件的传输 ID。可空的 `semantic_event_id` 用于合并 PWA 直连和数据库触发器上报的同一次 Focus 开始或结束。后台队列通过 Edge 响应定位原回执，并根据回执状态确认已投递、跳过、失败或等待重试。正在进行的会话内切换任务和修改等待时长仍各自发送更新。

先核对目标项目迁移账本，再定向应用 `20261229020000_widget_notify_semantic_dedupe.sql`，读回可空列和部分唯一索引。部署 `widget-notify` 后，用同一条测试事件核对回执、桌面摘要和后台队列的结算。另测一次限流，确认原回执仍可重试。迁移时间戳早于生产最新条目时，以目标项目的实际迁移记录为准。

没有独立传输回执时，后台队列只使用关联 HTTP 响应中的语义回执标识，并核对账号、会话和生命周期。原回执为 `accepted-fanout` 才记为已投递。原回执失败则保留待检查的事件，限流则按回执和 `Retry-After` 处理。缺少关联响应、标识不符或回执尚未结算时，继续按原重试边界处理。

PWA 先通知时，Edge 从当前账号的数据库会话获取时间和状态，供 Android 快速刷新。若这时会话尚未写入或版本无法核验，由提交后的数据库触发器继续通知。

## Focus 等待离线补传

先部署支持等待版本的 `widget-focus-action`，确认线上读回的函数版本和文件与候选一致，再发支持新参数的 Android 宿主。此改动不需要数据库迁移。旧宿主未发送新参数时仍按服务端接收时间开始等待。

新版宿主提交原点击时间和所见的 Focus 会话修订。新动作只在原会话修订仍有效时写入；时间戳仅用于等待期限，不修改数据库写入时间或回执有效期。遇到 `409 FOCUS_SESSION_REVISION_CHANGED`，先刷新小组件并核对当前任务，不要把新修订填到旧队列里重新提交。已结算的重试仍应返回原回执。

上线用测试账号验证两条路径：断网后选择短时等待，超过原截止再联网，确认没有重开等待且只结算一次；另在 PWA 将前台任务切走再切回，确认旧等待不会写入。若失败，保存原回执和设备证据，用部署前备份恢复 Edge；恢复到不支持新作用域的版本后，不继续发布配套 APK。

## 下一步

- Supabase 主体运维：[Supabase 运维](02-supabase-operations.md)。
- 通用线上排障：[生产排障](04-production-troubleshooting.md)。
- 转写专项问题：[transcribe-troubleshooting.md](../../transcribe-troubleshooting.md)。
