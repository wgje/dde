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

## Queue completion semantics

A queue pass is not a cloud-sync acknowledgement. The retry runner reports the
examined count, confirmed remote success count, remaining durable items, and a
blocked reason. A pass may end because of offline state, a circuit gate,
writer-lease contention, persistence uncertainty, unknown-outcome
reconciliation, a suspended browser window, or an unavailable processor.
Those states stay explainable and exportable; local queue items are retained
until durable settlement.

Key architecture pages:

- [../sync-offline.md](../sync-offline.md)
- [../contracts/sync-contract.md](../contracts/sync-contract.md)
- [../contracts/legacy-retry-device-evidence.md](../contracts/legacy-retry-device-evidence.md)
- [../adr/0002-offline-first-lww-sync.md](../adr/0002-offline-first-lww-sync.md)
