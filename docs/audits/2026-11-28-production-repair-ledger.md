# NanoFlow 生产修复台账（2026-11-28）

## 当前状态

- 工作区：`D:\Code\dde-main-20261128`
- 基线：`origin/main` at `1614794fd0311a271f8968712c53acf0ec937448`
- 修复提交：`03a6222c` (`fix(sync): fence offline receipts and owner upserts`)
- 已推送：`origin/main` 已读回为 `03a6222c`
- 前端生产版本已读回 `version.json.gitSha=0e6d3db4ca838e1ae56cfdc5a4c87cdcca01f24b`。生产数据库已应用 owner-race DDL migration `20261128153245`；业务行、Auth 用户、Storage 对象和队列均未写入/删除（`productionBusinessWrites=0`）。收据 migration 已应用，migration ledger 版本为 `20261128154611`；完整 `productionProof=false` 仍保持，因为 Auth、清理调度、双账号 smoke 和 rollback 读回尚未闭合。

## 已闭合的本地缺口

| 链路 | 修复/证据 |
| --- | --- |
| Focus/routine owner race | `20261128090000_atomic_focus_routine_owner_upsert.sql`；合成双连接 barrier 两轮均 `unauthorized`，对方 owner 行保持；同 owner 更新、新建和跨 owner 拒绝通过。显式事务回滚恢复 body MD5。 |
| Offline operation-ID collision | IndexedDB 同一 readwrite transaction 执行 identity check 与 projection/command/audit/conflictEvidence 写入；不同内容并发提交拒绝且原投影/审计保留；相同内容并发幂等。 |
| Offline remote receipt identity | `20261128100000_offline_command_receipt_identity.sql`；客户端 ACK/unknown reconciliation 与服务端 `command_digest` 同时绑定 owner/entity/command/intent/patch/clock/version；历史 NULL digest 保持 `reconciliation-pending`。合成碰撞、唯一键并发和回滚测试通过。 |
| Attachment signed-URL retry | 签名 URL 暂时失败后不立即发出硬删除；durable upload intent 保留，避免旧清理删除后续同 path 重试对象。`attachment.service` + cleanup focused tests 43 项通过。 |

## 验证为绿

- `npm run test:contracts`：114 文件 / 1118 项通过。
- focused sync/attachment/receipt tests：100 项通过。
- `npm run typecheck`：通过。
- `npm run build`：通过；有既有初始 bundle 预算警告（约 1.21 kB）和 dock-radar 样式预算警告，未作为失败隐藏。
- 定向 ESLint：0 errors；1 条既有 `max-lines-per-function` warning。
- `git diff --check`：通过。
- Ego Lite 生产只读验证：`https://nanoflow.pages.dev` 返回 `version.json.gitSha=1614794f...`（部署仍是旧 SHA）；主文本界面、Focus 懒加载、录音懒加载、Flow 懒加载均能进入。点击“立即同步”后仍显示 1 个失败操作及 207 个待核对记录，符合保留失败证据的 fail-closed 行为，未清除数据。

## 未闭合 / 生产门禁

- 前端新提交已部署到生产，线上 SHA 为 `be277cb4...`。GitHub Actions API 未返回对应 run，推测为 Pages 外部部署路径；GitHub CLI 未登录，不能把 workflow dispatch 说成已执行。
- 生产 `sync_upsert_focus_session` / `sync_upsert_routine_task` 已应用 `20261128153245`；读回分别为 body MD5 `8aa84012131ac841c57f6f1af308b5c7` / `c0907bd763a35c1d04827baf26c2a0f8`，owner predicate 与 zero-row guard 均为 true。
- 生产 `sync_apply_offline_command` 已应用 `20261128154611`；读回 body MD5 `aba5dc9e20471a2892592123c9ef9852`，`sync_get_offline_command_status` 为 `858902a0c4e78f2168ef8e586dea0103`，identity helper 为 `5535b3866ef2fc75b15cbf978c9a7777`。`sync_command_log` 当前 0 行，NULL digest 0 行；没有回填或改写历史收据。
- 生产 `sync_upsert_connection` 已应用 `20261128170000`；读回 body MD5 `d900a39d071de0e2f454dab0b2fe09e3`，stale guard/reason 均为 true；陈旧 payload 会在连接写入前返回 `remote-newer`。
- 过去 24 小时 bounded Auth/PostgREST/Function logs 未观察到 5xx 或 `confirmation_token` 错误；这是当前窗口的无观察结果，不是历史根因证明。Contracts 当前 115 文件 / 1121 项通过。Service Worker 冷启动/旧 chunk、双账号线上读回、Storage/Edge 清理调度仍未达到生产证据门槛；生产 Edge Function 列表已包含 `cleanup-attachments` version 2；cron 调度与 Vault secret 尚未配置，状态保持 `UNVERIFIED`。cleanup-attachments 已部署为生产 version 2，真实 entrypoint 回读为目标 worktree；无 maintenance secret 请求返回 503，未执行清理。worker 的 checkpoint insert fail-closed（503，不推进游标）contract 已通过；Vault secret 与 cron 调度仍 `UNVERIFIED`；生产只读计数显示 `attachment_cleanup_jobs=0`、近 7 天 `cleanup_logs` 运行数为 0，不能解释为“没有附件需要清理”。
- 纯 PostgreSQL fresh-init 执行因缺少 Supabase 平台基线（`auth.users`、`storage`、`supabase_realtime` 等）中止；静态 fresh-init contract 通过，不能把裸 Postgres 执行失败描述成迁移 SQL 生产失败。

## 回滚/恢复

- 本地恢复快照：`%TEMP%\dde-workspace-recovery-20261128-171810`。
- 已执行一条目标绑定生产 DDL migration；没有执行 Auth 用户修改、业务行写入、Storage 删除、队列清除。生产 DDL receipt 与函数 readback 已记录在 Supabase migration ledger。
- 合成 PostgreSQL 容器：`nanoflow-db-chain-20261128`，精确 ID 记录在 `%TEMP%\nanoflow-db-chain-20261128\lifecycle.json`；结束时按生命周期合同停止并保留容器/卷（当前仍运行，尚未清理）。

## 下一步顺序

1. 通过已授权的 GitHub/GitHub Actions 入口 dispatch 生产 workflow，并等待 test/build/deploy 终态；未达到条件保持 `NO_RELEASE`。
2. 部署后读回 `/version.json`、`_headers`、冷/热启动和登录，再做有界同步、双账号隔离与 Flow/Focus/录音 smoke。
3. 目标项目应用两条前向迁移，读回 function/schema hash、migration ledger、owner isolation 和 rollback receipt。
4. 另行处理 connection stale RPC、cleanup cursor/job scheduler、Auth 500 与 Storage cleanup/restore 竞争。

## 2026-11-29 continuation receipt

- 本地修复提交 `058671cdcc75d41101ff02ad34c123548d580220` 已推送到 `origin/main`，GitHub MCP 读回同一 SHA；工作树提交后保持 clean。
- 该提交把附件 Storage 对象从可复用的 `attachmentId.ext` 扩展为可选不可复用的 `attachmentId--storageGeneration.ext`，覆盖上传、恢复、离线重放、导入/导出、备份、签名 URL、下载、硬删除、清理 Edge Function、病毒重扫和 purge receipt。旧附件无 generation 时仍走旧路径。
- 已执行目标绑定 Supabase 前向迁移，工具生成的生产 ledger 版本为 `20261128185509`、名称 `attachment_storage_generation_paths_20261129`。函数 `public.purge_tasks_v3(uuid,uuid[])` 读回 `md5(pg_get_functiondef)=16a7613700b09414a54a2d2683f3bec0`，函数体包含 generation 路径分支；ACL 仍为 `postgres` 与 `service_role`，未新增 authenticated/anon execute。未修改业务行、Auth 用户、Storage 对象或清理队列。
- 字体错误修复已提交：补充字体由 jsDelivr 改为同源 lazy WOFF2 资产（97 个子集完整覆盖）；本地字体合同、附件/恢复 focused tests 与完整 contracts 通过。
- 直接生产只读 Ego 证据目录：`C:\Users\MI\AppData\Local\Temp\nanoflow-prod-ego-smoke-20261129-0220`。生产当前可进入主界面，`version.json` 仍为 `a8d21f9e...`；录音/专注交互触发后可挂载，Flow 可绘制，但当前窗口有 jsDelivr 字体失败记录，且显示 GoJS evaluation 水印。
- 自动硬删除和附件 cleanup cron 继续关闭；旧客户端/旧备份仍可能重新引用已退休路径，服务端退休路径拒绝协议尚未完成。Focus 冲突记录继续保留在失败队列，未重试、删除或伪造成功。
- `productionProof=false`、`productionBusinessWrites=0`（本次执行了前向函数 DDL，但未写业务行/Auth/Storage/队列）、`NO_RELEASE`：GitHub Pages 自动上传仍按 workflow 设计暂停；生产构建/线上 SHA、冷启动、双账号隔离和 rollback 证据尚未闭合。
- 修复了本机 GitHub 代理根因：移除 `D:\Code\dde\.git\config` 中失效的 `http.https://github.com/.proxy=127.0.0.1:7897`；直连 `git ls-remote origin main` 已成功。

## 2026-11-29 post-deploy revalidation

- `https://nanoflow.pages.dev/version.json` 现已读回 `gitSha=fcd232f0f04245f4c3375f0f55acdb2023374557`，`environment=production`，`deploymentTarget=production`，构建时间 `2026-11-28T19:00:56.656Z`。这证明本次 main push 已经进入生产构建/部署读回，不再只是远端提交证据。
- Ego Lite 生产复测：主界面、项目导航、任务列表、录音组件、专注组件和 Flow 均可见；Flow 绘制了任务/小地图；页面正文不再包含 GoJS `evaluation` 水印。
- 生产字体资源已读回同源 `/fonts/lxgw-wenkai-screen.css` 与 `/fonts/lxgw-wenkai-screen-supplement.css`；performance resource 中未出现 jsDelivr 字体 CSS 或字体文件请求。`cdn.jsdelivr.net` 仅保留 HTML 的 preconnect/dns-prefetch，不是字体加载请求。
- 生产 smoke 窗口 2026-11-28T18:00Z 至 2026-11-29T03:00Z：`edge_logs=82`、`function_edge_logs=3`、`postgres_logs=6`，按当前日志属性聚合均未观察到 5xx；这是有界无观察结果，不是历史错误不存在证明。
- 生产只读数据库复核：`attachment_cleanup_jobs=0`、带附件任务数 `0`、带 `deletedAt` 附件任务数 `0`；没有 `cleanup-attachments-daily`，现有三条通用 maintenance cron 保持不变。
- 仍未解决的真实业务记录：1 条 Focus 云端较新冲突；本地快照和完整队列导出入口保留，未点击重试/删除。自动附件硬删除仍 HOLD；双账号隔离、完整冷启动和 rollback 证据仍未闭合，因此 `productionProof=false` 继续保持。

## 2026-11-29 Focus archive and desktop tool continuation

- 提交 `f3c4eb2866de2b6a3d4e2730eb547696dab8c06d` 已部署并读回生产：`version.json.gitSha=f3c4eb28...`，`buildTime=2026-11-28T20:19:43.249Z`。
- Focus remote-newer 冲突新增 owner-scoped IndexedDB 原子归档 API：`focus-conflict-archive:<owner>`。归档保留完整 dead-letter、operation/session identity、action/item SHA-256、远端精确 session evidence 与 `keep-remote-preserve-local` 决策；同 identity 同 payload 幂等，不同 payload 拒绝，事务/readback/owner fence 失败保留原死信。Owner reload 会过滤已确认归档的完全相同材料，归档查找失败不丢源数据。
- Focus 保护仍在 service boundary：retry/dismiss/clear 不能删除受保护冲突；当前 UI 尚未接入远端精确读取与“比较并归档”按钮，因此生产中的 1 条 Focus 冲突仍需导出/人工核对，不能描述为已解决。
- Focus archive/queue backup/storage/owner restore focused suites 共 262 项通过；完整 contracts 117 文件 / 1128 项通过；typecheck、build、encoding、secrets、context7/human-docs/coupled guards 通过。
- 桌面 Focus/录音工具已改为首屏交接后延迟准备；生产 Ego Lite 复测在初始 loading 后挂载真实“切换专注模式”和“长按开始录音”，不再永久停留占位按钮。
- 自动附件硬删除仍关闭；旧客户端退休路径拒绝协议仍未实现，需要永久 retirement ledger、tasks metadata trigger、Storage restrictive policy 和全部删除入口适配，不能用单条 migration 假闭合。
- `productionProof=false` 继续保持：Focus 用户归档入口、附件退休协议、双账号隔离、完整冷启动和 rollback 证据仍未闭合。

## 2026-11-29 Focus archive production smoke

- Ego Lite 生产实机在版本 `3b8c1ad1...` 上点击“核对并归档本地副本”后，收到“已归档本地副本 / 云端版本保持不变，本地快照已保存到归档记录”。随后 Focus 冲突提示、归档按钮和失败队列均从当前视图消失，文本/Flow/录音/专注入口仍可见。
- 该操作只写 owner-scoped IndexedDB archive 与 dead-letter mirror，不调用 stale Focus RPC、不采用本地版本、不清理 Storage、不推进同步游标；生产数据库业务行和 Storage 对象未修改。
- 当前剩余生产边界主要是附件旧客户端退休路径保护、自动硬删除 cron、双账号隔离和 rollback 读回；附件 cleanup 继续关闭。
## 2026-11-29 continuation: production recheck and migration-order gate

- Workspace: `D:\Code\dde-main-20261128`, branch `main`; before this continuation `HEAD=origin/main=0d6aeafaec7f869a6a4506b4bfd88253af91d605`. No commit, push, production DDL, cron change, business-row change, Auth-row change, or Storage-object change was made in this continuation.
- Git transport recheck: no Git `http.*.proxy` config was present; process `ALL_PROXY`/`all_proxy` currently points at `127.0.0.1:7897`, `verge-mihomo` owns a listening socket there, `curl --proxy ... https://github.com` returned HTTP 200, and `git ls-remote origin HEAD` returned the same `0d6aeafa...` SHA. The historical transport failure could not be reproduced; no proxy or Git config was modified.
- Cloudflare Pages readback: production project `nanoflow`, branch `main`, latest deployment `0d6aeafaec7f869a6a4506b4bfd88253af91d605`, deployment status `success`. Ego Lite read `/version.json` with the same SHA and `environment=production`. Service Worker `sw-composed.js` controlled the tested tab and displayed an update-available prompt; this is evidence of a newer client version ready, not proof that it caused all prior startup errors. The update action was not clicked because its fallback may clear client cache.
- Ego Lite production smoke: root route hydrated after the initial 251 ms document load; project/text content, recorder entry, focus toggle, and Flow canvas were visible. Clicking `进入流程图` loaded the Flow panel, with no failed resource observed and no console warning/error event captured for that transition. The UI showed “已保存到云端”. Focus mode was not toggled, the microphone was not activated, and Sync was not clicked; startup background traffic was not fully attribution-checked, so do not treat this as a proof of zero server-side writes.
- Supabase read-only audit: 178 applied migration records, latest `20261128210231`; production generation path version is `20261128185509` / name `attachment_storage_generation_paths_20261129`, followed by regex repair version `20261128210231`. The repository initially had generation source `20261129110000...`, later than the repair migration; the focused replay-order contract went RED (generation filename missing / order unresolved) then GREEN after matching the recorded version/name and restoring the historical preimage before the correction migration.
- Current production `purge_tasks_v3` readback: definition MD5 `2d473c7a91980137a7f03906bc59fafc`; ACL remains `postgres` and `service_role` only; `anon`/`authenticated` have no EXECUTE. `report.pdf` resolves to `pdf` in the deployed regex. No live DDL was applied during this continuation.
- Read-only integrity counts: zero orphan task/project, cross-project connection, missing connection endpoint, cross-project task-parent, or routine-completion relations; zero attachment cleanup jobs, tasks with attachments, and Storage objects in the attachments bucket at observation. These counts do not authorize hard deletion or enable cron.
- Auth/Security Advisor window: 30 Auth log events and 0 observed HTTP 5xx in the bounded 24-hour query; the 13 authenticated SECURITY DEFINER warnings are being reviewed individually, not mass-revoked. Current role checks showed all functions postgres-owned with fixed search paths, no anon EXECUTE, and no anon/authenticated CREATE on `public` or `extensions`. These observations are read-only and are not authenticated adversarial tests.
- Candidate repairs now have focused evidence but are not released: Focus archive restore owner-isolation change (4 suites / 60 tests plus typecheck), and in-flight attachment upload cancellation retirement-outbox fix (4 files / 113 tests plus typecheck). Complete disaster-backup roundtrip and review of the combined attachment-retirement protocol are still in progress.
- A separate static SQL review found a high-confidence concurrent owner-conflict candidate in `sync_upsert_blackbox_entry`: a missing row is checked `FOR UPDATE`, but a direct authenticated INSERT can race before the unguarded `ON CONFLICT (id) DO UPDATE`. This requires synthetic two-connection reproduction and an atomic owner-guard fix before production release.
- A read-only PostgreSQL 17.6 probe of the attachment-retirement candidate sanitizer returned the same sanitized extension for / and \ separators, so the earlier backslash-regex suspicion was not reproduced. However, trim left trailing NBSP/BOM bytes; because the candidate then enforces ASCII-only extensions, such metadata fails closed and can block cleanup. Align this edge with the JavaScript trim behavior and cover it in synthetic SQL before migration approval.
- Gate remains `NO_RELEASE`, `productionProof=false`, `productionBusinessWrites=0` for explicitly initiated application mutations, and Attachment cleanup cron remains disabled. Do not upgrade this to release evidence until the combined test matrix, SQL replay/rollback, owner-isolation tests, deployment/readback, and authenticated smoke are complete.
- Historical WAITING-barrier recovery is already implemented in main ancestor commit 16b736b7420803438c1e1c8c85f7058fa08cba86 (ix: recover abandoned lease waits and reanchor artifact baseline). Current main contains arrier-recover-abandoned-wait, its recovery tests, and the live target registry currently reads RELEASED; no lease script or barrier was changed in this continuation.
