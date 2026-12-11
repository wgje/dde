# Android 小组件：ARTEMIS 实机验收

本指南用于 NanoFlow 测试机，不代替发布门禁。工具就绪、模型任务完成、小组件业务通过是三个不同结论。

## 测试边界与配置

- ARTEMIS 独立安装在 `D:\Tools\artemis`，本机运行配置在 `D:\Tools\artemis-local`；业务依赖不混入 Python 环境。
- 使用 **Pro** 执行多步骤小组件验收。模型经本机配置的路由提供；目录可达不等于模型任务成功。凭据只通过既有安全环境传入，不复制到本仓库、截图、日志或报告。
- 这是专用测试平板，允许辅助组件自动安装和保持唤醒；这些开关不能代替 USB 调试、USB 安装和系统无障碍授权。不要为了测试关闭所有系统保护。
- 首先调用 `mobile_diagnose(attempt_fix=false)`；认证异常才加 `verify_credentials=true`，截图/层级异常才加 `probe_device=true`。自动修复前检查设备是否被其他任务占用。
- 一台设备同一时刻只由一个操作任务控制。任务明确绑定 `device_serial`；有多台设备时不能猜目标。
- 副空间可以测试。每次记录当前 Android user、应用安装范围和 widget 的 user；主空间和副空间的桌面实例、登录与缓存不能混为一谈。不要在主空间删除已有实例来修副空间问题。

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
| 无推送环境 | 无有效推送 token 的测试环境绑定 | 注册 patch 省略 push_token，绑定成功；不依赖推送才能打开 |
| 打开与返回 | 点击摘要进入应用，再系统返回 | 正确任务或安全工作区；不误开别的账号/空间；无重复绑定 |
| 完成/等待/选择 | 对本轮合成任务执行一次操作 | 即时反馈与后台确认一致；重复投递幂等；其他实例不串状态 |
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

## 测试平板的完整使用方法（user 10 副空间）

本节用于专用测试平板，只针对当前测试空间和测试账号。主空间的实例、登录态和缓存不参与本轮结论。桌面已有实例先记录，本轮只新建一个实例并标记为 `T-<日期>-<序号>`，不删除、不复用旧实例。

### 0. 测试前准备和回执

1. 在平板上切到 **user 10 副空间**，确认当前页面是该空间桌面。不要让 ARTEMIS 自行切换空间。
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
6. 先运行 `mobile_diagnose(attempt_fix=false, device_serial="a472af56")`。只有诊断明确需要时才运行 `probe_device=true`；设备被其他任务占用就停止，不抢占。

### 1. 从 Launcher 创建小组件

1. 保持在 user 10 桌面，长按空白处，打开系统「小组件／添加小部件」入口。不同 Launcher 的文字可能不同。
2. 选择 **NanoFlow**，放置默认 `4 × 2` 尺寸。若系统先显示配置页，选择本轮测试账号并继续，不选主空间或旧实例。
3. 记录新分配的 `appWidgetId`、桌面位置和尺寸，并标记 `T-<日期>-<序号>`。截取创建后的首屏，确认新实例显示 setup/loading，而不是已有账号的旧摘要。
4. 若桌面已有 NanoFlow 实例，在 `dumpsys appwidget` 和截图里分别标记“既有”与“本轮新建”。

**创建通过条件**：新实例属于 user 10，host/provider 映射一致，初始无旧账号摘要，且没有改动其他实例。

### 2. 绑定测试账号

1. 只在 NanoFlow 应用/TWA 中用测试账号登录。密码、token 和回调 URL 不进入报告，也不发送给 ARTEMIS。
2. 从本轮新实例点按一次，等待宿主启动 NanoFlow。当前协议是短期 bootstrap ticket、Web 会话校验 owner context、原生固定 owner/nonce、register ticket、服务端原子注册、回调和摘要刷新。短票据不是长期设备密钥。
3. 返回桌面，等待一轮刷新，不要连续点按或在等待时删除组件。失败时保留现场，记录时间、实例标记、可见文案和当前测试账号。
4. 绑定通过必须同时具备：组件不再显示 `Widget 尚未连接`/`等待绑定`；实例、owner、nonce 映射可读回；摘要或明确的已连接状态可见；启动 URL 不含长期 secret 或 push token。
5. 没有 FCM token 时也应完成绑定。推送只影响刷新速度，不能成为首次绑定前置条件。

### 3. 响应、刷新和连通性

使用一个隔离的合成任务，先记录预期状态，每项只操作一次：

| 检查 | 平板操作 | 必须读回 |
| --- | --- | --- |
| 打开 | 点摘要或整卡 | 进入正确项目/任务；返回桌面不产生第二次绑定 |
| Gate | 点一次「已读」或「完成」 | 本地先反馈，随后服务端确认；失败有可解释提示 |
| Focus/Dock | 点一个允许的槽位动作 | task/entry 与实例一致，其他实例不串状态 |
| 手动刷新 | 点刷新入口一次 | 记录前后摘要和时间；HTTP 200 单独不足以证明业务成功 |
| 尺寸 | 将本轮实例横向或纵向拉伸一次 | 布局按实际尺寸调整，无旧尺寸空白/裁切；随后读回摘要 |

在线连通性顺序为：在线刷新并记录摘要 → 在测试范围内短暂断网 → 刷新一次 → 恢复网络 → 刷新一次。断网期间可以保留有效摘要，但不能显示成最新云数据；恢复后确认只补一次，没有重复完成或重复注册。

跨设备时，在另一台测试设备只修改本轮合成任务，记录提交确认时间。分别记录本机桌面首次可见变化、手动刷新后的时间和服务端确认版本。对 FCM 可用、FCM 不可用和离线恢复分别记录延迟。旋转、缩放和连续点按前录屏，检查操作后的第一帧、最终布局和过程中是否出现旧内容回闪。只有一台设备时，跨设备延迟记为未测。

### 4. 过期、账号隔离和重建

每项作为独立场景。场景结束后先恢复 user 10 测试账号，再进入下一项：

- **过期**：在隔离服务条件下使 binding/token 过期。组件进入 setup/重新登录，旧 Focus、Parking、Black Box 正文不再显示。
- **账号切换**：A → B → A。B 期间不得显示 A 摘要；切回 A 时恢复或明确重绑，旧 owner 请求不得提交给 B。
- **多实例**：在 user 10 再建一个本轮实例，分别记录 instance/nonce，验证一个实例卡住不覆盖另一个实例。
- **删除重建**：只删除本轮新建实例，再添加新实例；只清理该实例生命周期状态，不卸载应用、不清业务数据、不删除既有实例。

### 5. ARTEMIS 任务和证据

业务轮使用 `model="Pro"`、`verification_level="checkpoints"`。任务描述写明 `device_serial=a472af56`、`Android user=10`、本轮实例标记、允许的合成任务、操作次数上限、禁止清数据/切空间/操作既有实例及失败即停条件。每分钟内至少一次调用 `mobile_manage_task(action="status")`；完成后检查 `mobile_inspect_trace`、`notes/output.md`、stdout 和 stderr。stderr 不存在就记录“文件不存在”，不能写“无错误”。

静态布局用截图验证，拖拽/回弹用录屏验证，绑定/动作/同步用实例和服务读回验证，证据不能互相替代。报告包含 serial、user、APK hash、Web/Supabase 目标、instance/appWidgetId、操作序列与逐项读回、截图/录屏路径、唤醒设置原值和恢复值、`productionWrites` 及未完成项。

### 6. 失败即停与恢复

设备 user 不是 10、实例归属不明、测试账号不符、按钮无反馈、出现来源不明的冲突、回调过期/重复、摘要 owner 不一致、候选版本/hash 不一致、恢复网络后出现重复写入时，立即停止当前任务，不连点、不删数据。保存现场截图与 trace，再在应用中核对当前会话和同步状态后决定能否重试。

结束时回到 user 10 桌面；如需删除，只删本轮新建实例。恢复网络与设备唤醒原值，再读回 `dumpsys appwidget`、`am get-current-user` 和 `stay_on_while_plugged_in`。任一恢复状态读不回来，验收保持 `HOLD/UNKNOWN`。

## 当前实测边界（2026-12-10）

- Pro 只读任务 `91e55763-3cb0-40c3-9124-70bd89d3bc49` 已完成：设备 `a472af56`、Android 16、user 10 副空间；单次屏幕识别成功，观察到至少 12 项，零输入事件、零小组件/业务数据修改。
- 当前桌面可见 NanoFlow 图标和既有小组件，但任务没有创建、绑定、点击或修改任何小组件；创建、绑定、响应、离线恢复、过期和账号切换仍是 `NOT_RUN`。
- 本流程是可执行方法，不是业务通过声明。每项须完成并有实例/服务读回后才可将矩阵项从 `NOT_RUN` 更新为 `PASS`。

## 2026-12-11 副空间连通性与候选安装

- ARTEMIS 诊断 5 项必需检查通过。辅助组件 v1.2.0 成功返回截图和 47 个界面元素。Pro trace `93c3d7fe-34b0-4d49-b78b-9773f87d1469` 完成一次只读观察，确认副空间桌面可见既有实例 8 的专注界面和常用动作。此任务关闭了自动终审，完成结论取自截图、笔记与 ADB 读回。
- Pro trace `6025f47d-8d12-4f8c-827c-b7c8f1b24771` 开启终审后完成，桌面小组件可见性一项通过，失败及不确定均为 0。`stdout.log` 记录终审结果，本次未生成 `stderr.log`。检查范围为既有实例的只读画面。
- 独立布局测试包 `app.nanoflow.widgetlab` 已构建。当前 SHA-256 为 `fd67e2924d743211b99efc9efa77ebd163c80cfc5b79aae303764b12f558713e`，APK 无 `INTERNET` 权限、版本 `0.1.2 / code 5`，只包含本地合成样例。它只能验证 Launcher 展示和尺寸交互，不能作为真实绑定、云同步或离线补传的通过证据。
- 定向安装到 user 10 时，HyperOS 返回 `INSTALL_FAILED_USER_RESTRICTED: Install canceled by user`；系统安装确认 Activity 运行在主空间 user 0，而当前操作空间是 user 10，候选包仍未安装。副空间现有 NanoFlow 仍为 `0.1.2 / code 3`。
- 原生宿主回归当前为 `58 suites / 429 tests / 408 widget tests`，0 failures / 0 errors / 0 skipped。真实新建、绑定、动作同步、离线补传、手机适配、平板缩放、动画和跨设备延迟仍为 `NOT_RUN` 或 `UNKNOWN`。
- 当前 ARTEMIS 必需检查 5/5 通过；可选 `scrcpy` 未安装，因此拖拽/阻尼/动画录屏证据暂不可用。只有一台设备，跨设备延迟保持 `UNKNOWN`。
### HyperOS 多用户安装顺序

布局包安装确认由主空间承接，不能在 user 10 副空间等待弹窗：

1. 在平板切到主空间，确认 `adb shell am get-current-user` 为 `0`。
2. 从主空间发起 `adb -P 5038 -s a472af56 install -r --user 10 <apk>`，在主空间确认系统安装弹窗。
3. 读回 `pm list packages --user 10` 和 `dumpsys package app.nanoflow.widgetlab`，确认包已属于 user 10。
4. 切回 user 10，再从 Launcher 创建本轮新实例；只记录新 `appWidgetId`，不触碰 user 0 的既有实例。
5. 真实全链必须改用带网络和 production bootstrap 的宿主候选；`widgetlab` 只做布局/Launcher 验收。

如果没有主空间确认弹窗，停止重试并保留 `INSTALL_FAILED_USER_RESTRICTED` 现场，不清数据、不卸载既有应用。
