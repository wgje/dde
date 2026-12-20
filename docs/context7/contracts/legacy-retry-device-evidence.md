---
title: Legacy Retry Device Evidence Contract
status: canonical
audience: ai-agent, maintainer, operator
last_verified: 2026-12-16
source_paths:
  - src/services/legacy-retry-review-backup.helpers.ts
  - src/services/data-safety-package.ts
  - src/services/action-queue-escape-export.helpers.ts
  - src/app/core/services/sync/retry-queue-legacy-review.service.ts
  - src/services/local-backup-ui-restore-stage.service.ts
  - src/services/local-backup-ui-restore-stage-snapshots.ts
  - supabase/functions/_shared/backup-utils.ts
  - src/app/shared/modals/dashboard-modal.component.html
---

# Legacy Retry Device Evidence Contract

本页定义 RetryQueue legacy review 中 unknown-owner（无法归属到当前账号）记录的设备证据契约。这类记录的原始字节既不能当成当前账号数据，也不能被静默丢弃；本契约只提供“可导出、可解释、恢复时保留”的只读通道。

## 适用范围

- 触发对象：`nanoflow.retry-queue.legacy-review.<owner>` 中按哨兵 owner `__legacy_unknown__` 落盘的隔离记录。
- 不覆盖：当前 owner 的 `legacyRetryReview` 正常恢复包；那条路径仍走 [../sync-offline.md](../sync-offline.md) 与 [sync-contract.md](sync-contract.md) 的 owner 校验。
- 结论先行：设备证据不是恢复授权，也不是重放授权。

## 数据位置

| 位置 | 键 / 字段 | 说明 |
| --- | --- | --- |
| unknown-owner 隔离区 | `ownerScopedLegacyRetryReviewStorageKey('__legacy_unknown__')`（前缀 `nanoflow.retry-queue.legacy-review.`） | 原始字节，写入方不按当前账号改写 owner |
| 设备归档 | `nanoflow.retry-queue.legacy-review-device-archive` | 只追加的历史证据，恢复时写入 |
| 逃生导出 | `legacyRetryReviewDeviceRecovery` | 设备证据包，`scope: inspect-only-device` |
| 完整备份包 | `localState.legacyRetryReviewDevice` | 可选字段，旧包没有该字段仍然兼容 |
| 云端共享类型 | `BackupLocalState.legacyRetryReviewDevice?: unknown` | Edge Function 只透传，不做 owner 归属或重放 |

## 设备证据包（schemaVersion 1）

```json
{
  "schemaVersion": 1,
  "scope": "inspect-only-device",
  "capturedAt": "<ISO-8601>",
  "coverage": "complete | blocked",
  "verifiedAbsent": false,
  "foreignEvidenceCount": 0,
  "snapshots": [
    {
      "ownerUserId": "__legacy_unknown__",
      "kind": "review",
      "rawValue": "<原始字节>",
      "state": "parsed | damaged"
    }
  ]
}
```

- `rawValue` 逐字保留原始字符串；`state: damaged` 表示无法按 legacy review 形状解析，仍然必须导出。
- `coverage: blocked` 只表示设备归档本身损坏或 schema 不可读，不阻断当前隔离区原始字节的导出。
- `foreignEvidenceCount` 必须为 `0`；证据包不允许携带其他 owner 的材料。
- `verifiedAbsent` 与 `snapshots` 必须自洽，矛盾时整体拒绝。

## 设备归档（schemaVersion 1）

```json
{
  "schemaVersion": 1,
  "scope": "inspect-only-device",
  "updatedAt": "<ISO-8601>",
  "entries": [
    { "capturedAt": "<ISO-8601>", "reason": "restore", "snapshots": [] }
  ]
}
```

- 只追加：同一 `snapshots` 摘要重复导入返回 `{ appended: false }`，不重写时间戳、不裁掉旧条目。
- 归档条目的 `snapshots` 与导出包同形，owner 仍固定为 `__legacy_unknown__`。
- 归档损坏或 schema 不符时，读取方把 `coverage` 判为 `blocked`，并保留原字节供诊断。

## 导出与恢复语义

1. 导出：`exportLegacyRetryReviewDeviceEvidenceJson()` 序列化证据包；导出不写库、不改 owner、不产生待同步动作。
2. 恢复：`restoreLegacyRetryReviewDeviceEvidence(localState.legacyRetryReviewDevice)` 只把快照追加进设备归档，返回 `{ appended, totalSnapshots }`；传入 `undefined` 表示旧包没有设备证据，归档保持不动。
3. 归档回写：`restoreLegacyRetryReviewDeviceArchiveStorageValue(value)` 在 `null` 时删除归档键，否则先按归档 schema 校验再写入；校验失败抛错让上层 fail-closed。
4. 本地恢复阶段快照 `schemaVersion = 4` 要求 `legacyReviewDeviceArchiveLocalStorageValue` 为可空字符串，解码时用归档 parser 复核；失败映射为 `invalidSlot('retryQueue')`，不降级成“没有证据”。`schemaVersion` 2/3 的旧快照继续兼容。

## UI 入口

- 同步面板（`dashboard-modal`）在存在设备证据时渲染一行 `data-testid="legacy-device-review-row"`：标签「本机旧记录」加按钮「导出」/「导出中…」。
- `exportable === false` 或正在导出时按钮禁用；无证据时整行不渲染；不提供归档、重放或同步操作。
- `getLegacyDeviceReviewState()` 只返回 `{ present, recordCount, archivedEvidenceCount, exportable, coverage, damaged }`，不返回任何 payload；读取异常时返回 `present:false, coverage:'blocked', exportable:false`，界面按“无证据”处理。

## 不变量

| ID | 不变量 |
| --- | --- |
| LRD-001 | unknown-owner 原始字节逐字保留，损坏数据同样保留。 |
| LRD-002 | 设备证据不改变 owner、不进入 replay、不触发同步或待同步计数。 |
| LRD-003 | 设备归档只追加，重复导入幂等，不覆盖历史条目。 |
| LRD-004 | 归档损坏只影响 `coverage`，不影响当前隔离区导出。 |
| LRD-005 | 缺少设备证据字段的旧包保持可用，不要求补齐新字段。 |
| LRD-006 | 状态读取只暴露存在性与计数，不暴露 payload。 |

## 验证入口

```bash
npm run docs:context7:validate
npm run quality:guard:context7-coupled
npm run quality:guard:human-docs-coupled
```

回归重点：unknown-owner 导出不产生待同步动作、归档损坏仍可导出、stage v4 解码 fail-closed、旧包（无 `legacyRetryReviewDevice`）可恢复。