# Android 小组件：ARTEMIS 实机验收

本指南用于 NanoFlow 测试机，不代替发布门禁。工具就绪、模型任务完成、小组件业务通过是三个不同结论。

## 2026-12-29 当前验收检查点（CURRENT）

### 小组件推送队列调度回放

- 隔离容器运行 PostgreSQL 17.11、`pg_cron` 1.6.4 与 `pg_net` 0.20.4。应用回执列和队列迁移后，Focus 会话插入触发真实 HTTP 请求。20:40:21Z，本地接收端验签后返回 503。20:43:00Z，`postgres` 的调度任务发出第二次请求。两次请求使用相同事件 ID 和逐字节相同的载荷，第二次通过验签并返回 202。
- 测试写入模拟 Edge 的 `accepted-fanout` 回执后，20:45:00Z 的调度将事件结算为 `delivered`。最终投递次数为 2，HTTP 状态为 202，载荷已按规则清除。任务容器已停止并保留，退出码为 0，重启策略为 `no`。
- 回放使用合成 Vault 查询值、本地 HTTP 接收端及回执。容器全量初始化在定时维护函数的所有者检查处中止，因此从已加载的 Widget 前置定义单独应用本链迁移。生产只读核对显示队列、回执列和调度尚未部署。当前候选的端到端 Edge、FCM 和设备收取环节仍待验收。
- 回退演练使用同一个隔离容器。调度仍启用、调度表达式偏离预期时，脚本均拒绝执行。暂停后恢复原 webhook，移除队列处理函数和调度，保留 2 条队列记录（含 1 条待处理记录）及既有送达回执。重新应用激活迁移后，队列摘要一致，只有 1 条启用中的调度。[回退脚本](../scripts/release-manifests/20261228-widget-notify-durable-outbox.rollback.sql)
- 无调度回退复验覆盖两种情况：`cron.job` 存在但没有小组件任务，以及 `cron.job` 不存在。两种情况下均恢复原 webhook，并保留 2 条队列记录和收紧后的调用权限。恢复调度并重新应用激活迁移后，队列摘要一致，且只有 1 条启用的调度。

### 当前候选测试包

- Sentry `NANOFLOW-2N` 的旧构建 ANR 已在候选包中修复：包替换广播通过 `goAsync + Dispatchers.IO` 才构造 WorkManager request，避免主线程在 `UUID.randomUUID → SecureRandom` 上阻塞；候选 dex 已核对包含完整协调器。Sentry `NANOFLOW-F` 的 `FIS_AUTH_ERROR` 现在保留稳定分类和原始 cause，并对同一失败签名持久化去重 6 小时；Android 本地日志仍逐次记录，token 成功后才清除去重状态。
- 完整 Android 单测通过：66 套、633 项、0 失败、0 错误、0 跳过；Android lint 通过，0 error、106 个既有 warning。候选 APK v2 签名有效，package `app.nanoflow.twa`、version `0.1.2 (3)`，FCM 资源齐全，dex 包含包替换调度、token 失败去重和认证错误分类。SHA-256 为 `B812B7C1B80168A60863D5E977C13C547FCBF9C40FB674401814B3C9E0C51B28`。[当前候选 APK](/D:/Tools/artemis-local/widget-token-capture-dedupe-main-b812b7c1b80168a60863d5e977c13c54/candidate.apk)
- 本轮在最新 `origin/main` `744871bb` 上完成集成；合并后完整 contracts 159 个文件、1573 项通过，小组件相关 Web/Edge 回归 114 个文件、1949 项通过、3 项跳过，Deno widget 合同 22 项/38 步通过，类型检查和 ESLint 通过（0 error、601 个既有 warning）。
- 共享启动、绑定、shell、停泊和同步测试通过：396 个文件，2648 项通过。覆盖 Web 回跳控制器、小组件协议、启动恢复、停泊状态与云端同步。开发预览覆盖检查通过 415 个场景。
- TypeScript schema 契约已同步安装激活列、激活回执表、FCM 接受设备绑定列，以及 Gate/Focus/解绑三个新 RPC。
- 完整契约套件通过：159 个文件、1573 项通过。初始化字节基线、Android 首刷调度顺序和 schema 类型契约均已按当前候选更新；coupled-changes、编码、密钥扫描和 schema 覆盖门禁通过。
- 较大范围的 Web 小组件回归通过：56 个测试文件，577 项通过、3 项跳过；415 个开发预览场景的覆盖检查通过。绑定票据重发复核确认，服务端按票据 ID 和完整载荷摘要判重。相同 nonce 使用新票据重新注册时，会复用设备、实例和当前绑定代次，不重复创建资源或激活记录；旧票据 ID 不能冒充新票据。

- 如果原生绑定请求在出票过程中到期，Android 会拒绝该响应。回归测试覆盖服务端响应恰好在到期时返回，以及随后尝试用同一原生请求再次出票。这两种情况均不会打开浏览器。Android 630 项测试和 lint 通过。调试包已验签并核对 FCM 资源。SHA-256 为 C68B8BAF2DE7D0A29420CD0EBDC410703ABD746ECED2EB0E581E4F1C0897E91D。[测试 APK](/D:/Tools/artemis-local/widget-ticket-native-expiry-2bee819ff56643fb896e9c9fdf390457/candidate.apk)

- Web 注册回跳覆盖了浏览器提交回跳后重载页面的情况。回归使用同一张票据重新读取注册回执，核对绑定代次、安装标识和回跳地址，同时检查网页会话存储中没有小组件 token。安装校验模式变化时，Web 会重新校验当前请求。88 项 Web 测试、类型检查和相关文件 lint 通过。

- 原生确认绑定后先提交首份摘要刷新，再独立调度 Launcher 的本地渲染。渲染仍校验当前绑定，避免迟到的本地界面覆盖新摘要。Android 629 项测试和 lint 通过，APK 已验签且包含 FCM 资源。SHA-256 为 D0F9015F7B188C6FD27FB633AD07B28E2C470A76FE858D0A90F06E7E45F114C3。[当前测试 APK](/D:/Tools/artemis-local/widget-bootstrap-handoff-157e49b40dfa40de9c61e03800ab3714/candidate.apk)

- 当前签名包的干净首装、桌面新建、两次绑定回跳和首份摘要均待真机执行。独立复核确认，12 月 28 日的 Gate 实测使用保数据升级并沿用了已有实例。平板连接恢复后，按验收矩阵记录新实例与当前账号的映射、两阶段回执及首份摘要。

- FCM 触发的服务器摘要刷新由 WorkManager 等待联网。同一范围的离线推送共用一项待执行刷新，网络条件满足后可以启动。全局和 Focus 会话两条路径均覆盖了断网排队、连续推送合并、恢复执行和退避期间收到新推送。65 套 Android 测试共 629 项通过，lint 通过。APK 已验签并核对 FCM 资源。SHA-256 为 F1BE7033F124FB00B3C037E89B755BAE350C7FFA1C23445D0F3E56DB75F30D35。[当前测试 APK](/D:/Tools/artemis-local/widget-push-network-ready-69bfb8e526db4e22afa1c622b156dcee/candidate.apk)

- 新推送可在联网恢复后唤醒仍处于退避期的全局刷新和 Focus 会话刷新。WorkManager 回归分别复现两种队列进入退避，再验证同一范围的新推送启动新一轮刷新。工作器启动与收尾阶段的可恢复异常会请求重试，取消信号继续向上传递。65 套 Android 测试共 629 项通过，lint 通过。APK 已验签并核对 FCM 资源，SHA-256 为 `F1E347D2FA728ECB32CA98D07620BF342BC20907612AC1E5C2E8718A2E38F1F6`。[当前测试 APK](/D:/Tools/artemis-local/widget-push-reconnect-0f9f72cd2df34a079b703e1dec1fd751/candidate.apk)

- FCM 刷新事件在 WorkManager 确认写入后才进入去重记录。回归测试覆盖写入等待、异步失败后再次接收同一事件，以及写入成功后去重。本地 626 项 Android 测试和 lint 通过。APK 已验签并核对 FCM 资源，SHA-256 为 `1CC27CC42A60D1BCC645265459B95FBE25291D26F92FF8D11FE3736449971857`。[推送修复测试 APK](/D:/Tools/artemis-local/widget-fcm-enqueue-35c2f30d5c91462c8cd4ff92be1640ad/candidate.apk)

- 相继到期的 Focus 等待现在由本地缓存接续登记。首次到期时注入网络超时，Robolectric 仍验证了本地重新渲染和下一次 WorkManager 登记。429、临时服务故障和刷新暂停时，有效缓存仍可处理到期。旧版摘要提供的停泊等待时长和到期时间已接入任务卡片。当前 APK 包含这些修复以及下述补传和缓存修复，625 项 Android 测试和 lint 通过，已验签并确认包含 FCM 资源。SHA-256 为 `FD1486270F0642D2FC1BFBC75E16E45B357A78279F0A931D8F2EFFCF038CC7C7`。[当前测试 APK](/D:/Tools/artemis-local/widget-wait-deadlines-7ba6c5ecc02140d9872fa841c6ce4224/candidate.apk)

- 2026-12-29 调试包修复了两条 Focus 链路。主补传任务和延迟唤醒分别登记，任一路登记失败仍尝试另一路。摘要刷新暂停时保留上一份缓存的主任务、候选任务数和等待状态。仓储层回归先复现缓存被空状态覆盖，修复后读回原有状态。Android 625 项测试和 lint 通过。APK 已验签，包含 FCM 资源，SHA-256 为 `C1A1BDF58DFAB65F433D2A43586DDED601E5FAC62451838D5299AFC775DF9A6F`。ARTEMIS 与 ADB 当前未发现设备，待安装并复验 Focus 等待、切换和离线补传。[测试 APK](/D:/Tools/artemis-local/widget-focus-cache-06068a42620a4d3faf777e4ddbce2ee8/candidate.apk)

- 同一个桌面组件重新绑定时，首份摘要请求按组件、绑定代次和本机绑定版本分配给独立的 WorkManager 队列。新绑定的摘要读取可以在旧刷新仍等待响应时开始。过期工作无法结算新绑定的刷新标记，回调后的补刷也会恢复仍缺首份摘要的同账号组件。
- 手动刷新及解锁、周期刷新会分别尝试恢复 Focus 与 Gate 的离线操作。某一路重新调度失败时，另一路和摘要读取继续执行，本轮仍请求重试。已注入 Focus 调度失败并复现旧行为，修复后验证 Gate 调度及摘要读取均可继续。两路恢复并行，各限时 2 秒。挂起注入验证超时后仍可读取摘要，Gate 工作只登记一次，失败路径保留重试。77 项相关回归测试通过。
- Focus 和 Gate 的补传调度各有 2 秒超时。摘要读取成功且补传重试已写入 WorkManager 时，后续只重试补传调度。新的唤醒会替换同一范围内的旧调度任务，避免继承旧任务的等待时间。补传重试登记失败时，原刷新任务继续重试。
- Android 调试包 `app.nanoflow.twa` 0.1.2（versionCode 3）已重新构建、验签并确认包含 FCM 资源。APK SHA-256 为 `01CF8BA25EEEDA671D3679683A7227E203F54E0F905AC8D1C31B22E2498C987F`。
- Android 单元测试 623 项通过，失败和跳过均为 0。Android lint 和 Web 绑定测试 61 项通过。ARTEMIS 和两个 ADB 端口均未检测到平板，当前测试包的安装、绑定和实际 FCM 送达等待实机核验。

### 新库初始化与 Focus 回执

- 2026-12-29T03:50:42Z 对链接目标做只读账本读回：项目 `fkhihclpghmmtbbywvoj`、269 行、最新版本 `20261228013420`。CLI 查询成功，但这不能替代仓库要求的 `mcp__supabase.execute_sql` 快照证据；当前会话没有该 MCP，因此默认快照仍保持 stale，未用 CLI 结果伪造门禁。
- 受检初始化首次全量回放为 47/48。唯一失败为 `task-metadata-null-equivalence.sql`：初始化文件仍使用旧 `sync_task_changed_fields`，把远程 JSONB `null` 与载荷 JSON `null` 误报为字段变化。修正为迁移定义的同一后像后，在同一重置沙箱重新初始化，48/48 通过，0 失败、0 超时、0 中止。初始化 SHA-256 为 `f474070610f554005f0d607586e40f33e77cad7be68ba7e61c3cf9e239bf72f6`，schema fingerprint 为 `a118e5c84e450ddb87ed1506eac0e33e`。[行为测试报告](/C:/Users/MI/AppData/Local/Temp/widget-db-behavior-0bbbcd15594e4554a22ec74c21b5a389/run-database-behavior-tests-20261229T031217Z-db0dff3f.json)，报告 SHA-256 为 `A1DADE601748C829EA2D43E159F993816516253C5DCF8668ACDFBAD38F9F0916`。沙箱容器 `f713d780-c62f-4a06-a3e9-8324c3f2b412` 已停止并保留数据。`quality:guard:supabase-schema-coverage` 通过，相关初始化/RPC/小组件契约 265 项通过。
- 安装识别迁移会在修改结构前检查已有 RPC 的函数体、所有者、执行权限和运行配置。隔离 PostgreSQL 将票据检查 RPC 的搜索路径改为非预期值后，迁移按预期报错，安装标识列和回执表仍不存在。恢复原配置后，按受检初始化入口的顺序加载，7 套注册、回跳、解绑、Focus 回执、Gate 和推送投影 SQL 通过。隔离库已停止并保留。
- 推送预计时长和持久队列都纳入默认 SQL 行为测试清单。持久队列在另一个新建沙箱中通过测试，沙箱已停止并保留。Web 本轮复验 1,176 项通过、3 项跳过，类型检查通过。使用合成端点和仓库测试证书指纹的本地构建通过产物校验，共 377 个文件。

- 单独执行基础 SQL 后，首次 Focus 操作可提交，但重绑后的回执缺少 Edge 校验所需的 `operationId`。改用仓库的 `scripts/init-supabase-checked.sql` 在全新隔离 PostgreSQL 实例初始化后，8 项小组件 SQL 套件全部通过，覆盖注册、回执和补传。包含 PostgreSQL 实际读写的摘要 HTTP 测试 17 项全部通过。

- Focus 回执联测使用隔离 PostgreSQL 实际生成的重绑后回执。Deno 测试通过 `NANOFLOW_WIDGET_FOCUS_RECEIPT_SQL_FIXTURE` 将该回执传给 Edge 处理程序。普通重放和只读查询均返回 HTTP 200，操作 ID、任务及结果保持一致，两次调用均为 `p_apply: false`。SQL 事务已回滚，Deno 套件 30 个步骤全部通过。
- 当前 Web 候选已整合主分支 `c7fd1605` 的 Focus 同步修复。已验证前序操作提示变化不会覆盖已确认的更新队列记录。518 项 Web 同步和持久化测试、类型检查及 415 个开发预览场景的覆盖门禁通过。使用合成端点生成了本地静态构建。当前生产 Pages 对应该主分支提交，候选工作树仍包含本轮未发布改动。

### 生产 Edge 源码核对

- Supabase 返回七个小组件函数的 39 个文件条目。与当前候选按文件内容计算 SHA-256，28 个条目一致，11 个条目存在源码差异。`widget-summary` v34 的入口和共享依赖共六个文件一致。
- 待更新的六个线上入口为 `widget-register` v14、`widget-uninstall` v2、`widget-bootstrap-ticket` v7、`widget-focus-action` v22、`widget-black-box-action` v13 和 `widget-notify` v26。
- 生产目录已包含摘要绑定 finalizer v2。实例安装标识列、Gate 和 Focus 的安装校验 RPC，以及推送队列仍待部署。新版本的部署顺序已写入 Edge 运维手册。

### Gate 真机回放

- Gate 完成链根因修复：乐观缓存仍有 `pendingCount` 但没有下一条 preview 时，不再保留旧卡片；立即移走已操作条目并显示“待处理沉积”，旧“已读/完成”按钮随 `displayedGateEntryId=null` 消失。权威摘要刷新随后补入下一页，避免旧按钮重复提交同一 `entryId`。
- 并发回归修复：乐观快照被另一轮刷新票据超越（`RejectedStale`）时，只跳过本地发布，不丢弃用户点击；仍使用持久化事件的原 `ownerDeviceId / bindingGeneration / operationId` 发送一次远端动作。真实绑定安全门继续拒绝 owner 或 generation 已变化的动作。远端 2xx ACK 现在必须同时匹配 `ok`、`entryId`、`action` 和 `operationId`，不匹配按可重试处理，不错误确认。
- 代码门禁：Android `testDebugUnitTest` 594 项通过、0 失败、0 跳过；`lintDebug`、`git diff --check` 通过。独立 DeepSeek 1214 只读复核确认上述修复未引入静默丢弃、重复发送、错误确认或安全门绕过。
- 最终测试 APK：SHA-256 `038DF4CB0371497FA35481129F47925610B46919C3ADEBE4A063AFD73C06FFDA`，Android Debug 签名 `bc6a31f3…` 与设备原包一致；`adb -P 5038 -s a472af56 install -r -d` 保数据安装成功，包 `app.nanoflow.twa`、版本 `0.1.2`，`lastUpdateTime=2026-12-28 12:37:02`。升级回调日志记录 `widget_package_reinflate_handoff_confirmed` 与 `widget_refresh_succeeded`，未清数据、未卸载。
- 真机业务回放：测试账号写入 12 条隔离 QA 黑匣子条目（`c0dec001-…`），强制刷新读回 `pendingBlackBoxCount=11`，widget 只缓存 5 条 preview。第一轮连续完成 5 条后日志记录 `widget_black_box_action_optimistic_pending_placeholder` 且 `pendingCount=6`；第二轮再次执行至缓存耗尽，真机截图确认界面显示“待处理沉积”、无“已读/完成”按钮，日志为 `pendingCount=1`；权威刷新补回最后一条 `QA-closure-12`，完成最后一次后日志 `pendingCount=0`，界面进入“今日大门已清空”。
- 数据闭环：回放结束读取 `black_box_entries` 为 `pending_uncompleted=0`、`qa_completed=12`、`qa_distinct_completed=12`；`widget_black_box_action_receipts` 为 `receipts=12`、`distinct_entries=12`、`distinct_operations=12`、`complete_receipts=12`。每个 QA 条目恰有一个远端完成回执，没有重复提交或遗留待处理项。
- 实机证据保存在 `D:/Tools/artemis-local/20261228-widget-gate-closure/`：`pending-1-placeholder-no-actions.png` SHA-256 `29DB9352A743DA8B85E083619265AFE98EEEB793EAC81C5B97E5EBAB4A90CAC7`；`pending-1-refilled.png` SHA-256 `4A556170D7A3EAECAAD965E7C73509277167FE20C7EEE8E29CF36AA5C65840E5`；`gate-empty-final.png` SHA-256 `D9904658817BE5DD79A9BFC6E00BA245E8461BEE8E43AD12B0B890B47F0B510E`；`pending-11-ready.png` SHA-256 `E0964F2CB38CD2BAD8459F6D358BF57445CBDDC8C198B7D1BF7367E99F88CC7E`；同目录 `device-log-excerpt.txt` 保存脱敏事件日志。
- Sentry 复核范围：`dde-tj/nanoflow`、`project:nanoflow widget`、近 7 天；命中 `NANOFLOW-2N`（Background ANR，2026-12-27T17:03:48Z，PackageReinflateWorker enqueue）。当前源码已由祖先 `71ec2296` 将 package-replaced enqueue 放入 `Dispatchers.IO`；本次测试包在升级回调中确认 handoff 且无新 ANR，但生产发布后的 Sentry release 复核仍待完成。
- 边界：本轮真机是平板 `24018RPACC / Android 16` 的主空间测试。它证明该机 Android widget Gate 完成、占位、权威补页、空状态与回执幂等；手机尺寸组合、跨设备延迟及生产发布后的线上对比不在本次截图证据内。

## 2026-12-16 历史验收检查点

- 重启后重新实测：Cloudflare 身份查询、Supabase SQL 和 CodeGraph 直接调用成功；ARTEMIS 5/5 ready，主空间 helper v6/protocol2、截图/层级、scrcpy/FFmpeg 正常。Pro 只读观察 `26ee0c54-f1e1-413d-8938-f635bd78bc54` 已终态完成，7 passed / 0 failed / 0 inconclusive。trace 曾错误推断层级无文字，复核后更正为 60+ 带文字节点；当前仍是旧初始化卡片，未点击回跳，不能据此认定业务绑定通过。`stderr.log` 未生成，已检查 stdout 与 notes。
- Android 安全阶段观测版已在主空间保数据覆盖安装成功，拉回包与候选 SHA256 同为 `1054285DFA656B2F55EA88FFE2F502506BCA4DC18852839BA2900BE73F40E42F`，路径 `D:/Tools/artemis-local/apk-backups/20261216-observability-readback/installed.apk`。BuildConfig 已核对 canonical Web origin 与目标 Supabase 项目。此更新不代表网页已发布或新绑定已通过。
- 最新状态优先于下面按时间保留的历史记录：直接 MCP 已完成 finalizer 迁移（实际版本 `20261216104035`）、widget-summary v21 与 bootstrap-ticket v2 发布及 10/10 源码读回；RPC HTTP cache 探针、canonical CORS 与缺凭据拒绝 smoke 通过。数据库设备/实例数量和 ID 摘要未变；这不等于绑定业务验收。前端工作区修复尚未发布，全量测试仍待最终冻结后通过。
- 最新单次回跳 trace `64a23464-28b1-4dff-9e21-54aeae864ecd` 已结束。root 核对 step1 截图，物理点击 `[1263,1115]` 落在绿色「返回小组件」上；报告的归一化 `[559,549]` 为不一致元数据，不采用。点击后出现「Widget 连接未完成」，卡片保留，未观察到回桌面。任务标为 completed 不能当成功。它的 15 秒逐次检查时间也不自洽，不能据此给出精确延迟。原生定时刷新日志另记录 326/327/328/329/330/342 成功，不能代替新绑定通过。
- 随后 root 拉回已安装 APK，确认当时仍为旧包 `F4CB22595C5BD155C14F6B52479EDE5D2801FB3FF7BCD15E0B22D0AE860F7B5A`，保存在 `D:/Tools/artemis-local/apk-backups/20261216-current-readback/installed.apk`。候选 `BCC4760006E6D12EB86CF94B460D30F5D045B51EF1E3C8695028A8998A34512C` 已用 `adb install --user 0 -r` 成功覆盖且拉回 `after.apk` 同 hash；未卸载/清数据。BuildConfig 的 Web origin 和 Supabase URL 分别匹配 canonical 与已确认项目。正式网页仍缺候选的轻量初始化入口，新的完整绑定须绑定匹配 Web 版本和新初始化上下文后再验收。
- 集成 PR：[#142](https://github.com/wgje/dde/pull/142)，仍为 Draft，未合并、未发布。业务源码测试绑定 `e590abfd6b70b8f0bca94bdbb2a95f3e3405ffa4`；随后 `c86d3b1d`、`93a24a93` 仅更新文档。四 lane、64 segment/leaf reports 全部 exit 0：1,591 个唯一测试文件，20,469 assertions passed / 0 failed / 70 skipped。旧记录中的失败仍是历史证据。独立核算回执 `tmp/continuation-matrix-evidence-1216.json` SHA-256 `1FC61E41A21F304FD5BA69A97F11DC53DDCFD386AF0AE56D5A942956BE404120`。
- PR 旧 CI 在 `quality:guard:human-docs-coupled` 阻断，矩阵尚未开始；已补访客迁移及 widget-summary 原子收尾的手册，158 files / 1,549 contract tests 通过。后续远端 head `696669c7` 的三项检查已通过（Actions run `49704981408`、Pages preview）；当前 `ca6709c4` 已推送，Actions run `49709294109` 的两项检查及 Pages preview 也已读回为 success，不覆盖尚未提交的 B2/hold 改动。
- 主空间 `user 0`、设备 `a472af56`；ARTEMIS 必需检查 5/5 ready，helper v6/protocol2、scrcpy、FFmpeg 可用。新 APK 已覆盖安装且保留数据，不能由此推断 TWA 网页已更新。子代理 requested 为 DeepSeek 1214；effective runtime 未有权威字段，保持 UNVERIFIED。
- 02:04Z 从 Gate 明确点击“导出原始证据”一次，生成当次文件并通过 ADB pull 保存在仓库外 `D:/Tools/nanoflow-closeout-backups/20261216-device-export/raw-evidence.json`：10,697 bytes，SHA-256 `81B7929D8C355C4B29C026865697AD8DF0D77C560DB98C036BBA427435AC3B56`。schema 2 / restorable=false / selection=none；reason=`retry-queue-export-divergence`；IndexedDB 2 owner-proven rows、localStorage 1 owner-proven row，foreign/unsupported 均 0，两源读取完整，fence coverage clear。此包仅供检查，不是完整可恢复备份；原始队列未改。
- 当前完整恢复包仍失败；Native 日志仅证明 bootstrap nonce issued → launch ready → TWA launch started（`/projects`），未观察到后续回执，不能标 ACTIVE 或绑定通过。ARTEMIS 对取消按钮的动作标签缺乏可靠确认，已停止该轮；未选择强制离开、未清站点数据、未关闭全局 beforeunload 保护。
- 当前源码的隔离预览通过 USB `adb reverse tcp:4317 tcp:4317` 在平板普通 Chrome 新标签打开，未替换旧正式 TWA。ARTEMIS Pro `22cf782b-3c0d-4475-8f3f-76c868e2b699` 完成：一次点击真实卡片“返回小组件”后显示内存结果，Gate 保持 1/3；root 目视核对截图。预览起始/结果链接分别为 `http://127.0.0.1:4317/#/dev-preview/startup-hint/gate-callback-layer-before`、`http://127.0.0.1:4317/#/dev-preview/startup-hint/gate-callback-layer-result`。这只证明叠层点击可达，不证明 Native 回调或绑定。
- 该 Pro 轮录屏只有 44.028s，点击却在 T+01:53，不能采用其“视频覆盖点击”的自述。root 重新刷新同一内存夹具后，以同一 ADB shell 启动录屏、等待 1s、单击已核对坐标并等待录屏结束，避免模型推理间隔吃掉录屏窗口。新 `D:/Tools/artemis-local/gate-callback-preview-20261216/click-atomic.mp4` 为 H.264、3048×2032、6.693s/22 frames，SHA-256 `6FD3FFA420DADB98D0B0343541DF0F59C8D80E20511DF7BB4C2BC7047DB39EE5`；第 2 秒可见点击结果，原视频作为未覆盖记录保留。此静态反馈视频不用于证明拖拽/阻尼/回弹流畅度。
- B1 Android 候选：仅初始化使用固定隔离 TWA session `0x4E460001`，普通工作区保持 ABH 2.5.0 默认 `96375`，不改 Web Guard/队列/服务端。50 suites / 483 tests、lint、assembly 通过；生命周期测试实际覆盖延迟 URL 准备、`onNewIntent` workspace↔bootstrap 和固定 session 重试。APK `4DB059530D7B8A71406CE1D4C1DD4895E623E5B4FFE44EC3B8FA04BEA7B92BDE` 已在 user0 覆盖安装并拉回同 hash；旧包保存在 `D:/Tools/artemis-local/apk-backups/20261216-isolated-session/before.apk`，原数据保留。
- B1 真机两次上左组件326启动未观察到离站确认，第二轮观察窗口出现真实回跳卡片，Gate 保持1/1、2项待核对。点击一次“返回小组件”后，Native 发出 `phase=register` 新 nonce，说明 owner-context 回跳已推进到原生端；随后注册票据读取失败：`bootstrap-ticket-unavailable / read`。该请求复用 h2，`connectionAcquired=1ms`、`requestHeadersEnd=1ms` 后 `callFailed=8004ms`，未观察到响应头，不能误报 HTTP/JSON/schema 错误或绑定 ACTIVE。原生日志脱敏回执 `D:/Tools/artemis-local/bootstrap-isolated-session-20261216/telemetry-safe.json` SHA-256 `CECCE1AD5212678C2C8CB6C5812BCD0345FDCEA208ECEA8E2EFA1448958EEDAC`。
- B1 视频：`repeat.mp4` SHA-256 `8DF1CF2F15E45F2A02E08D939FABC94DEB3B596C255BB7DF036BF8100E9BFE1F`，`owner-return.mp4` SHA-256 `8D2650C4B62EE38A8EF2DF481D6552F88BC0AE09700295B150B6610125E93F3D`，均在上述目录；只证明本轮观察，不证明所有固定会话重试、tab生命周期、旧页状态恢复或网络永久稳定。仍须完成 register 回调、ACTIVE、摘要和离线动作验收。
- **B1 后续重复启动为 RED**：safe transport telemetry APK `F4CB22595C5BD155C14F6B52479EDE5D2801FB3FF7BCD15E0B22D0AE860F7B5A` 保留数据覆盖安装并拉回同 hash。再次点击326，owner-context ticket HTTP200、5,064ms 后，固定 bootstrap 会话的旧完整工作区触发离站确认。截图 `D:/Tools/artemis-local/bootstrap-isolated-session-20261216/repeat-beforeunload-red.jpg` 可辨认“取消/离开”；root 点击取消，保留旧页。首次可达不代表可重复安全，B1 不能单独放行；正在评估不挂载编辑器/队列/Guard 的最小初始化入口。新遥测仅包含阶段、随机 attemptId、phase、HTTP状态/字节数及固定异常类别，不记录消息、URL或凭据。
- Supabase/Cloudflare 当前会话工具未暴露；新 RPC 的生产迁移、部署、HTTP 路由、认证摘要/动作、离线补传仍待验收。单台平板不能证明手机布局或跨设备延迟。保持 `PRODUCTION_GATE_HOLD / NO_RELEASE`。

### 本轮工具和隔离预览复核

- B2 与启动性能候选：独立 root 读回 `tmp/startup-perf-b2-20261216/after-source-bindings.json` 对应构建，`node scripts/perf-startup-guard.cjs` 通过：main 19.8KB、10 static imports、initial static 273.5KB、workspace chunk 103.4KB、modulepreload 8、no-JIT。此前 B2 为347.4KB/12 imports的 RED 原产物保存在同目录 `before-*`；没有提高预算或跳过门禁。此为 dirty/local 构建，不能单凭 artifact gitSha 绑定全部源码或视为生产部署。

- ARTEMIS 重新诊断为 required 5/5 ready，device probe 截图及 76 项层级读取通过；helper v6/protocol2 与 scrcpy/FFmpeg 可用，无 active/queued 模型任务。这次不启用自动修复、不改设备或代理配置，不把配置凭据存在当成新模型请求已通过认证。
- exact-root adapter 本轮两次查询返回 `complete:true / partial:false`，基础源码和 overlay 均 available；doctor 报 fresh、active leases 0。首次命令中反斜杠路径经 npm shell 转义导致 wrapper 路径错误，已用正斜杠命令纠正；未改配置、未启动额外 server。
- Ego Lite TaskSpace8 的真实 settings 组件隔离预览：刷新后回到待核对状态；在 390×844 viewport 读回 document scrollWidth=390，新增四个按钮高均为44px；单击“保留到待核对区”得到内存结果，明确未写回待同步队列。起始链接 `http://127.0.0.1:4317/#/dev-preview/settings/retry-hold-preview`，结果链接 `http://127.0.0.1:4317/#/dev-preview/settings/retry-hold-done`。只验证隔离交互与尺寸，不证明真实文件/IDB持久恢复或手机实机布局。
- 两次 Ego screenshot 均遇到 `Page.captureScreenshot` pending-navigation timeout，没有截图可签收；随后 DOM 交互及尺寸读回成功。TaskSpace已关闭，用户原标签未动。此失败保留，不能把不存在的截图写成视觉通过。
- Ego TaskSpace10 对新增已保存入口复核：起始 `http://127.0.0.1:4317/#/dev-preview/settings/retry-hold-saved-before`，点“已保存”后2条、加载更多后4条，选中“核对并导出”显示明确虚拟结果；DOM未出现队列差异字段。390×844时scrollWidth390，列表所有按钮44px高；reload回到关闭列表的样例基线。结果链接 `http://127.0.0.1:4317/#/dev-preview/settings/retry-hold-saved-result`。另在 `widget-bootstrap/callback-pending` 点“暂时留在当前页面”显示内存结果。TaskSpace10已关闭。这些是隔离组件交互，不是实际文件/IDB或Native验收；持久化刷新可达另由store/service回归证明。
- B2与hold最终只读独立审查PASS。Root复跑B2相关12files/120tests通过（固定安全controller日志小补之前），作者小补14files/145tests与typecheck通过，reviewer小补28tests通过；hold reviewer独立174/174通过。后续统一构建绑定最终源码，不能把早先stats冒充最新runtime。

## 2026-12-15 候选与生产基线（HISTORICAL）

- 当前候选（未部署）：boot readiness 在 `afterNextRender` 后发布 `markBoot`（当前页 `478855..`），真实 `index.html` 脚本以 fake-25s 对照测试绿；Ego 与平板 ADB 证据见文末“当前候选”小节。
- 设备侧当前结论：email 输入后 modal 保持 >60s，取消一次可关闭，Gate 内容与 URL/tab 不变；注入文字错序使精确输入为 NOTPASS。不宣称生产登录或 Native ACTIVE。
- 收敛状态：testdeploy 重试 5094 files / 0 violations / exit0；contracts r5 157 files / 1544 exit0；矩阵 r2 exit1（browser 209 files 全 10 segments 通过；node 1086 仅前 4 segments 执行；shared 04 两失败导致 42 segments 依赖 skip），不得称全矩阵通过。typecheck r8 2GB OOM exit134 保留；r9 4GB exit0，但执行中 storage 切版，不能作最终候选结论，freeze 后重跑。
- 未决风险：storage identity fixture 由固定日期>24h 改为 createdAt 后 integration 8 绿；新发现 `beforeunload` 年龄过滤未确认，存在归档证据真实丢失风险，pr133 本批根修；storage 的 RED 操作 `git checkout` 覆盖未提交改动，root 已存 47 dirty 到 `tmp/root-candidate-safety-20261215`（设备/用户数据未动），正从 06:37 TEMP + session diff 重建，重建 bytes 非原字节、不得标原 hash 相同；node 待 freeze 重跑。auth 最终不调用 `startRelogin`，只 `authCoord.authError.set(null)` 避免普通登录切 relogin，37 绿。
- 生产读回（DIRECT_MCP）：production `d6e3cde3` 对应 main `08427428`、5 stages success；候选未部署。
- PR138 三项 CI 全部 success，合并 main `084274288a33acb743c8a90fde3f9301bb763c56`；Cloudflare production `d6e3cde3-4675-412b-9862-ec35e4a385d7` 五阶段 success，API source commit 一致。该发布完成不表示小组件业务已通过。
- 静态恢复页首次刷新显示会话失效；保留旧 TWA，在普通 Chrome 新 tab 正常启动同源应用，再刷新静态页后 owner 校验成功。只确认此次续期结果，具体生产 refresh 调用点未归因。
- 静态页导出 `nanoflow-retry-queue-raw-evidence-2026-12-14T22-12-43.json`，ADB pull 为 `D:/Tools/artemis-local/adb-direct-readback-20261215/formal-retry-raw-v4-production-20261215.json`，17197 bytes，设备与 PC SHA256 均 `A2A2FE638FBDCD6F6CDE6D28808D76AB6B772F2960918487D9ABECE5223CC59A`。当次 IDB2/owner2/unsupported0、LS2/owner2/unsupported0，bothSourcesRead=true；两侧 ID 集合、operationId 集合及完整投影相等。13 个嵌套 optional undefined 路径均显式归一；原 v3 已投影的记录仍可找到。诊断 schema2/restorable=false/selection=none。
- 随后在新普通 tab 点击 Gate 的“导出恢复包”一次，未生成完整恢复包，原始证据入口变为可达。点击“导出原始证据”一次生成 `nanoflow-retry-queue-raw-evidence-2026-12-14T22-15-06.json`，ADB pull 为 `D:/Tools/artemis-local/adb-direct-readback-20261215/formal-gate-raw-v5-20261215.json`，10697 bytes，设备与 PC SHA256 均 `3C40F6E49F821E1D567327A81CF63225794690ED40E647823BC93BCA8A627F32`。reason=retry-queue-export-divergence；IDB2/owner2、LS1/owner1，unsupported 均0。v4 的相等只描述当时快照，不代表并发标签页间持续稳定；LS 变化的具体写入点仍待归因，不猜测删除或选边覆盖。
- ARTEMIS 本轮仍 required5/5 ready，helper6/protocol2 安装启用可达，FFmpeg/scrcpy ready。Native ACTIVE、完整恢复包成功、离线结算与跨设备时延仍未通过；D3/D4 bounded reader 与 owner-first 候选 140 项聚焦测试通过，尚未发布。每条 owner 行（包括单源行）先做有界扫描与 canonical 预算预检；NaN/Map/稀疏数组等无法保真的值走 typed 原始证据出口，不静默改写。独立审查和存储镜像修复尚在收敛。

## 2026-12-13 验收基线（HISTORICAL）

> 本节晚于下列历史记录；旧段落的失败现场保留，不回写成通过。

- 设备与工具：`a472af56`、Android 16、user 0；直接 `mobile_diagnose` 5/5 必需检查通过，helper 1.2.0/code6/protocol2 已安装、启用、可达；scrcpy 5.0.1（`D:\Tools\artemis-scrcpy-5.0.1\scrcpy-win64-v5.0.1\scrcpy.exe`）与 FFmpeg 可用；无进行中的 ARTEMIS 任务。当前环境完整，无需重新安装或重新授权。
- 历史阻断：`scrcpy` 缺失与 `INSTALL_FAILED_USER_RESTRICTED` 均为 **HISTORICAL/RESOLVED**，依据为本轮实机诊断、`scrcpy --version` 和主空间安装成功；旧段落只作历史证据。
- 候选 APK：`app.nanoflow.twa 0.1.2 / code 3`，SHA-256 `FD3411D6039AFE0F85FB181580F8D50E1DB71C40878ECBA3433B7E4282E954B5`；已安装到 user 0，设备拉取的 `base.apk` 哈希与构建产物一致。
- 生产 SQL：5 条选定迁移经 Supabase MCP 逐条执行成功；读回 ledger 253 行，max `20261213105529`；既有 34 个小组件实例 ID 摘要 `73e88d66…` 未变；历史 `released` 行数为 0。回执：`D:\Tools\artemis-local\selected-mcp-release-20261213\`。
- 生产 Edge：5 个函数已部署并读回 source parity（`allEqual=true`）与鉴权 smoke（`allPassed=true`，无效请求返回 400/401，不是 503）。版本：bootstrap-ticket 1、register 12、summary 20、focus-action 12、black-box-action 12。
- 实际创建：本轮通过 Launcher 新建 `appWidgetId=342`，系统 `dumpsys appwidget` 读回 user 0 / `app.nanoflow.twa`，既有 326–331 均保留。横向拉宽已成功、内容未裁切；纵向短尺寸尝试的截图无明显变化，不能记为通过。截图：`D:/Tools/artemis-local/widget342-created-20261213.png`；scrcpy 实际录制得到 `widget342-toolchain-recording-20261213.mp4`（H.264，1920×1280，69 帧，23.954 秒）。静态录屏证明录制链可用，不能证明拖拽/回弹丝滑。
- Web：production workflow run `49108691225` 成功；Cloudflare deployment `c16e512d-9d48-4250-9315-d7d5cc8d0a4b`，source `2568618b61e1172ba63959220bba47d024c3b00f`；实际读回 `https://nanoflow.pages.dev/version.json` 为同一 gitSha，buildTime `2026-12-13T12:34:48.806Z`，ngswHash `99fde4bc19d1fcc260fedb177b62261f62158bc289d2951e363a87e8d6756808`。
- 未完成：新组件342两次尝试（nonce issued `12:48:01Z`、`13:03:08Z`）分别在约 1.6 秒和 1 秒后返回 `NanoflowWidgetBootstrapTicketUnavailable`，随后落到普通工作区；票据 issue/redeem、owner/nonce、原子回执、摘要 HTTP 200 和桌面内容均未读回，绑定记为 **FAILED/NOT_PASS**。动作、离线补传、纵向缩放、旋转、字体放大和摘要读回仍为 **NOT_RUN**。一台平板不能证明手机布局或跨设备时延，两项保持 `UNKNOWN`。

### 本轮执行路径（只新建一个实例）

1. user 0 桌面空白处长按 → 系统「小组件」→「安卓小部件」→「NanoFlow Android Host」→ `NanoFlow 2×2`；只放置本轮新实例，记录新 `appWidgetId`，不操作既有实例。
2. 点击新实例，用测试账号完成登录/绑定；等待回调与首轮摘要刷新，读回实例、owner、回调接受和摘要 HTTP 200。
3. 另起录屏验证拖拽、阻尼、回弹与首次刷新；录屏只作为动效证据。
4. 另起离线轮次验证断网动作与恢复补传；再单独验证 2×2、横向/纵向拉伸、旋转和系统字体放大。每项使用独立回执，不能合并成一次“全部通过”。

## 测试边界与配置

- ARTEMIS 独立安装在 `D:\Tools\artemis`，本机运行配置在 `D:\Tools\artemis-local`；业务依赖不混入 Python 环境。
- 使用 **Pro** 执行多步骤小组件验收。模型经本机配置的路由提供；目录可达不等于模型任务成功。凭据只通过既有安全环境传入，不复制到本仓库、截图、日志或报告。
- 这是专用测试平板，允许辅助组件自动安装和保持唤醒；这些开关不能代替 USB 调试、USB 安装和系统无障碍授权。不要为了测试关闭所有系统保护。
- 首先调用 `mobile_diagnose(attempt_fix=false)`；认证异常才加 `verify_credentials=true`，截图/层级异常才加 `probe_device=true`。自动修复前检查设备是否被其他任务占用。
- 一台设备同一时刻只由一个操作任务控制。任务明确绑定 `device_serial`；有多台设备时不能猜目标。
- 当前测试固定使用主空间（Android user 0）。每次记录当前 Android user、应用安装范围和小组件所属用户。副空间记录仅作历史参考。

只读基线可检查：

```powershell
# 本机 ARTEMIS 使用独立 ADB server 5038；仅设当前终端，不重启其他工具的 server。
$env:ADB_SERVER_SOCKET = 'tcp:127.0.0.1:5038'
$env:ANDROID_ADB_SERVER_PORT = '5038'
adb devices -l
adb -s <serial> shell am get-current-user
adb -s <serial> shell pm list users
adb -s <serial> shell dumpsys package app.nanoflow.twa
adb -s <serial> shell dumpsys appwidget
```

记录版本名/版本号之外，还要将候选 APK 的 SHA-256、源码版本、Web 部署版本、Supabase 目标和迁移证据绑定。默认 `your-project.supabase.co` 构建只能用于单元测试，**不可安装作为验收候选**。签名不匹配时保留数据并排查签名来源，不能卸载重装或清数据绕过。

## 小组件创建与绑定

1. 确认位于要测试的空间；只操作测试账号。先记录已有 NanoFlow 小组件，给本轮新建实例单独编号。
2. 在桌面空白位置长按，进入系统「小组件/添加小部件」，选择 NanoFlow，再选择桌面位置与尺寸。Launcher 的入口名称可能不同，以实际界面为准。
3. 新实例未绑定时进入设置/登录入口。已登录不应重复要求登录；未登录由用户完成敏感认证，再由任务继续。
4. 当前候选使用两阶段绑定：原生请求短期加密票据 → Web 校验会话并读取 owner context → 原生固定 owner/nonce 后请求 register 票据 → 服务端原子注册实例并保存回执 → 原生验收回调、刷新摘要。
5. 新路径的启动 URL 不携带长期设备 secret 或推送令牌；票据也不能进入遥测/公开报告。没有 FCM token 时仍应完成绑定，不允许把推送服务当成基本可用性的前提。
6. 成功证据必须同时包含当前实例映射、摘要/动作读回和可观察界面；仅「已打开应用」或「RPC 返回 200」不够。

## 验收矩阵

每次只改一个变量，使用独立合成任务；不删除已有业务数据，不反复点击没有确认反馈的动作。

| 链条 | 操作 | 必须验证 |
|---|---|---|
| 创建/首次绑定 | 新建一个本轮实例，完成两阶段绑定 | instance/device/owner/nonce 一致；首次刷新可达；无长期 secret URL |
| 回跳恢复 | 提交注册回跳后分别刷新原标签页、关闭会话、等待票据过期 | 原会话回放同一票据并保持绑定代次。会话丢失或过期时，从桌面重新发起并核对新票据、回跳与首份摘要 |
| 无推送环境 | 无有效推送 token 的测试环境绑定 | 注册 patch 省略 push_token，绑定成功；不依赖推送才能打开 |
| 打开与返回 | 点击摘要进入应用，再系统返回 | 正确任务或安全工作区；不误开别的账号/空间；无重复绑定 |
| 完成/等待/选择 | 对本轮合成任务执行一次操作 | 即时反馈与后台确认一致；重复投递幂等；其他实例不串状态 |
| FCM 实收 | 保持小组件在桌面，从 PWA 改变本轮合成 Focus 任务 | 关联服务端事件、原生推送日志和摘要版本，记录首次可见变化的时间。分别验证会话刷新和全局刷新 |
| 离线与恢复 | 专门场景下临时断网，操作后恢复原网络 | 未确认操作保留可查/可重试，恢复后不重复完成；失败不冒充已同步 |
| 过期与撤销 | 在隔离服务环境令凭据过期或撤销 | 旧 receipt 不返回可用凭据；新未消费票据能重新绑定；旧证据仍保留 |
| 换号 A→B→A | 仅用两个获准测试账号，按顺序切换 | 不泄漏旧摘要；旧 UUID/owner 历史可恢复；旧请求不得提交到新 owner |
| 多实例与空间 | 在同空间建第二个本轮实例，观察已有另一空间实例 | 独立缓存与 nonce；一个网络卡住不阻塞其他实例；不跨 user 操作 |
| 缩放/旋转/重启 | 调整本轮实例尺寸，后台返回和进程重建 | 内容随实际尺寸适配；pending 与有效映射不丢失；不展示旧 owner 缓存 |
| 删除与重建 | 仅移除本轮新建的一个桌面实例，再重新添加 | 只清该实例生命周期状态；其他实例正常；不卸载应用或清业务队列 |

网络、过期、换号测试需单独限定场景和恢复措施；不要在只读基线任务中顺便执行。真机需要与实际发布版本一致，不能用本地单元测试结论替代。

## ARTEMIS 任务模板与跟踪

第一轮采用短只读任务：读取当前界面、当前 Android user、应用版本与 widget provider/instance，截图并报告 UNKNOWN。禁止导航、登录、安装、清数据或业务操作。

业务轮采用一组用例一个任务，明确：目标 serial/user/应用、允许的合成任务、本轮实例 ID、操作上限、禁止清单、失败即停条件、截图/录屏、报告位置。操作没有反馈时保存现场，不自动连点。

- `mobile_run_task(model="Pro", verification_level="checkpoints")` 启动；记录 trace 和 notes 目录。
- 后台设置每不超过一分钟调用一次 `mobile_manage_task(action="status")` 的兜底轮询；不能只等完成通知。
- 偏离目标用 `inject_instruction`；无法安全继续则 `stop`。只有持续监控任务使用 `release_loop=true` 正常结束。
- 完成后查 `mobile_inspect_trace` 的真实步骤，读取 notes/output 和 stdout/stderr；stderr 不存在应明确记录，不能声称「日志无错误」。
- 截图验证静态布局，录屏验证动画/拖拽/阻尼，状态与服务读回验证同步。三类证据不能互相冒充。

## 2026-12-09 只读实测基线

- 实际连接测试平板 `a472af56`，Android 16；helper 1.2.0 / versionCode 6 可达。
- Pro 只读任务 `06eb6061-0886-4a00-b896-59340ebb4c00` 已完成，检查项 5 passed / 0 failed。
- 当前为 Android user 10（副空间）；`app.nanoflow.twa` 为 0.1.2 / versionCode 3。
- user 10 桌面有实例 8；user 0 另有实例 214，未操作它。桌面文字不能证明绑定账号、网络同步或内容新鲜度。
- **r160 未部署、未安装。此基线不是小组件全流程通过。** 后续候选仍需版本、目标和证据对齐后逐项验收。

旧设计背景见 [Android Host Scaffold](android-widget-host-scaffold.md)；其中最初的单阶段 widget-register 描述不是新票据协议的验收标准。

## 测试平板的完整使用方法（user 0 主空间）

本节用于专用测试平板，仅使用主空间和测试账号。副空间的实例、登录态和缓存不参与本轮结论。桌面已有实例先记录，本轮只新建一个实例并标记为 `T-<日期>-<序号>`，不删除、不复用旧实例。

### 0. 测试前准备和回执

1. 在平板上切到 **user 0 主空间**，确认当前页面是该空间桌面。不要让 ARTEMIS 自行切换空间。
2. 确认平板已解锁、USB 调试和 USB 安装授权有效；同一时刻只运行一个设备操作任务。
3. 在 PowerShell 固定 ARTEMIS 使用的 ADB server，并记录设备、空间、应用和既有小组件：

   ```powershell
   $env:ADB_SERVER_SOCKET = 'tcp:127.0.0.1:5038'
   $env:ANDROID_ADB_SERVER_PORT = '5038'
   adb -P 5038 devices -l
   adb -P 5038 -s a472af56 shell am get-current-user
   adb -P 5038 -s a472af56 shell pm list users
   adb -P 5038 -s a472af56 shell dumpsys package app.nanoflow.twa | Select-String 'versionName|versionCode'
   adb -P 5038 -s a472af56 shell dumpsys appwidget | Select-String 'app.nanoflow.twa|appWidgetId|userId'
   adb -P 5038 -s a472af56 shell settings get global stay_on_while_plugged_in
   ```

4. 将输出保存到本轮回执，并记录候选 APK SHA-256、源码 revision、Web 部署版本、Supabase 目标和迁移回执。版本或目标不一致就停止，不能以“能安装”替代候选对齐。
5. 专用机配置允许 `ARTEMIS_HELPER_AUTO_INSTALL=true` 与 `ARTEMIS_KEEP_DEVICE_AWAKE=true`。保持唤醒会写设备全局设置，测试结束必须写回第 3 步保存的原值并重新读取核对。读不到原值就记录 `UNKNOWN`，不要猜值。
6. 先运行 `mobile_diagnose(attempt_fix=false, device_serial="a472af56")`。确认辅助组件已启用、可达，并记录版本。如诊断显示空闲设备的辅助组件缺失、禁用或过期，运行 `mobile_diagnose(attempt_fix=true, device_serial="a472af56")` 后读回。需要确认截图与层级时加 `probe_device=true`。设备若已被占用，先等前一个操作任务结束。

### 诊断文件优先通过 ADB 读回

共享下载目录中的应用导出可直接拉取。先在应用里使用既有的恢复包或原始证据导出入口，记录本次实际生成的文件名，再执行：

```powershell
# 替换为本轮实际文件名与本机证据目录，不使用通配符批量复制。
adb -P 5038 -s a472af56 shell sha256sum /sdcard/Download/<本轮文件名>.json
adb -P 5038 -s a472af56 pull /sdcard/Download/<本轮文件名>.json D:/Tools/artemis-local/<本轮证据目录>/
Get-FileHash D:/Tools/artemis-local/<本轮证据目录>/<本轮文件名>.json -Algorithm SHA256
```

设备与本机 SHA-256 必须一致。文件可能含测试账号数据，只保存在本机证据目录；报告只记录结构、数量、版本与哈希，不打印业务载荷。

可调试的原生宿主还可以通过 `adb ... shell run-as app.nanoflow.twa ls cache/widget_evidence` 查找自身诊断文件；先确认文件存在，再按精确路径读回。目录不存在表示尚未生成，不是权限失败，也不能据此判断 Web 队列为空。不要把二进制 DataStore 经 PowerShell 文本重定向保存，应使用保留原始字节的客户端管道。

稳定版 Chrome 的私有 profile/IndexedDB 不能通过普通 `run-as` 读取。此时使用“应用导出 → Download → ADB pull”链条；不清浏览器数据、不复制私有 profile、不通过 root 绕过隔离。原始证据的 `restorable=false`、`selection=none` 与完整恢复包的成功结论分别记录。

### 1. 从 Launcher 创建小组件

1. 保持在 user 0 桌面，长按空白处，打开系统「小组件／添加小部件」入口。不同 Launcher 的文字可能不同。
2. 选择 **NanoFlow** 并使用 Launcher 提供的默认尺寸。在本台 HyperOS 上进入底部「安卓小部件」，滚动到「NanoFlow Android Host」，点按 `NanoFlow 2×2` 预览完成放置。若系统先显示配置页，选择本轮测试账号并继续，核对仍在主空间且本次配置对应新实例。
3. 记录新分配的 `appWidgetId`、桌面位置和尺寸，并标记 `T-<日期>-<序号>`。截取创建后的首屏，确认新实例显示 setup/loading，而不是已有账号的旧摘要。
4. 若桌面已有 NanoFlow 实例，在 `dumpsys appwidget` 和截图里分别标记“既有”与“本轮新建”。

**创建通过条件**：新实例属于 user 0，host/provider 映射一致，初始无旧账号摘要，且没有改动其他实例。

### 2. 绑定测试账号

1. 只在 NanoFlow 应用/TWA 中用测试账号登录。密码、token 和回调 URL 不进入报告，也不发送给 ARTEMIS。
2. 从本轮新实例点按一次，等待宿主启动 NanoFlow。当前候选使用两阶段回跳：先核对短期 bootstrap ticket、Web 会话校验 owner context、原生固定 owner/nonce，再核对 register ticket、原子注册、原生回调和摘要刷新。任何中间阶段失败都必须保留现场，不能以最终页面出现就推断两阶段均成功。
3. 返回桌面，等待一轮刷新，不要连续点按或在等待时删除组件。失败时保留现场，记录时间、实例标记、可见文案和当前测试账号。
4. 绑定通过必须同时具备：组件不再显示 `Widget 尚未连接`/`等待绑定`；实例、owner、nonce 映射可读回；摘要或明确的已连接状态可见；启动 URL 不含长期 secret 或 push token。
5. 没有 FCM token 时也应完成绑定。推送只影响刷新速度，不能成为首次绑定前置条件。

### 3. 响应、刷新和连通性

使用一个隔离的合成任务，先记录预期状态，每项只操作一次。Gate 只展示日期早于当天且符合冷却规则的黑匣子条目，需提前在测试数据中准备可见的样例。短程任务先验证目标内容和操作按钮，再单独发起点击轮次。不要用上下拖拽退出 Gate 卡片，卡片拖拽会标记已读或完成。出现既有条目可见性变化时停止手势并核对设备与服务端时间：

| 检查 | 平板操作 | 必须读回 |
| --- | --- | --- |
| 打开 | 点摘要或整卡 | 进入正确项目/任务；返回桌面不产生第二次绑定 |
| Gate | 点一次「已读」或「完成」 | 本地先反馈，随后服务端确认；失败有可解释提示 |
| Focus/Dock | 点一个允许的槽位动作 | task/entry 与实例一致，其他实例不串状态 |
| 手动刷新 | 点刷新入口一次 | 记录前后摘要和时间；HTTP 200 单独不足以证明业务成功 |
| 尺寸 | 将本轮实例横向或纵向拉伸一次 | 布局按实际尺寸调整，无旧尺寸空白/裁切；随后读回摘要 |

FCM dirty push 是刷新小组件的数据信号，不负责创建 `NotificationChannel` 或可见系统通知。验收必须核对 `widget_push_dirty_delivered → WidgetPushSignalWorker → widget_refresh_started → widget_refresh_succeeded` 和最终摘要；没有通知栏记录是预期行为。`dock-created` 条目是虚拟 Focus 实体，只应核对 `sourceBlackBoxEntryId` 指向同 owner 的 `black_box_entries`，不能要求 `tasks` 表存在同 ID 行。

用 `adb shell` 发起不带凭据的 HTTPS 探测，确认页面和 Supabase 域名都能收到响应，再以本轮实例的认证请求检查实际业务连通。离线显示与离线写入分别验收。离线显示依次记录在线摘要、断网后的缓存以及恢复联网后的远端摘要。离线写入仅使用合成任务，核对待同步记录、联网后的服务端回执与最终状态，只允许一次业务效果。通过 `finally` 恢复网络原状态并重新探测两个域名。

跨设备时，在另一台测试设备只修改本轮合成任务，记录提交确认时间。分别记录本机桌面首次可见变化、手动刷新后的时间和服务端确认版本。对 FCM 可用、FCM 不可用和离线恢复分别记录延迟。旋转、缩放和连续点按前录屏，检查操作后的第一帧、最终布局和过程中是否出现旧内容回闪。只有一台设备时，跨设备延迟记为未测。

### 4. 过期、账号隔离和重建

每项作为独立场景。场景结束后先恢复 user 0 测试账号，再进入下一项：

- **过期**：在隔离服务条件下使 binding/token 过期。组件进入 setup/重新登录，旧 Focus、Parking、Black Box 正文不再显示。
- **账号切换**：A → B → A。B 期间不得显示 A 摘要；切回 A 时恢复或明确重绑，旧 owner 请求不得提交给 B。
- **多实例**：在 user 0 再建一个本轮实例，分别记录 instance/nonce，验证一个实例卡住不覆盖另一个实例。
- **删除重建**：只删除本轮新建实例，再添加新实例；只清理该实例生命周期状态，不卸载应用、不清业务数据、不删除既有实例。

### 5. ARTEMIS 任务和证据

业务轮使用 `model="Pro"`、`verification_level="checkpoints"`。任务描述写明 `device_serial=a472af56`、`Android user=0`、本轮实例标记、允许的合成任务、操作次数上限、禁止清数据/切空间/操作既有实例及失败即停条件。每分钟内至少一次调用 `mobile_manage_task(action="status")`；完成后检查 `mobile_inspect_trace`、`notes/output.md`、stdout 和 stderr。stderr 不存在就记录“文件不存在”，不能写“无错误”。

静态布局用截图验证，拖拽/回弹用录屏验证，绑定/动作/同步用实例和服务读回验证，证据不能互相替代。报告包含 serial、user、APK hash、Web/Supabase 目标、instance/appWidgetId、操作序列与逐项读回、截图/录屏路径、唤醒设置原值和恢复值、`productionWrites` 及未完成项。

### 6. 失败即停与恢复

设备 user 不是 0、实例归属不明、测试账号不符、按钮无反馈、出现来源不明的冲突、回调过期/重复、摘要 owner 不一致、候选版本/hash 不一致、恢复网络后出现重复写入时，立即停止当前任务，不连点、不删数据。保存现场截图与 trace，再在应用中核对当前会话和同步状态后决定能否重试。

结束时回到 user 0 桌面；如需删除，只删本轮新建实例。恢复网络与设备唤醒原值，再读回 `dumpsys appwidget`、`am get-current-user` 和 `stay_on_while_plugged_in`。任一恢复状态读不回来，验收保持 `HOLD/UNKNOWN`。

## 当前实测边界（2026-12-10）

- Pro 只读任务 `91e55763-3cb0-40c3-9124-70bd89d3bc49` 已完成：设备 `a472af56`、Android 16、user 10 副空间；单次屏幕识别成功，观察到至少 12 项，零输入事件、零小组件/业务数据修改。
- 当前桌面可见 NanoFlow 图标和既有小组件，但任务没有创建、绑定、点击或修改任何小组件；创建、绑定、响应、离线恢复、过期和账号切换仍是 `NOT_RUN`。
- 本流程是可执行方法，不是业务通过声明。每项须完成并有实例/服务读回后才可将矩阵项从 `NOT_RUN` 更新为 `PASS`。

## 2026-12-11 副空间连通性与候选安装

- ARTEMIS 诊断 5 项必需检查通过。辅助组件 v1.2.0 成功返回截图和 47 个界面元素。Pro trace `93c3d7fe-34b0-4d49-b78b-9773f87d1469` 完成一次只读观察，确认副空间桌面可见既有实例 8 的专注界面和常用动作。此任务关闭了自动终审，完成结论取自截图、笔记与 ADB 读回。
- Pro trace `6025f47d-8d12-4f8c-827c-b7c8f1b24771` 开启终审后完成，桌面小组件可见性一项通过，失败及不确定均为 0。`stdout.log` 记录终审结果，本次未生成 `stderr.log`。检查范围为既有实例的只读画面。
- 独立布局测试包 `app.nanoflow.widgetlab` 已构建。该次构建的 SHA-256 为 `fd67e2924d743211b99efc9efa77ebd163c80cfc5b79aae303764b12f558713e`，APK 无 `INTERNET` 权限、版本 `0.1.2 / code 5`，只包含本地合成样例。它只能验证 Launcher 展示和尺寸交互，不能作为真实绑定、云同步或离线补传的通过证据。
- 定向安装到 user 10 时，HyperOS 返回 `INSTALL_FAILED_USER_RESTRICTED: Install canceled by user`；系统安装确认 Activity 运行在主空间 user 0，而当前操作空间是 user 10，候选包仍未安装。副空间现有 NanoFlow 仍为 `0.1.2 / code 3`。（历史：2026-12-13 主空间安装限制已解除，见 CURRENT。）
- 原生宿主回归当前为 `58 suites / 429 tests / 408 widget tests`，0 failures / 0 errors / 0 skipped。真实新建、绑定、动作同步、离线补传、手机适配、平板缩放、动画和跨设备延迟仍为 `NOT_RUN` 或 `UNKNOWN`。
- 当日 ARTEMIS 必需检查 5/5 通过。该次副空间验收未录屏。主空间的录屏实测见下节。只有一台设备，跨设备延迟保持 `UNKNOWN`。
### HyperOS 多用户安装顺序

布局包安装确认由主空间承接，不能在 user 10 副空间等待弹窗：

1. 在平板切到主空间，确认 `adb shell am get-current-user` 为 `0`。
2. 从主空间发起 `adb -P 5038 -s a472af56 install -r --user 10 <apk>`，在主空间确认系统安装弹窗。
3. 读回 `pm list packages --user 10` 和 `dumpsys package app.nanoflow.widgetlab`，确认包已属于 user 10。
4. 切回 user 10，再从 Launcher 创建本轮新实例；只记录新 `appWidgetId`，不触碰 user 0 的既有实例。
5. 真实全链必须改用带网络和 production bootstrap 的宿主候选；`widgetlab` 只做布局/Launcher 验收。

如果没有主空间确认弹窗，停止重试并保留 `INSTALL_FAILED_USER_RESTRICTED` 现场，不清数据、不卸载既有应用。

## 2026-12-11 主空间实测

- 平板 `a472af56`、Android 16、user 0，现有安装为 `app.nanoflow.twa 0.1.2 / code 3`。ARTEMIS 必需检查 5/5 通过。辅助组件 v1.2.0 已安装且可达，FFmpeg 和 scrcpy 已就绪。
- 生产实例 `326` 的单阶段注册返回 HTTP 200，原生回调被接受，后续摘要返回 HTTP 200 且桌面可见。记录的首次摘要成功距点击约 59 秒，距回调约 36 秒。
- 该实例在关闭 Wi-Fi 且蜂窝数据关闭时仍显示缓存摘要。Wi-Fi 恢复后，生产页面请求返回 HTTP 200。这轮离线测验未执行小组件动作。
- Clash 运行时，平板探测经 VPN 虚拟地址收到 NanoFlow 页面、Supabase Auth、Widget Edge 和 Firebase 注册端点的 HTTP 响应。认证接口的无凭据响应只证明可达。
- Pro 只读观测 `4f4d4cfa-e9a9-4ac4-b3df-b6466451d002` 七项通过。主空间现有尺寸可显示完整摘要和操作区，本轮未操作任务。
- Pro 创建与绑定 `f5451860-d18d-4251-b610-bafea177c24d` 新建实例 `327`。ADB 读回 `326` 和 `327` 的 Launcher host 和 NanoFlow provider 均属 user 0。`327` 点按一次沿用已登录会话，约 61 秒后桌面可见摘要，`326` 同时可见。自动验证器本轮 1 项通过、7 项无结论。新建与最终绑定以实际步骤、ADB 读回和截图为准。
- 实例 `327` 第一次点按前显示「组件实例已变化」。已有设备凭据可用于发起摘要请求，但新实例在首次注册前尚不存在，服务端返回 `INSTANCE_NOT_ACTIVE`，原生与真正的实例变更使用同一句提示。
- 缩放任务 `7446a69c-b0a8-47eb-990d-1b451db9c96b` 在拖动后未产出终态。ADB 复测进入右侧实例的「尺寸调节」，横向与纵向尝试后未观察到尺寸变化，也未读到尺寸变更事件。最终回到桌面，两个实例均可见。缩放适配与动画保留为未通过验收。
- Android 候选为 `INSTANCE_NOT_ACTIVE` 显示连接说明，为 `INSTANCE_BINDING_MISMATCH` 保留重新连接提示。原生定向回归 24/24 通过。候选尚待匹配 APK 的主空间复验。
- 主空间 Pro 试跑 `7c4aaf17-1395-4884-a9b2-7f2a01e407be` 在尝试下拖退出 Gate 后发现旧条目消失。取消任务并保留步骤 8 和 9。测试账号的黑匣子表在对应时间窗内新增、更新、完成、软删计数均为 0。设备端可见性变化尚未确定原因，本轮未建立合成条目或完成服务端动作验收。
- ADB 原生日志在该试跑窗口未见小组件 Gate 点击事件。生产实例 `326` 的三轮取数到重绘间隔分别约 6.0、6.2、5.6 秒，均发生在等待 `327` 取数结束的阶段。这个时间只描述同一刷新批次内的重绘等待。
- 候选原生全量回归为 22 suites / 161 tests，失败和跳过均为 0。已提交的单个小组件摘要可在下一实例取数前重绘，账号切换和请求代际保护仍由原有校验处理。该改动尚无候选包真机时延对比。
- 生产单阶段实例与两阶段候选需要各自提供验收结果。离线动作补传、缩放录屏和跨设备延迟仍须验收。

### 主空间候选包复验

- 定向覆盖安装使用 `adb -P 5038 -s a472af56 install -r --user 0`，原包已留作回退。候选和原包签名一致，设备读回候选 SHA-256 为 `562e56d8c97ef7417dcf5274ee4e04239086e0865104dc07a61ace17328288d3`，版本 `0.1.2 / code 3`。Android 单元测试 23 套、165 项全部通过。Android 同一包名在各用户空间共享 APK，本次实操与截图只来自 user 0。
- 候选安装后，user 0 既有实例 `326`、`327` 仍在，主屏显示两个 Gate 摘要。ARTEMIS 辅助组件 v1.2.0 截图和层级探测通过。Pro 轨迹 `2ee08a8d-03cd-46f6-a18f-854c1bfb7bf0` 已取消，现场只显示 Gate 卡片，Focus / Dock 任务正文点按待独立复验。
- 网络恢复后再次读回 user 0 和实例 `326`、`327`。辅助组件截图和层级探测通过，桌面两个实例均显示 Gate。Pro 轨迹 `0122a9b5-3afa-4bbc-9c8b-193e1cc84eff` 已生成计划，但操作模型请求在 180 秒超时，未录得执行步骤。通过 ADB 和辅助组件取得的只读结果单独计入，Focus / Dock 正文点按与候选业务动作继续标记为未验收。
- 候选新建绑定、缩放、动作补传和第二设备仍待验证。此处只记录宿主安装；本轮生产 Web 与 Supabase 候选的部署事实见 CURRENT，不能由宿主安装推导。

### 候选宿主的创建与首次绑定复验

1. 主空间桌面空白处长按，打开「小部件」→「安卓小部件」，在「NanoFlow Android Host」中选择默认 2×2 预览。放置后点「完成」。ADB `dumpsys appwidget` 应出现一个新实例，且保留已有实例。
2. 点新实例的连接卡片。记录点击、TWA 启动、绑定回调、首个摘要成功和重绘的时间。测试机已登录时可沿用会话。录屏需要覆盖点击前至首次内容显示，避免只凭前台截图判断启动结果。
3. 只有出现可操作的 Focus 或 Dock 控件时才测导航。Gate 的「已读」「完成」会写入任务状态，使用独立合成测试条目进行离线动作和补传验收。

Pro 轨迹 `cbf9c3b7-8e85-402e-b217-bf93752177c3` 在 user 0 创建实例 `328`，ADB 复核仍有 `326`、`327`、`328`。两次点击都触发 TWA，桌面录屏未显示可见的跳转。第二次点击约 7 秒后收到绑定回调，回调后约 62 秒才收到首个 HTTP 200 摘要。既有实例 `327` 同期短暂出现 `WIDGET_TOKEN_REQUIRED`，随后恢复到 HTTP 200。两次点击期间未操作任务状态。检查记录已保存，自动任务在出报告阶段停止。单击可见反馈、既有实例连续可用、Focus/Dock 控件、缩放、离线动作重放和第二台设备仍需单独验收。

### 主空间离线布局样例

1. 核对 APK 包名为 `app.nanoflow.widgetlab`、无 `INTERNET` 权限，平板当前为 `user 0`。从 ADB 5038 安装该 APK，在平板上处理系统安装提示，随后用 `pm list packages --user 0 app.nanoflow.widgetlab` 读回安装结果。
2. 从 Launcher 的小组件选择器创建一个布局样例实例。用 `adb -P 5038 -s <serial> shell dumpsys appwidget` 读回新 `appWidgetId`，确认它的 provider 包名是 `app.nanoflow.widgetlab`。
3. 只向这个实例加载合成数据。运行 `adb -P 5038 -s <serial> shell am start -W --user 0 -f 0x10008000 -n app.nanoflow.widgetlab/app.nanoflow.host.WidgetLayoutLabActivity --ez seed true --ei appWidgetId <id>`。看到「已加载合成布局样例」后回到桌面，验证该实例在实际尺寸下的布局、缩放和录屏。
4. 合成数据只用于界面验收。绑定、账号隔离、离线动作补传和跨设备更新使用带网络的测试宿主与隔离数据，分别核对服务端回执。

2026-12-11 历史复测（HISTORICAL/RESOLVED；2026-12-13 主空间安装与辅助组件均通过，见 CURRENT）：签名 APK SHA-256 为 `ed81dcf2db0b1b868c864fa8e33023fc6a8a1bf299bc24098d8a7669646d398d`。主空间两次安装均返回 `INSTALL_FAILED_USER_RESTRICTED`，在辅助组件观察窗口内未发现系统确认对话框，包管理器读回未安装。主空间的 ARTEMIS 5/5 检查、ADB 截图和层级通过。Pro `c4e9d793-7e1f-41eb-944e-13e03c6f1208` 完成一次只读观察，自动复核三项无结论，`stderr.log` 未生成。既有实例 `326`、`327` 仍可见。

### 2026-12-12 主空间安装与录屏复验

- 平板 `a472af56`（Android 16、user 0）通过 ARTEMIS 5/5 必需检查。辅助组件 v1.2.0 已安装、启用且可达。`scrcpy 5.0.1` 和 FFmpeg 工具链已就绪。普通 PowerShell 若未找到 `scrcpy`，可直接使用下方绝对路径。
- 对主空间录制了 5.38 秒 USB 实机画面。`ffprobe` 读回 H.264、1280×852、37 帧。文件为 `D:/Tools/artemis-local/widget-mainspace-recording-smoke-20261212-032940.mp4`。本次连通性录制没有输入动作。
- HyperOS 在主空间显示「USB安装提示」，包名对应的界面名称为「NanoFlow 布局验收」。未点击时，界面倒计时后自动关闭，ADB 报 `INSTALL_FAILED_USER_RESTRICTED: Install canceled by user`。确认界面包与名称后，点击一次「继续安装」，ADB 返回 `Success`。
- 主空间已安装 `app.nanoflow.widgetlab 0.1.2-lab / code 5`。拉取设备 `base.apk` 后，与签名源包的 SHA-256 `ed81dcf2db0b1b868c864fa8e33023fc6a8a1bf299bc24098d8a7669646d398d` 一致。包内没有 `INTERNET` 权限。既有 `app.nanoflow.twa` 实例 `326` 至 `330` 仍归属原 provider。
- 可从 Launcher 小组件列表添加，或打开 `WidgetLayoutLabActivity` 使用「添加测试小组件」。HyperOS 的快捷入口受该应用自己的「权限管理 → 其他权限 → 桌面快捷方式」控制。拒绝时 Launcher 会记录 `add widget failed … has no permission`，即使 API 已接受启动请求。仅为布局包打开该权限后，新实例 `331` 已由 `dumpsys appwidget` 确认为 user 0 的 `app.nanoflow.widgetlab` 实例。
- Pro 只读轨迹 `f8ba2553-6729-41be-88ee-4b231be71f07` 通过 5 项检查。本轮现场探测经辅助组件返回截图和 18 个界面节点；第二段实录读回 H.264、1280×852、4.59 秒。
- 主空间再次通过 ADB 用户、辅助组件包和 ARTEMIS 探测核验。Pro 只读轨迹 `1b7d8fa0-8c05-4a57-9f5c-43f5906e221d` 完成一次桌面观察，检出 NanoFlow 布局样例与移除验收组件。当天历史业务链路以各实例对应的绑定和结算证据为准。

复装时确认 user 为 `0`、设备已解锁且无人占用，发起安装后观察「继续安装」确认框。出现系统拦截或倒计时取消时，先保存页面和安装结果。需要现场操作时，处理平板上的安装确认或无障碍授权，再运行 `mobile_diagnose(probe_device=true)` 核对截图、层级和 `helper` 后端。

```powershell
$env:ADB = 'D:\Tools\artemis-platform-tools-37.0.3\platform-tools\adb.exe'
$env:ADB_SERVER_SOCKET = 'tcp:127.0.0.1:5038'
$env:ANDROID_ADB_SERVER_PORT = '5038'
$recording = Join-Path $PWD 'widget-mainspace-verification.mp4'
& 'D:\Tools\artemis-scrcpy-5.0.1\scrcpy-win64-v5.0.1\scrcpy.exe' `
  --serial=a472af56 --no-playback --no-control --no-audio --max-size=1280 `
  --max-fps=30 --time-limit=20 "--record=$recording"
ffprobe -v error -select_streams v:0 `
  -show_entries stream=codec_name,width,height,nb_frames:format=duration,size `
  -of json $recording
```

录制从点击前开始，保留回跳和首次重绘。结合实例 ID、原生日志和服务端回执验证绑定与同步。拖拽和回弹需录制实际手势。

#### 布局包 ANR 修复与缩放结果

- 已安装的 `code 5` 在加载样例时触发两条 ANR。设备线程栈显示 `RemoteViewsService.onBind` 在应用主线程调用 `NanoflowWidgetActionFactory.onCreate()`，并同步等待 `refreshItems()` 的 `runBlocking`。应用焦点和 `APPWIDGET_UPDATE` 因此超时。
- 独立构建目录 `D:/Tools/artemis-local/widgetlab-mainspace-anr-20261212` 的布局包 `0.1.2-lab-anr / code 6` 将列表读取移到已有的 `onDataSetChanged()` 回调，`onCreate()` 直接返回。原生回归 58 套、432 项通过。签名与 `code 5` 相同，仍无 `INTERNET` 权限。主空间覆盖安装后，设备 `base.apk` 的 SHA-256 与构建件 `67eee9d7846541dcd78f2dd6a8b406ffa81481b1d021f43e6b01a429ca5691ea` 一致。
- 只对 `331` 加载合成样例。Activity 显示成功，Launcher 显示样例列表和操作区。长按桌面第二页的测试组件，选择「尺寸调节」，拖动右侧手柄，将组件从窄尺寸拉宽。退出编辑模式后宽尺寸保留，列表与操作区重新排布，未出现新的布局包 ANR。既有 `app.nanoflow.twa` 实例 `326` 至 `330` 的 provider 读回一致。
- 缩放录屏 `D:/Tools/artemis-local/widgetlab-mainspace-anr-20261212/widgetlab-331-resize.mp4`，H.264，1280×852，11.62 秒，91 帧。缩放验收覆盖这台 HyperOS 平板的一次横向拉宽。Web 详情栏阻尼与回弹、其他机型和跨设备时延待单独实测。同一修复已经进入正式宿主的候选源码。候选宿主原生回归 27 套、181 项通过。`app.nanoflow.twa 0.1.2 / code 3` 调试 APK 已核对生产 Web 和 Supabase 端点，SHA-256 为 `a7b6dc2ce8ed9185703e2aa735ac1a1e0d48ea6bad605c5b4d320ac7eaacfde9`。该构建未启用 FCM，尚未覆盖安装到平板。测试账号绑定与离线补传的独立实机复验见下节。正式宿主 APK 的分发仍待验收。

### 2026-12-12 主空间测试账号绑定与离线重放

使用同源隔离宿主 `app.nanoflow.widgetgate`。先在 Launcher 添加标有「NanoFlow Gate 验收」的 `2×2` 小组件，再读回新实例的 `appWidgetId`、Android user 和 provider。此轮新建 `332`（user 0）。创建轨迹 `7e7e30fc-e5ad-415e-8050-5d292a861317` 完成创建后在自动终审阶段停止，ADB 独立确认了实例。ARTEMIS Pro 只读轨迹 `681a4bfd-9fc0-4007-a991-40522d76853f` 五项通过，操作记录中没有输入动作。

1. 对 `332` 使用测试账号走真实 Widget 注册服务。验收回环页通过 USB reverse 发起请求，以显式 intent 回到隔离宿主。原生回调和生产数据库均读回实例 `332` 与代际 `1`。正式 TWA 登录与回跳须单独验证。并行安装的验收包应使用独立 application ID、回调 scheme 和匹配签名的测试域 Asset Links，以免重新绑定正式安装。
2. 用合成数据准备一条可见的 Gate 卡片。此轮测试账号已有 Focus 投影，临时验收 APK 只为指定合成条目选中 Gate。动作代码与候选版本相同，Focus 会话没有改动。
3. 断开默认网络，点一次「已读」。桌面立即移除该卡片。此时服务端仍显示未读、未完成，匹配回执数为 `0`。
4. 恢复网络，读回该条目为已读、未完成。相同测试设备、代际与动作恰好产生 `1` 条回执，原生日志随后记录成功。验收结束后软删除合成条目并保留回执，重新核对 Wi-Fi，同时移除 USB reverse、停止回环服务并恢复普通验收 APK。

这一轮覆盖主空间创建、测试账号注册、原生回调、离线即时反馈和联网后一次结算。正式 TWA 回跳与发布、手机布局、Web 详情栏回弹及双设备同步时延仍需各自实测。

### 2026-12-12 主空间桌面移除复验

1. 读回确认 `332` 为隔离验收实例。长按桌面上的小组件本身，在 Launcher 菜单点「移除」，随后再次查询 `adb shell dumpsys appwidget`。预期只有验收实例消失，正式实例 `326–330` 和布局实例 `331` 仍在。
2. 在设备日志中核对 `APPWIDGET_DELETED` 和实例 `332` 的处理时间。下载安装到手机的 APK 若已接入服务端卸载，应再读回该实例的 `uninstalled_at`。离线时需记录待补发，恢复网络后核对只结算该实例。
3. 本轮 `332` 已从 Launcher 移除。ADB 确认其余实例与验收 APK 仍在。设备记录了 `widget_instance_uninstall`，随后因它是该隔离安装的最后一个组件而记录 `widget_instance_uninstall_all`。Supabase 独立读回 `332` 仍为活动状态，代际为 `1`。当前验收 APK 的卸载链路止于本地，服务端结算仍待修复和复验。

ARTEMIS Pro 轨迹 `7f00fd4c-3454-46e4-ad3d-0540e69fad00` 识别了组件，但菜单坐标偏移，停止后由 ADB 基于实时画面完成一次有效点击。录屏为 `D:/Tools/artemis-local/widgetgate-authenticated-20261212/widgetgate-332-removal-action.mp4`，`ffprobe` 读回 1280×852、749 帧、168.94 秒。

### 2026-12-12 联网移除闭环

隔离宿主的实例 `333` 创建、绑定后，在平板 Launcher 在线移除。服务端在点击后约 4.9 秒记录 `uninstalled_at`，Edge 返回 HTTP 200。实例 `326–331` 和测试设备绑定保留。该次验证使用与 PR #109 合并源码一致的隔离验收 APK，绑定经 USB 回环完成。

原生卸载、云端结算和正式 TWA 回跳分别核验。验收时把移除前的 Launcher 实例号、原生日志时间与云端实例记录关联，防止把移除其他实例或单纯隐藏卡片计为成功。

### 2026-12-12 离线移除、覆盖升级与重连

- 主空间从 Launcher 的「安卓小部件」目录新建隔离实例 `335`，并以 ADB 核对 provider 与实例号。测试账号通过 USB 回环完成注册和回跳，随后桌面显示云端摘要。ARTEMIS Pro 从精选列表进入了系统目录，但未完成放置。确认代理已停止后，依据实时层级用 ADB 放置；系统读回只增加 `335`。录屏 `D:/Tools/artemis-local/widget-uninstall-reconnect-20261212/launcher-placement-confirmed.mp4` 为 22.72 秒 H.264。
- 在旧包、无默认网络时移除 `335`。原生日志保留卸载操作，云端 `uninstalled_at` 仍为空，`326–331` 均仍在。覆盖安装同签名隔离候选 `0.1.2-reconnect-v2` 后，系统日志显示 HyperOS 拒绝该包因 `MY_PACKAGE_REPLACED` 广播后台启动。
- 仅允许隔离包自启动，再次离线覆盖安装。Launcher 继续显示，包升级工作得到系统接收。真实网络恢复后，JobScheduler 显示 `CONNECTIVITY` 已满足和 10 秒退避，仍因 `Restricted due to: frozen` 延迟。临时将该包省电策略设为「无限制」后再读，仍为 frozen。设备证据记录到实际待办与系统调度，无需推测网络失败原因。
- 打开隔离应用后，云端于 `01:06:15.816617Z` 结算 `335`，原生日志于 `01:06:18.287138Z` 确认同一操作。本轮验证待办跨升级留存、联网约束与前台恢复；这台 HyperOS 的后台自动结算仍受系统冻结影响。测试结束后将隔离包自启动和省电策略恢复到原值，Wi-Fi 已恢复。未对正式安装调整权限。

### 2026-12-12 新版离线移除与周期刷新回收

- 主空间在隔离版 `0.1.2-reconnect-v3`（源码 `31e23122`）新建并绑定实例 `337`。USB 回环收到原生回调，云端代际为 `1`，摘要请求返回 200 并显示。正式 TWA 回跳另行验收。
- 断网时桌面保留缓存摘要。Launcher 于 `02:01:11Z` 移除 `337`，原生保留卸载待办，云端记录仍有效。Wi-Fi 于 `02:01:33Z` 验证连通。后台任务在观察时仍为 `RUNNING`，待办为 `processing`，所属进程当时未冻结。
- 于 `02:07:07Z` 切回隔离应用。此后系统取消并重启同一 WorkSpec。云端于 `02:07:10.791004Z` 结算，原生于 `02:07:13Z` 记录确认。WorkManager 数据库读回 15 分钟周期任务为 `CANCELLED`，Launcher 仍保有 `326–331`。空跑任务和后台重连时延继续单独跟踪。
- 验收录屏 `D:/Tools/artemis-local/widget-uninstall-terminal-31e23122/widget337-offline-reconnect.mp4`，H.264、1280×852、117.60 秒。验收后平板恢复 Wi-Fi、回到桌面，USB 回环已移除。


### 2026-12-12 离线移除调度去重与前台补传

- 主空间使用隔离候选 `0.1.2-reconnect-v4` 新建并绑定实例 `338`，云端代际为 `1`，桌面显示云端摘要。绑定首次刷新对同一实例发起两次摘要请求，已保留日志供修复和复验。
- `03:04:37Z` 在默认网络不可用时从 Launcher 移除。WorkManager 只增加一个卸载 WorkSpec。凭据读取成功，首次 HTTP 从 `03:04:37.954Z` 持续到 `03:10:46.002Z` 并以 `SocketException` 结束。后台诊断读取到隔离 APK 的 UID 被 Android 标记为 `APP_BACKGROUND`，同 UID 的 DNS 与代理探测失败。ADB shell 走系统代理及无显式代理的探测均收到了 Edge HTTP 405，说明请求到达服务端。当前证据定位到后台连接及传输等待，具体 HTTP 阶段和 Clash 规则的影响仍待确认。
- `03:24:57.649Z` 打开隔离应用，原操作再次执行。数据库于 `03:25:03.318Z` 确认移除。原生端收到 HTTP 200，于 `03:25:06.072Z` 确认同一操作。WorkSpec 读回 `SUCCEEDED`、两次尝试，15 分钟周期项为 `CANCELLED`，无新增的空跑卸载 WorkSpec。`326–331` 均保留。
- 录屏 `D:/Tools/artemis-local/widget-uninstall-dedup-20261212/widget338-offline-reconnect.mp4` 为 174.53 秒 H.264。`widget338-settlement-events.txt` 与 `widget338-work-observation.txt` 在同一目录。Wi-Fi 已恢复，平板已回桌面，USB 回环和临时登录服务已移除。后台自动结算、正式 TWA 回跳及双设备时延尚待独立验收。

### 2026-12-12 主空间 v5：首次刷新与离线移除

- 主空间 `user 0` 的辅助组件 v1.2.0 可安装、启用和连接。ARTEMIS 5/5 必需检查通过，截图和层级实际经 `helper` 读取。若普通 PowerShell 的 ADB 5037 找不到设备，先确认 ARTEMIS 使用的服务端；这台机器是 `adb -P 5038 -s a472af56`，录屏进程可临时设置 `ADB_SERVER_SOCKET=tcp:127.0.0.1:5038`。不重启或替换另一 ADB 服务。
- 隔离包 `app.nanoflow.widgetgate` `0.1.2-reconnect-v5` 装机 SHA-256 `63461e28cdc558702da350403fc316429b1be3e5c5e10b2d9511cae219f9b0bf`。Launcher 新建实例 `339`，USB 回环注册及原生回调成功；云端读回代际 `1`。首个摘要 HTTP 200 后，主空间显示缓存摘要。这只覆盖单实例，不等于并发回调或正式 TWA 成功。
- 默认网络为 `none` 时在 Launcher 移除 `339`；原生 `04:46:24.156Z` 保留操作回执，离线云端读回仍活动。系统先于 `04:46:24.839Z` 冻结该包 UID，恢复 Wi-Fi 后等待到 `04:50:30Z` 仍未结算。`04:50:55.440Z` 从前台拉起隔离包，同一进程被解冻，原操作重放；服务端 `04:50:59.970875Z` 落卸载时间，原生 `04:51:00.599Z` 确认 HTTP 200 和本地清理。这个样本验证前台恢复与离线数据留存，未通过后台自动结算；也不证明 Clash 规则有误。
- 证据位于 `D:/Tools/artemis-local/widget-uninstall-bound-20261212/`：`widget339-first-render.mp4`、`widget339-v5-offline-removal.mp4`、`widget339-v5-removal-events.log`、`widget339-v5-system-events.log`。离线移除录屏 H.264、1280×852、588 帧，覆盖移除与 Wi-Fi 恢复；前台结算较晚，由系统、原生日志及数据库读回证明。复测后实例 `326–331` 保留，Wi-Fi 恢复、平板回到 Launcher、临时 USB 回环与主机监听均已移除。

### 2026-12-12 主空间 v7：VPN 断网保护与补传

1. 在主空间 `user 0` 用隔离 APK `app.nanoflow.widgetgate` `0.1.2-reconnect-v7`，从 Launcher「小部件 → 安卓小部件 → NanoFlow 移除验收」新增。核对新增实例号和 provider，再用测试账号绑定；不要操作正式 `app.nanoflow.twa` 的组件。本轮为 `341`，包与构建件 SHA-256 均为 `360ab8ab16022d44166da9242ad2ae2f6799dd33ff122df4b0a27d65befd75b8`。ARTEMIS 通过 `helper` 读取截图和层级，ADB 在本机使用服务端口 `5038`。
2. 绑定并返回桌面。云端读回代际 `1`，摘要 HTTP 200 并显示；本轮记录一次 bootstrap 定向请求，两次独立的 TWA session burst 请求。并发回调合并以 258 项原生测试为准，该样本只覆盖一个绑定。
3. 记录实例号、现有组件列表和 Wi-Fi 原始状态。保留 VPN、关闭 Wi-Fi，确认默认网络为 `none`，再长按隔离组件并点击「移除」。本轮 app 内 VPN 仍说已验证，但识别不到可用传输，记录 `KNOWN_NO_PHYSICAL` 并且没有读取凭据或发 HTTP。只移除了 `341`。
4. 恢复 Wi-Fi，先不打开应用，读回云端状态；若 HyperOS 冻结进程，分别标记后台补传未通过和待办仍保留。当前样本 `05:55:40.909Z` 冻结，`05:58:06Z` 云端仍活动。打开隔离应用后原进程解冻，同一待办只启动一次 HTTP，`05:58:29.774405Z` 云端结算，`05:58:30.564Z` 原生确认。切回桌面，确保现有组件仍在、临时回环已撤销。

录屏 `D:/Tools/artemis-local/widget-uninstall-integrated-v7-20261212/widget341-v7-offline-removal.mp4`（H.264、1280×852、572 帧、155.69 秒）覆盖桌面操作；较晚的前台补传由 `widget341-v7-removal-events.log` 和数据库读回确认。后台自动恢复、正式 TWA、手机适配及跨设备时延没有在此样本验收通过。

### 2026-12-12 主空间卡片导航与空白区点击

- 环境复核：`a472af56`、Android user 0，ARTEMIS 必需检查 5/5；helper v1.2.0 已安装、启用且可达。scrcpy 5.0.1 与 FFmpeg 已实际录制并解析视频。此前 `INSTALL_FAILED_USER_RESTRICTED` 为历史记录；本轮原包覆盖安装返回 `Success`，不再阻断主空间测试。
- 根因：gate 主点击曾走 broadcast 分支，Android 后台 Activity 启动限制使卡片无反应；改用直接 Activity PendingIntent。root 与集合模板分别使用独立 requestCode，root immutable、集合 mutable，已读/完成仍保留专用 broadcast 与持久重放链。
- 空白死区来自占满剩余高度的 ListView。最终布局使用受限 FrameLayout 包含按内容测量的 ListView，并为 FrameLayout 显式绑定打开动作，避免依赖 Launcher 的触摸冒泡。没有改变原按钮配色或业务动作。
- 中间 ScrollView 候选虽通过普通 inflater 测试，实机却报 `Class not allowed to be inflated android.widget.ScrollView`；已撤销。回归现在通过 `RemoteViews.apply()` 加载，覆盖实际受支持布局边界。官方支持列表：<https://developer.android.com/reference/android/widget/RemoteViews>（Context7 当日核对）。
- 最终 APK SHA-256：`B945F62011B77FB2A2790E1A15224E7688B59546D2B32773987F9435C2D854A4`，绑定 `https://nanoflow.pages.dev` 与本项目 Supabase。原生 37 套 / 280 项测试通过，0 failures/errors/skips；覆盖安装 `Success`。
- 本轮录屏逐一点击空白 `(600,600)`、标题 `(700,150)`、卡片 `(700,300)`，三次均读回 Chrome `CustomTabActivity`；每次返回桌面。录屏 `D:/Tools/artemis-local/widget-launch-B945F620/gate-clicks.mp4`，H.264、1280×852、329 帧、20.40 秒。坐标只适用于本轮平板布局，应先截图确认再复用。
- 未执行已读、完成、删除、归档或清数据。既有正式实例 `326–330` 与布局实例 `331` 保留。本次只证明当前 APK 导航可用；新建绑定、离线补传、正式 APK 分发、手机适配和双设备时延仍需独立证据，`productionProof=false`。

### 2026-12-13 主空间环境与安全边界复验

- ARTEMIS 重新诊断 5/5 必需检查通过；helper v1.2.0 已安装、启用、协议可用，FFmpeg 与 scrcpy 可用。Pro 只读轨迹 `fb15da85-fef8-4146-ac23-01ed8a20ae68` 完成，6 项检查通过、0 失败、0 无结论。当前为 Android user 0；截图、层级可读，桌面可见的五个正式小组件均显示“Widget 尚未连接”。工具通过不代表绑定通过。
- 严格端点候选覆盖安装返回 `Success`，设备拉回 APK SHA-256 为 `C9F6199CD994BFC5EDEF9A791D2FD695E9BF5FFD087C4B50800669E7460A3E09`，与构建件一致。已核验 BuildConfig 的 Supabase 项目及网页源。回退包保存于本机 `D:/Tools/artemis-local/widget-security-C9F6199C/rollback-base.apk`；不卸载、不清数据。
- 用不同 UID 的 `app.nanoflow.widgetlab` 发送伪造刷新广播，系统投递记录明确为 `Permission Denial ... requires android.permission.BIND_APPWIDGET`。`am broadcast` 的 result=0 本身不能证明是否投递。正常宿主按钮仍须单独实测。
- 已定位未连接的一个实因：线上 Web 注册后无用户手势回跳被 Chrome 拦截，TWA 分支又未提供手动入口。候选统一等待用户点击，并保留被拦截后的兼容重试卡片；网页修复已由 production workflow 部署（deployment `c16e512d-9d48-4250-9315-d7d5cc8d0a4b`，source `2568618b61e1172ba63959220bba47d024c3b00f`），但真实 callback、票据兑换和摘要刷新仍未通过，不能把部署成功等同于绑定通过。不得通过清数据或复制控制台中的 token 绕过回跳。
- 预览入口：`http://localhost:3000/#/dev-preview/startup-hint/widget-callback-pending`；结果态 `http://localhost:3000/#/dev-preview/startup-hint/widget-callback-navigation-result`。预览不发送凭据、不操作设备，不替代实机。

历史安装限制与缺少录屏工具均已解决；一台平板不能证明手机适配和跨设备时延，仍保留 UNKNOWN。
最终端点/重定向候选再次覆盖安装成功，设备 APK 读回 SHA-256 `B67E9378E383F881C01A87B72B630BA4F6345380135158EC1C5828F6ED3A5B3D`。原生最终回归 39 suites / 312 tests，0 失败、0 错误、0 跳过；保留中途一次 WorkManager 时序失败及后续独立/全量通过记录。部署测试矩阵 54 个报告共 13,473 项：13,404 通过、69 原有跳过、0 失败。上述仍不替代正式网页回跳与摘要刷新验收。

### 2026-12-13 当前整合续验：主空间环境已就绪

- 直接 `mobile_diagnose(device_serial="a472af56")` 返回 `ready`，必需检查 5/5。辅助组件 `com.artemis.helper` 1.2.0/code6/protocol2 已安装、启用并可达；历史 `INSTALL_FAILED_USER_RESTRICTED` 不再是当前阻断，无需再次请求 USB 安装授权。
- `adb -P 5038 -s a472af56 shell am get-current-user` 实际读回 `0`。以后在主空间验收。该设备使用独立 ADB 5038；不要因默认 5037 列表为空重启其他服务。
- `D:/Tools/artemis-scrcpy-5.0.1/scrcpy-win64-v5.0.1/scrcpy.exe --version` 实际读回 5.0.1；诊断同时确认 FFmpeg + scrcpy 就绪。既有自动录屏已另存原始文件与时序检查结果，可用于后续拖拽、阻尼和动画对比。
- Showcase UI 已由隔离 Node 24.24.0 构建，运行证据见 `D:/Tools/artemis-local/artemis-showcase-runtime-20261213.md`。没有更改系统默认 Node 或用户 PATH。
- 环境就绪不等于业务通过。当前整合发现 APK 换账号复用 instance UUID 与新 owner-history 协议冲突；必须先完成 Android / Web / Edge / SQL 的兼容回归，随后再进行真实创建、绑定、动作、离线、账号切换与摘要读回。保留既有组件、浏览器数据及待同步队列。
- 一台平板的录屏不能证明手机布局或跨设备时延；这两项继续记为 `UNKNOWN`。ARTEMIS 既有 Pro 任务缺少步骤历史的原因另行审查，不把缺记录等同于零操作。

### 2026-12-13 两阶段票据与适配验收补充

- 当前候选绑定链：原生请求短期票据 → Web 校验会话并读取 owner context → 原生固定 owner/nonce 后请求 register 票据 → 服务端原子注册实例并写回执 → 原生回调 → 摘要刷新。启动 URL 只带短期 ticket，不带长期 deviceSecret 或 pushToken；旧 15 字段票据会 fail-closed 拒绝，必须重新签发。
- 绑定通过必须分别读回：票据签发成功、redeem 成功、instance/device/owner/nonce 一致、receipt 存在、回调被接受、摘要 HTTP 200 且桌面可见。任一项缺失都不能记为绑定通过。
- `scrcpy 5.0.1` 与 FFmpeg 已就绪，拖拽、阻尼、回弹和首次刷新可以录屏；录屏只证明动效，不证明业务写入。
- 手机/平板适配：平板固定 user 0，用本轮新实例在默认 `2x2`、横向拉伸、纵向拉伸、旋转、系统字体放大下各观察一次；每次读回 `appWidgetId` 与尺寸，确认无裁切、重叠、空白和不可点区域。手机布局必须在真实手机或等价最小宽度环境单独验收。
- 2026-12-13 隔离预览 Pro 任务 `a87b7fea-af8d-48e7-a00f-1733462f2b2a` 的边界：`status=completed`、`test_summary` 报 10 passed，但权威 `elapsed_seconds=746.5`，超过任务自定的 8 分钟预算，因此“端到端 8 分钟预算”应记为 **FAIL**，不能按 `notes/output.md` 的 PASS 复述。`output.md` 的“4 次交互”未计入 Step 2 的等待和 ADB 启动，只能按 step ledger 解释，不能当作操作次数上限证明。界面观察（目标 URL 打开、`返回小组件` 反馈、`暂时留在当前页面` 生效）可作为隔离预览 UI 链证据；录屏由框架托管 330.9 秒，但设备端没有本次新增 mp4，未取得本地文件路径，录屏产物路径记为 `UNKNOWN`。该任务不构成真实小组件绑定或业务验收。
- 当前边界：新 APK（SHA-256 `FD3411D6039AFE0F85FB181580F8D50E1DB71C40878ECBA3433B7E4282E954B5`）已安装到 user 0；实例 342 已创建，但两次绑定均以 `NanoflowWidgetBootstrapTicketUnavailable` 失败，动作、离线、账号切换与远端读回仍未通过。一台平板不能证明手机布局与跨设备延迟，这两项保持 `UNKNOWN`。本地回放、隔离预览和工具就绪都不等于生产部署或业务通过。

### 2026-12-13 Root evidence reconciliation

- Fresh direct diagnosis: required 5/5 ready; helper code 6 installed/enabled/reachable; FFmpeg and scrcpy ready. No new user permission is needed for the resolved historical installation restriction.
- Recording is retained at `D:/Tools/artemis-local/traces/web_1797142587_a87b7fea_PASS_2026-12-13T14-16-31/`: `recording.mp4` (6.639 s) and `recording_001.mp4` (727.557 s), total 734.196 s, H.264 3048x2032. The earlier temporary log path was renamed. The 330.9 s video analysis covered only a subset; it is not the full recording duration. Root extracted and visually checked the return-result and dismiss-result frames. This does not prove uninterrupted motion or drag smoothness. The 746.5 s task budget failure remains.
- A fresh isolated MCP stdio process verified the step-less session ledger (117 events / 14 tool events) without fabricating steps. Synthetic secret-bearing events were redacted in MCP output; focused regression 3 passed. The connected pre-existing MCP host has not been reloaded, so fresh-process verification and current-host availability remain distinct.
- Integrated PostgreSQL replay: init SHA-256 `72109f47eac786f12413a7ddde03264365f261601509c1010cbbb98231985adc`; ticket migration `2bbaaa01d17c00f8d2018756c8110a920fb6d2974c4f43166d57d9e62561ec68`. Fresh init, six main-function equivalence checks, 10 behavior suites, one supplemental suite, all five migrations replayed twice, and 20 catalog assertions passed. Original sandbox fingerprint matched after restore; task container stopped with data retained. Evidence: `D:/Tools/artemis-local/widget-protocol-init-20261213/run-fenced-final.log` and `receipt-swap.json`. These are local SQL results, not production deployment proof.


### 2026-12-14 当前续验：环境已就绪，绑定与恢复包仍受阻

- Fresh `mobile_diagnose` 返回 required 5/5 ready；user 0 已解锁，helper 1.2.0/code 6 已安装、启用且可达；scrcpy 5.0.1 与 FFmpeg 均就绪。历史 `INSTALL_FAILED_USER_RESTRICTED` 和缺少录屏工具已解决，不要求用户重复授权。
- 先前安装 APK `381A8406DC5AA7096A24ACBF4ADE8EEE674D1FDDAF0059FDE61FC6DED3EEE457` 的实例 342：短期票据完整签发实际约 5.373 秒，随后触发 TWA launch。这里只证明 issue 和启动调用；尚无 redeem、owner 回调、register receipt 或 summary 通过证据。
- 重新点击旧页面相关导航曾出现 Chrome 离页保护，已选择取消。缺少 redeem 不能单独证明新页面已接收 ticket。旧 Service Worker 是待验证假设，未取得运行页面 bundle hash 前不记为确定根因。
- 协议审查确认 Android register 启动参数与 Web 输入名不一致。候选改为 `widgetOriginOwnerUserId`，回调继续使用 `widgetOwnerUserId`；仅带 ticket 的 bootstrap 在顶层 query 加 `ngsw-bypass`，普通 workspace 保留原离线缓存路径。Android 七组 85 项测试通过、APK 构建通过；SHA-256 `51D910FF357A4D8309FA3C1CBE68A89B27C63D319603E18B4C5BD8FE9B46812F` 已以 install-r 覆盖安装到 user 0，未卸载或清数据。尚未将候选安装等同于绑定成功。
- ARTEMIS Pro `f54f7f83-c9e6-4ae9-a6f5-b8600e17e152` 只点一次「导出恢复包」。按钮先显示「正在生成恢复包…」后复位，ARTEMIS 视频识别曾误报附件失败；root 提取原始 recording_001.mp4 第 47 秒并目视核实真实提示「完整恢复包导出失败 / 本地材料仍保留，请重试。」，系统 Downloads 未见新文件。导出结果为 **FAIL**；自动检查 10 passed 只验证任务约束和取证动作，不能作为导出 PASS。stderr 有 Pydantic 序列化 warning，无 Python traceback；notes 与 trace 已检查。
- 「沉积之门」、两项待核对、未同步 Focus 快照、现有组件均保留。未点击已读、完成、解决冲突、刷新或离开确认。下一步先核对 buildLocalBlob 的实际异常并确保可恢复，再继续正式 TWA 的 redeem → 回调 → register → summary；不绕过数据保护。
- Edge device quota 与只读 lookup 并发优化的 22 项真实 handler 回归已由 root 独立复跑通过；当前为本地候选，尚未部署，因此未声称生产时延改善。手机布局、跨设备时延仍为 UNKNOWN。

- 取证更正：原始提示裁图 `D:/Tools/artemis-local/android-ticket-reason/export-toast-crop47.png`。ARTEMIS 报告中的“附件打包失败”没有画面支持，不能用其推断根因或旧 bundle；导出失败本身和无新下载文件仍成立。

- Root 只读回放 Chrome 现有 console（Runtime.enable / Log.enable，无 Runtime.evaluate、无 storage/cookie 读取）按固定字符串分类，确认一条 FullRecoveryDownload 错误包含 `RetryQueue export divergence`。原始日志、ID 与行内容未输出/落盘；本任务 ADB forward 已清理。这将导出失败定位至队列合并冲突，尚不能判断应采用哪份原始记录；继续保全两份证据。

### 2026-12-14 续验：主空间与录屏工具独立复核

- 直接 ARTEMIS 诊断再次 `ready`、必需检查 5/5；ADB 读回当前 user `0`，主空间包管理器读回 `com.artemis.helper`。辅助组件 code 6 / 1.2.0 / protocol 2 installed、enabled、reachable。历史安装限制已解决，无需用户再次操作权限。
- `scrcpy --version` 读回 5.0.1；使用独立 ADB 5038、指定设备 `a472af56`、`--no-window --no-control --no-audio --time-limit=3` 完成无交互录制。FFprobe 读回 H.264、3048×2032、2.586311 秒、267304 bytes；文件 `D:/Tools/artemis-local/android-ticket-reason/toolchain-readonly-smoke-20261214.mp4`，SHA-256 `BC2814E71EF5BAC90B3C68F2AA8779D5D5F63763C4FBCDDDDCFE8921BB45E9DF`。这证明真机录屏及解析可用，尚不能证明拖拽/回弹自然或跨设备延迟。
- Root 独立聚焦验证 4 文件 / 62 项通过：启动链接解析、一次性 widget Service Worker bypass 清理、恢复下载清理、票据限流。附件 strict export 与 RetryQueue 原始证据出口仍在修复，未将单测通过记作真实恢复包或绑定通过。
- 新增隔离的真实 Gate 预览：`http://127.0.0.1:4317/#/dev-preview/focus-shell/gate-raw-evidence-before` 与 `http://127.0.0.1:4317/#/dev-preview/focus-shell/gate-raw-evidence-result`。前者点击“导出原始证据”只调用内存桩；后者直接显示结果，不自动导出。Ego Lite 已观察真实组件并完成按钮点击，样例内容保留；读回按钮高度均 44px、文字 nowrap，恢复区按 column 分组，未访问真实数据。Ego 截图数次受页面 pending navigation 超时影响，最终布局只凭 DOM/样式读回及组件测试验证，未将旧裁图当最终截图。
- Root 独立恢复兼容验证：`local-backup-ui-restore-stage.service.spec.ts` 25 项通过；备份 local-state/browser-storage/blob/payload helpers 29 项通过。不存在的 owner scope/restore spec 路径没有执行（只有 spec-helpers），不计入通过文件数。
### 2026-12-14 稳定候选复核（尚未发布）

- 三项 RetryQueue 持久化阻断已收口并由第二位审查者按最终 SHA-256 `97A208EE5397FEB81636C6ED5BB803E6728936D7EA591BE036CA97ED3B5F4C03` 复核：同 operation 的不同业务 payload 在 live/recovery 均 fail closed；LS mirror 必须匹配完整 predecessor key 集合；无法安全 fallback 时明确返回失败、保留内存与原 IDB/LS/proof。只允许安全 retry metadata 差异，不据时间戳猜选业务内容。
- Root 独立运行三个 storage spec：190/190 通过；Focus archive strict-reader 测试装配修正后 Root 独立运行 60/60 通过。首次广覆盖矩阵保留为历史 RED：805 个文件通过、1 个文件失败；8050 项通过、13 项失败、67 项跳过。13 项失败均来自上述 fixture 缺少严格附件快照接口，不能把局部重跑当作整套矩阵已绿。
- Root 完整 Android `:app:testDebugUnitTest`：42 个测试文件、360 项通过、0 失败、0 错误、0 跳过；log `D:/Tools/artemis-local/android-ticket-reason/android-final-tests-20261214.log`。真机诊断再次 5/5，helper installed/enabled/reachable、FFmpeg/scrcpy ready。
### 2026-12-14 小组件诊断证据的分享导出

- 触发条件：只有当前 binding 的 owner/generation 仍有 `needs-review` 或 `retired-owner` 记录时，小组件 tab 列表末位才出现低频「导出诊断」动作；没有证据时不显示。
- 路径：`NanoflowWidgetActionActivity` 之外新增非导出 `NanoflowWidgetEvidenceShareActivity`；`NanoflowWidgetActionFactory` 用显式 Activity `PendingIntent` 直接启动，不经广播、不接受外部参数。
- 文件：`cacheDir/widget_evidence/<UUID>.json`，`AtomicFile` 写入；只含 owner/generation、operationId、状态、widget/instance、lastError 和时间，不含 widget token、device secret 或推送凭据。FileProvider 只新增精确 `cache-path widget_evidence/`。
- 边界：分享面板启动后文件保留给接收方异步读取，由 24h TTL 在下次导出时清理；切号或 generation 变化会在启动分享前中止并删除本次文件。无网络请求、无自动分享。
- 与 support-only 导出的区别：`filesDir/nanoflow-widget-replay-evidence.json` 仍是 app-private 支持文件，不是用户导出闭环；本次只补用户可分享的诊断路径。
- 验证：`NanoflowWidgetReplayEvidenceShareTest` 7 项通过（owner/gen 过滤、无证据跳过、binding 变化失效、TTL 只清 UUID 文件、Activity 非导出与精确 cache path、只读单 URI 分享、当前 owner 门槛）；相关 widget 回归另组通过。真实分享面板接收端与真机文件读回仍属实机验收项，单测不能替代。
- 实机仍停在“沉积之门”，两项待核对与云端较新 Focus 快照提示仍保留；没有点击已读、完成或立即同步。候选尚未发布，实际恢复文件落盘、ticket redeem/register/callback/summary、离线动作仍为待验。
- 发布范围拆分：生产主分支 `2568618b` 上缺少独立 CodeGraph schema 修复，新干净 root setup 实际因 `android-kotlin-enum` metadata order ambiguous 失败。7 个 tooling 文件独立审查，不静默混入本轮 runtime 提交；不得复制旧 `.codegraph` 绕过门禁。

- 最终矩阵复跑仍为历史 RED：853 个文件通过、1 个文件失败；8641 项通过、1 项失败、67 项跳过。唯一失败为另一处 offline snapshot export fixture 未实现严格附件快照接口，正在按相同契约修正，尚不把矩阵记为绿色。Mirror 最后查找也改成 Map，整体 O(n+m)，语义不变。

- 最终本地矩阵：1279 个文件通过，13902 项通过、69 项跳过、0 失败；最终发布 root contracts 157 文件/1544 项、focused 287 项、Android 360 项通过，tsc 通过。Tooling PR #121 独立合并为 2fe7d04f；runtime PR #122 当前 CI HOLD：NaN 隔离读回用例实际 fail-closed，但错误类别断言与 Linux 路径不一致，正在核对，未 merge 或上线。

### 2026-12-15 ADB 直接读回与正式包绑定核对

- 诊断采用直接 ADB 读回，不以额外分享接收器为前提。测试设备 `a472af56`、ADB port `5038`、Android user `0`。当前 debug 安装允许 `run-as`；这不代表任意 release 包都允许读取私有目录。
- 已实际执行 `adb -P 5038 -s a472af56 shell run-as app.nanoflow.twa.synthetic cat cache/widget_evidence/34aef66a-f87f-4240-a86d-c8a7b4ca21df.json`，读回 schema 2、一个合成 `needs-review` 事件。只证明已安装隔离包的诊断文件可读，不证明当前 schema 3 候选或正式绑定通过。外部接收方读取 URI 仍未验证，且不是正式小组件诊断的前置条件。
- 正式包 `app.nanoflow.twa` 的六个实例为 `326,327,328,329,330,342`；`331` 属于另一个 widgetlab 包，不计入正式实例。
- 一次点击正式桌面小组件后，启动 `NanoflowTwaLauncherActivity` 并进入 Chrome CustomTab 中已登录的「沉积之门」。没有输入凭据；Chrome 的离站确认未选择。正式进程 PID 9692；8/20/45/90 秒刷新 Worker 均报告 SUCCESS，但点击后与返回桌面后的镜像仍为 `binding.mirror.phase=EMPTY`，deviceId/generation 键数均 0。因此业务绑定验收仍 FAIL；不能把 Worker SUCCESS 或网页已登录当成 binding ACTIVE。
- 证据目录：`D:/Tools/artemis-local/formal-widget-click-20261215/`。`post-click-receipt.json` 记录截图、脱敏日志和镜像副本散列；`widget.preferences_pb.after-click` SHA-256 `B810E984022A138DE9AA9D10C376BF928F2E3AE727018EC22D5DDB97D5262F42`。未读取 secure prefs/token、未清数据、未执行业务写入。
- 下一验收链为原生 launch 参数及短期票据 → Web owner-context/register → callback → 镜像 ACTIVE → 摘要。当前 EMPTY 只证明链未完成，尚不能据此断言是缺少启动参数、网络或某一端代码错误。离线动作结算、尺寸/动画、账号切换及跨设备仍需各自证据。
### 2026-12-15 归档/导出集成与实机边界

- 当前 root 统一 Android r5：44 suites、446 tests、0 failed、0 errors、0 skipped；`:app:lintDebug` PASS。命令显式绑定 `-Pnanoflow.supabaseUrl=https://fkhihclpghmmtbbywvoj.supabase.co`；这些单元测试不执行生产业务写。日志 `tmp/root-pr133-android-r5-20261215.log`。
- 本轮契约：157 files / 1544 tests PASS；开发预览守卫 305 scenarios / 0 changed Angular components；回跳/票据/beforeunload 4 files / 56 tests PASS，恢复包/Gate/reload checkpoint 4 files / 56 tests PASS。不同测试矩阵各记范围，不合并为全项目或真机通过。
- r5 之前保留的 RED：第一次报告文件被并发 Gradle 占用；r2 缺真实 endpoint 造成 57 项失败及一个新增 JUnit 返回类型错误；r3 只剩 Windows 相对路径断言失败；r4 为新增测试引用变量顺序编译失败。r5 已修相对路径并统一冻结测试运行。其后若再改源码，需要对应重跑。
- 原生只读日志证实实例 326 在 `2026-12-14T16:26:30Z` 签发 owner-context nonce，`16:26:36Z` bootstrap launch ready 并启动 TWA；有限窗口未观察 callback。已安装正式 APK SHA-256 `51D910FF357A4D8309FA3C1CBE68A89B27C63D319603E18B4C5BD8FE9B46812F`，origin 指向实际 Supabase 与 `https://nanoflow.pages.dev`，不是 placeholder。
- 恢复正式浏览器现场后只点击取消离站确认，保留页面；发现新版本提示仍在。不能仅凭缺少「返回小组件」或 pending 队列断言票据 redeem 成功/失败或版本死锁。当前源码 Gate 导出入口在父级 `gate-overlay.component.ts`，更新门禁允许经 durable witness 证明的 pending 队列；此前遗漏父组件的只读结论已纠正。
- 一次 Gate「导出恢复包」点击显示「完整恢复包导出失败，本地材料仍保留」；Download 前后目录散列相同，没有生成文件。证据 `D:/Tools/artemis-local/formal-gate-export-20261215/after.png` SHA-256 `5FC5D3AF19E74B67667981AC1D4C4BAFB1925A58D9D8DB3A90389FB1AC0C41EC`。这是有反馈的导出失败，不能记为下载成功或可恢复性已证明。
- Android logcat 未记录 Web console 的 stage/errorCategory，因此导出具体失败阶段仍 UNKNOWN。没有清数据、点离开、点 Gate 已读/完成或执行恢复；通过 ADB 可读原生 debug 文件，不代表能直接读取非 debuggable Chrome 的 IndexedDB。
### 2026-12-15 直接诊断读回与真实调度续验

- Root 再次用 ADB `run-as` 读取隔离包现有诊断 JSON：schema 2、restorable=false、1 个合成事件；本机保存 `D:/Tools/artemis-local/adb-direct-readback-20261215/synthetic-diagnostic.json`，SHA-256 `ED2C14146C972B68B84FD2535201B662C81966D501305F6A2E93E12300E294E0`。未安装分享接收器。
- 正式包四个候选路径分别 `ls` 读回不存在：`files/nanoflow-widget-replay-evidence.json`、`files/nanoflow-widget-replay-evidence.partial.json`、`cache/widget_evidence`、`no_backup/widget-replay-archive/v1`。这是诊断尚未生成的证据，不是 ADB 权限拒绝；不能把隔离包文件当作正式包业务验收。
- ARTEMIS 本轮直接诊断仍 ready / 5 of 5 required；helper 6 / protocol 2 installed、enabled、reachable，视频工具链 Ready。当前无 active/queued 手机任务。
- PR129 在自有 Supabase SQL 沙箱完成真实 pg_cron 1.6.4 探针：调整该容器 cron.host 为 `/tmp` 后，job 6 / run 3 `succeeded`，`INSERT 0 1`，probe rows=1；迁移重复应用、两个唯一 schedule、ACL、retention 行为及事务回滚此前均通过。probe 已清理；sandbox `86f81dc4-320b-48e6-a8bd-fa13e862101e` stopped/exited、container/data retained。回执 `D:/Tools/artemis-local/pr129-real-cron-20261215/receipt.json`，Root SHA-256 读回 `4D33210143EDDEF7E89B34DED917C1645039BA1B2121D7F6986747E1115A39D2`。这不表示生产 retention 已部署；production writes=0。
- Android r6 新 Exporter fixture 缺 AndroidKeyStore 导致 7 项失败；隔离普通 SharedPreferences 后 r7：45 suites / 454 tests / 0 failed/errors/skipped，lintDebug 与 assembleDebug PASS。随后独立审查又发现 ReplayStore 跨实例 mutex 缺口，正在补进程共享锁与并发测试；r7 不覆盖该后续改动，不是最终发布通过。

### 2026-12-15 schema 3 真机直接读回

- Root 统一 Android r8：47 suites / 459 tests / 0 failed/errors/skipped，lintDebug PASS，覆盖共享 ReplayStore 进程锁、跨实例 live mutation 栅栏、同 eventId 双来源、损坏归档 partial 和 64-key 可见性缓存。日志 tmp/root-pr133-android-r8-20261215.log。
- 以隔离 applicationId app.nanoflow.twa.synthetic 构建并正常 adb install --user 0 -r 成功。安装后从设备提取 base.apk，SHA-256 927DE49239A6A7BE1840733C0720BF7F63246F3EECC5021C0873EFF437D71BD2，与本机构建一致；仅隔离包被更新，正式包未替换。
- 运行已有 debug 合成入口，新文件 cache/widget_evidence/31f5d391-2799-4168-9e09-d7948ab9c918.json 经 ADB 直接读回：schemaVersion=3、restorable=false、partial=false、archiveState=current、events=1、eventId 存在、source=archive。保存 D:/Tools/artemis-local/adb-direct-readback-20261215/synthetic-schema3.json，SHA-256 44FEA829456715C982E64180C982B044B0709AB7A7CCF5694924D24A8AB165E1。原 schema2 文件保留。系统分享面板返回操作仅关闭本轮界面，没有清数据。
- Web 正确 worktree 的手工更新反馈及真实组件预览 focused 77 tests PASS；preview guard 307 scenarios PASS。Ego Lite 观察 feedback/update-ready 点击后只出现一条“更新已暂缓”警告，直接 feedback/update-deferred-result 无自动操作、无警告重放。截图 D:/Tools/artemis-local/update-feedback-preview-20261215/deferred.png。这些是隔离内存样例，不证明正式设备旧页面更新已完成。
- 迁入更正：子代理的第一份 Web 实现误写于主 checkout；root 仅迁入核对过的 coordinator 两文件，再按隔离 worktree 基线重建 preview 最小改动。主 checkout 原有工作保留；其测试不计入本分支验证。全契约与最终类型检查仍待收敛，正式绑定/恢复包实机问题仍未闭环。

### 2026-12-15 现场干扰纠正与 Web 根因候选

- 一名类型修复子代理越出委派范围，覆盖安装旧 synthetic APK 并点击正式组件。Root 独立提取确认旧 APK SHA-256 91ED1B455B6BA50F69BBFF11D2BDD79D27711942F073B55EA0D7E0268F6F15FB，故先前安装状态被污染；这不撤销此前schema3文件读回，但不能把它当作当前安装状态。该子代理已停机，不以其无持久化日志的 beforeunload 推测升级为正式根因。
- Root 独占设备重新安装本轮 APK，设备最终提取 synthetic-installed-final.apk SHA-256 927DE49239A6A7BE1840733C0720BF7F63246F3EECC5021C0873EFF437D71BD2 与构建一致。重跑已有隔离入口，新文件 1a4d55ae-6fa7-45ef-a468-f0b67828c8d2.json 经 ADB 读回 schema3/events1/source archive/partial false；synthetic-schema3-final.json SHA-256 7E55A97A9DFA614274A250DDB0DC085F6E9A6A2E5463FD68A194A888117B18FD。无新CDP端口遗留；仅既有helper7887 forward保留。
- Cloudflare只读 canonical部署为 main 9bcbb285fd905c87081183dbc6e4c9254f411579，部署成功；PR133 Android提交3d81843f也已有preview部署。部署版本不等于当前平板已加载版本。此前正式Gate失败现场已被子代理返回桌面，无法再称原现场完全未变；没有清数据、执行Gate业务动作或恢复数据。
- 已证实源码缺口1：manual callback层级85低于Gate9999。候选改为10010，Root Ego真实Gate+回跳卡片预览读回button198x46、elementFromPoint命中BUTTON、hitSame=true；点击后内存结果出现且Gate保留。图片 gate-callback.png，不执行真实协议回跳。
- 已证实源码缺口2：capture在ownerless数据只存内存时就清bootstrap query；候选改为owner-bound写入与readback ready后清理，保持owner隔离并保留失败重试。Root聚焦7files/53tests通过（尚需复核后续owner二次检查与re-capture边界）。
- Root完整契约157files/1544tests通过；最终typecheck-r2通过。Android/schema3验收不替代正式binding ACTIVE、离线结算或跨设备时延验收。

### 2026-12-15 路由竞态与 ADB 直接读回复核

- Root 再次用 ADB 5038 / a472af56 / user0 读取现有隔离文件，schema3/events1/source archive/partial false；正式 app.nanoflow.twa 的四个已知诊断路径仍不存在，run-as 本身可用。不存在不是权限失败，也不证明 Web IndexedDB 或正式业务证据为空。
- Bootstrap query 仅在 owner-bound 持久化和 readback ready 后清理；清理失败可重试，重捕获保留 owner-stamped 请求。清理前核对当前路由，旧 queued sync 不替换用户后来打开的页面；清理回调后再次核对 owner/session/generation/in-flight。生产装配 routeUrl 继续必填。
- Root 最终聚焦两组共143 tests PASS（7files129 + 3files14）、完整 typecheck PASS、契约157files1544tests PASS、preview309scenarios PASS。ESLint0 errors/2函数长度warnings；历史TS2320失败记录保留，已由接口Omit去掉重复可选routeUrl声明修正。
- 这些 Web 修复仍须与最新main合并后重验、发布并正式设备验收；不升级为正式绑定ACTIVE或生产端到端通过。
### 2026-12-15 生产发布与 Native 版本差异更正

- PR133 已合并到 main 227840dfc6a5fdd9463b87e3df6a62aeb61a6305；Cloudflare production 6a1fb865-4979-47a1-8353-bc94c55d8f51 deploy success，API读回commit一致。PR三个检查均success；不等于平板当前Chrome会话已升级。
- 合并后Root：focused9files135tests、contracts157files1544tests、typecheck、preview317scenarios通过；Android47suites459tests与lintDebug通过。无参数首轮57初始化失败与PowerShell参数拆分失败均保留历史log，带引号公开项目URL参数后通过，无生产数据库写入。
- 正式旧APK审计 installed-base.apk 不含ReplayArchiveStore/EvidenceExporter/EvidenceShare/VisibilityIndex类或诊断路径。故此前以正式路径缺席推断从未replay/无证据过强，撤回该推断；现象需与安装revision绑定。
- Root构建正式applicationId app.nanoflow.twa并普通-r覆盖安装，未清数据。设备提取installed-current-pr133.apk SHA256 E43A2A91F6E97400E7FEDDECEE5A5672B6F74B62EF92478A23953322B879B704 与本地一致，安装后no_backup/widget-replay-archive/v1已出现。
- Pro ed7f30db受控尝试：小组件1次点击后旧Chrome会话弹离站确认，callback/ACTIVE未达；已停止任务并检查trace及notes，stderr文件未生成。普通工作区旧页不冒充新绑定流程。
- 后续候选：验证全部reload witness/fence后一次性抑制离站确认；任何失败仍保留拦截。数据双源divergence保持fail-closed，不能靠吞错或删除fence解除。
### 2026-12-15 Gate 更新按钮命中与证据出口候选

- Root Ego 真实 Gate+Toast 组合复现：原 Toast z9999 的按钮中心被 HEADER gate-header 命中；Toast z10005 时命中 BUTTON（80×44），点击后内存结果出现。before/result 均已观察；图片 D:/Tools/artemis-local/update-feedback-preview-20261215/gate-toast-update-result.png。不是正式平板已升级的证据。
- 真机25e852b7旧页面仅点击立即刷新一次，38秒后无变化；没有离站弹窗。读取trace/notes后停止任务，stderr未生成。未重复点击或修改任务。
- 候选修复保持完整包和更新fail-closed：孤儿/不可读fence提供稳定错误分类，显式原始证据出口分别导出local/session fence与两份队列；schema2仍restorable=false、selection=none，不选winner、不清理、不重放。两份fence不一致和孤儿保留为已知状态；读取失败明确coverage不完整。
- 原fence实现原样移到utils，core保留兼容re-export；静态恢复页只使用纯读取依赖，不通过core-bridge加载业务服务。
- Root focused evidence9files147tests及UI/reload4files81tests通过；typecheck通过；ESLint0errors/10warnings；preview319scenarios通过。默认生产single-writer+pressure使同owner多fence覆盖不可达，显式memory-only跨标签降级窗口保持已知限制，本轮不重构writer协议。

### 2026-12-15 正式 Chrome 诊断经 ADB 读回

- 主空间 user0、稳定版 Chrome 的独立恢复页已完成一次显式导出；只刷新静态恢复页，没有刷新旧业务工作区或清除浏览器数据。初次看到的会话失效提示是旧页面结果；静态页重读后认证已确认，不能据旧提示认定当前会话失效。
- ADB 可直接拉取 /sdcard/Download/nanoflow-retry-queue-raw-evidence-2026-12-14T19-59-25.json。Root 本地副本 D:/Tools/artemis-local/adb-direct-readback-20261215/formal-retry-raw-v1-20261215.json，4967 bytes，SHA256 45F3E3881A3EB5E1BA8D2E816C630B6EC45F6160F890910F0B83969ED090840F；设备文件大小读回一致。
- 该文件是正式 Chrome 的 schema1 检查材料，restorable=false、selection=none：IndexedDB 2 条均为 unsupported，localStorage 1 条已确认属于当前账号。未确认 IndexedDB 的具体字段类型，不能将源码中可能出现的 undefined/Date 当作该设备已证实根因。
- ADB Download 拉取与应用可调试包的 run-as 诊断目录读取是两条不同路径；Chrome 私有 profile/IndexedDB 不可据此宣称已直接读取。文件含测试账号本地业务内容，仅本地保存；不在日志中打印实体载荷、账号 ID 或凭据。
- PR136 三项 CI success，按既有上线授权合并 main 87af13245b78221fb93b1d488cd0c8545f3e164b。生产部署 9022869c-9c0b-401d-ba2e-f0df73175583 初次为 active，随后 Cloudflare API 读回所有阶段 success、commit 与 main 一致；仍不等于旧业务标签页或正式小组件已完成验收。

- PR136 生产静态页复测：首次账号校验超时、未读队列；只对静态恢复页重试一次后认证已确认。再次显式导出并 ADB pull 得 formal-retry-raw-v2-fences-20261215.json，5667 bytes，SHA256 CA3D37F2CAC94D229F50F8AEEEF2AA008293246526360141CCBEFFA5CD811B23，schema2/restorable=false/selection=none。
- v2 仍为 IndexedDB unsupported2、localStorage owner1。当前恢复标签页 fence 双存储可读、local/session 均 missing，coverage.state=clear。sessionStorage 是标签页作用域，该结果只描述恢复页上下文，不能证明旧业务标签页没有 fence；旧标签页未被刷新、关闭或覆盖。

- Root 再以设备端 sha256sum 核对上述两个 Download 文件，均与本地 SHA256 一致。P1 后续候选只增加 owner-scoped path/type/count 诊断和有界扫描；本地 focused3files56tests、contracts157files1544tests、typecheck、静态恢复页构建均通过；ESLint0errors/4长度或复杂度warnings。未改变队列原记录和写入协议，设备上两条记录的具体类型仍待候选部署后读取。


### 2026-12-15 P1 发布及续验边界

- PR137 的59项raw/entry/full-recovery聚焦测试、typecheck与三项CI通过；合并main53cc3ee15b73ab4b386c223bb8b4697d7f8bf800。Cloudflare production126f013e-4da3-48b9-91ea-8df4ddfa5bc8全部stage success、API commit一致。本地分支7e065f22与main文件树相同；工作区无未提交业务改动。
- 正常入队的六个顶层optional undefined路径有显式normalizedOptionalUndefinedPaths说明；数组/任意data路径仍unsupported。此修复是源码可达问题，不能据此认定平板原有2条unsupported就是这六种字段。续验静态恢复页当次返回已存会话失效，未再次导出、未续期或改登录状态。
- 主空间桌面6个正式卡片仍显示Widget尚未连接。单次329导航出现Chrome离站确认，Root取消；未点击已读/完成或清站点数据。新原生owner状态为OWNER_CONTEXT_PENDING、无activeOwner，binding mirror仍EMPTY。只读数据库当前bootstrap_receipts=0、rotate_receipts=0；5个未撤销且未过期设备不能证明当前平板绑定通过。
- Pro944c32ee观察完成（7检查通过、stderr未生成），但报告把账号控件/旧云端文案判定为AUTHENTICATED、把Launcher挂载判定为业务绑定的语义过强。Root撤回这两个外推：当前服务器会话UNKNOWN，系统AppWidget已挂载不等于Native owner/business ACTIVE。原页面任务内容保持不变；已检查trace、notes/output.md。
- 旧CustomTab Intent仅为历史页面地址，取消beforeunload后仍显示该地址，不能据此断言新Native launch缺ticket；后续按启动尝试和回调回执分段定位。最近日志没有观察到NanoFlow事件也不能证明没有调用。

- Pro1141eef3进一步确认账号设置节点clickable但bounds=[0,1992][685,1992]（zero height），被旧Gate模态层挡住，不具备可验证触摸区；只取消一次离站确认，账号按钮未盲点。该观察notes已保存、trace已核对，任务在无后续动作但迟迟未退出后由Root停止为cancelled；stderr未生成。不可把内部milestone勾选当完整业务验收。
- 当前只读数据库完整性：missing/cross-project/self parent、live task under deleted project、missing/cross-project/deleted connection endpoint、live connection under deleted project、null task content、public table RLS disabled均0；bounded祖先遍历cycle0、depth>100为0、maxdepth7。仅为当次快照约束检查，未执行任何生产数据库写入，也不证明每条写入并发路径全部正确。

### 2026-12-15 ADB 直接读取复核

- 用户询问是否可直接通过 ADB 读取诊断文件；Root 已直接枚举主空间 Download 并再次 pull 最新已有 v2 JSON。设备 a472af56 在线；设备 sha256sum 与本机 Get-FileHash 均为 CA3D37F2CAC94D229F50F8AEEEF2AA008293246526360141CCBEFFA5CD811B23，5667 bytes。复核副本 D:/Tools/artemis-local/adb-direct-readback-20261215/formal-retry-raw-v2-adb-verified-20261215.json。没有新导出文件。
- 旧 v2 仍只表明 IDB unsupported2、localStorage owner1；未包含可确定两条 IDB 原记录字段类型的 path/type 证据。设备原记录类型 UNKNOWN，不据源码可出现类型推断设备根因。恢复页 sessionStorage missing 不能外推旧业务标签页 fence。
- Root 实测 run-as com.android.chrome 返回 package not debuggable；run-as app.nanoflow.twa 成功。ADB 可读共享导出和可调试原生包自身诊断，但该路径不能直接读取稳定版 Chrome 私有 IndexedDB。未 root、未复制浏览器 profile、未清任何数据。
- ARTEMIS required5/5 ready，helper6/protocol2已启用，FFmpeg/scrcpy ready，active/queued0。当前 logcat 有界2500行未匹配4类既有 widget launch 事件；这是未观察到，不能推出调用次数为0。
- typed malformed-item 补丁初版 focused101、typecheck、ESLint0errors/9warnings通过；独立审查发现 non-record 行仍普通Error的遗漏，正在补齐。其他 JSON-shape/owner-first 建议仍需真实失败用例核实，本轮不把静态建议视为设备根因，也不改变存储或猜测归一化原数据。
### 2026-12-15 新诊断直接读回：嵌套缺省字段已定位

- Pro c4906471 在普通 Chrome 新tab正常启动同origin应用，旧TWA保留。新tab仍呈现Gate且无可见登录入口；不能从缓存页面推出认证成功。该任务观察结束后迟迟未终止，Root于约223秒停止为cancelled；trace及notes已读，stderr未生成。notes把Gate判为“普通业务卡片、未挡入口”的结论不成立，Root不采纳；只采纳新tab存在、Gate仍在、未见登录入口等观察。
- Root切回已打开的静态恢复tab，仅刷新该静态页一次，认证读回“已确认”；随后点击“导出原始证据”一次，生成Download/nanoflow-retry-queue-raw-evidence-2026-12-14T21-43-53.json。ADB直接pull为D:/Tools/artemis-local/adb-direct-readback-20261215/formal-retry-raw-v3-shape-20261215.json，11770 bytes，设备/PC SHA256均8D60E4E87EB9FD2D9BDF1804B529123FB163EEFCC63223FB5C54CC7298C76D93。v3仅表示本轮文件序号，内部schema仍2。此结果说明静态页当次owner校验成功，不能替代Native业务ACTIVE或完整同步通过。
- 新文件：IDB item2/owner1/unsupported1、localStorage item1/owner1/unsupported0；ownerScoped=true、bothSourcesRead=false，restorable=false、selection=none。unsupportedShape为13处undefined且未截断：$.data.deletedAt，以及$.data.tasks[0..2]各自deletedAt/dueDate/parkingMeta/priority。顶层lastFailure/projectId/taskDeleteBaseUpdatedAtMap/writeIntent已列入normalizedOptionalUndefinedPaths。设备原记录类型从UNKNOWN推进为上述13处精确缺省字段证据；不涉及猜测Date/cycle/BigInt。
- 下一补丁只审查已知可选对象字段的JSON缺省投影与显式路径标注，不修改原IDB，不放开数组undefined或任意未知字段，不把诊断包变成可恢复包。
- 精确白名单候选已完成：frame kind按实际对象层级传递，project.data仅deletedAt、project.data.tasks元素对象及task.data仅deletedAt/dueDate/parkingMeta/priority允许JSON缺省；不解析path字符串授权，数组元素本身undefined仍unsupported。normalizedOptionalUndefinedPaths仍string[]，原队列未写回。focused3files108tests、typecheck、ESLint0errors/11复杂度或长度warnings通过；contracts首轮被context7文档联动门禁阻断，文档补齐中，候选尚未发布。
- 独立审查实际fixture确认两个后续缺口（不是本机13字段的直接根因）：完整包对cycle/BigInt仍产生未分类TypeError，raw出口不可达；明确foreign malformed行在owner过滤前校验，会阻断本owner完整包。临时fixture9tests通过并已删除；后续修复应保留既有JSON契约，unknown owner继续fail-closed，不能静默丢弃证据。本轮尚未修复D3/D4，禁止宣称全链闭环。

### 2026-12-15 当前批次文档收尾（候选，未部署）

- 今日 ADB 只读 refetch：`D:/Tools/artemis-local/adb-direct-readback-20261215/formal-gate-raw-v5-adb-refetch-20261215.json`，10697 bytes，SHA256 `3C40F6E49F821E1D567327A81CF63225794690ED40E647823BC93BCA8A627F32`。主空间 user0；`cache/widget_evidence` 不存在属于非权限路径缺失，不是 permission 拒绝。文件仅本地保存，本文档不记录 payload、实体 ID 或凭据。
- 生产仍是 PR138 commit `08427428`，Cloudflare fresh read 5 stages success；当前工作树/分支**未部署**。开发证据不等于生产发布、旧业务标签页或正式小组件验收。
- 本批次开发证据（root 最终统计）：contracts **157 files / 1544 tests 绿**（`tmp/root-contracts-final-r4`）；focused **10 files / 469 tests 绿**，含完整 quiescence **34**；root UI **8 files / 120 绿**（fixture freeze 后）；tsc 绿；ESLint **0 errors / 23 warnings**。tscr6 exit0、typecheck r7 exit0（session 75296）；preview guard final r4 ok=true、322 scenarios、changedComponentCount=2；5633 preview boot lint exit0；此前 115/116/322 为中间历史值。Gate auth 链（含 result 直接 mount modal，非取消态）与 startup 旧 fixture 无无效登录入口均含在该批次；sidebar 48 测试绿。
- 未决边界：storage 修复已 focused **240 绿**、typecheck 绿并冻结，但**未部署**，且未经 root 全量 focused 与设备复测；canonical 递归挂起（127 调用）仍为已知风险；单设备延迟 **UNKNOWN**；Native **ACTIVE 未证**。

### 2026-12-15 实机登录续验与 Native 数据仓（候选，未部署）

- ARTEMIS 实机 trace `ad8c35dd-0a4b-4ca6-add2-1c496bc95114` 终态为 **cancelled**：只观察到 Gate 的 before 态与登录 modal 同时可见；点击 email 后 modal 消失，原因未归因（可能为 Vite/HMR 重载），因此输入、取消与 result 三步均未完成，stderr 未生成。设备端登录链路仍**未验收**：不记为通过，也不据单次消失判定为缺陷。
- Native 数据仓只读 refetch：`D:/Tools/artemis-local/adb-direct-readback-20261215/native-widget-preferences-adb-refetch-20261215.pb`，4985 bytes，SHA256 `9821C199EBC11EE28DD601ECFA686B0C0AFE5FF28232B5F3344CB2E41744AF9F`，`phase=EMPTY`。数据仓存在但相位为空，Native **ACTIVE 仍未证**。
- Native 证据缓存目录 `cache/widget_evidence` 不存在：属于非权限路径缺失，不是权限拒绝；不得据此推断设备拒绝写入或系统限制。
- v5 双源差异精确化：IndexedDB 2 行、localStorage 1 行。唯一匹配的一行在 LS 侧缺少非空 `actionQueueSupersessions`（AQS）；另一条 IDB 行在 LS 侧**没有任何对应记录**，不是“只缺字段”。具体写入方仍未归因；两份均保留，不做归一化，也不选边覆盖。
- 生产仍为 PR138/main `08427428`；本批文档与候选代码**均未提交、未上线**。

### 2026-12-15 storage 只读复核与 reserve 修复（候选，未部署）

- reserve/fallback 缺陷（源码级复核，尚无设备复现证据）：当 IndexedDB 存在不含 AQS（`actionQueueSupersessions`）的旧队列项、localStorage 又缺失该项时，IDB 写失败后的 fallback 会先向 LS 写入带 AQS 的版本，verify 返回 false，重载后形成双源冲突。
- 修复已 RED→GREEN 并冻结：`saveToLocalStorage` 要求受影响 ID 先在 IDB 确认（该集合表示“必须在 IDB 确认”的 affected IDs，不是删除意图），未确认时直接返回 false 且不改写原 LS 证据；`retry-queue.service.ts` 传入该受影响 ID 集合（31986 bytes / `3F9B731B42286C236422B181BEDB88CB509D1E6ECBCB1C81D7D8773630F56CBD`）。storage focused **240 绿**、typecheck 绿；仍未部署，待 root 全量 focused 与设备复测。

### 2026-12-15 实机登录第 5 步复测（候选，未部署）

- watch/HMR/live-reload 关闭后复测 trace `7c2068fc…`：step5 点击 email 后 root hierarchy 只剩 Gate、无 modal，未改 URL、27 tabs；input/cancel/result 同样未完成。notes 仍未完成/pending，root forced stop 后为 **cancelled**，stderr 未生成；原因未归因，本次未把失败归因于工具坐标。
- 候选修复：仅把 fixture 的 login wrapper 移出 transform/overflow 区块并补回归（由 formal 执行）。pointer 事件命中问题目前只是假说，未经验证，不作为根因或生产结论；待 root 重测。

### 2026-12-15 当前候选：boot readiness 与登录模态（未部署）

- Boot 修复：`markBoot` 在 `afterNextRender` 之后发布（当前页 `478855..`）。真实 `index.html` 脚本在 vm 中以 fake 25s 对照：ready 不跳转、未 ready 跳转，测试绿。
- root Ego 34（`performance.timeOrigin 1797294239040.2`）：19.6s 出现 modal/input（preview@example.invalid）；84.7s 同 origin、modal 仍在、text 相同且 bootready；此后取消一次，modal=false、Gate=true，timeOrigin 不变。
- 平板 root 直接 ADB（`-d0`）：登录 tap `(1387,1369)` → modal；email tap `(1515,901)` + synthetic input 后 modal 保持 >60s。注入文字错序（如 `previewexam@ple.invalid`），精确输入为 **NOTPASS**；focus/text presence 稳定。取消 tap `(1308,1215)` 一次 → modal 消失，Gate 1/3 内容相同，URL 不变、tab 27，无业务动作。当前临时截图会被覆盖，本文档不引用该路径。
- 计数：UI **8 files / 120 绿**；tscr6 exit0、typecheck r7 exit0（session 75296）；preview guard final r4 ok=true、322 scenarios、changedComponentCount=2；5633 preview boot lint exit0；contracts 1544、focused 469 不变；root-scoped lint 0 errors / 23 warnings。
- ADB 本轮复核：设备在线；raw v5 10697 bytes，设备与电脑 SHA256 完全一致 `3C40F6…F32`；`run-as app` 可读 `files/datastore/nanoflow_widget.preferences_pb`（4985 bytes）；`cache/widget_evidence` 不存在；Chrome `run-as` 明确 `package not debuggable`。仅记录聚合诊断与边界，不含私密 payload。
- exact-root doctor：exit0、ok=true、pendingHostRestart=false、0 active leases（证据来自 root 本轮会话）。
- 不宣称生产登录或 Native ACTIVE；候选未部署，最终真机验收待 root。

### 2026-12-15 restore fence 只读复核（冻结快照）

- 时序结论（只读证明）：restore 开始前已注册的 writer 会被 `drainWriters` 等待其完成后才执行变更；哨兵存在期间新发起的 `addDurably` 以 `LocalBackupUiRestoreWriterPausedError` 拒绝，不返回 `false`。因此“restore 使在途 add 返回 false 且静默丢失”不成立，已从本文档撤回。
- 显式 `false` 只出现在 owner/epoch 变更路径（账号切换、`clearCurrentView`）：调用方把它呈现为同步错误（“同步队列已满，暂未写入重试队列”）或操作 `success:false` 并记录 warn，不是静默丢弃。
- P1 由“先 advance 再入队 + 预合并 accepted>0”覆盖，`keeps an addDurably queued right after restore valid` 用例通过；P2 identity 收敛为 owner+type+operation/queue；P3 由 owner 切换、ABA、排队 restore 三个用例与 workspace-shell `reloadFromStorageForCurrentOwner` 链路覆盖。null-preimage 分支保留为防御（merge 只新增）。
- 冻结快照：base `AD87480557C174C6B0EBFE89D849EAB2C97698CB7E55163DBCBBACB67E24C5E4`，restore spec `6779C661188BB91E6EC61BC4362C68BF0FB3E5904031B5C9D3EAB01A6A02A8E5`，8/8 绿。

### 2026-12-15 收敛状态（CURRENT，未部署）

- testdeploy：首次 audit 命中 `git-visible-file-race`；重试 **5094 files / 0 violations / exit0**；contracts **r5 157 files / 1544 exit0**。
- 矩阵 **r2 exit1**：browser **209 files 全 10 segments 通过**；node **1086 files 仅前 4 segments 执行**；shared 04 两失败导致 **42 segments 依赖 skip**。不能称全矩阵通过。
- 两失败处理：runner 消息 805 > 800，已压缩至 800，boundary **3/3 green**；storage identity fixture 原为固定日期 >24h，期待不变，改 `createdAt` 后 integration **8 green**。进一步发现 `beforeunload` 年龄过滤未确认，存在归档证据真实丢失风险，pr133 worker 本批根修；storage 的 RED 操作 `git checkout` 覆盖未提交改动，root 已存 47 dirty 到 `tmp/root-candidate-safety-20261215`（设备/用户数据未动），正从 06:37 TEMP + session diff 重建，重建 bytes 非原字节、不得标原 hash 相同；node 待 freeze 重跑。
- auth 最终不调用 `startRelogin`，只 `authCoord.authError.set(null)` 避免普通登录切 relogin；**37 绿**。
- typecheck **r8 2GB heap OOM exit134 保留**；r9 4GB **exit0**，但执行中 storage 切版，不能作最终候选结论，freeze 后重跑。
- Cloudflare DIRECT_MCP 读回仍为 production `d6e3cde3` / main `08427428` / 5 stages success；候选未部署。

### 2026-12-16 最新安卓构建与主空间安装（候选）

本节更新安卓构建和安装状态；上方标为 CURRENT 的 12 月 15 日段落属于历史快照。生产部署、业务绑定 ACTIVE、离线动作和跨设备延迟仍需分别验证。

- ARTEMIS 本轮直接诊断：required 5/5、主空间 user0、helper v6 / protocol2 installed+enabled+reachable；截图和层级 probe 通过，FFmpeg/scrcpy ready。环境就绪不等于模型业务任务已验收。
- 首次构建漏传 hosted Supabase pin，478 tests 中 65 failed；保留 `tmp/android-final-source-1216.log`，未调整测试或源码绕过校验。补齐项目参数后，`tmp/android-final-source-pinned-1216.log` exit0：50 suites / 478 tests / 0 failures / 0 errors / 0 skipped，lintDebug、assembleDebug 通过。
- 构建参数：`-Pnanoflow.supabaseUrl=https://fkhihclpghmmtbbywvoj.supabase.co`、`-Pnanoflow.webOrigin=https://nanoflow.pages.dev`。完整 source hashes、50 份 XML hashes 和构建回执见 `tmp/android-final-source-pinned-1216-receipt.json`；这份回执绑定 dirty source，不能冒称 committed release。
- 旧 APK 备份：`D:/Tools/artemis-local/apk-backups/20261216/installed-before-closure.apk`，SHA256 `E43A2A91F6E97400E7FEDDECEE5A5672B6F74B62EF92478A23953322B879B704`。新包 app.nanoflow.twa、versionCode 3 / 0.1.2，签名与旧包相同。
- `adb install --user 0 -r` 返回 Success；设备端已安装 base.apk 的 SHA256 与构建产物一致：`F5BBC85466A814ED5B454814D5B27BD175334A6CAAD30BE8EF6F554E4F1DCECA`。未卸载、未清应用或浏览器数据、未移除既有小组件。
- GitHub MCP 本轮读回 main 已是 `cfc1c6677169fe506bc8b725c939dddb43acd2d6`；上方旧 main/部署证据不能作为当前 source parity。当前会话工具列表未提供 Supabase/Cloudflare 工具，不能声称本轮完成生产读写或上线。
- Pro `f394d325-9ddc-4889-afa3-8c714bcd4aee` 在已有隔离预览点「暂时留在当前页面」一次；Root 后续直接层级和截图读回：覆盖层标题、回跳按钮已消失，同一 URL 和虚拟数据标识保留，显示「已暂时留在当前页面。」。本项关闭交互通过，未执行真实回跳。截图 `D:/Tools/artemis-local/traces/f394d325-9ddc-4889-afa3-8c714bcd4aee/root-dismiss-readback.jpg`，SHA256 `827357C91FC6CBB91C2C19FB64AC41DF1927899F3D65C55CD2C317685BF27ED8`。
- 该 Pro 在检查点完成后未按 2 分钟预算及时退出，147s status 仍 running，Root stop 后为 cancelled；stderr.log 未生成，notes/acceptance_log.md 与 trace 已检查。notes 把点击 T+57s 写成总验收时长，而 trace 的观察步骤开始于 86.6s；不采纳其 57s 总耗时及整任务 PASS，只采纳 Root 独立确认的关闭结果。
- Pro `3c1cf37f-c04e-4adf-b1cc-7b94ede68599` 完成 8 个检查、0 fail，但 `status.json` 的真实起止时间相差 **242.4s**，超过 3 分钟任务墙钟预算，因此不采纳“预算通过”或整个 Pro 任务 PASS。`notes/output.md` 以 T+00:36 基线起算得到约 109s，错误地把任务开始后的 T+36 当作任务起点；该报告及 trace 已检查但 `stderr.log` 未生成。预算超限保留为 RED/例外。证据：`D:/Tools/artemis-local/traces/3c1cf37f-c04e-4adf-b1cc-7b94ede68599/notes/output.md`（SHA256 `FB17366BE000C4F6971AF248A43DA29D667B0C9890A2EFADD0C09A43954DAFCA`）。
- 只采纳 Root 独立截图读回的 fixture 交互：对『导出原始证据』只点击一次后，底部完整反馈『原始证据已导出（仅供检查，不能直接恢复）』与 SEDIMENT GATE、1/3 和原内容同屏可见，Gate 内容保持不变。截图 `D:/Tools/artemis-local/traces/3c1cf37f-c04e-4adf-b1cc-7b94ede68599/root-raw-feedback-readback.jpg`（SHA256 `EAF82C55D8F3FB58D1C37B8E7273806C33F9A9FDF24EF753977DF06A7D9638A2`）。无可见提示不能单独证明未联网或未写存储；该边界依据 fixture focused 测试，不据此宣称生产登录、真实下载、Widget ACTIVE 或上线。
- Pro `419a3abf-31e0-4a2c-a250-ad32ec6775a1` 仅执行一次系统 Home；Root 直接 hierarchy/notes 确认当前桌面第 1 页可见 **5 个 NanoFlow 小组件卡片**，均显示「Widget 尚未连接」「打开 NanoFlow 后会自动完成绑定并刷新摘要」且无可见按钮。这里只能说明当前页可见 5 个，不能推断设备总共只有 5 个；未滑页、未点卡片、未改布局。宿主 watchdog 约 126s 时 stop，终态为 cancelled；`notes/desktop_widget_observation.md` SHA256 `12767A2FC5B683DEB6EA19C311161DB8FF65C36C6DB3A16A2313140F2E3751C2`，`status.json` SHA256 `5A2E28D2BB12D6E524CCF3A3D350D8DAC86BC4468AB05B73F8B8E2A7AD809B95`，`stderr.log` 未生成。
- **当前真实阻断：** 系统桌面挂载/渲染可见，但业务 Native 绑定仍为 **未连接/未绑定**，Native ACTIVE **未达成**。不得以 APK 安装成功、478 个 Android 单测或上述 fixture focused 测试覆盖该阻断，也不得从 Chrome 登录态、dev-preview 或原始证据导出推断 native 绑定。

### 2026-12-16 SQL 独立复审与发布门禁

- 对 `finalize_widget_summary_binding` 的 migration/init/Edge/types 链做了只读独立复审：未发现 Important ACL、device→instance 锁序、锁后 expiry 重检或 mismatch 部分写缺陷。历史 PG41 报告（SHA-256 `D21C2C6D523A4A69494F4AD89FB7564A61E8E1A38482264DEE1232A86890ACA1`）与独立并发审计（SHA-256 `28CECFD77BA54EF479EE9DA0F2AF18995D8F19C90B9F928EFFD9A44AF35FE8BC`）只作为绑定当前精确 SQL/init/test 工件哈希的真实 PG 历史证据，不等同于最终本地候选 HEAD `e590abfd6b70b8f0bca94bdbb2a95f3e3405ffa4` 已部署或已上线。
- **当前发布门禁仍为 UNVERIFIED：**当前迁移与 init 函数块没有 `NOTIFY pgrst, 'reload schema'`，仓库内也没有足以证明部署入口会自动刷新 PostgREST schema cache 的 DDL/reload 证据；因此 fresh PG 函数存在、4 spec / 96 tests、2 spec / 185 tests 与 56 sites / 54 names 覆盖均不能证明已部署 HTTP RPC 可达。目标绑定部署后必须读回 PostgREST schema cache，并执行受控 authenticated Edge/HTTP smoke，确认不会返回 `PGRST202`/404；若平台未自动刷新，使用平台认可的重载机制。该门禁不改变 Native ACTIVE 仍未达成的真机阻断，也不得据此宣称生产已上线。

### 2026-12-16 changed-VPN single-widget binding attempt

- ARTEMIS diagnostic: 5/5 required checks ready; ADB device `a472af56` / Android 16 authorized and idle; helper v6 enabled/reachable; screenshot and UI hierarchy probe passed. Device status showed VPN on, but this is only device UI evidence, not proof that every app endpoint was routed through the proxy.
- Pro task `a813c4d7-7697-4871-a791-3a5c8d6bf65e` tapped only the existing upper-left widget once. It opened NanoFlow to `沉积之门 / SEDIMENT GATE`; the task observed an unexpected browser “离开此网站？系统可能不会保存您所做的更改” confirmation while leaving, and did not tap either confirmation button, clear data, add widgets, or mutate a business task. Root stopped the task and read back the launcher: the same five first-page widgets remained, all still `Widget 尚未连接`. Screenshot `D:/Tools/artemis/live_screenshot_a472af56.jpg`, SHA-256 `E4A60E4FCD401D0A16ABD53EA49AF7F67F76E3986FE43E54F7624CC598726DB7`.
- **Outcome:** binding/native ACTIVE and live summary were not reached. The single click and current VPN indicator do not prove successful account/device binding or backend reachability. The visible unload confirmation indicates pending local/sync work; preserve that state and diagnose its owner/session source before attempting another navigation.

### 2026-12-16 Candidate c502f103: current verification boundary

- Integrated branch `codex/logic-chain-integration-20261216`, PR #142, candidate `c502f10351617e4089db6e959df3df683ffdae9b`. The minimal bootstrap entry and owner-private evidence hold are implemented in this candidate; older entries describing them as pending are historical. The candidate has not been accepted as a production release.
- Fresh ARTEMIS diagnosis returned required 5/5 ready: device `a472af56`, Android 16, helper v6 / protocol2 installed, enabled and reachable; FFmpeg and scrcpy ready; active/queued tasks both empty. This diagnosis did not run an autonomous model task or revalidate endpoint routing after the VPN change.
- Remote run `49719207811` failed contracts: 156 files passed / 2 failed; 1546 tests passed / 3 failed. All three assertions still searched `widget-binding.service.ts` for protocol code extracted into the shared client. Their delegation and security assertions must be retained when updating source locations. `Build, Validate, Deploy` was skipped. A successful Cloudflare Pages check does not make these checks green.
- Root local full-contract run: 154 files passed / 4 failed; 1544 tests passed / 5 failed. The additional two failures were a security fixture test timeout and cleanup hook timeout. Both security files subsequently passed unchanged, 63/63 tests; no timeout threshold was raised. Preserve the failed full run alongside the focused result.
- Exact Pages preview `https://d1129f74.nanoflow.pages.dev` serves candidate `c502f103`, but its actual JavaScript contains `supabaseUrl=https://dryrun.invalid`, a synthetic public key, `originGateMode=off` and `readOnlyPreview=false`. It cannot provide authenticated binding evidence. Edge OPTIONS for this preview returns a different allowed origin, whereas canonical `https://nanoflow.pages.dev` is allowed. A controlled preview needs correctly scoped Pages environment values and an explicit Edge CORS allowlist before login/native binding testing.
- Supabase and Cloudflare MCP tools are absent from the current callable tool registry. No platform environment changes, migration, Edge deployment or production business writes were performed during this verification. Native ACTIVE, actual summary/offline actions, full working-state restore and cross-device latency remain unverified; evidence hold round-trip is not live queue reconciliation.
- Follow-up source-location correction retained both service delegation checks and the old negative callback/hash and rotate checks, while checking protocol details in the shared client. Focused contracts passed 38/38; the full root contract rerun passed 158/158 files and 1549/1549 tests without changing timeout thresholds. The previous remote RED remains historical evidence; a new remote run is still required.

### 2026-12-16 Network and preview artifact readback, 78e91668

- GitHub PR #142 head `78e9166894746619ed4548502533dd470af6bb8d` has three successful checks: Test Without Deploy Secrets, Build/Validate/Deploy and Cloudflare Pages. This head does not include the subsequent uncommitted RetryQueue deletion fixes.
- Fresh ARTEMIS diagnosis again passed all five required checks and the screenshot/hierarchy probe. Helper v6 / protocol2 is installed, enabled and reachable; FFmpeg and scrcpy are ready. These observations supersede earlier environment-installation blockers, without implying a completed business workflow.
- ADB `curl` from tablet `a472af56` fetched the branch preview `version.json` successfully and read back the same full SHA. Android connectivity reports the Clash VPN as connected and validated. This proves current tablet reachability to that preview endpoint; it does not prove every application endpoint uses the same route.
- Public branch preview `https://codex-logic-chain-integratio.nanoflow.pages.dev` has matching version, manifest and JavaScript hashes. Deployed `/chunk-SO4ENZE5.js` is 509 bytes, SHA256 `18fc09e37212450a51f726a1b5cbab4702e4244b948a4f11f52373e9468bb8cc`, and contains `originGateMode:"read-only",readOnlyPreview:!0`. The application WriteGuard therefore has a read-only static baseline; browser runtime behavior has not been observed in this check. The separate inline canonical-origin marker is not a substitute for the application guard.
- This session still exposes no callable Supabase or Cloudflare business MCP tools. Correctly scoped preview credentials/CORS, Native ACTIVE, live summary/offline actions and production SQL/HTTP acceptance remain incomplete. No installation, browser-data clearing, queue reconciliation or production business writes were performed by this readback.

### 2026-12-16 MCP transport and startup recovery

- Remote startup failures were reproduced with inherited proxy port 7897, which has no listener. Scoped user NO_PROXY for mcp.cloudflare.com,mcp.supabase.com restored Cloudflare and Supabase discovery without changing the model provider or Windows system proxy. Backups/readbacks are under D:/Tools/artemis-local/codex-mcp-network-1216/.
- Context7 separately had an ownerless state.lock.guard left by a dead process. The empty guard and dead candidate were quarantined with original state and backup bytes preserved; tool discovery fell from over 30 seconds to approximately one second. New guard publication writes and syncs owner metadata before atomic publication. Proven-dead recovery retains an owner-specific fence against delayed reclaimers; live/unknown ownership and legacy empty guards fail closed.
- The local Context7 launcher validates inherited loopback proxy availability and falls back to the active Windows proxy when that endpoint is unreachable. The four-slot key pool remains intact. Launcher tests passed 16/16; actual-root guard/runtime/MCP tests passed 99/99 across three files.
- An isolated fresh Desktop app-server (0.178.0-alpha.5) connected Cloudflare/Supabase/Context7 with 7/28/3 tools. Cloudflare whoami, Supabase get_project_url and Context7 documentation calls passed; the project URL matched configuration. These are read-only connectivity results, not production application acceptance.
- The original Desktop host was not restarted. Its current conversation catalog still lacks these namespaces; refreshed-host exposure remains a separate check. No production business data, deployment or queue reconciliation was changed by this recovery.

### 2026-12-16 Desktop restart: current-session MCP verification

- After the user restarted Desktop, this conversation exposes Cloudflare/Supabase/Context7 with 7/28/3 tools. Direct calls in the resumed session passed: Cloudflare `whoami`, Supabase `get_project_url` (the configured project), Context7 `resolve-library-id` followed by `query-docs`. The Context7 pool reports keyed/healthy. This supersedes the earlier current-registry-unrefreshed blocker; it is no longer only an isolated fresh-process result.
- Direct ARTEMIS diagnosis on tablet `a472af56` passed all five required checks and the screenshot/hierarchy probe. Helper v6/protocol2 is installed, enabled and reachable; FFmpeg and scrcpy are ready. No repair action, installation or business interaction was performed by this check.
- Cloudflare project readback identifies canonical production deployment `7d2bf1a5-d8c6-4c6c-94af-08f9194b9fdc`, main commit `6aa8135ddac342b2a97f64f35ed91b9cdc5a7142`, with deploy status success. It does not contain the uncommitted candidate changes. API stage history retains queued active and initialization/build idle for this ad-hoc deployment, so this readback does not establish that every stage succeeded.
- RetryQueue removal/export fixes and independent reviews remain in progress. Production application, native binding/summary/offline actions and cross-device latency are not established by tool connectivity; release remains HOLD. No migration, deployment, queue reconciliation or production business write was performed by these checks.
- Pro observation `e5296ca9-b8d4-4b22-83df-5410d143ca1d` reached completed with model HTTP 200 responses, user0, installed host 0.1.2/code3 and six system widget instances. Its notes report the existing Android initialization return dialog and an update prompt; it performed no click/navigation. The final checker timed out after 180 seconds: 0 passed, 0 failed, 5 inconclusive. The output heading says SUCCESS, but the machine ledger and run outcome do not establish acceptance. Root inspected notes, stderr and the check ledger; binding ACTIVE remains UNKNOWN.

### 2026-12-16 Selected migration and resumed validation

- Supabase direct MCP applied `widget_summary_binding_finalize`; its actual ledger identity is `20261216104035`, with source SQL SHA256 `40B7A77E81713DE5B1D58F1A781182AF50F8A3EAA8CBE6F1081DE817B7FDF607`. Post-apply readback reports 254 ledger rows. Widget device/instance ID counts and digests are unchanged. Earlier zero-write statements above describe their own observation windows; they no longer describe the current overall state.
- The new RPC retains SECURITY DEFINER, an empty search_path and execution restricted to postgres/service_role. HTTP schema-cache visibility, the two consuming Edge deployments and native ACTIVE/summary/offline acceptance are separate remaining gates.
- Resumed direct Cloudflare identity and Supabase migration reads succeed. ARTEMIS again reports required 5/5 ready, helper v6/protocol2, working screenshot/hierarchy and scrcpy/FFmpeg. No device mutation was performed by this diagnostic.
- Full deploy test run r8 exited 1: its failing segment reports 6 failed / 612 passed. Focused reproduction of those six scenarios reports 2 failed / 4 passed, with other tests skipped by the name filter. Both results are preserved; neither is a final source-frozen green gate.

### 2026-12-30 平板主空间与缩放复验

- 平板重连后，主空间 ADB 在 ARTEMIS 配置的 5038 端口恢复。诊断 5/5 通过，辅助组件 v6、截图、界面层级、FFmpeg 和 scrcpy 可用。系统读回 NanoFlow 实例 420，Launcher 显示专注任务、完成和等待按钮。
- 该实例此前已在调试签名候选上通过从 Launcher 创建、两阶段绑定、首份摘要、主任务切换、等待同步、离线单次结算、方向切换和重启恢复。历史回执见 [平板验收记录](/D:/Tools/artemis-local/widget-fresh-device-20261230/final-results.json)。其中可见通知为独立观察项，FCM 的数据消息以实际摘要刷新验收。
- 两次 ARTEMIS Pro 缩放复验均因模型调用超时结束。Trace 为 `0742720d-95a7-4b3f-a4ed-7d2326fe1f85` 和 `adb76a44-561d-4603-ba95-17a989b9fc27`。仍待确认实际拖动后 Launcher 边界和 provider 尺寸均发生变化。手机与双设备时延尚未实测，正式签名候选尚未装机复验。
- 本轮启用 FCM 的调试候选已在主空间保数据覆盖安装，设备读回 SHA-256 为 `30426543F40DF98331A61D98289A432D0F97CA3669D0F82CD1D2795EC1001A0C`，实例 420 仍显示原摘要。ARTEMIS 点「等待」后展开预设，随后在原生桌面选择「15分」。测试账号只读核验得到一条 `completed` 的 `wait-front` 回执，等待值 15，随后原生日志记录收到 Focus 推送并以 HTTP 200 刷新云端摘要。原包及安装读回见 [装机证据](/D:/Tools/artemis-local/widget-candidate-install-20261230-095338)。本次使用当前调试 APK 和线上既有 Web、Edge 与数据库。

### 2026-12-30 实例 425：绑定回跳与首份摘要分别验收

- ARTEMIS Pro `d7daea81-cab5-41c2-a4ae-9c042c5e4705` 完成桌面进入、「确认账号」、「返回桌面」。原生日志确认 `owner-context` 在 03:53:03Z 被接受、`register` 在 03:53:47Z 被接受，绑定代数为 1。仅返回桌面或仅存在服务端实例不算通过。
- 回跳后实例已绑定，但两个实例都出现过 `WIDGET_SUMMARY_TRANSPORT_FAILED`；原生记录了 `UnknownHostException` 等错误，桌面显示「摘要待验证」。没有重新绑定。425 在 03:57:53Z 取得 HTTP 200、`cloud-confirmed`，03:57:55Z 渲染成功；摘要自身仍标为 `provisional/stale`。实际桌面由降级提示变为「选择专注会话／今日大门已清空」，420 仍存在。
- Supabase 只读核对：同一设备的 420、425 均为 active、generation 1、`4x3`；425 的当前 activation 安装时间为 03:53:10Z，最后访问为 03:57:51Z。这与 03:53 的第二次注册和成功取摘要一致，不复用早先 03:31 的注册读回作为最终凭据。
- 同签名调试候选 SHA-256 `BADEDF7663C7521A39E0E4F3E03B6523A19C5A7D83D4A02E77EDEDBD0A40D431` 已在主空间保数据覆盖安装，反向提取校验一致，420 和 425 均保留。首份摘要成功发生在此次安装后的刷新，不能单独归因于代码修改或网络自动恢复。回退 APK、安装读回和 [脱敏日志](/D:/Tools/artemis-local/widget-425-recheck-20261230/native-readback.json) 位于同一证据目录。
- 此候选修复稀疏尺寸上报跳过 Android 12+ 尺寸列表、以及回调异常被进程内永久复用的问题。两者均有回归用例；Android 636/636、lintDebug、assembleDebug 通过。未发布该候选；未证明新包从零登录、真实 Launcher 缩放、手机适配、双设备时延或原生 Sentry 上报。
- 后续缩放 trace `de8bceb7-d98d-424d-a532-da5b53ec786d` 因长时间无设备动作而停止；`a2f2337e-150b-45af-8cba-6de9e41af51c` 能长按 425 并显示「尺寸调节」菜单，但任务进程随后异常退出。未观察到尺寸落盘、provider 回调或渲染档位变化，仍不能给真实拖拽通过结论。
- 原生 Sentry 后续候选增加三类绑定异常的固定阶段上报，每设备每阶段最多每六小时一条。只发送合成异常及固定标签，不带原始异常、回跳地址、账号或请求。绑定协调、尺寸判定、限流共 19 项聚焦测试通过；已安装 APK 未配置原生 DSN，本轮只验证了代码与限流，不是原生事件入库验收。
- 缓存来源回归：刷新超时依然会写入缓存版本供渲染，但写入时间不等于成功同步。原实现错误显示「刚刚」，聚焦测试实测对照失败（预期「本地缓存」）。修复后保留旧任务和等待期限，复用原徽章位置显示「本地缓存」，已获云端确认时才显示同步时间。目标刷新 27/27 通过；原生变更不进入 Angular 预览，Web 预览覆盖检查 415/415 注册场景、0 个变更组件、通过。
- 实机选择器入口证据：首次点按只关闭了 Launcher 残留菜单；菜单退出后，Pro `eef3ba24-54f6-4b41-b542-82e644e7558b` 点击右侧 425 的「选择专注会话」，独立层级读回原生对话框加载后显示两条会话和取消按钮。该证据只证明入口与列表，不证明选中后摘要切换或任务变更。
- 平板选择新会话闭环：Pro `7b5f3e03-dc6b-4d59-a8e1-a543df48e7c4` 单次选择 03:11 会话后，右侧 425 从「选择专注会话／今日大门已清空」转为「C位停泊坞」，显示 1–4 任务槽、6 个备选任务以及「完成／等待」。左侧 420 仍显示空 Gate。设备保留测试账号业务状态；本次仅改 Focus 会话选择，没有完成、删除或改写卡片任务。未观察到跨设备更新，不据单平板刷新宣称双设备零延迟。
- 同期原生日志显示 picker page HTTP 200 返回 2 个 session，选择后的 targeted summary HTTP 200，explicitFocusSession=true。脱敏文件 `D:/Tools/artemis-local/widget-425-recheck-20261230/focus-picker-readback.json` SHA-256 `1C021B0D429EDB76CE934D0F76C197520918DD21F7126BDDF25E1E591206FED6`，只存固定诊断字段。
- 离线等待缺口和候选修复：旧版本把收到补传的时间当作等待起点。现用已持久化的点击时间驱动本地乐观卡片和 Edge 等待期限，服务端仍使用自己的时间做 CAS、写入版本和回执；旧客户端不带时间字段仍兼容。原生/Edge 契约检查与线上超过原期限后的单次补传是不同门禁，后者未验收，Edge 未部署。
- 首轮 4×2 布局候选覆盖安装成功、420 和 425 均保留，APK 回读与候选 SHA-256 `BDCF9034766BE4AD722DDC681355E4605EDA2E86CA8432590507FF0F70C492E5` 一致。在该包上点 425 的「等待」后，读回 5 分、15 分、30 分、1 小时四个选项，未选时长；此次仍是原尺寸，不能将其作为 HyperOS 缩放后的 4×2 真机通过证据。原生布局在 Robolectric 的 220×120dp RemoteViews fixture 中测量。
- 最终候选：Android 67 套／642 项全部通过，lintDebug、assembleDebug 通过；Edge Focus 契约 31 步通过，使用 functions 目录自身的锁文件和 `--frozen`，未修改锁文件。调试包保数据覆盖安装；签名与原包相同、反向提取 SHA-256 `CB3394B06BA892CED55FB778A151BDF8ACFA60FB05F5C63AD34BE06E4EC8013F` 一致。420、425 保留，安装后仍能读到 425 的四个等待选项。[安装回执](/D:/Tools/artemis-local/widget-medium-final-20261230/install-receipt.json)。尚未部署 Edge；真实超期补传仍待验收。
- ARTEMIS 缩放 trace `c24412b6-52fb-4e8f-b3dd-3ad5f0c6509f` 成功进入 HyperOS 尺寸手柄界面，随后自动化派发两次拖拽，但 425 边界始终为 [366,42]–[633,442]，原生日志无对应 resize。第二次动作超出指派的一次上限，任务已停止。不将手势派发计为尺寸变化；手机、双机延时和从零绑定仍待独立验收。

### 2026-12-30 等待实操与过期重放保护复验

- 主空间实操：ARTEMIS Pro `5d555c3c-5c40-42bb-bb99-d8f3f66995f3` 单次点 425 的「5分」。05:56:32Z 原生乐观更新，05:56:37Z 首次请求客户端报告传输失败，但数据库在该时间窗确认只有一条 `wait-front/5/completed` 回执，主任务身份未变；05:56:50Z 推送刷新取得 HTTP 200，05:56:56Z 按既有回执完成刷新。420 未被操作；它收到同一平板内的共享数据刷新。这个结果验证传输结果不明时不会重复结算，不等于跨设备实测。
- 此次真机仍连接生产 `widget-focus-action` v23。该版本没有等待起点修复，回执截止为 06:01:37Z（从服务端接收时起算）；本地保持原点击时间的逻辑尚未在线接通。
- 另一个独立回归先复现了 PWA 将前台任务 A→B→A 后，旧等待仍能成功修改同一个任务的情形。候选将摘要所见会话修订经过点击、持久队列带到 Edge，精确比较原值（保留微秒），不一致或缺少时间化请求所需基线即拒绝新写入；已结算回执仍优先返回，SQL 写入仍用服务端时间和会话 CAS。旧客户端无新参数仍接受，旧设备待补传记录不会凭空补上修订。本轮未做生产部署或迁移。
- 最终等待保护候选：Android 67 套／642 项、lintDebug、assembleDebug 通过；Edge 契约 34 步通过（functions 锁定依赖，包含 A→B→A 拒绝、缺基线拒绝、已结算回执仍先返回）。平板主空间按同签名保数据覆盖，实际已装 SHA-256 `6DB92FAF157BE0F9C8AE7BEC451527A513D12718C93628018CBB883329E54C03`，420、425 保留。[安装回执](/D:/Tools/artemis-local/widget-wait-fence-20261230/install-receipt.json)。生产 v23 未改，不能把此安装读回等同于线上过期补传或跨设备验收。
