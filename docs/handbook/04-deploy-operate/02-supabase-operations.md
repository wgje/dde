---
title: Supabase 运维
status: canonical
audience: operator
last_verified: 2026-12-13
category: deploy-operate
source_paths:
  - README.md
  - package.json
  - scripts/init-supabase.sql
  - src/services/supabase-client.service.ts
  - src/config/attachment.config.ts
  - src/services/attachment.service.ts
  - src/services/attachment-upload-outbox.service.ts
  - src/services/disaster-backup.service.ts
  - src/services/import-backup-conversion.helpers.ts
  - supabase/functions/_shared/backup-utils.ts
  - supabase/functions/cleanup-attachments/index.ts
  - supabase/functions/cleanup-attachments/cleanup-outbox.ts
  - docs/handbook/01-get-started/04-cloud-sync-setup.md
  - docs/handbook/03-data-sync-safety/03-backup-and-restore.md
---

# Supabase 运维

NanoFlow 把 Supabase 当成正式数据平面，而不是“可选云端增强”。只要这个私有实例启用了登录、同步、附件或 Edge Function，Supabase 的项目配置、RLS、Storage 和维护函数就直接决定用户数据是否安全、是否能恢复、以及跨设备是否可信。

这页只写当前仓库已经落地的能力和边界。不要把旧方案、计划文档或 Supabase 平台默认能力误写成“本仓库已经实现”。

## 本文内容

- [先区分低风险检查和高权限变更](#先区分低风险检查和高权限变更)
- [实例最小接线与首次验收](#实例最小接线与首次验收)
- [RLS 与 ownership 核验](#rls-与-ownership-核验)
- [私有附件桶、软删除与 30 天清理](#私有附件桶软删除与-30-天清理)
- [PostgREST 请求前置检查](#postgrest-请求前置检查)
- [迁移与类型生成](#迁移与类型生成)
- [备份与恢复边界](#备份与恢复边界)
- [安全诊断顺序](#安全诊断顺序)
- [不要做什么](#不要做什么)
- [下一步](#下一步)

## 先区分低风险检查和高权限变更

先判断你现在是在做“读状态”还是“改基础设施”。这两类动作混在一起，最容易把一次普通排障变成数据事故。

| 动作 | 需要什么 | 会不会改实例 | 什么时候做 |
| --- | --- | --- | --- |
| `npm run supabase:status`、查看 Dashboard、运行只读 SQL、双浏览器验收 | 已登录的项目只读访问 | 否 | 日常检查、上线后验收、故障初判 |
| `npm run db:types` | 已 link 到正确项目 | 否（只更新本地类型文件） | schema 已经变更后，同步前端类型 |
| `npm run supabase:db:push` | 项目写权限、正确 link | 会改 schema / policy / function | 发布迁移时 |
| 在 Storage Dashboard 创建 `attachments` 桶 | Supabase 项目管理员权限 | 会改 Storage 配置 | 首次建库，或桶被误删后恢复 |
| 部署 `cleanup-attachments`、`virus-scan` 等 Edge Function | 函数部署权限 | 会改服务端行为 | 首次接线或函数更新 |
| 配置 `SUPABASE_SERVICE_ROLE_KEY`、`CLEANUP_ATTACHMENTS_SECRET` 等 Secrets | Secret / 平台权限 | 会改服务端能力 | 只有维护函数或服务端能力需要时 |
| 手动调用 `cleanup-attachments` | 维护 Bearer secret | 会改任务附件元数据和 Storage 删除队列 | 受控维护窗口、验证清理链路 |
| `npm run supabase:db:reset` | 项目写权限 | 会清库 / 重建 | 只允许本地开发或一次性测试库，禁止对任何真实数据实例执行 |

如果你只是确认“实例现在是不是安全可用”，优先停在前两行。只有确认问题必须靠 schema、函数或 Secrets 修复时，才进入高权限操作。

## 实例最小接线与首次验收

这套私有实例的最小接线不是“库能连上”就算完成，而是下面五件事同时成立。

### 1. 前端只拿同一个项目的公开连接值

当前前端只认两项环境变量：

```bash
NG_APP_SUPABASE_URL=https://your-project.supabase.co
NG_APP_SUPABASE_ANON_KEY=your-anon-key
```

可见信号：

- `README.md` 和 [云同步配置](../01-get-started/04-cloud-sync-setup.md) 都把这两项列为云同步最少配置；
- `src/services/supabase-client.service.ts` 在未配置时会抛出 `Supabase 未配置，请提供 NG_APP_SUPABASE_URL 与 NG_APP_SUPABASE_ANON_KEY`；
- 前端如果发现 URL 和 anon key 不一致，或把敏感 key 放进 anon key 位置，会阻止初始化并进入本地离线回退。

这一步是普通使用者和实例维护者的分界线。使用者不能靠自己电脑上的 `.env.local` 修复已经发布的网站；真正的修复发生在构建环境或托管平台变量里。

### 2. CLI 已经连到正确项目

仓库暴露的 Supabase CLI 入口在 `package.json`：

```bash
npm run supabase:login
npm run supabase:link
npm run supabase:status
```

如果你在跑本地 Supabase 栈，再用：

```bash
npm run supabase:start
npm run supabase:status
```

可见信号：

- `status` 显示的是你当前要维护的那个项目或本地栈，而不是别的测试项目；
- 任何后续 `db push`、`db pull`、`db:types` 都应基于同一个已确认的目标。

### 3. schema 和 policy 已应用到目标项目

首次建库或发布 schema 变更时，使用：

```bash
npm run supabase:db:push
```

当前仓库要求 schema 变更走迁移，而不是只在 Dashboard 里手改。`scripts/init-supabase.sql` 也明确把表、RLS、RPC、触发器、索引和维护函数写在代码里。

可见信号：

- `db push` 成功结束，没有停在某条 migration 或 SQL error；
- RLS / policy / function 的核验结果与下文一致；
- 前端对这个 schema 的字段访问能通过后续 `db:types` 和验收。

### 4. `attachments` 桶已手动创建成私有桶

当前仓库没有把 `attachments` 桶的创建自动写进 migration。`scripts/init-supabase.sql` 的源注释明确要求在 Dashboard 中创建：

- Name: `attachments`
- Public: `false`
- File size limit: `10MB`

同时，前端代码还固定了：

- 每任务最多 `20` 个附件；
- 图片缩略图最大 `200`；
- 签名 URL 过期时间 `30` 天；
- Storage 上传 `cacheControl` 为 `31536000` 秒。

因此，这里不是“只要有桶就行”，而是“桶名、私有性和文件体积边界都要与前端预期一致”。

### 5. 首次同步验收真的跑过

不要把“控制台看起来没报错”当成上线完成。当前 handbook 的云同步验收要求至少做一轮小项目验收：

1. 设备 A 登录。
2. 创建测试项目和两个测试任务。
3. 等待同步稳定。
4. 设备 B 或另一个浏览器资料登录同一账户。
5. 确认测试项目出现。
6. 在设备 B 修改一个任务标题。
7. 回到设备 A，确认变更能看到。
8. 如果启用了附件，上传一个很小的 `.txt` 文件并在另一端打开。

可见信号：

- 任务结构跨设备出现；
- 附件跨设备可读；
- 没有出现“配置帮助”、本地离线回退或附件权限错误。

## RLS 与 ownership 核验

当前实例的数据隔离不是靠“前端只显示自己的项目”，而是靠 RLS、policy 和 helper 函数。只要这里不对，前端再谨慎也不能当安全边界。

### 先查 RLS 是否真的打开并强制

用只读 SQL 查关键表：

```sql
select
  c.relname as table_name,
  c.relrowsecurity as rls_enabled,
  c.relforcerowsecurity as rls_forced
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public'
  and c.relname in (
    'projects',
    'project_members',
    'tasks',
    'connections',
    'user_preferences',
    'black_box_entries',
    'transcription_usage',
    'focus_sessions',
    'routine_tasks',
    'routine_completions',
    'attachment_scans',
    'quarantined_files',
    'attachment_cleanup_jobs'
  )
order by c.relname;
```

你应该看到：

- `projects` / `tasks` / `connections` / `user_preferences` 至少 `rls_enabled = true`；
- `black_box_entries`、`focus_sessions`、`routine_tasks`、`routine_completions`、`attachment_scans`、`quarantined_files`、`attachment_cleanup_jobs` 也已经启用；
- `scripts/init-supabase.sql` 末尾还会把多张表切到 `FORCE ROW LEVEL SECURITY`。

只要这里有一张核心表没开 RLS，先停下，不要继续把实例交给真实用户。

### 再查 policy 名称和作用域

```sql
select
  schemaname,
  tablename,
  policyname,
  cmd,
  roles,
  qual,
  with_check
from pg_policies
where
  (schemaname = 'public' and tablename in (
    'projects',
    'project_members',
    'tasks',
    'connections',
    'user_preferences',
    'black_box_entries',
    'focus_sessions',
    'routine_tasks',
    'routine_completions',
    'attachment_scans',
    'quarantined_files',
    'attachment_cleanup_jobs'
  ))
  or (schemaname = 'storage' and tablename = 'objects')
order by schemaname, tablename, policyname;
```

当前仓库的锚点信号是：

- `projects` 有 `owner select/insert/update/delete`；
- `project_members` 只允许项目 owner 管；
- `tasks` / `connections` 不是直接看 `tasks.user_id`，而是通过 `user_accessible_project_ids()`、`user_has_project_access(project_id)`、`user_is_project_owner(project_id)` 做 project 级 ownership；
- `user_preferences` 走 `auth.uid() = user_id`；
- `storage.objects` 上有 `Users can upload/view/delete/update own attachments`，并且目录首段必须等于 `auth.uid()`；
- `attachment_scans`、`quarantined_files`、`attachment_cleanup_jobs` 都是 `service_role` 专用策略。

这里最容易误判的一点是 `tasks`。当前 schema 不应该用“有没有 `tasks.user_id`”来审 owner；该仓库的 owner 关系通过 `project_id -> projects.owner_id` 和访问 helper 函数确认。

### 最后做两账户隔离验收

只读 SQL 能证明策略存在，但不能代替双账户验收。至少做这两件事：

1. 用账户 A 创建测试项目、任务和一个小附件。
2. 用账户 B 登录，确认看不到账户 A 的项目，也不能读到 A 的附件。

如果账户 B 能看到 A 的结构数据或附件，或者账户 A 看不到自己的数据，先冻结新写入，再修 RLS。不要先改前端，不要先改缓存。

## 私有附件桶、软删除与 30 天清理

当前附件链路有三层：私有桶、前端软删除、服务端后台清理。只修其中一层，结果通常是“眼前看似正常，几周后数据或成本开始出问题”。

### 桶和路径必须符合当前代码预期

当前前端上传和读取都固定使用：

- bucket: `attachments`
- 路径格式：`{owner_id}/{project_id}/{task_id}/{attachmentId}.{ext}`
- 私有签名 URL：`30` 天
- 单文件大小上限：`10MB`
- 每任务附件上限：`20`

`scripts/init-supabase.sql` 的 `storage.objects` policy 也直接按路径首段校验：

- 上传：`(storage.foldername(name))[1] = auth.uid()::text`
- 读取：同样只允许读自己目录
- 删除 / 更新：同样只允许自己目录

如果桶名对了，但路径首段不是 owner id，RLS 一样会拒绝。

### 正常删除不是硬删

`src/services/attachment.service.ts` 明确把“正常删除”定义成软删除：

- 用户侧删除调用 `markAsDeleted()`；
- 注释写明“正常删除应使用 markAsDeleted 进行软删除”；
- 真正的硬删除接口 `deleteFile()` / `deleteFiles()` 仅供清理任务使用。

这意味着：

- 用户刚删掉附件时，不应指望 Storage 对象立刻消失；
- 只要清理任务还没跑，过期对象就可能继续留在桶里；
- 误把“对象还在桶里”当成“前端没删成功”，很容易做出错误人工修复。

### 30 天清理靠 `cleanup-attachments`，不是靠前端定时器

当前仓库里实际存在的清理服务端能力是 `supabase/functions/cleanup-attachments`，不是假想的通用备份 worker。它做三件事：

1. 扫描 `tasks.attachments` 中 `deletedAt` 超过 `30` 天的软删除附件；
2. 用 `claim_task_attachment_cleanup(...)` 做 `updated_at` CAS 更新，并把 Storage 删除任务写入 `attachment_cleanup_jobs`；
3. 用 `claim_attachment_cleanup_jobs(...)` + Storage `remove()` 处理持久化 outbox，失败会指数退避重试。

这条链路的安全边界也已经写死：

- 只能 `POST`；
- 请求 Bearer 不是用户 JWT，也不是 service-role key，而是 `CLEANUP_ATTACHMENTS_SECRET` 或 `MAINTENANCE_CRON_SECRET`；
- 函数内部才读取 `SUPABASE_URL` 与 `SUPABASE_SERVICE_ROLE_KEY`；
- 缺 secret 返回 `503 Maintenance secret is not configured`；
- 缺服务端配置返回 `503 Supabase service configuration is not configured`；
- Bearer 不对返回 `401 Unauthorized`。

所以，手动触发清理时要记住一条红线：请求凭据和函数内部的 service-role 凭据不是同一件事。不要把 service-role key 当作 HTTP Bearer 去调用这个函数。

### 成功、空跑和异常各自会看到什么

`cleanup-attachments` 的 HTTP 返回体会给出操作者真正可见的结果：

- 空跑：`success: true`，`message: "No expired attachments to clean up"`
- 正常处理：`success`、`deletedCount`、`storageDeletedCount`、`dbUpdatedCount`
- 分页续跑信息：`hasMore`、`tasksProcessed`、`nextCursor`、`scanWrapped`
- 错误摘要：`storageErrors`、`dbErrors`

如何解读：

- `deletedCount > 0` 但 `storageDeletedCount = 0`：说明找到过期附件了，但对象删除没有完成；
- `dbUpdatedCount < deletedCount`：说明一部分任务在清理窗口里发生了 `updated_at` 变化，CAS 没抢到；
- `hasMore = true`：本轮只是扫完了当前页面，不是实例已经彻底清空；
- 长期只看到 `No expired attachments to clean up`，但桶容量持续上涨：检查是否只有 outbox 在失败重试，或软删除根本没有被写入。

### 病毒扫描和隔离区是 service-only 能力

当前 schema 还定义了：

- `attachment_scans`
- `quarantined_files`

这两张表都启用了 RLS，并且只给 `service_role` 开策略和权限。普通认证用户不应直接查表；前端也被明确设计成“通过 Edge Function 间接访问”。如果你计划把病毒扫描作为正式能力上线，检查的不只是 `virus-scan` 函数目录是否存在，还要确认 service-only 表和 Secrets 已在目标项目接好。

用户影响：

- 桶或 policy 配错时，用户会看到附件上传失败、跨设备附件打不开，或者签名 URL 生成失败后附件被立即清理；
- 清理函数缺席时，用户界面可能暂时看不出异常，但 30 天后的对象回收不会完成，Storage 成本和陈旧对象会持续累积。

## PostgREST 请求前置检查

PostgREST 切换到请求角色后执行连接身份前置检查。迁移 `20261211051732_connection_identity_pre_request_private_hook` 将当前数据库的入口切换到 `nanoflow_internal`，原有连接身份策略仍由原函数执行。保持 `nanoflow_internal` 在 Data API 暴露列表之外。

如果小组件注册或 Data API 报 `permission denied for function enforce_connection_identity_request`，先核对迁移版本、当前数据库的 `pgrst.db_pre_request` 和请求角色的执行权限。发布后用允许匿名读取的 `app_config` 验证 API，再核对旧公开 RPC 仍被拒绝。小组件还需要真机验证注册、回调和摘要刷新。

如果「删除并保留子任务」返回 `keep-children declared preimage mismatch`，先核对结构操作凭证与任务的停泊字段。迁移 `20261212093854_task_structure_parking_null_semantics` 将 SQL 空值与 JSON 字面量 `null` 视作同一个未设置状态，并保留对其他值的精确检查。复验应使用新测试项目，分别核对结构恢复、仅恢复父任务及后续移动时被拒绝的结果。

## 迁移与类型生成

当前仓库把 migration 和 TypeScript 类型生成拆成两个明确步骤。不要只做其中一个。

### 发布 schema 的标准顺序

1. 先确认目标项目正确 link。
2. 备份当前可恢复点。
3. 执行：

```bash
npm run supabase:db:push
```

4. 然后执行：

```bash
npm run db:types
```

5. 检查 `src/types/supabase.ts` 是否与这次 schema 变化一致。

离线命令协议的表、RPC 和投影属于兼容性预备结构，不代表该写路径已开放。`sync_protocol_state.capabilities` 在 fresh-init 默认保持空数组；初始化只修复 NULL 或非数组脏值，不应清除已由运维显式启用的 capability。未完成独立验证前，客户端继续使用现有 durable queue。

### Migration alias 与远端写入 fail-closed 门禁

- `sourceApplied=false` 表示原始迁移 SQL 尚未由 migration ledger 确认；alias 的版本/名称/源哈希配对只证明历史身份，不证明目标数据库已经具备该 SQL 的所有 schema、ACL、trigger、cron 与数据后置条件。
- 远端非 `--dry-run` `db push` 在缺少未应用 source version 时必须于 Supabase CLI 启动前拒绝；远端 `migration repair` 在逐版本、目标项目/提交绑定的后置条件证明尚未完成前同样必须 no-spawn。`--dry-run` 只用于核验，不是部署许可。
- 不要为通过上传而直接调用裸 `supabase migration repair`、`--include-all`、伪造 ledger 或更改既有迁移源。先逐版本完成目标绑定的只读数据库后置条件、数据不变量与 ledger 核验，再按单独授权的发布流程推进。
- fail-closed 拒绝属于数据安全保护，不应通过放松脚本门禁来“修复”；需要保留拒绝原因和 CLI 未启动证据。

`connection.delete` 暂不允许走离线命令 domain-apply：旧连接 upsert 不等价于已验证的 tombstone 删除。该命令必须留在客户端 quarantine，直到迁移能用删除时间、base version 和幂等回执正确表达 tombstone 语义。owner-scoped domain receipt 的 `user_id` 索引只改善 RLS 过滤性能，不改变权限。

涉及这些 migration 的正式 Cloudflare 发布仍需在 `main` 上明确触发 `workflow_dispatch`，同时选择 `target=production` 和 `deploy=true`；预览构建、静态检查和本地通过不代表生产已修复。

为什么必须补第 4 步：

- `package.json` 明确把 `db:types` 定义成 `node scripts/supabase-cli.cjs gen types typescript --linked > src/types/supabase.ts`；
- `src/services/supabase-client.service.ts` 直接使用 `../types/supabase` 里的 `Database` 类型；
- schema 变了但类型没变，前端很容易在编译时或运行时带着过时字段假设继续上线。

### 看到什么信号才算这次迁移真的收口

- `db push` 成功结束；
- `src/types/supabase.ts` 反映了本次新增/变更字段；
- 双设备验收和附件验收通过；
- 如果这次改了文档或用户行为，`npm run docs:human:validate` 通过。

### 回滚和恢复边界

这个仓库没有提供“一键回滚上一个 schema 版本”的自动脚本。出现问题时，优先按下面顺序思考：

1. 前端是否可以单独回滚，且不触发 schema 不兼容；
2. 能否用新的 forward migration 修正；
3. 如果已经破坏真实数据或 policy，是否必须走 Supabase 平台级恢复。

不要把 `npm run supabase:db:reset` 当成“快速回滚”。它是清库工具，不是生产恢复工具。

## 备份与恢复边界

这一节只说当前仓库已经有的恢复路径，以及它们的边界。不要把计划中的云端备份当现状。

### 当前仓库真实存在的恢复路径

| 路径 | 当前来源 | 能保住什么 | 不能替代什么 |
| --- | --- | --- | --- |
| JSON 导出 / 导入 | `export.service.ts` / `import.service.ts`，见 [备份与恢复](../03-data-sync-safety/03-backup-and-restore.md) | 项目、任务、连接、附件元数据 | 原始附件二进制 |
| 附件 ZIP 导出 / 导入 | `attachment-export.helpers.ts` / `attachment-import.service.ts` | 原始附件文件 | 项目结构 |
| 本地增强备份 | `DisasterBackupService` + `LocalBackupService` | 项目结构、可选 cloud user state、本机待同步状态 | 平台级 DB / Storage 快照 |
| 浏览器内 IndexedDB 回滚副本 | 内部恢复层 | 同一浏览器 profile 内的回滚 | 跨设备恢复、重装后恢复 |

### 本地增强备份当前到底比普通 JSON 多什么

`DisasterBackupService` 当前会构造 `BackupData`，其中：

- `coverage.includesProjectData` 固定为 `true`
- `coverage.includesLocalState` 固定为 `true`
- `coverage.includesCloudUserState` 只有在“存在有效用户 + Supabase 已配置 + 远端读取未 deferred”时才为 `true`

共享备份契约 `supabase/functions/_shared/backup-utils.ts` 还明确包含：

- `attachments` 元数据
- `externalSourcePendingLinks`
- `attachmentUploadOutbox`
- action queue / retry queue / dead letters / conflicts

这说明本地增强备份不是“另一个 JSON 导出按钮”，而是桌面端灾难恢复包。

### 恢复时的 owner 边界

`import-backup-conversion.helpers.ts` 对待上传附件 outbox 的恢复做了 owner 校验：

- 必须有 `backup.localState.dataSafety.ownerUserId`
- 只有 `upload.ownerUserId === ownerUserId` 的 `attachmentUploadOutbox` 才会恢复
- 缺 `operationId`、`blobKey`、`fileName`、`mimeType`、`blobBase64` 的记录不会恢复

这意味着：

- 跨账号恢复时，不应期待“另一个人的待上传附件队列”被带回来；
- 如果用户只拿普通 JSON 导出做恢复，附件二进制和待上传 outbox 本来就不在那条链路里。

### 当前仓库没有提供什么

当前 `supabase/functions` 目录里实际存在的是：

- `cleanup-attachments`
- `transcribe`
- `virus-scan`
- 若干 widget 函数
- `_shared/backup-utils.ts`

当前仓库不包含可部署的服务端备份流水线源码；`backup-alert` 的零字节占位入口已由 B18 移除。生产侧备份函数仍保持独立 HOLD。

所以这页手册必须把边界写清楚：

- 当前仓库没有一条“已实现并可直接运维”的服务端全量/增量备份流水线；
- 当前仓库没有可用的备份告警实现；
- 平台级数据库备份、PITR、Storage 快照和跨项目恢复属于 Supabase 平台或你自建基础设施的职责，不属于这个仓库自动提供的能力。

如果你要承诺“这个私有实例有服务端自动备份和告警”，那是额外基础设施项目，不是照着当前仓库直接打开开关就能成立。

## 安全诊断顺序

Supabase 相关问题不要一上来就写 SQL、删缓存或改 policy。先按下面顺序缩小范围。

### 1. 先确认是不是接错项目

先看两件事：

- 前端 `NG_APP_SUPABASE_URL` / `NG_APP_SUPABASE_ANON_KEY` 是否来自同一项目；
- `npm run supabase:status` 指向的是否就是当前实例背后的项目。

如果这里不一致，后面所有排障都会是在错项目上做正确动作。

### 2. 再判断是配置错误、权限错误还是用户数据问题

| 现象 | 先看什么 | 用户影响 |
| --- | --- | --- |
| 应用进入本地离线回退，出现配置帮助或 “Supabase 未配置” | 前端环境变量、敏感 key 误用 | 当前浏览器还能本地写，但跨设备同步不可信 |
| 登录正常，但项目/任务不同步 | RLS、目标项目、双设备写入路径 | 一端可能只写本地，另一端看不到 |
| 附件上传失败或另一端打不开 | `attachments` 桶、Storage policy、签名 URL 路径 | 结构能同步，附件不能 |
| 软删除附件长期不回收 | `cleanup-attachments` 是否部署、secret 是否配置、函数返回是否有 `hasMore` / `storageErrors` | Storage 增长，陈旧对象保留 |
| 恢复后结构回来了，但待上传附件没回来 | 是否用了本地增强备份、owner 校验是否匹配 | 结构恢复成功，但本机待同步状态不完整 |

### 3. 先做只读确认，再做最小修复

推荐顺序：

1. 只读 SQL 查 RLS / policy / bucket 状态。
2. 用一个最小测试项目复现。
3. 只在确认根因后，做一类改动：
   - 改环境；
   - 或推 migration；
   - 或部署 / 修 Edge Function；
   - 或执行用户数据恢复。

不要同时改这四类，不然你很难证明到底是哪一类修好了问题。

### 4. 任何可能扩大损失的动作前，先让用户导出

当前 handbook 其他页面已经把这条规则写得很清楚：出现同步、恢复或存储异常时，先让用户导出当前 JSON；如果有重要附件，再导出 ZIP；桌面端可用时，再做一次本地增强备份。

对运维来说，这条规则同样成立。先保全当前状态，再动实例。

## 不要做什么

- 不要把 `service_role`、`secret`、`private`、`admin` 类 key 放进前端的 `NG_APP_SUPABASE_ANON_KEY`。
- 不要为了“先让附件能开”把 `attachments` 桶改成 public。
- 不要为了“先让同步通”关闭 RLS 或删掉 `FORCE ROW LEVEL SECURITY`。
- 不要把 `tasks.user_id` 当成当前 ownership 审计依据；当前任务权限走 project helper。
- 不要在真实数据实例上运行 `npm run supabase:db:reset`。
- 不要把 `cleanup-attachments` 的 HTTP Bearer 当成 service-role key；它要求的是维护 secret。
- 不要把普通 JSON 导出说成“已经包含附件本体和待上传 outbox”；那只对本地增强备份或附件 ZIP 成立。
- 不要告诉用户“仓库已经自带服务端自动备份/告警”；当前树里没有可用的 backup-full / incremental 流水线，`backup-alert` 零字节占位已移除，生产侧函数仍需独立审查。
- 不要在没导出当前数据前，让用户清浏览器数据、切换多个设备同时恢复，或手工在生产库改大量记录。

### 连线语义和单任务恢复的迁移顺序

先部署 `20261211010000`、`20261211020000`、`20261211030000`，再发布会读取 `relation_kind`、调用 `sync_restore_task_only_v1` 的客户端。迁移前核对目标项目、生产迁移台账和已有函数定义。离线关联迁移会匹配经过验证的函数体，只更新传给连线 RPC 的参数，原离线命令和摘要继续用于重试。

## 下一步

### 项目头分页 RPC 漂移修复

如果生产数据库仍有旧的 `list_project_heads_since`，但项目页请求
`list_project_heads_page` 返回 404，先核对 `supabase_migrations.schema_migrations`
和 `pg_proc`，不要改业务表或清理客户端队列。按迁移记录应用
`20261127081154_restore_project_head_keyset_rpc.sql`：它只恢复 owner-scoped、
`SECURITY INVOKER`、每页最多 100 行的 keyset RPC，并撤销旧的无界函数权限。
应用后用 authenticated 只读请求验证 `(updated_at, project_id)` 游标、owner 隔离、
deleted 排除和 anon 无 EXECUTE；生产 DDL 之后仍需回读版本和 bounded 页面结果。

- 部署和环境变量边界：读 [私有部署](01-private-deployment.md)。
- 处理函数故障和线上症状：读 [生产排障](04-production-troubleshooting.md#edge-function-功能失败)。
- 面向用户的数据恢复入口和限制：读 [备份与恢复](../03-data-sync-safety/03-backup-and-restore.md)。

## 空库初始化验证

初始化脚本需先创建 `projects` 再创建引用它的 SQL owner/access helper；`active_tasks` 的初始列顺序需与后续替换兼容。应在任务专用的本地空库执行脚本并保持函数体校验开启，再演练候选迁移及回滚。只读 Storage schema 前置依赖、fresh-init、升级迁移和线上读回属于不同证据，不可互相替代。

## 附件清理函数与调度（2026-11-29）

生产 `cleanup-attachments` Edge Function 使用 `verify_jwt=false`，但不会接受普通用户 JWT 或 `service_role` 作为调用凭据；它要求专用 maintenance secret：

- Edge Function secret：`CLEANUP_ATTACHMENTS_SECRET`；
- Vault secret：同一值，仅供 `pg_cron`/`pg_net` 调用；
- 两处 secret 都必须由部署者在官方 Supabase Dashboard 或受控 secret 管理流程中设置，不能写入 Git、前端环境变量、SQL migration 或聊天记录。

建议启用前先完成以下只读/低风险核对：

1. 确认函数版本、`verify_jwt=false`、函数入口和 `cleanup_logs`/`attachment_cleanup_jobs` schema 已存在。
2. 在 Vault 中确认 secret **名称存在**，不要读取或输出 secret 值。
3. 通过 Supabase Cron 以 Vault 解密值调用 `/functions/v1/cleanup-attachments`，周期建议每日一次；请求必须是 `POST`，`Authorization: Bearer <maintenance-secret>`。
4. 首次运行只观察 HTTP 状态与 `cleanup_logs` 统计，不清理历史对象或修改保留期。
5. 只在 checkpoint 写入成功、CAS claim、Storage 删除和 completion receipt 均可读回后，才将调度视为有效。

函数的安全边界：无 secret 返回 `503`；checkpoint 写入失败返回 `503` 且不会伪报成功或推进游标；每次最多扫描 500 个任务、处理 100 个 outbox jobs。未配置 Vault/cron 时，附件清理调度状态必须标记为 `UNVERIFIED`，不能描述为已自动回收。

回滚时先停用 cron，再保留 `attachment_cleanup_jobs` 和 `cleanup_logs`，不要删除 outbox 或 Storage 对象；恢复 cron 前重新核对函数版本、secret 名称和最近一次 checkpoint。

附件对象恢复必须先上传到新的 `storageGeneration` 路径，再发布去掉 `deletedAt` 的 metadata；不要原地复用已进入 cleanup outbox 的旧路径。生产 migration ledger 中，`20261128185509_attachment_storage_generation_paths_20261129` 先绑定 generation 路径，随后 `20261128210231_attachment_purge_extension_regex_fix_20261129` 修复扩展名解析；完整新库回放必须按这个版本顺序执行，不能只应用其中之一。应用自动硬删除前，仍需在合成库验证旧 worker、新恢复对象和跨代重放隔离。

### 候选附件退休协议的发布顺序（2026-11-29）

迁移 `20261129130000_attachment_object_retirement_protocol.sql` 保留永久 `attachment_object_retirements`，以 task trigger 拒绝退休路径复活，以 restrictive Storage policy 拒绝旧客户端的旁路删除/覆盖。先部署客户端的 retire-before-remove 路径（RPC 尚缺失时只保留 outbox，不删除），再以事务应用迁移并读回 ACL/policies/functions，最后部署并核对 cleanup Edge 版本。旧 outbox 中仍被活跃 metadata 引用的对象会使迁移整体失败，不能通过删除队列强行过关。

生产 Storage 表仅用于查询与官方 RLS 配置，真实对象操作继续经 Storage API。迁移不执行 Storage metadata DML，也没有新增 cron。所有旧 worker 在途请求排空、服务端和客户端路径版本一致、合成并发/回滚与 authenticated smoke 读回之前，保持附件 cleanup cron 关闭。

回滚应用版本时保留退休表和 restrictive policies；一旦真实删除已经执行，不得删除退休证据来重新启用旧路径。迁移提交前的事务回滚演练会恢复旧函数、trigger 和 policy 前像；它不代表生产硬删除后可以恢复文件。恢复文件必须使用有效导出中的 Blob 并分配新的对象 generation。

### 数据库逻辑链修复与恢复（2026-12-01）

同步遇到 `reconciliation-pending` 时保留原 operation ID、正文、队列和审计。Routine、日常完成与偏好设置延后处理此状态，不因普通预算耗尽移入会过期的终态。

同步写入遇到 PostgreSQL `40001`、`40P01` 或 `55P03` 时，事务已经回滚。客户端保留原 operation ID，把操作按服务压力延后并保留普通重试预算；不要换 ID、清队列或把这类错误当业务失败。旧回执身份无法证明时，先导出诊断包对账，不清日志、不改 ID 重发、不宣告成功。

附件清理只有扫描、CAS、Storage 和 checkpoint 均完成才返回 HTTP 200；部分失败返回 500，配置或 checkpoint 缺失返回 503。失败 outbox 作业达到 10 次后进入死信。维护人员通过 service-role `inspect_attachment_cleanup_dead_letters` 分页检查，再用客户端生成的 recovery UUID、精确路径、当前 updated_at 与原因调用 `requeue_attachment_cleanup_dead_letter`。旧基线返回 conflict；同 UUID 重试返回原结果；改变意图失败。审计表保留旧次数和错误，作业完成后仍可导出。恢复队列不会恢复已退休路径。

发布前按 `docs/audits/2026-12-01-migration-forward-plan.md` 核对项目、SQL SHA256、函数前像、ACL、RLS 和实际回放。生产 DDL 不夹带 Auth、业务行或 Storage 写测试。旧迁移差异未解释时保持批量 push 门禁为红，逐份部署与读回单独记录。实际 Edge 版本/源码、SQL catalog/ledger、边界行为和日志共同构成证据；本地测试和 cron active 状态不能替代运行证明。

### 新库初始化与日常完成事件身份核对

新库使用 `scripts/init-supabase-checked.sql`：先检查 Auth、Storage、Vault 和角色，再执行冻结初始化及后续收敛迁移。已有 NanoFlow 表时入口会拒绝运行；升级必须使用逐份审查的前向迁移，不要重复初始化来修复生产问题。

候选迁移 `20261205032000_routine_completion_event_identity_guard.sql` 将完成事件 ID 的碰撞与合法重放分开：只有用户、日常任务和日期均相同才返回幂等成功。身份不符时保留原事件和计数、记录隔离回执；客户端保留原操作等待核对，不自动换 ID 或清队列。合成 SQL 回归不是生产部署证明。

2026-12-05 已通过官方迁移入口部署该身份保护，远端版本为 `20261205045825`，回执见 `docs/audits/2026-12-05-routine-identity-production-receipt.json`。已读回函数、权限及精确 SQL hash；不代表旧手机队列已恢复，也不应据此清理原始操作。完整历史 ledger 仍是旧快照，不能直接批量 push。

## 2026-12-07 任务结构版本与删除回执

新增迁移把 `tasks.structure_revision` 设为服务端维护的单调结构版本，客户端不能通过写入把它清零或伪造。只有父子关系、阶段、排序、坐标、短 ID 或删除状态发生变化时才递增；正文、标题等内容编辑保留版本。版本溢出会回滚整行，不会部分改变结构。

删除回执与结构恢复边界要求目标项目、操作身份和实际应用结果一致；旧客户端遗漏结构版本时由数据库触发器补齐。上线前应按迁移顺序在绑定目标执行，检查迁移 ledger、RPC 权限、RLS 负向用例和回滚点。不要把本地 SQL 回放或旧部署元数据当作生产已应用证据。

## 结构恢复与迁移收敛的操作边界（2026-12-07）

删除父任务并保留子任务后，结构恢复必须绑定原操作、原实体 ID 和服务器实际
前后像；不能根据旧连线的端点猜测父子关系。项目已软删除或当前所有者已变化时，
旧恢复清单不再授权恢复、重放或读取；系统应拒绝并保留原证据，而非强行覆盖。
归属转移不会自动把旧账号的恢复权限交给新账号。

候选流程用结构凭据保护待恢复任务和对应连线。定时清理跳过相关记录，其余已到期记录继续按批清理。完整恢复失败时事务回滚，客户端保留原操作 ID 与对账原因。待恢复成员证据缺失时停止迁移，先从原操作凭据核对，再决定处理方式。

迁移检查中的“已存在”不代表“已正确安装”。函数正文、所有者、执行权限和搜索路径
必须与已审查的精确版本一致；不接受只凭一段标记文本跳过检查。新装实例也必须真正
安装删除确认与恢复边界，不能把缺少保护的历史函数误判为最终版本。

运维时先导出真实本地安全包，包括待核对项、原始队列、同步游标和冲突材料，
再保存受访问控制的服务器图数据、删除凭据、操作日志、迁移账本和函数前像。
不要清除站点数据；旧同步项来源不明时不要自动重放。导出文件的完整性校验、
离线恢复演练、生产应用与登录态端到端验收分别记录，不能相互冒充。

若历史迁移账本与本地版本不完全对应，禁止为消除红灯而批量执行 `db push`、
伪造已应用版本或添加免检条目。仅对已绑定项目和源码哈希、验证前像及回滚边界的
有限前向计划逐条应用；每次应用后读回服务器真实版本、SQL 摘要和权限。发生超时或
响应丢失先核对结果，不盲目重试。服务健康异常时暂停上线，恢复并核对原数据后再继续。

### 本次有限迁移的真实回执与 RLS 检查

五条有限迁移已经通过项目限定 MCP 逐条应用，真实服务器版本和语句摘要见
`docs/audits/2026-12-07-selected-production-receipt.json`。其中四条与源码全部字节一致；
关系身份迁移的调用方漏传了末尾一个换行，主机调用记录与服务器摘要已证实原因。
源码不改、原始服务器摘要不改，不归咎平台，也不为补换行重复执行迁移。
仅对该精确源与服务器版本登记单字节差异合同，其他变更仍拒绝。历史102条不匹配
来源继续保持红门禁，不能伪造账本或免检。数据库迁移成功仍不等于应用已经上线。

两张私有结构清单表的身份谓词可使用`(SELECT auth.uid())`避免未来逐行重复求值；
只做已知前像的有限前向策略修正，保留postgres角色、所有者过滤、关联条件、
RLS/FORCE与表权限。不要为了消除顾问提示给表新增访问权，或撤掉所有请求前钩子的
必要权限。预存的Auth密码保护设置和已审查的SECURITY DEFINER接口需独立解释，
不能将“顾问无输出”或告警压制当作安全闭环。


策略后续迁移已单独应用并读回225条账本；原219/224历史回执不改写。
完整回执见`docs/audits/2026-12-07-policy-initplan-production-receipt.json`。
首次调用转录丢失字段名片段导致事务失败，核验账本与策略仍为原状态后才纠正。
成功调用只比冻结源码多一个末尾换行，主机参数与PG摘要一致；源码原字节不改，
与090漏换行分别精确登记，不使用通用trim。后续执行必须在传输前核对完整query
与冻结源码的字节/hash，避免人工转录SQL。官方性能顾问本次完整检查无warning，
这不代表所有安全告警已消除、实测性能提升或生产交互已经验收。

### 2026-12-13 退役索引归档批次

8 个仅退役旧索引的历史迁移（`20260728000400` 至 `20260728001100`）已归档到
`supabase/migrations/archive/20261213-retired-index-provenance/`，原始字节与 SHA-256
保留。它们在 `scripts/init-supabase.sql` 中均为先建后删；已应用迁移
`20261124030832` 包含同名 drop，后继文件 SHA-256 与账本 `joined_lf_sha256` 一致；
当前目录只读核对这 8 个索引均为 0 行。

不要对新项目重新执行归档文件，也不要把目录中不存在索引当成数据或 ACL 等价证明。
迁移门禁从 98 条未匹配来源降到 90 条，仍未通过，继续保持 `PRODUCTION_GATE_HOLD`。
批次回执见 `docs/audits/2026-12-13-retired-index-archive-readback.json`。
### Widget receipt retention（2026-12-14）

Widget bootstrap 和 rotate 回执都是有界的运维数据，不是业务记录。`20261214090000_widget_receipt_retention.sql` 为已有 bootstrap 清理函数安装每日任务，并为 rotate 回执增加清理函数、保留索引和每日任务：绑定过期后保留 30 天，每次最多处理指定批次，并用 `SKIP LOCKED` 避免阻塞正在使用的行。

两个任务分别名为 `nanoflow-cleanup-widget-bootstrap-receipts` 和 `nanoflow-cleanup-widget-rotate-receipts`，必须由 `postgres` 所有并绑定当前数据库。rotate 清理函数不向 `anon`、`authenticated` 或 `service_role` 授予 `EXECUTE`；既有 bootstrap 清理函数保留历史上已审查的 `service_role` 执行权，不能把两者混成同一权限策略。应用迁移后读回任务、函数权限和最近运行结果；未读回前标记为 `UNVERIFIED`，不能把任务表存在当作清理已运行。若目标没有 `cron.job`，迁移会以 `WIDGET_RECEIPT_RETENTION_CRON_UNAVAILABLE` 失败并保持未应用，不会静默跳过调度。

回滚只停用这两个精确任务，保留未过期回执；不要批量删除回执历史。迁移和任务的生产应用状态需按目标项目单独记录。

#### 上线前 prestate 捕获

在获得生产迁移授权后、执行 apply 前，用只读查询保存以下快照；不要导出 receipt 内容到聊天或仓库：

```sql
SELECT jsonb_pretty(jsonb_build_object(
  'capturedAt', clock_timestamp(),
  'ledger', (SELECT coalesce(jsonb_agg(to_jsonb(r)), '[]'::jsonb)
             FROM (SELECT version, name FROM supabase_migrations.schema_migrations
                   WHERE version IN ('20261213050000', '20261214090000')) r),
  'cron', (SELECT coalesce(jsonb_agg(to_jsonb(j)), '[]'::jsonb)
           FROM (SELECT jobid, jobname, schedule, command, username, database, active
                 FROM cron.job
                 WHERE database = current_database()
                   AND jobname IN ('nanoflow-cleanup-widget-bootstrap-receipts',
                                   'nanoflow-cleanup-widget-rotate-receipts')) j),
  'tables', (SELECT coalesce(jsonb_agg(jsonb_build_object(
               'table', c.relname, 'owner', pg_get_userbyid(c.relowner),
               'rls', c.relrowsecurity, 'forceRls', c.relforcerowsecurity,
               'acl', c.relacl,
               'policyCount', (SELECT count(*) FROM pg_policies p
                               WHERE p.schemaname = 'public' AND p.tablename = c.relname))), '[]'::jsonb)
             FROM pg_class c
             WHERE c.oid IN ('public.widget_bootstrap_receipts'::regclass,
                             'public.widget_rotate_receipts'::regclass)),
  'rotate', (SELECT jsonb_build_object('rows', count(*),
               'minBindingExpiresAt', min(binding_expires_at),
               'maxBindingExpiresAt', max(binding_expires_at))
             FROM public.widget_rotate_receipts),
  'rotateIndex', (SELECT jsonb_build_object('definition', pg_get_indexdef(i.indexrelid),
                    'valid', i.indisvalid, 'ready', i.indisready)
                   FROM pg_index i
                   WHERE i.indexrelid = to_regclass('public.idx_widget_rotate_receipts_retention')),
  'rotateCleanup', (SELECT jsonb_build_object('definition', pg_get_functiondef(p.oid),
                     'owner', pg_get_userbyid(p.proowner), 'securityDefiner', p.prosecdef,
                     'config', p.proconfig, 'acl', p.proacl)
                     FROM pg_proc p
                     WHERE p.oid = to_regprocedure('public.cleanup_widget_rotate_receipts(interval,integer)')),
  'bootstrapCleanup', (SELECT jsonb_build_object('definition', pg_get_functiondef(p.oid),
                        'owner', pg_get_userbyid(p.proowner), 'securityDefiner', p.prosecdef,
                        'config', p.proconfig, 'acl', p.proacl)
                        FROM pg_proc p
                        WHERE p.oid = to_regprocedure('public.cleanup_widget_bootstrap_ticket_receipts(integer)'))
));
```

该查询只读取结构、ACL、cron 与计数；如果数据安全流程要求导出回执行，必须走现有导出/审批边界，不能直接打印 token、hash 或业务内容。

#### 回滚

本迁移没有把所有 schema 回退到 apply 前的自动 down migration。支持的 post-commit 回滚只停用两个精确任务：

```sql
DO $$
DECLARE
  v_job RECORD;
BEGIN
  IF to_regclass('cron.job') IS NULL THEN
    RAISE EXCEPTION 'WIDGET_RECEIPT_RETENTION_CRON_UNAVAILABLE';
  END IF;
  FOR v_job IN
    SELECT jobid FROM cron.job
    WHERE database = current_database()
      AND jobname IN ('nanoflow-cleanup-widget-bootstrap-receipts',
                      'nanoflow-cleanup-widget-rotate-receipts')
  LOOP
    PERFORM cron.unschedule(v_job.jobid);
  END LOOP;
END
$$;
```

回滚保留 cleanup function、retention index、表数据、未过期回执；不承诺恢复已经被 cleanup 删除的过期回执。若确实需要删除 function/index 或恢复 apply 前同名任务，只能基于上面的 prestate 快照另行审批执行 forward repair，不能把“停用 cron”冒充 schema 回退。