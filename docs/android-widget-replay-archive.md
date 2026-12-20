# Android 小组件重放证据归档

## 目的

小组件的 `needs-review` 与 `retired-owner` 事件是永久诊断证据，不应无限占用 DataStore 热 journal，也不应因容量上限被截断或丢弃。

本归档把永久证据从热 journal 移到 `noBackupFilesDir/widget-replay-archive/v1/`，热 journal 只保留可重放事件和最近 64 条终态历史。归档事件永不参与自动重放。

## 目录与文件

```text
noBackupFilesDir/
  widget-replay-archive/v1/
    index.json
    segment-00000001.json
    segment-00000002.json
    quarantine/
      segment-00000002.json-<time>-<suffix>.corrupt
      index.json-<time>-<suffix>.corrupt
      legacy-archive-<time>-<suffix>.corrupt.json
      temp-<name>.tmp-<suffix>-<time>-<suffix>.corrupt
```

- `segment-*.json`：不可变事件段，每段最多 256 条；写入后不再修改。
- `index.json`：可从 segment 目录重建的派生索引，记录每段事件 ID、字节数和 SHA-256。
- `quarantine/`：无法读取或校验失败的原始字节。生产代码只移动，不删除。
- `*.tmp-*`：发布前临时文件。启动恢复时，目标不存在且内容可解码则提升为正式文件；否则移入 `quarantine/`，不会直接删除唯一副本。

## 不变量

1. **热 journal 先保留，归档成功后才移除。** 归档追加、索引发布或读回校验任一失败都会抛出异常，调用方不得从事务 journal 删除该事件。
2. **segment 不可变。** 新事件只写新段；索引可重建，掉电最多留下可恢复的孤儿段或临时文件。
3. **索引与目录集合核对。** 即使旧索引非空，只要目录中存在索引未列出的合法孤儿段，就重建索引，不会漏掉已 fsync 的段。
4. **进程级串行发布。** 同一 Android 进程内所有 archive store 实例共享一把进程级 Mutex。当前 Manifest 没有为小组件组件声明独立进程。
5. **损坏 fail-closed。** 首次读取损坏段会保留原始字节到 `quarantine/` 并抛出 `NanoflowWidgetReplayArchiveCorruptException`；不会悄悄返回缩小后的归档并据此移除热事件。下一次读取可从剩余合法段重建索引。
6. **写入读回校验。** 所有文件先写临时文件并 `fsync`，发布后读回比较字节；不匹配即失败。发布失败时临时文件保留，供下一次恢复。
7. **按 eventId 幂等。** 崩溃窗口造成的 journal/archive 重复在读取投影时按 eventId 去重，live 优先。

## 读取接口

`NanoflowWidgetReplayStore`：

- `readLive()`：仅热 journal。自动重放、pending 判断和 WorkManager 调度必须使用此接口，不得扫描归档。
- `read()`：热 journal + 归档的诊断投影，按 eventId 去重。
- `readEvidenceSnapshot()`：返回 `live` 与 `archive` 两组；`archive` 已排除 live 中同 ID 事件，供诊断导出与 PR133 当前 owner/generation 过滤使用。
- `readArchivePage(ownerDeviceId, bindingGeneration, cursor, limit)`：有界分页读取，按 owner/generation 过滤；`limit` 上限 200。
- `readArchive()`：完整归档读取，仅用于诊断/测试，不是热路径。

`NanoflowWidgetStore.readDurableReplayEvents()` 使用 `readLive()`，不会因归档增长而增加重放扫描成本。

## 恢复与运维

- 索引缺失、为空或与目录不一致：自动重建；孤儿 segment 会被纳入。
- 临时文件：目标缺失且可解码时自动提升；否则移入 `quarantine/`。
- 损坏段：首次读取失败并隔离；原始字节保留。确认可接受后，下一次读取会重建索引并跳过已隔离文件。
- 旧 `replay.durableArchive` DataStore 字符串：迁移到文件归档成功后才删除；解码失败时先隔离原始字符串再删除。
- 禁止通过清空 `noBackupFilesDir`、删除 `quarantine/` 或截断热 journal 来“修复”容量问题。

## 验证

```powershell
cd android
.\gradlew.bat :app:testDebugUnitTest `
  --tests "app.nanoflow.host.NanoflowWidgetDurableReplayTest" `
  --tests "app.nanoflow.host.NanoflowWidgetReplayArchiveTest" `
  "-Pnanoflow.supabaseUrl=https://fkhihclpghmmtbbywvoj.supabase.co"
```

覆盖：分段分页、索引重建、非空旧索引外的孤儿段、损坏隔离与 fail-closed、临时文件提升、跨实例串行发布、live/archive 崩溃窗口去重。

## 边界

- 本归档是本地诊断证据，不是云端备份，也不证明生产同步、真实 WorkManager 或跨设备时延已通过。
- 当前只有单 Android 进程；若未来为小组件组件声明 `android:process`，必须增加跨进程文件锁或改为单写者服务。