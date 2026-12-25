---
title: Sync Architecture
status: canonical
audience: ai-agent, maintainer
last_verified: 2026-12-16
source_paths:
  - src/app/core/services/sync/
  - src/config/sync.config.ts
---

# Sync Architecture

NanoFlow sync is local-first and durability-first.

```text
local stores -> IndexedDB -> cloud push -> RetryQueue/isolation
cloud pull -> mapper -> LWW merge -> stores -> IndexedDB
```

## Task positions

With a committed task-only position mutation, the ActionQueue owns cloud replay. The recorder publishes the atomic local snapshot. It only records a legacy dirty change when another write still needs that path. The original action protects its fields while it is outstanding. The recorder also keeps the existing short field locks to protect the coordinates during acknowledgement and pull overlap. It schedules a whole-project save when the same mutation also changes project metadata or is not covered by durable task structure actions. Ending a drag batch groups undo history without scheduling a second project save. Attachment changes are detected from their persisted values, so a copied attachment array does not turn a position edit into a full task upsert. Attachment metadata changes with the same attachment ID still enter the outbox. If RetryQueue startup is held by an unconfirmed removal, a structural task update can enter the durable ActionQueue only after the current owner, the raw IndexedDB rows, the local mirror, and the in-memory view prove there is no competing retry. The pending removal and its original row are preserved, and an edit that overlaps that evidence remains blocked. A queue drain can continue with independent task updates after an exact task supersession is deferred. It retains the original item and holds dependent task mutations, unproven project batches, and structural work.

## Queue completion semantics

A queue pass is not a cloud-sync acknowledgement. The retry runner reports the
examined count, confirmed remote success count, remaining durable items, and a
blocked reason. A pass may end because of offline state, a circuit gate,
writer-lease contention, persistence uncertainty, unknown-outcome
reconciliation, a suspended browser window, or an unavailable processor.
Those states stay explainable and exportable; local queue items are retained
until durable settlement.

Conflict recovery is an explicit branch of this pipeline. A retained Focus
session is resolved only after same-owner remote evidence is read; keeping the
remote snapshot archives the local operation, while applying local creates a
new operation with a fresh LWW timestamp. Task replay identity conflicts retain
the failed action, candidate payloads, and remote task evidence. Recovery is
fail-closed for owner changes, ambiguous candidates, or payload drift.

Dashboard conflict decisions use a decision-basis fingerprint for stable UI
selection across equivalent re-captures, then use the full durable fingerprint
for the final compare-and-set write. Attempt timestamps and retry identifiers
alone do not clear a selection; entity, freshness, deletion-baseline, or remote
evidence changes require a new choice.

Key architecture pages:

- [../sync-offline.md](../sync-offline.md)
- [../contracts/sync-contract.md](../contracts/sync-contract.md)
- [../contracts/legacy-retry-device-evidence.md](../contracts/legacy-retry-device-evidence.md)
- [../adr/0002-offline-first-lww-sync.md](../adr/0002-offline-first-lww-sync.md)


Unknown outcome 对账成功的队列项在当前切片立即视为已处理，避免旧失败状态在持久删除前重复压住后续同项目操作；真正未知的项目继续 fail-closed。
