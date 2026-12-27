---
title: 生产排障
status: canonical
audience: operator
last_verified: 2026-12-25
category: deploy-operate
source_paths:
  - docs/handbook/01-get-started/06-pwa-offline-and-error-recovery.md
  - docs/handbook/02-use-nanoflow/07-android-widget.md
  - docs/handbook/02-use-nanoflow/10-attachments-and-file-safety.md
  - docs/handbook/03-data-sync-safety/01-offline-first-model.md
  - docs/handbook/03-data-sync-safety/02-sync-and-conflicts.md
  - docs/handbook/03-data-sync-safety/03-backup-and-restore.md
  - docs/handbook/03-data-sync-safety/05-sync-diagnostics-and-conflict-center.md
  - docs/handbook/04-deploy-operate/02-supabase-operations.md
  - src/services/sw-update-lifecycle.service.ts
  - src/services/auth-session-cache.service.ts
  - src/services/storage-quota.service.ts
  - src/services/action-queue-storage.service.ts
  - src/services/action-queue-owner-storage.service.ts
  - src/utils/supabase-error.ts
  - src/app/core/shell/workspace-shell-startup-entry-intent-sync.controller.ts
  - src/app/core/shell/workspace-shell-startup-widget-gate-mutation-effect.controller.ts
  - supabase/functions/_shared/widget-common.ts
  - supabase/functions/_shared/widget-fcm.ts
  - supabase/functions/widget-notify/index.ts
  - supabase/functions/cleanup-attachments/index.ts
---

# 生产排障

发布前对比生产 `version.json` 的提交与 main；两者不一致时，候选修复必须保留已上线改动，避免把生产回退。首页启动产物现在包含工作区及文本外壳的预加载；验证时应同时确认首页可进入、恢复上次项目不重复挂载、Flow 仍按需加载。构建成功只证明产物生成，不能代替具体队列的同步恢复验证。

### Sentry 验收与额度

生产保存失败先在 `dde-tj/nanoflow` 按生产环境、版本和发生时间查询。`local_persistence_failure` 用操作、阶段和原因区分存储失败；“释放空间后重试”的旧提示本身不能证明配额已满。没有查到事件也不代表没有问题，应继续检查客户端是否实际发送、网络拦截、过滤、丢弃和配额。保留本地队列与导出，不要为排障清站点数据。

手动生产发布必须有有效的浏览器 DSN。构建会为生产 JavaScript 注入 Debug ID，并把 JavaScript 与私有 Source Map 暂存到公开目录之外；最终部署目录不得出现 `.map`。CI 先核对 `.tmp/sentry-artifacts.receipt.json`，再创建 release、关联本地提交、上传私有地图、部署页面、核对线上 JavaScript Debug ID/SHA、记录 deploy 并 finalize。任何一步失败都会阻止发布继续。源码映射与发布操作只使用 step-scoped `SENTRY_AUTH_TOKEN`，浏览器 OAuth 的只读 MCP 登录不具备上传权限。

发布完成后，工作流会打开受控生产 probe，验证原始错误类型、链接 cause、Source Map 源码路径和行号、root/child Span、相同 trace 的日志与指标、核心 Web Vitals、dropped event 原因以及项目告警规则是否已派发。结果写入 `.tmp/sentry-release-quality.receipt.json` 并作为 Actions artifact 保留。缺少提交/deploy、出现压缩文件名、缺少指标、出现未允许的 drop 原因或 `no_parent_span` 比例超限时，验收会失败。

错误去重与每页每分钟上限限制重复上报；streamed spans 使用按流程采样：页面首载/导航 50%，恢复/重试/手动同步 100%，Supabase/API 请求 25%，普通工作 5%，静态资源不生成 Span。错误 Replay 为 10%，普通会话 Replay 为 0%。本地持久化日志只含受控分类，不上传正文和实体 ID。远端版本更新、陈旧跳过、乐观锁冲突、429、离线与主动取消会写入结构化警告日志和预期状态指标，不创建 Issue；持久化失败、最终重试耗尽和未分类异常才保留为错误事件。离线诊断缓冲最多 30 个信封，是尽力而为而非业务数据备份。浏览器崩溃、上报被拦截或服务端额度耗尽仍需要其他证据，不能承诺捕获所有未来错误。

这页只写当前仓库里已经能从源码或相邻手册核对到的生产排障路径。目标不是给出“理论上也许能行”的建议，而是明确三件事：

1. 先保住现场和数据。
2. 用当前产品真的会出现的信号给故障分流。
3. 把普通运维动作和需要 secrets / 基础设施权限的动作分开。

## 本文内容

- [先分清哪些动作谁可以做](#先分清哪些动作谁可以做)
- [先保全现场再排障](#先保全现场再排障)
- [总分流顺序](#总分流顺序)
- [启动认证与首屏恢复失败](#启动认证与首屏恢复失败)
- [同步与 Stale 数据冲突](#同步与-stale-数据冲突)
- [PWA 与 Service Worker 故障](#pwa-与-service-worker-故障)
- [浏览器 Storage 与本地持久化故障](#浏览器-storage-与本地持久化故障)
- [Supabase Storage 与附件链路故障](#supabase-storage-与附件链路故障)
- [Edge Function 故障](#edge-function-故障)
- [Android Widget 与 TWA 故障](#android-widget-与-twa-故障)
- [回滚恢复与保护边界](#回滚恢复与保护边界)
- [升级处置前最少要交付哪些证据](#升级处置前最少要交付哪些证据)

## 先分清哪些动作谁可以做

### 普通运维可以做的动作

| 动作 | 什么时候做 | 为什么安全 |
| --- | --- | --- |
| 点 `立即刷新` | 看到 `🚀 发现新版本` 或 `版本已更新` 时 | 当前代码已经把这两类提示接到明确刷新路径 |
| 打开系统仪表盘 / 同步状态入口 | `待同步` 不收敛、出现失败操作、冲突、队列冻结时 | 这是当前界面公开暴露的诊断入口 |
| 导出项目 JSON | 准备改同步方向、准备清理浏览器数据、准备升级处置前 | 是当前最基础的保全动作 |
| 导出附件 ZIP | 项目依赖附件，或你准备换设备 / 清浏览器数据时 | JSON 不含原始附件文件 |
| 导出待同步数据 | 看到 `存储受限`、队列冻结或相关导出入口时 | 它能保留待处理队列和冻结原因 |
| 重新登录当前账号 | 看到 `请重新登录 NanoFlow` 或确认会话失效时 | 属于正常会话恢复路径 |
| 在手机上打开 NanoFlow 一次后回桌面手动刷新 widget | widget 处于 setup / auth-required / stale 状态时 | 这是当前 widget 的正常恢复顺序 |

### 需要 secrets 或基础设施权限的动作

| 动作 | 为什么不能当成普通运维动作 |
| --- | --- |
| 设置或轮换 Supabase Secrets | 影响服务端凭据，超出前端/应用内运维边界 |
| 部署或重部署 Edge Function | 属于服务端发布动作 |
| 修改 RLS / policy / bucket 权限 | 会直接改变数据隔离边界 |
| 使用 service role 做诊断或修复 | 当前用户 JWT 不能替代 service role |
| 调用 `cleanup-attachments` 维护入口 | 该函数明确要求维护 bearer secret，普通用户 JWT 或 service-role 请求头都不应直接作为入口凭据 |
| 处理 FCM 构建、push provider 或 Android ADB 强制刷新 | 属于 widget 支持/基础设施链路，不是普通桌面操作 |
| 批量吊销 widget binding | 源码里有支持路径，但不属于普通用户自助流程 |

## 先保全现场再排障

生产排障里最危险的误操作不是“没马上修好”，而是“为了试试看先把现场抹掉”。当前仓库已经反复把下面几件事写成硬边界：

1. **不要先清浏览器站点数据。**
2. **不要在待同步、失败操作、冲突或队列冻结还没导出前就切账号、换设备、重装 PWA 或重装浏览器。**
3. **不要让第二台设备同时接着改同一批任务。**
4. **不要把“提示消失了”当成排障完成。**

最小保全顺序固定为：

1. 记下当前账号、项目、任务、设备和时间。
2. 截图或抄下界面文案。
3. 如果当前设备看起来还持有最新数据，先导出项目 JSON；有附件再导出 ZIP。
4. 如果已经出现 `存储受限`、队列冻结或 `🚨 存储失败 - 数据可能丢失`，优先导出待同步数据或逃生 JSON。
5. 只有证据和导出都在手里，才进入下一步处置。

## 总分流顺序

先用你眼前的信号分流，不要一上来就改配置：

1. **先看更新/启动类提示**
   例如 `🚀 发现新版本`、`版本已更新`、白屏、首屏卡住、重新登录提示。
2. **再看同步状态**
   例如 `待同步`、`连接中断`、失败操作、冲突、另一台设备数据 stale。
3. **再看浏览器本地持久化**
   例如 `存储空间不足`、`存储空间即将耗尽`、`存储受限`、`🚨 存储失败 - 数据可能丢失`。
4. **再看服务端链路**
   例如 Edge Function、Supabase Storage、附件扫描、widget 摘要/通知。
5. **最后才做需要基础设施权限的变更**
   例如 secrets、RLS、bucket、函数部署、FCM 配置。

## 启动认证与首屏恢复失败

### 你可能看到什么

- `🚀 发现新版本`
- `版本已更新`
- 登录后仍回不到预期工作区
- 页面首屏卡住，或启动入口来自 widget / TWA 后没有落到正确界面
- 控制台出现：
  - `SwUpdate checkForUpdate failed`
  - `[FastPath] 本地会话读取失败，回退到网络检查`
  - `[FastPath] 本地 token 即将过期，回退到网络检查`

### 先怎么判断

| 信号 | 代表什么 | 不要误判成什么 |
| --- | --- | --- |
| `🚀 发现新版本` | Service Worker 已经看到可激活新版本 | 普通浏览器 reload 就一定等价 |
| `版本已更新` | 动态加载的 chunk 命中了 stale 资源 | 业务数据损坏 |
| `[FastPath] 本地会话读取失败，回退到网络检查` | 本地会话缓存不可用，认证在降级到网络检查 | 本地项目已经丢失 |
| `[FastPath] 本地 token 即将过期，回退到网络检查` | 本地 token 已接近过期，认证不再信任 fast path | 登录一定已经失效 |

### 安全处置顺序

1. 如果看到 `🚀 发现新版本` 或 `版本已更新`，先点对应提示里的 `立即刷新`。
   不要先用普通 `刷新页面` 代替，也不要立刻清站点数据。
2. 如果是登录恢复问题，先确认是不是正确账号，再重新登录当前账号。
3. 登录后等待当前工作区完成恢复，不要同时去另一台设备继续改同一项目。
4. 如果启动入口来自 widget / TWA，且同时有 widget 相关异常，转到本文后面的“Android Widget 与 TWA 故障”。

### 做完以后要验证什么

- 当前账号是否正确；
- 项目列表是否正确；
- 关键项目和任务是否还在；
- 是否仍有 `待同步`、迁移横幅、离线横幅或存储异常提示。

### 什么时候升级处置

- 同一个环境里反复出现 `SwUpdate checkForUpdate failed`，且一次正确的 `立即刷新` 后仍无法恢复；
- 正确账号重新登录后，工作区仍长期卡在错误状态；
- 启动链路和 widget / TWA 入口交错，无法判断是登录问题还是 widget bootstrap 问题。

## 同步与 Stale 数据冲突

### 你可能看到什么

- `待同步` 长时间不减少
- `连接中断`
- 另一台设备已经改了，但这里看不到
- 系统仪表盘里有失败操作、死信或冲突
- 文案或错误消息接近：
  - `当前离线，跳过云端同步`
  - `网络连接失败，数据将自动重试同步`
  - `浏览器恢复连接中，数据将在稍后自动重试同步`

### 先收集哪些证据

1. 当前账号、当前项目、受影响任务或项目 ID。
2. 另一台设备是不是同一账号，以及哪一台被你认定为当前可信来源。
3. 系统仪表盘里的：
   - 待同步数量
   - 失败操作/死信数量
   - 冲突数量
4. 关键任务的标题、正文、关系、附件入口、Parking / Focus 状态。

### 安全处置顺序

1. 先导出当前项目 JSON；有附件时再导出 ZIP。
2. 打开系统仪表盘或同步状态入口，不要直接清浏览器数据。
3. 只做一次明确动作：
   - 网络刚恢复、会话刚恢复时：做一次 `立即同步` 或单条重试；
   - 明确另一台设备才是可信来源时：对当前项目做重新同步；
   - 进入冲突时：转到冲突中心，不要继续重复点同步。
4. 如果刚经历导入、恢复或长时间离线编辑，优先关闭自动解决，让冲突先暴露出来再处理。

### 明确不要做什么

- 不要通过反复编辑同一字段来“逼同步”；
- 不要把 `清空全部` 当成修复失败操作；
- 不要在没导出前就清缓存、切账号或让另一台设备继续改；
- 不要手改数据库行却不理解 `updated_at` 和 RLS 影响。

### 做完以后要验证什么

- 仪表盘里的待同步和失败操作计数是否符合预期；
- 当前项目仍是正确项目；
- 关键标题、正文、层级、关系、附件入口、Parking / Focus 状态是否正确；
- 另一台设备在同步稳定后是否看到同一结果。

### 什么时候升级处置

- 正确账号、正确项目、网络恢复且做过一次明确重试后，关键数据仍 stale；
- 仪表盘显示的是权限或过滤类问题，需要去核对 RLS；
- 冲突已经进入“本地/云端谁可信”判断，普通运维无法代替业务方做选择。

## PWA 与 Service Worker 故障

### 你可能看到什么

- `🚀 发现新版本` + `立即刷新`
- `版本已更新` + `立即刷新`
- 长时间挂着的页面突然出现更新提示
- 控制台出现：
  - `SwUpdate activateUpdate succeeded`
  - `SwUpdate checkForUpdate failed`

### 当前实现真正会做什么

- 更新检查不只发生在启动时，还会在**定时轮询、页面重新可见、窗口重新聚焦、网络恢复**时继续做。
- `🚀 发现新版本` 这条路径会先尝试 `activateUpdate()`，再走强制清缓存刷新。
- 普通错误边界里的 `刷新页面` 只是普通 reload，不等同于前面那条更新路径。

### 安全处置顺序

1. 有更新提示时，优先点更新提示里的 `立即刷新`。
2. 只有在没有更具体更新提示时，才用错误边界里的 `刷新页面`。
3. 刷新后检查当前账号、项目、待同步和离线提示。
4. 如果是已安装 PWA，再从桌面或主屏图标重开一次确认状态。

### 明确不要做什么

- 不要为了“让更新一定生效”先清站点数据；
- 不要把 stale chunk 问题直接等同于数据损坏；
- 不要在还没确认同步稳定前就卸载 PWA 或切换设备继续编辑。

### 什么时候升级处置

- 正确执行 `立即刷新` 后，仍持续加载到旧资源；
- 控制台持续出现 `SwUpdate checkForUpdate failed`；
- 同一发布在多个会话里都表现为旧版本或 chunk 不一致。

## 浏览器 Storage 与本地持久化故障

这一类要严格分三层，不能混成一句“浏览器存储坏了”。

### 第一层：配额接近上限

当前 `StorageQuotaService` 会在启动时检查一次，之后定时复查；它只会对 warning / critical 两级做提示。

| 你看到的提示 | 当前含义 | 立即动作 |
| --- | --- | --- |
| `存储空间不足` | 达到 warning 阈值 | 先导出 JSON；项目依赖附件时再导出 ZIP；暂停大导入和大批量编辑 |
| `存储空间即将耗尽` | 达到 critical 阈值 | 立即导出；不要继续堆积待同步操作；先处理浏览器或设备空间 |

当前自动“紧急清理”只会清理被标成缓存类的键，例如 flowchart cache、temp、debug；不会把认证、偏好、主题或 undo session 当成普通缓存清掉。

### 第二层：队列冻结 / 存储受限

当 Action Queue 写 `localStorage` 命中 `QuotaExceededError` 时，当前实现会：

1. 冻结队列写入；
2. 把 `queueFreezeReason` 记为当前原因；
3. 上报 `Action queue frozen`；
4. 启动从 30 秒开始、最长退避到 5 分钟的自动重试；
5. 成功恢复时自动解冻。

对应的操作顺序是：

1. 立刻停止大文本、附件上传、批量编辑、导入、删除和切账号。
2. 导出项目 JSON；有附件时导出 ZIP。
3. 如果界面提供“导出待同步数据”，立刻导出。
   这份文件名是 `nanoflow-pending-sync-<timestamp>.json`。
4. 保持当前标签页打开，先处理浏览器空间问题。

### 第三层：存储失败逃生模式

如果 `localStorage` 和 IndexedDB 都不可用，或本地队列快照损坏且备份也恢复不了，当前实现会进入更高一级逃生模式：

- 常驻错误标题：`🚨 存储失败 - 数据可能丢失`
- 文案要求：`请立即复制下方数据进行备份！`
- Shell 会打开 `StorageEscapeModal`

这个模态框里当前会暴露：

- `queue`
- `deadLetter`
- `projects`
- `timestamp`

最安全的顺序固定为：

1. 先复制 JSON。
2. 再下载原始文件。
   文件名是 `nanoflow-backup-<timestamp>.json`。
3. 记下当时的待处理数量、死信数量、冻结原因和时间。
4. 在确认备份已保存前，不要关闭标签页、清站点数据、重新登录或重装应用。

### 什么时候升级处置

- 已经进入 `存储失败`；
- 逃生导出拿不到；
- 队列长时间保持冻结，且空间释放后仍无法自动恢复；
- 需要判断浏览器本地数据是否还能作为可信恢复来源。

## Supabase Storage 与附件链路故障

这里说的是**远端附件与清理链路**，不是前一节的浏览器本地存储。

### 先确认当前边界

- NanoFlow 期望存在私有 bucket：`attachments`
- 该 bucket **不应**改成 public
- 当前删除附件是**软删除优先**：
  1. 给附件写 `deletedAt`
  2. 更新任务里的附件数组
  3. 后续再由 cleanup 队列异步清理远端对象

### 你可能看到什么

- 选中文件后立刻失败
- 当前设备里已经出现文件名，但别的设备打不开
- 删除附件后还想恢复
- 清理作业报 401 / 503

### 安全处置顺序

1. 先判断是“本地 pending 还没上传完”，还是“远端 Storage / 清理链路真的失败”。
2. 如果文件名只在当前设备出现，先确认：
   - 当前设备同步是否已清零；
   - 远端上传是否真的完成；
   - 另一台设备是否同一账号、同一项目并完成同步；
   - 访问链接是否已过期。
3. 准备任何恢复、清理或换设备前，先做：
   - 项目 JSON 导出
   - 附件 ZIP 导出
4. 删除后想恢复时，优先找：
   - 原文件副本
   - 附件 ZIP
   - 项目级恢复路径
   不要把“仓库里有 restore helper”误解成“当前公开入口一定能一键恢复”。

### 涉及基础设施权限的边界

- `cleanup-attachments` 维护入口明确要求维护 bearer secret；
- 它缺少维护 secret 时会返回 `Maintenance secret is not configured`；
- 缺少服务端配置时会返回 `Supabase service configuration is not configured`；
- 普通用户 JWT 或普通前端入口不应直接承担这条清理链路。

### 什么时候升级处置

- bucket 权限、大小限制、病毒扫描或 cleanup secret 明显有问题；
- 远端文件清理、扫描或重扫需要服务端参与；
- 另一台设备长期打不开附件，而当前设备已经确认同步稳定。

## Edge Function 故障

### 先确认哪些功能本来就依赖它

当前手册和源码已经核对到这些正式依赖：

| 功能 | 依赖函数 |
| --- | --- |
| 语音转写 | `transcribe` |
| widget 注册 | `widget-register` |
| widget 摘要 | `widget-summary` |
| widget 通知 | `widget-notify` |
| 附件扫描 / 清理 | 对应上传扫描与 cleanup 函数组 |

### 先收集哪些证据

1. 浏览器请求是否真的打到 `/functions/v1/<name>`。
2. 当前环境到底指向哪个 Supabase project。
3. Function logs 里是否收到请求。
4. 响应是 401 / 403 / 404 / 429 / 5xx 里的哪一类。
5. 是否出现这些明确字符串：
   - `Supabase service role environment is not configured`
   - `Maintenance secret is not configured`
   - `[WidgetTelemetry] ...`

### 安全处置顺序

1. 先核对请求路径、当前环境、函数日志。
2. 先判断是**没部署 / 没请求到 / 请求到了但配置缺失 / 请求到了但权限失败**里的哪一种。
3. 普通运维可以确认降级是否合理，但不要在没权限的前提下尝试伪造 service role 或维护 secret。

### 需要升级权限的典型场景

- 要部署或重部署函数；
- 要补或轮换 Secrets；
- 要确认 service role 是否正确注入；
- 要验证 CORS、provider key、维护 secret、FCM 凭据或 Groq 凭据。

### 什么时候升级处置

- 线上函数根本没收到请求；
- 收到请求但缺少 Secret / service role；
- 响应类别表明是服务端配置问题，而不是普通用户会话问题。

## Android Widget 与 TWA 故障

### 你可能看到什么

前台或桌面文案可能包括：

- `Widget 尚未连接`
- `请先打开 NanoFlow 完成初始化`
- `请重新登录 NanoFlow`
- `摘要待验证，请打开 NanoFlow`
- `当前显示的是本地缓存摘要`
- `数据较旧，点按可打开 NanoFlow`
- `摘要刷新已暂停，请打开 NanoFlow`
- `关联目标已变化，请打开 NanoFlow`
- `Widget 连接未完成，请回到桌面重新点按组件`
- Toast `网络繁忙，请稍后重试`

后台或控制台证据可能包括：

- `Startup entry widget gate mutation failed`
- `[WidgetTelemetry] ...`
- 服务端 token / binding 类错误码：
  - `WIDGET_TOKEN_REQUIRED`
  - `DEVICE_NOT_FOUND`
  - `DEVICE_REVOKED`
  - `BINDING_MISMATCH`
  - `TOKEN_EXPIRED`
  - `TOKEN_INVALID`
  - `INSTANCE_CONTEXT_REQUIRED`
  - `INSTANCE_CONTEXT_INVALID`
  - `INSTANCE_NOT_ACTIVE`
  - `INSTANCE_BINDING_MISMATCH`

刷新日志还可能包含 `widget_push_token_repair_skipped`（如 `token-fetch-deferred`）或 `widget_notify_events.last_status = skipped-no-devices`。这表示设备没有可用 FCM 推送令牌，不能当作推送已送达。

### 当前实现允许你先做什么

1. 先确认手机上的当前账号和网络。
2. 打开 NanoFlow 一次，让登录和启动恢复完成。
3. 回到桌面手动刷新 widget。
4. 只有前面三步都做过，且仍卡在 setup / auth-required / stale 状态时，才删除并重新添加组件。

### 先怎么理解这些信号

| 信号 | 当前更可能代表什么 |
| --- | --- |
| `当前显示的是本地缓存摘要` | 这次没拿到新摘要，宿主回退到 cache-only |
| `摘要刷新已暂停，请打开 NanoFlow` | 服务端返回 refresh-disabled，宿主进入退避窗口 |
| `Widget 连接未完成...` | bootstrap 回调被拒绝、过期，或桌面实例上下文已变 |
| `网络繁忙，请稍后重试` | Gate / Focus 的乐观更新被远端失败回滚，本地动画不等于提交成功 |
| `Startup entry widget gate mutation failed` | widget gate 相关远端变更失败，需要按失败路径重试，而不是假定状态已经落地 |
| `widget_push_token_repair_skipped` / `token-fetch-deferred` | 客户端未能取得 FCM 令牌；先查 Firebase Installations 响应。若返回 `API_KEY_INVALID`，需从当前 Firebase 项目下载匹配 `app.nanoflow.twa` 的 `google-services.json`，用同一签名重建并重验 |
| `widget_push_token_ensure_failed` | 查看安全的 `failureCode` 与 `firebaseStatus`：`firebase-bad-config` 是配置终态；`firebase-unavailable` 或 `firebase-too-many-requests` 会按退避重试 |
| HTTP `503` + `PUSH_PROVIDER_UNAVAILABLE` | 临时 OAuth/FCM 故障可重领同一 `webhookId`；客户端保留 outbox，不把该响应当作送达成功 |
| `cleanupFailed=true` | 向失效令牌清理 RPC 的结果不可确认；事件响应会显式标记，不能当成“已清理所有失效令牌” |
| `skipped-no-devices` | 服务端事件已处理，但没有带有效推送令牌的受信任设备；修复令牌注册后再复测，不能被手动刷新结果替代 |

Focus 会话在前台时每 15 秒检查一次较新的远端修订；切到后台后不会用这条前台轮询代替推送。FCM 未配置、令牌缺失或 Firebase 返回 `API_KEY_INVALID` 时，只能依赖打开应用、解锁、手动刷新或系统周期刷新；要验收实时后台刷新，必须先修复 `google-services.json` 和令牌绑定，再按真实推送事件复测。

### 明确不要做什么

- 不要手工拼接 `nanoflow-widget://bootstrap` 之类回调协议；
- 不要把 force refresh broadcast、ADB、批量 revoke-all 当成普通用户步骤；
- 不要把“线上 dirty push 一定已打通”当成前提；当前实现允许退化到手动刷新、解锁补刷、打开应用补刷和周期刷新。

### 什么时候升级处置

- 正确账号重新登录并手动刷新后，widget 仍长期停在 setup / auth-required；
- Function logs 里持续出现 `[WidgetTelemetry]` 错误事件或 token / binding 类错误；
- 需要动 FCM、构建配置、ADB 强制刷新或批量吊销绑定。

## 迁移历史对不上时的 fail-closed 处理

如果远端 `db push` 在 CLI 启动前报告 source migration 未登记、ledger/alias 覆盖不可验证，或远端 `migration repair` 被要求先证明数据库后置条件，这表示工具有意阻止了不确定的历史跳过；不能把它视作普通网络错误。

- 不直接运行裸 `supabase migration repair`，不加 `--include-all`，不伪造 ledger，也不改写已应用迁移来消除提示。
- 逐版本核对目标项目 ledger、SQL 源哈希与实际数据库后置条件：对象定义、函数体/owner/search_path/ACL、RLS/policy、trigger、cron，以及需要的数据回填不变量。
- alias 版本名匹配只证明迁移历史身份，不证明原始 SQL 效果完整存在；缺少任一后置条件证据就保持 no-spawn/NO_RELEASE。
- `db push --dry-run` 是只读检查，不是发布许可；记录目标项目、目标提交、快照时间、拒绝原因及 CLI 未启动证据。

## 回滚恢复与保护边界

排障时最容易混用的几种“备份 / 导出 / 恢复”边界如下：

| 形式 | 它能保住什么 | 它不能替代什么 |
| --- | --- | --- |
| 项目 JSON 导出 | 项目、任务、连接、附件元数据 | 原始附件文件、本机待同步队列 |
| 附件 ZIP 导出 | 原始附件内容 | 项目结构、关系、同步状态 |
| 待同步数据导出 | 待处理操作、死信、冻结状态、冻结原因 | 普通项目导入恢复 |
| 存储失败逃生 JSON | 当前现场的技术快照 | 正常业务备份 |
| 本地增强备份 | 本机 localState 级恢复材料 | 不经人工核对的“整机无脑回滚” |

另外再记住三个保护边界：

1. **附件删除不是立即物理删除远端文件。**
2. **`清空全部`、`忽略`、`刷新页面`、`重新同步` 都不是同一种动作。**
3. **widget 的 binding/token 清理会把组件带回 setup/auth-required，不等于数据自动恢复。**

## 升级处置前最少要交付哪些证据

如果需要把问题升级给能动 secrets、RLS、函数部署或 Android 构建的人，至少带上这些：

1. 当前环境和域名。
2. 当前账号、项目、任务或附件标识。
3. 你看到的原始文案或错误字符串。
4. 浏览器控制台中的关键日志，尤其是：
   - `SwUpdate checkForUpdate failed`
   - `[FastPath] 本地会话读取失败，回退到网络检查`
   - `[FastPath] 本地 token 即将过期，回退到网络检查`
   - `Startup entry widget gate mutation failed`
   - `Action queue frozen`
5. Function logs 中的关键行，尤其是：
   - `[WidgetTelemetry] ...`
   - `Supabase service role environment is not configured`
   - `Maintenance secret is not configured`
6. 现场导出物：
   - 项目 JSON
   - 附件 ZIP
   - `nanoflow-pending-sync-<timestamp>.json`
   - `nanoflow-backup-<timestamp>.json`
7. 你已经做过哪些动作，以及每一步之后验证到了什么。

只要这些证据还不完整，就先不要做更激进的清理、迁移或覆盖动作。

## 深链接冷启动在快照恢复后停住

若启动 trace 已出现 `app.bootstrap_complete` 与 `user_session.snapshot_prehydrate`（或 `user_session.offline_snapshot_prehydrate`），但没有工作区 handoff，应检查首次路由是否被守卫取消，不要直接归因于缓存。项目守卫需要在同步快照预填充确认初始身份后捕获异步会话上下文。空身份到已验证快照身份的同代初始化可继续；预填充中的账号或代次切换，以及后续等待中的切换仍必须拒绝。使用 `src/services/guards/project.guard.spec.ts` 回归冷启动和隔离场景，不要靠清除本地存储或移除恢复围栏绕过。

### 发布后关联列表读取失败

在数据库确认 `public.connections.relation_kind` 已就位，再检查 API 是否已刷新 schema 缓存。仅恢复任务无法同步时，核对 `sync_restore_task_only_v1` 和认证角色权限，并按队列中的操作 ID 检查回执。保留原队列记录以便重试和排查。

## 下一步

发布后的普通页面若仍显示旧入口，应同时核对网络 manifest、入口文件与该版本缓存中的入口 hash。候选构建对固定版本 Angular worker 增加入口完整性验证：缓存命中和跨版本复制均检查 `/index.html` 的 SHA-1，损坏入口仅使用校验通过的网络响应修复，不清理业务存储。worker 上游字节改变时构建会停止，需复核补丁兼容性。离线无法修复损坏入口时保留原缓存并报告未恢复；不能把部署 SHA 或绕过缓存页面当作普通页面更新成功。

小地图定位与缩放改动可在开发构建的 `/#/dev-preview/flow/overview-dense` 验证；
运行 `npm run quality:guard:demo-preview` 检查真实组件和场景映射。生产包不开放开发预览路由，
部署后应在普通流程图中点击任务验证柔光定位，并连续缩放验证任务树的比例尺变化。

- 继续核对 Supabase 项目、RLS、bucket 和 secrets：读 [Supabase 运维](02-supabase-operations.md)。
- 继续处理 PWA、离线、队列冻结和逃生导出：读 [应用安装、离线与错误恢复](../01-get-started/06-pwa-offline-and-error-recovery.md)。
- 继续处理待同步、死信、冲突和重同步：读 [同步诊断与冲突中心](../03-data-sync-safety/05-sync-diagnostics-and-conflict-center.md)。
- 需要恢复材料和恢复后验收顺序：读 [备份与恢复](../03-data-sync-safety/03-backup-and-restore.md)。

## 登录窗口被沉积之门遮挡

当前候选把登录窗口放在沉积之门之上（认证模态层级高于门），会话过期时不再被门遮住；打开登录不会结束、已读或改写门里的任务。该行为尚未上线，属于待验收候选。

遇到旧版本中登录窗口被遮挡时，不需要手工调整 z-index、注入样式或清除站点数据；保留现场，先用既有导出/恢复入口核对，等待包含该候选的版本发布。


### 生产基线与更新提示核对（2026-12-20）

发布冲突中心修复前，核对 Pages 当前生产部署与候选提交的祖先关系，保留已经部署的安全刷新修复，不能仅依据主分支名称覆盖更新的生产基线。版本检查与提示去重只影响后台更新调度，不替代同步成功证明。刷新检查点写入仍需要原屏障授权，账号、队列和快照任一无法验证时应停止刷新。验收需分别记录部署版本、普通页面实际加载版本、原账号队列及冲突状态；不得清理站点数据来获取通过结果。
