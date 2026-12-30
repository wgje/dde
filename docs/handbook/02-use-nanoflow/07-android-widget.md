---
title: Android 小组件
status: canonical
audience: user, operator
last_verified: 2026-12-14
category: use-nanoflow
source_paths:
  - README.md
  - android/app/src/main/AndroidManifest.xml
  - android/app/src/main/res/xml/nanoflow_focus_widget_info.xml
  - android/app/src/main/res/values/strings.xml
  - android/app/src/main/java/app/nanoflow/host/NanoflowWidgetReceiver.kt
  - android/app/src/main/java/app/nanoflow/host/NanoflowWidgetRefreshWorker.kt
  - android/app/src/main/java/app/nanoflow/host/NanoflowWidgetFocusReplayWorker.kt
  - android/app/src/main/java/app/nanoflow/host/NanoflowWidgetDurableReplayCoordinator.kt
  - android/app/src/main/java/app/nanoflow/host/NanoflowWidgetGateReplayWorker.kt
  - android/app/src/main/java/app/nanoflow/host/NanoflowWidgetRepository.kt
  - android/app/src/main/java/app/nanoflow/host/NanoflowTwaLauncherActivity.kt
  - android/app/src/main/java/app/nanoflow/host/NanoflowBootstrapContract.kt
  - android/app/src/main/java/app/nanoflow/host/NanoflowWidgetActionActivity.kt
  - android/app/src/main/java/app/nanoflow/host/NanoflowWidgetActionService.kt
  - android/app/src/main/java/app/nanoflow/host/NanoflowWidgetReplayEvidenceShare.kt
  - android/app/src/main/java/app/nanoflow/host/NanoflowWidgetEvidenceShareActivity.kt
  - android/app/src/main/res/xml/nanoflow_twa_filepaths.xml
  - docs/android-widget-host-scaffold.md
  - src/services/widget-binding.service.ts
  - src/app/core/shell/workspace-shell-android-widget-bootstrap-completion.controller.ts
---

# Android 小组件

NanoFlow 小组件用于 Android 手机和平板的主屏。它适合在桌面上快速看 Gate、Focus 和 Parking Dock 摘要，并完成少量快捷操作；真正的登录恢复、绑定修复和完整任务编辑仍在 NanoFlow 应用里完成。

## 本文内容

- [先知道边界](#先知道边界)
- [首次添加和绑定](#首次添加和绑定)
- [权限和前置条件](#权限和前置条件)
- [刷新和同步你该期待什么](#刷新和同步你该期待什么)
- [点按后会去哪里](#点按后会去哪里)
- [常见状态和恢复步骤](#常见状态和恢复步骤)
- [解绑重绑和账号切换](#解绑重绑和账号切换)
- [实机验收清单](#实机验收清单)
- [隐私和本地缓存](#隐私和本地缓存)
- [导出诊断](#导出诊断)
- [仅运维支持需要处理的边界](#仅运维支持需要处理的边界)
- [下一步](#下一步)

## 先知道边界

| 项目 | 当前行为 |
| --- | --- |
| 放置位置 | 只支持 Android 主屏，不支持锁屏或桌面端 runtime |
| 默认尺寸 | provider 目标尺寸是 `4 x 2`，最小约 `180dp x 110dp`，支持横向和纵向拉伸 |
| 适合做的事 | 看 Gate / Focus / Dock 摘要，点按打开工作区或专注工具，执行 Gate `已读 / 完成`，以及少量 Focus 快捷操作 |
| 不适合做的事 | 批量编辑任务、复杂层级整理、Flow 查看、手工管理绑定 token、做数据恢复 |
| 自动刷新预期 | 不是 launcher 自己按分钟轮询；刷新主要靠 WorkManager、解锁事件、应用打开后的补刷和可选的 FCM dirty push |

非空 Gate 还有一个容易误解的边界：整张 Gate 卡不会直接把你送进项目，而是要求你先用 `已读` 或 `完成` 按钮处理当前条目。只有 Gate 已经空了时，整卡点击才会回到工作区。

## 首次添加和绑定

1. 把 NanoFlow 小组件加到 Android 主屏。第一次显示 loading 或 setup 状态是正常的。
2. 如果你看到 `Widget 尚未连接`、`请先打开 NanoFlow 完成初始化` 或 `打开 NanoFlow 后会自动完成绑定并刷新摘要`，点按组件或直接打开 NanoFlow。
3. 宿主会把你带到 NanoFlow 的 Android/TWA 打开链路。Web 侧会在当前登录会话下完成 widget register，然后回跳到宿主的 `nanoflow-widget://bootstrap` 回调。

取得有效初始化票据后，宿主使用与普通工作区分开的固定会话打开绑定页面，保留原工作页和待同步内容；重复初始化复用这个绑定会话，避免每次点击都创建新的会话。普通打开工作区仍沿用原来的复用方式。这项分流不等于绑定已完成，仍须等待回跳被接受和首轮摘要刷新。

如果初始化仍弹出“离开此网站，可能不会保存更改”，先取消，保留当前页面并导出本地恢复材料；不要为绑定清空队列或清除浏览器数据。无法取得票据时，本轮准备会明确失败，不会退回普通工作区冒充初始化成功。验收须同时核对首次初始化和连续重试，不能只看启动画面。

同一次登录刷新访问令牌时，初始化可以继续。退出重登或切换账号后，NanoFlow 会丢弃上一场登录的回跳。绑定失败时，可以回到桌面重新打开小组件。

如果初始化遇到网络超时，保持当前账号并刷新初始化页一次。仍有效的票据会继续同一笔绑定。若页面仍提示失败，回到桌面重新打开小组件。

### 绑定链路里会发生什么

1. **创建**：系统给新组件一个 `appWidgetId`，宿主先为本实例生成一次性 nonce，并等待当前账号就绪。
2. **owner-context**：Web 用已登录账号向服务端确认这个 host 属于谁。服务端如果已有该账号在这个 host 上的实例，会返回原 instance id；客户端不会另造一个新 UUID。
3. **账号确认**：看到「确认绑定账号」时，点「确认账号」，让 Android 接收账号确认结果。
4. **注册回跳**：看到「完成小组件绑定」后，点「返回桌面」。若常规回跳未打开应用，可选「兼容模式回跳」。
5. **ACTIVE 与刷新**：绑定保存成功后就会返回桌面。小组件显示「准备摘要」，首份摘要在后台刷新。

短期 ticket 的有效期是 5 分钟。超过有效期、切换账号或 host/instance scope 不一致时，这次回跳会被拒绝并回到 setup；需要回桌面重新点组件发起新一轮绑定。
初始化票据更新后，旧请求的晚到结果不会覆盖新请求或继续展示旧回跳按钮；新请求仍按当前账号和实例重新校验。

用户可以这样确认绑定已经完成：

- 小组件不再停留在 `等待绑定` / `准备摘要`；
- 状态徽标进入 `已连接`，或者直接出现 Gate / Focus / Dock 摘要；
- 中、大尺寸的已绑定组件可点同步状态刷新，状态行不应再回到初始化提示。

### 在桌面上添加组件

1. 回到 Android 主屏，长按空白处，选择系统的「小组件」或「小部件」。
2. 在 HyperOS 平板上，点「小部件」→「安卓小部件」，向下找到「NanoFlow Android Host」。点按 2×2 的 NanoFlow 预览添加，再点桌面编辑页的「完成」。其他 Launcher 可能需要长按并拖动预览。
3. 首次放置显示准备中或等待连接是正常状态。不要连续点按，也不要为了“刷新”重复添加实例。
4. 需要更多信息时再拉伸到 `4x2` 或更高；布局会随实际尺寸重排，不会保留旧尺寸的空白。

**添加成功的标志**：新组件出现在主屏并显示准备/连接状态，没有显示其他账号的摘要，其他已有组件保持不变。

## 权限和前置条件

小组件涉及云端操作时，请使用当前 NanoFlow 部署配置的 Web 入口。旧托管域名已从小组件云端接口的默认允许来源中移除。

| 项目 | 当前源码行为 | 用户要知道什么 |
| --- | --- | --- |
| 网络权限 | Manifest 声明了 `INTERNET` 和 `ACCESS_NETWORK_STATE` | 没有网络时仍可显示缓存，但不会拿到最新摘要 |
| RemoteViews 绑定 | `NanoflowWidgetActionService` 用 `android.permission.BIND_REMOTEVIEWS` 供系统绑定 | 这是系统侧权限，不需要你手工授权 |
| 小组件 provider | `updatePeriodMillis="0"` | 系统不会自己定时轮询刷新 |
| FCM 刷新 | 代码里有可选 FCM 路径；未启用 FCM 构建时 worker 会跳过 push token 持久化 | 没有 FCM 也能用，只是刷新退化成手动/解锁/周期/打开应用补刷 |
| OEM 后台限制 | 代码已经用 Activity-backed PendingIntent 和集合视图绕开一部分 MIUI / HyperOS 限制 | 如果 ROM 仍然拦后台，自启动/省电策略仍可能影响点击和推送，这不是小组件内能单独授予的权限 |

如果你要的是“桌面一改、手机立刻变”，除了 Android 宿主本身，还要有可用的服务端摘要接口和可用的 push 刷新链路。当前手册只承诺宿主端和 Web bootstrap 端的行为，不把 live push 是否已完全打通写成必然结果。

## 刷新和同步你该期待什么

不要把 Android 小组件理解成“永远秒级自动同步”。当前宿主的刷新触发点是明确分层的：

| 触发点 | 宿主会做什么 | 你该期待什么 |
| --- | --- | --- |
| 新增组件 | `onUpdate()` 先渲染初始界面并排队刷新，列表在桌面请求数据时填充 | 可以先继续操作桌面，首次摘要通常要等绑定完成 |
| 调整尺寸 | `onAppWidgetOptionsChanged()` 按启动器报告的尺寸重绘当前组件 | 跨过尺寸档位时会切换布局。摘要沿用当前数据，等待正常同步触发 |
| 手动点刷新 | 只排队一个 WorkManager 刷新任务 | 每个实例拿到可用摘要后分别重绘，多个实例可能先后更新 |
| 手机解锁 | `USER_PRESENT` 最多每 2 分钟触发一次自动补刷 | 没有 FCM 时，这是最重要的追平路径之一 |
| 从小组件或 Android 启动 NanoFlow | 若主屏还有组件，宿主会安排一组 8 / 20 / 45 / 90 / 180 / 300 秒的补刷 burst | 回到桌面后的几分钟内，摘要可能逐步追平，而不是一次完成 |
| 周期兜底 | 只要至少有一个组件安装着，就保留 15 分钟一次的 WorkManager 周期刷新 | 这是保底，不是实时刷新 |
| Gate `已读` | 先做本地乐观更新，再向远端提交，并额外安排 30 分钟后的冷却补刷 | `已读` 不是 `完成`；如果 30 分钟后还没完成，这条内容可以再次出现 |
| 成功 bootstrap 后的首份摘要 | 原生确认注册后，为当前实例持久化待刷新状态并提交定向任务，随后由补刷处理尚未结算的实例 | 刚绑定完成时，桌面可能先显示“已连接，摘要稍后会自动刷新” |

没有 FCM 或 push 不可用时，小组件不会直接失效，而是退化到上面这些兜底路径。你应该把 `手动刷新`、`解锁补刷`、`打开应用后的 burst` 和 `15 分钟周期刷新` 当成正常预期。

成功 bootstrap 的待补刷标记只有在一次 targeted render 实际应用、且摘要来自云端确认结果时才会清除。网络失败、解析失败或限流产生的 cache-only fallback 仍会显示为缓存/降级状态，不能当作首次权威刷新完成；后续刷新会继续补齐，不会因为一次降级渲染就停止。

推送注册故障排查时，核对应用 UID 到 Firebase 的连接、Firebase Installations 的 HTTP 状态与原因码，以及服务端该绑定的推送令牌状态。收到 `API_KEY_INVALID` 时，从当前 Firebase 项目的 Android 应用配置重新获取 `google-services.json`，用它重建同签名候选。后台新取得的令牌会随下一次摘要请求上报，服务端确认后才清除待注册状态；瞬时故障保留重试，配置错误记录稳定原因码而不会高频重试。装包成功后仍要验证令牌注册和实际消息投递。

在 HyperOS 上，若操作已进入日志但联网后一直未补传，可查看系统的「应用信息 → NanoFlow Android Host → 自启动」。系统可能允许任务排队却拒绝在进程退出后启动后台服务。开启测试应用的自启动后，用一条新操作复测断网、进程退出和重连。读取同一个操作编号的本地状态和云端回执，区分系统自动拉起与手动重开。

点击 Focus 动作后，系统会为待同步的操作保留一个联网后可运行的备用任务。周期刷新发现同一绑定还有待同步操作时也会安排这一备用任务。重复触发共用同一个备用任务。Android 决定任务的实际运行时间。

### Gate 离线操作

已绑定的小组件可以在断网时处理缓存中的 Gate 条目。点一次「已读」或「完成」后，桌面会先更新该条目。网络恢复后，Android 会在后台重试原操作，无需重新点按。桌面变化早于云端确认，其他设备会在同步后看到结果。

桌面本地反馈完成后，网络提交由受网络约束的后台 worker 执行；小组件接收器不会在系统广播的短执行窗口内等待网络。若后台暂时没有运行，操作会保留为待补传事件，联网或下次刷新时继续，不会因接收器超时丢失。

如果当前摘要只缓存了部分 Gate 条目，处理到缓存末尾时桌面会短暂显示「待处理沉积」；旧「已读 / 完成」按钮会被移除，避免重复提交刚才那条。后台补入下一页摘要后会自动恢复操作，短时间等待即可，不需要连续点按。

并发摘要刷新不会丢弃已经触发的 Gate 操作。宿主会沿用原操作编号继续补传；只有服务端回执同时匹配原条目、动作和操作编号时才记为成功。回执不匹配时会保留重试，而不会把另一笔操作误判为完成。

如果系统暂停后台任务，恢复网络后同步可能需要一些时间。若提示「操作未同步，请打开应用检查」，先打开 NanoFlow 核对当前账号和条目状态，再决定是否操作。

如果旧按钮已无法识别原条目，请先刷新小组件，再对刚显示的条目操作。早期版本留下的不完整动作会转入待核对，仍可通过导出诊断查看原始操作。

### Focus 离线操作

断网时点按 Focus 的「完成」、预设等待或副任务切换，桌面会先持久化这次操作并按本地状态反馈。网络恢复后，小组件会在后台自动补传原操作，不需要重新点按；每次补传沿用同一个操作标识，服务端确认不会因为重试产生第二次业务效果。

补传只对原账号和原绑定 generation 生效。切换账号、解绑或重新绑定后，旧账号留下的 Focus 操作不会提交到新账号；旧 owner/generation 的活动事件会保留为 `retired-owner` 证据，不重播、不占新动作的重放名额。若系统长期冻结后台任务或服务端连续拒绝，操作会保留为可检查的待核对记录；打开 NanoFlow 检查后再决定下一步；不要通过反复点按来猜测是否成功。

后台会把需要核对的退役/待核对事件投影到 app 私有目录 `nanoflow-widget-replay-evidence.json`，供支持诊断使用，按 owner/generation 分组并保留 operationId、状态和 lastError；该文件不写入 token 或 deviceSecret，也不是用户可下载的公开导出，不应把文件存在当成用户侧已完成导出。

## 点按后会去哪里

| 入口 | 当前行为 |
| --- | --- |
| `打开 NanoFlow` | 通过 `NanoflowTwaLauncherActivity` 打开工作区路径 |
| `打开专注工具` | 通过同一 TWA launcher 打开 Focus 工具路径 |
| Gate 非空时点整张主卡 | 不会直接进项目，只会提示你先用 `已读 / 完成` |
| Gate 已空时点整张主卡 | 直接回到工作区 |
| Gate `已读 / 完成` | 先在 widget 内执行透明 Activity -> Receiver -> 远端提交，不需要先打开 TWA |
| Focus 的次级槽位 | 能在 widget 内直改就直改；不能安全直改时会退回到打开应用 |
| 当前任务 / 项目上下文 | 点击会携带稳定任务 ID，并在打开时按当前摘要重新校验；位置过期、任务失效或换号时回退到工作区路径，不会按旧槽位误开其他任务 |

对普通用户来说，不需要也不应该手工拼接 deep link。`nanoflow-widget://bootstrap` 以及回调用的 `intent://...#Intent;scheme=nanoflow-widget;package=app.nanoflow.twa;end` 属于宿主和 Web 之间的回调协议，不是日常使用入口。

## 常见状态和恢复步骤

| 你看到的文案 | 这通常代表什么 | 安全做法 |
| --- | --- | --- |
| `Widget 尚未连接` / `请先打开 NanoFlow 完成初始化` / `打开 NanoFlow 后会自动完成绑定并刷新摘要` | 首次绑定还没完成，或者实例上下文需要重建 | 先打开 NanoFlow 一次，等登录和启动恢复完成后回到桌面；仍不恢复再重加组件 |
| `请重新登录 NanoFlow` / `登录会话已失效，重新登录后组件会自动恢复` | 当前登录会话已失效，widget token 需要跟随当前账号重新走恢复链路 | 在这台手机上重新登录 NanoFlow，再手动刷新或重开应用 |
| `摘要待验证，请打开 NanoFlow` | 当前摘要被降级为 untrusted，或解析/校验链路没有给出可直接信任的结果 | 打开 NanoFlow 让会话和同步稳定，再回到桌面刷新 |
| `当前显示的是本地缓存摘要` | 这次没拿到新摘要，宿主回退到了 cache-only | 先确认网络，再手动刷新；缓存不是“最新保证” |
| `数据较旧，点按可打开 NanoFlow` | 摘要已 stale，或云端更新时间不可用 | 先手动刷新；仍旧如此就打开应用确认当前任务和同步 |
| `摘要刷新已暂停，请打开 NanoFlow` | 服务端返回了 refresh-disabled，宿主会进入退避窗口 | 打开应用确认服务可用性；短时间内连续猛刷不会绕过这个窗口 |
| `关联目标已变化，请打开 NanoFlow` | 原来的任务/项目上下文已经变化、软删或实例关联失效 | 打开应用确认目标是否还存在；必要时删掉组件后重新添加 |
| `Widget 连接未完成，请回到桌面重新点按组件` | bootstrap 回调被拒绝、过期，或者桌面上的实例已经变了 | 回桌面重新点组件；如果已经换号或删过组件，优先重新登录或重加组件 |
| Toast `网络繁忙，请稍后重试` | Focus 操作提交失败或被拒绝 | 等网络恢复后重试，不要假定刚才那次本地动画已经真正提交成功 |

恢复顺序建议固定为：先确认当前账号和网络，再打开 NanoFlow 一次，接着回桌面手动刷新，最后才是删除并重新添加组件。这样最不容易把“暂时未追平”误判成“数据没了”。

## 解绑重绑和账号切换

源码里的解绑和重绑边界是这样的：

- 删除单个组件时，会清掉这个 `appWidgetId` 的本地实例状态、页码、选中项、缓存摘要、pending bootstrap 和 layout 签名。
- 支持桌面移除同步的版本会先保留该实例的移除请求，再清理本机状态。离线移除时，桌面立即更新，待办等到联网再发送。如果系统冻结了后台任务，打开 NanoFlow 一次即可恢复补传。同一设备上的其他小组件继续使用各自的绑定。
- 删除最后一个组件时，还会额外清掉共享 binding 和 pending push token。下一次再添加组件，就一定会重新走 bootstrap。
- 如果服务端返回的是 `WIDGET_TOKEN_REQUIRED`、`DEVICE_NOT_FOUND`、`DEVICE_REVOKED`、`BINDING_MISMATCH`、`TOKEN_EXPIRED` 或 `TOKEN_INVALID`，宿主会主动清掉本地 binding；你看到的结果通常就是重新回到 setup/auth-required。
- 如果返回的是 `INSTANCE_CONTEXT_REQUIRED`、`INSTANCE_CONTEXT_INVALID`、`INSTANCE_NOT_ACTIVE` 或 `INSTANCE_BINDING_MISMATCH`，宿主会清掉这个组件实例的上下文；最安全的用户恢复就是先打开应用，必要时把这个组件删掉再重加。

账号切换时，不要把 widget 绑定理解成“浏览器登录态的镜像”。源码里确实有批量 revoke-all 的运维清理路径，但那不是普通用户在 widget 里手工处理的步骤。对日常使用来说，正确顺序仍然是：切到目标账号、让 NanoFlow 完成登录恢复、回桌面刷新，必要时重加组件。

同一账号在同一安装上更新绑定时，当前有效的小组件会一起更新绑定代际。如果某个旧组件仍要求连接，请打开该组件完成重新绑定。

## 实机验收清单

用测试机和测试账号按顺序各做一次。每项都要同时有界面观察和数据读回：截图只能证明布局，录屏只能证明动效，都不能单独证明绑定或同步成功。

| 验收项 | 操作 | 通过标准 |
| --- | --- | --- |
| 创建 | 从 Launcher 新建一个组件 | 新实例独立，旧实例不变，初始不显示旧账号摘要 |
| 绑定 | 用测试账号走两次回跳，回桌面等待首次摘要 | 同一实例分别有账号确认和注册回执，Android 接受注册，只产生一条活动绑定，首次摘要对应当前账号；没有推送 token 时仍可完成绑定 |
| 响应 | 点摘要进入应用再返回；对合成任务执行一次 Gate 动作 | 进入正确任务；动作先本地反馈、后服务端确认；其他实例不串状态 |
| Focus 前台切换 | 用两条测试任务创建会话。先核对 PWA 和小组件的会话 ID，再从两端分别切换前台任务 | 两端显示同一会话的首位任务。专注中将副任务切到前台会保留原主任务标记。快速切换后以最后一次有效操作为准 |
| Focus 等待 | 为两条测试任务设置不同等待时长，在小组件调整其中一条，再从 PWA 调整另一条 | 每次只改变目标任务，时长最终一致；会话切换后，旧卡片上的动作会被拒绝 |
| 离线 | 断网后查看缓存，对测试任务执行一次 Focus 或 Gate 动作，再恢复网络 | 桌面立即反馈且待同步记录可查；原操作标识保留，恢复后只产生一条结算回执和一次业务效果 |
| 适配 | 分别在手机和平板上检查默认尺寸、横向拉伸、纵向拉伸、旋转和大字体 | 无裁切、重叠、空白或不可点区域；内容随尺寸重排 |
| 账号隔离 | 用两个测试账号按 A→B→A 切换 | B 期间不显示 A 摘要；旧请求不提交给 B；回到 A 能恢复或明确重绑 |
| 手势返回 | 在回跳卡片出现后点「返回小组件」，再观察宿主回调 | 派发后请求没有被提前清掉；刷新后卡片仍能重新出现 |
| 刷新恢复 | 回跳卡片出现后刷新页面（票据仍在 5 分钟内） | 卡片重新出现；服务端重兑返回同一结果，没有产生第二次业务效果 |
| 日志证据 | 一次点击后同时收集 Android 遥测、Edge 计时与 Web 警告 | 能按时间对上本次 launch、callback phase/received/accepted/rejected(reason)、票据阶段耗时和服务端 receipt；日志不要求也不应输出原始 nonce、ticket 或 token |

只有一台设备时，“手机实机布局”和“跨设备延迟”不能由平板结果代替，应记为未验证。测试结束后恢复网络、旋转和字体设置，只删除本轮新建的组件。

本轮回跳请求保留与重兑续接只有单元测试覆盖，**尚未在物理手机上完成实机验收**；上面的手势返回、刷新恢复和日志证据仍需按测试机流程逐项读回。

Android 侧可核对的遥测事件包括 `widget_bootstrap_nonce_issued`、`widget_twa_launch_started`、`widget_twa_launch_prepare_failed`、`widget_bootstrap_callback_received`、`widget_bootstrap_callback_rejected`（带固定 `reason`）、`widget_bootstrap_callback_accepted` 和 `widget_refresh_succeeded`。回调事件带固定 `phase`（`owner-context`、`register`、`legacy` 或 `unknown`）；owner-context 也明确记录 received/accepted/rejected，不再只靠下一阶段推断。`widget_refresh_succeeded` 只表示本轮渲染已提交，同时记录 `bindingState`（如 `unbound`、`expired`、`recovery-required`、`bound`）和受限格式的 `summaryCode`；它不能单独作为绑定 ACTIVE 证据。

Edge 票据 issue 记录 `widget_ticket_issue_timing`，只包含阶段、结果、受限毫秒耗时（limits、IP/device 限额、device lookup、seal、总耗时），不输出设备/实例/用户 ID、ticket 值或 token。limits 只合并同一时刻正在进行的读取，不缓存已完成配置，避免配置回退后短暂放宽限额。Web 侧对应警告包括「改为等待用户显式回跳」「回跳失败，保留请求等待重试」和「bootstrap 失败」。服务端应能用该次请求对应的 `widget_bootstrap_receipts` 行确认 owner-context 是否真正重兑；没有 receipt 时不能把问题归到 finalize。

## 隐私和本地缓存

当前源码的隐私边界是明确的：

- widget 宿主持有的是限定小组件能力的 token，不是你的完整 Web 用户会话；
- 如果你没有显式开启小组件隐私模式，本地缓存会优先保留摘要正文，方便桌面直接显示；
- 如果你已经开启隐私模式，本地缓存会主动抹掉 Focus 标题、项目标题、Black Box 正文、Dock 任务标题等敏感明文，只保留计数和状态；
- widget 遥测日志会对 instanceId、taskId、entryId 一类标识做脱敏显示，而不是原样输出。

对共享桌面、会议投屏或容易被旁人看到的手机，用户可以这样验证隐私模式是否生效：刷新后，小组件应更偏向显示计数、状态和简化标题，而不是完整任务正文或 Black Box 文本。
### 导出诊断

当小组件因为当前账号还有待核对动作（`needs-review`）或旧绑定代际（`retired-owner`）而保留无法自动结算的证据时，右上角会出现低频「导出诊断」图标；没有这类证据时不会显示。

- 只导出当前绑定账号与代际的证据摘要：操作编号、状态、组件/实例标识、错误和时间。
- 历史证据按当前账号与代际分页流式导出，不会一次加载整段归档；同一 operation 的不同事件按 eventId 和 source 保留。
- 导出 JSON 按页写入，不再维护全量事件去重集合；归档索引仍会一次载入，因此总内存仍随索引规模增长。
- 归档段损坏时仍导出健康事件或 corruption-only 摘要，并在文件中标记 partial；界面会提示部分证据可能缺失。
- 不包含小组件 token、设备密钥或推送凭据，也不会自动上传；点按后只打开系统分享面板，由你选择接收方。
- 图标保持低视觉权重，但实际点击区域至少 44dp；紧凑尺寸和首次绑定状态页也提供同一入口。证据出现或消失会触发组件结构更新，不需要重新放置组件。
- 文件写入应用缓存目录，超过 24 小时会在应用启动或小组件刷新时清理；切换账号或重新绑定后不会分享旧账号内容。
- 应用私有的支持日志文件与这个用户导出是两回事；需要发给支持时，优先使用「导出诊断」。

## 失败动作的本地证据

小组件动作如果在当前绑定代际内无法确认，会作为诊断证据保留在应用私有目录，不会自动重放，也不会挤占新的待同步动作。热队列只保留可重放动作和最近历史；长期证据供支持人员排查时读取，属于本地证据，不是云备份。清理应用数据会同时失去这些本地证据。
## 仅运维支持需要处理的边界

开发包诊断读取：仅 debug 构建可通过 `adb shell run-as app.nanoflow.twa.synthetic cat cache/widget_evidence/<uuid>.json` 读取该调试包自己的精确证据文件；`run-as` 只适用于 debuggable 包且路径限定在 app cache。不要提供或执行用户凭据、token、正式包或其他应用目录的通用读取命令。

下面这些属于支持或运维边界，不建议普通用户自行操作：

| 边界 | 说明 |
| --- | --- |
| 强制刷新广播 | `app.nanoflow.twa.widget.ACTION_FORCE_REFRESH` 是 ADB / FCM / 支持排障路径，普通用户可点中、大尺寸组件的同步状态 |
| bootstrap 回调协议 | `nanoflow-widget://bootstrap` 和对应的 `intent://...;package=app.nanoflow.twa;end` 只用于宿主和 Web 之间的回跳 |
| 批量吊销绑定 | Web 侧 `WidgetBindingService` 有 revoke-all 清理路径，适合账号切换或支持排障，不是日常用户操作 |
| live push 能力 | 宿主端已经有 FCM 相关代码和退化路径，但“线上 dirty push 一定已打通”需要单独验服务端和构建配置 |
| 系统级后台限制 | MIUI / HyperOS 一类 ROM 的自启动、后台冻结和省电策略属于系统层行为，应用无法直接替用户修改 |
| 离线合成分享验收 | 仅 debug 构建的隔离包（`app.nanoflow.twa.synthetic`）可注入合成 owner/证据并打开分享面板；不写远端、不碰真实账号，验收后立即卸载 |

## 2026-12-29 尺寸档位与跨通道刷新

Android 12 及以上会优先用启动器当前分配的 `OPTION_APPWIDGET_MIN_WIDTH` 与 `OPTION_APPWIDGET_MIN_HEIGHT` 选择小组件尺寸档位，因此放置、缩放和旋转后应跟随当前边界重新布局。可缩放尺寸目录只在当前边界缺失时作为保守回退，不再把所有可用尺寸中的最小值当作当前尺寸。旧版启动器仍使用兼容的宽高路径和最后一次有效档位；尺寸边界不完整时不要据此判定档位已生效。

Focus 的开始和结束更新使用由账号、会话和阶段组成的稳定语义事件 ID。PWA 直连通知与 FCM 重投即使来自不同传输通道，也只应产生一次业务通知；普通任务通知、会话切换和其他事件继续使用各自的传输 ID，不能为了去重把所有通知合并。该语义 ID 最长接受 256 个字符，旧 Android 客户端仍可处理。

部署时先应用语义去重数据库迁移，再部署 `widget-notify`，最后验证重复响应的结算、活跃绑定摘要和 Focus 双向同步。迁移先行的原因是旧函数不会写新列，而新函数依赖该列和唯一约束；不要先部署新函数再补数据库。

## 下一步

- 继续看 Focus 行为：[Focus 专注模式](04-focus-mode.md)。
- 继续看同步与冲突：[同步与冲突处理](../03-data-sync-safety/02-sync-and-conflicts.md)。
- 需要运维云端路径时，再看 [Edge Functions](../04-deploy-operate/03-edge-functions.md) 和 [Supabase 运维](../04-deploy-operate/02-supabase-operations.md)。

## 外部链接与操作安全

从外部链接进入时，应用只导航到对应界面。旧的 Gate 已读/完成链接会打开专注工具，实际状态变更仍由你在界面或桌面组件上点按。系统会拒绝其他普通 App 伪造的小组件广播；这不影响正常的系统组件生命周期和宿主创建的点击动作。

## 候选实机验收：主空间

> 本节是候选验收流程；不代表已上线，也不代表已经绑定通过。

使用 Android 主空间（user 0）的专用测试机。先用 `adb devices -l` 核对序列号。如果实际使用非默认 ADB 端口，以同一端口读取设备和启动 scrcpy，并确认 ARTEMIS 诊断也指向该端口。按顺序执行，并在每一步读回状态：

1. 在主空间桌面长按空白处，选择「小部件」。在 HyperOS 上进入「安卓小部件 → NanoFlow Android Host」，点选预览并确认放置。核对系统分配了新实例，旧实例仍在。
2. 点按新组件，用测试账号登录。先完成账号确认回跳，再完成注册回跳。记录两个阶段的原生接受事件，按新实例核对服务端回执和活动绑定。
3. 回到桌面核对首份摘要，再点新组件顶部的同步状态。按实例确认摘要请求、渲染及更新时间，防止误把其他组件的刷新记到新实例。
4. 用同一个 Focus 会话做双向验收。通过会话 ID 核对两端目标，组件选择器显示的开始时间可辅助定位。网页打开项目或任务后可能保留网页原有的专注会话。确认两端会话一致后，从网页切换前台任务和设置等待，再从桌面操作并回网页核对。用另一个开放会话验证切换后旧卡片动作会被拒绝。
   - 网页 Focus 顶栏显示「同步错误」时，点按进入队列。先导出完整恢复包，再核对每条操作。验收恢复时检查归档保留了原始操作，并比对本机及云端的会话版本。
   - 小组件没有推送令牌时，点桌面组件顶部的「刚刚」或同步时间主动拉取。手动刷新和 FCM 自动推送分别记录。
5. 断网执行一个测试动作，确认动作已经进入本地队列。恢复网络后先不点刷新，按原操作 ID 核对自动补传耗时、本地完成状态、一条云端回执和一次业务效果。手动刷新补传另行记录。
6. 在平板和手机上分别测试横向和纵向调整，再检查横竖屏和放大字体。HyperOS 主空间长按组件后，点「尺寸调节」，从蓝色边框的菱形手柄拖动，松手后点桌面空白处收起边框。录屏检查重排、控件命中和文字裁切。前后读回桌面组件边界及实例 ID。只有边界确实变化、实例保持一致且内容仍可用，才记为通过。

通过 ADB 复测缩放时，用当前方向的原始截图确定触点，使用缩略图时按原始宽高换算坐标。对照前后的桌面层级边界，并按实例 ID 查 `widget_instance_resized`。如果边界未变且没有回调，先排查启动器手势和桌面网格。若边界已变，核对回调后的尺寸档位和按钮命中。

逐项记录界面结果和数据读回。配对候选已在平板验证实例 396 的登录、两次回跳、活动绑定和首次摘要。另一次验收中，PWA 原页断网创建备选任务并在恢复网络后自动提交，已有实例 326 读取同一会话并将 15 分钟等待写回 PWA。推送、拖动缩放、手机、跨设备和清零后首装仍需独立验收。测试结束后恢复网络、旋转和字体设置。验收候选期间保留原有组件和本地证据。

### 模拟首次安装

原设备通过上面的业务验收后，才在专用测试机执行这轮测试。

1. 先保存现有实例 ID、绑定和待补传状态。确认测试动作已结算，或已保存可恢复的待补传证据。
2. 在主空间桌面逐个移除 NanoFlow 及其验收包的小组件。用 ADB 核对所有 NanoFlow provider 在主空间的实际实例数为零。
3. NanoFlow 通过浏览器使用和安装 PWA。安卓小组件验收使用仓库 `android/` 中的 TWA 宿主。按目标 Web 环境构建测试 APK，记录源码版本、包名、版本、签名和 SHA-256，再用 ADB 在专用测试机安装并拉回核对。模拟首次设置需要新的宿主绑定身份和未登录的同源浏览器会话。只重加组件并复用原浏览器登录的场景记为已有会话续接。
4. 从系统小组件选择器新建实例，用测试账号登录。核对账号确认和注册两次回跳都进入本次安装的包，并按新实例 ID 读回一份活动绑定和首份摘要。
5. 重开宿主并刷新摘要，按前文步骤复核主任务、等待、离线补传及缩放。保留结果截图、回执和实例读回。浏览器的 PWA 安装、启动和版本刷新按网页入口单独验收。

如果要保留 Chrome 中的现有 NanoFlow 会话，可以先用一个已允许的独立 USB 回环测试源演练。提前核对 Edge 对该源的预检响应，并确认 Web 回跳的包名与 APK 一致。创建组件后，先从页面确认测试源确实处于未登录状态，再开始登录和回跳。回环演练可以验证绑定业务，正式浏览器 PWA 的安装和 TWA 站点关联仍按正式站点核验。

在仓库根目录执行以下命令生成本地测试包。将网址、项目地址和序列号换成该轮记录的验收目标。复核签名后才安装。首次安装前须读回包与测试浏览器会话的初始状态。

```powershell
$testOrigin = 'https://preview.example.invalid'
$testSupabase = 'https://<验收项目>.supabase.co'
$testDeviceSerial = '替换为 adb devices -l 显示的序列号'
.\android\gradlew.bat -p android :app:assembleDebug "-Pnanoflow.webOrigin=$testOrigin" "-Pnanoflow.supabaseUrl=$testSupabase"
adb devices -l
Get-FileHash android/app/build/outputs/apk/debug/app-debug.apk -Algorithm SHA256
apksigner verify --print-certs android/app/build/outputs/apk/debug/app-debug.apk
adb -s $testDeviceSerial install --user 0 android/app/build/outputs/apk/debug/app-debug.apk
```

`apksigner` 位于 Android SDK 的 build-tools 目录。验收站点的 `/.well-known/assetlinks.json` 应包含实际包名和签名证书指纹。安装后用 `adb shell pm path` 查包路径，拉回设备上的 `base.apk` 并核对 SHA-256。

### 初始化参数与回跳的安全时序

从桌面小组件进入时，启动参数会先保留在当前页面，直到当前账号已就绪，并且绑定请求已经写入本地存储、读回内容与当前请求一致。登录未完成、账号切换、存储不可用或读回不一致时不会清掉唯一的启动参数，页面重新加载后可以再次尝试。

确认写入后才会清理启动参数；清理期间如果路由已经改变，旧的清理任务会放弃导航，不覆盖用户当前页面。小组件回跳卡片显示在 Gate 之上，返回按钮只负责发起宿主回跳，不会替用户完成 Gate 条目。

HTTP 成功只代表服务端已经返回可验证的回跳结果，不代表 Chrome 已经离开页面。此时页面会保留这份 owner 绑定的待回跳请求，并继续显示回跳卡片，直到用户点「返回小组件」「兼容模式回跳」或「暂时留在当前页面」。

- 点按前后刷新页面：都会重新校验当前账号、请求 scope 和 5 分钟 ticket；一致且服务端仍能幂等重兑时，回跳卡片会再次出现。
- ticket 过期、账号变化或 scope 不一致：回跳请求被拒绝并回到 setup，需要重新点桌面组件。
- 点「暂时留在当前页面」：显式清理这次待回跳请求，之后要重新点组件。
- 点按返回不会清掉请求：无论 location.assign 是否抛错，页面都不假设已经送达；请求会保留到显式「暂时留在当前页面」、ticket 过期或账号失配，或下一次可信 phase 捕获替换。

摘要响应缺少版本号、格式错误或版本回退时，组件会保留已有摘要并重试。新组件收到并显示可用的云端摘要后，才会清除本次绑定的待刷新记录。重新绑定期间，先前的刷新即使迟到，也无法清除新的待刷新记录。

### 验证移除后立即重加

在测试机上保留另一个已绑定的 NanoFlow 小组件。移除目标组件后立即重加并完成绑定，等旧移除请求结算后，再刷新或触发两份摘要。确认新组件仍有摘要并能收到更新，旁边的小组件也能继续刷新。验收记录应把新注册、旧请求结算和两份摘要的读回关联起来。

新版宿主通过注册回跳保存本次安装标识。服务端根据该标识结算移除。桌面条目翻页、已读、完成和 Focus 离线补传也会核对操作来源。安装标识不匹配的旧操作会停止补传并保留记录。已绑定的旧实例在下一次新版注册完成后启用保护。小组件安装或升级按数据库迁移、Edge Functions、网页和 APK 的顺序验证，避免不同版本之间的回跳字段不匹配。

### 票据请求的诊断读回

后续候选会在普通工作区启动前分流小组件初始化，仅打开会话确认与回跳界面。新的固定初始化会话与普通工作区、旧初始化会话分开；旧页及其未保存保护继续保留。该入口仍须通过重复启动、注册回调与实例状态的实机核验，不能仅凭页面打开判为绑定成功。

支持人员可按一次请求的 `attemptId` 关联 `widget_ticket_transport_stage`，同时核对 `phase`（确认账号或注册）、HTTP 状态、响应字节数和失败前的最后阶段。`attemptId` 是本机临时诊断编号，不会成为请求参数。日志不记录请求地址、正文、响应内容、凭据或异常原文。

请求已发送但未收到响应头时，应保留现场，区分网络等待与宿主回跳；HTTP 200 也不能单独证明回调已送达。仍须看到 `widget_bootstrap_callback_accepted` 和当前实例状态读回，才能把绑定步骤记为通过。此诊断增强不改变请求超时或重试策略。
