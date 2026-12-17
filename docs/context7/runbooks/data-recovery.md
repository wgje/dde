---
title: Data Recovery Runbook
status: canonical
audience: ai-agent, maintainer, operator
last_verified: 2026-12-16
source_paths:
  - src/app/core/state/store-persistence.service.ts
  - src/services/disaster-backup*.ts
  - src/services/import*.ts
  - src/services/export*.ts
  - src/services/legacy-retry-review-backup.helpers.ts
  - src/services/indexeddb-health*.ts
  - src/config/sync.config.ts
---

# Data Recovery Runbook

Use this runbook when a user reports missing tasks, failed imports, corrupted local storage, rejected cloud writes, or attachment drift.

## Recovery Priority

Preserve user data before cleaning state.

Priority order:

1. stop destructive retries
2. identify current local snapshot
3. identify cloud state
4. identify exported backups or local fallback
5. isolate rejected data
6. recover into a project copy where possible
7. only then clean stale state

## Recovery Sources

| Source | Location | Use when |
| --- | --- | --- |
| IndexedDB project snapshot | browser storage | normal local recovery |
| localStorage fallback | `nanoflow.idb-fallback.<projectId>` | IndexedDB write verification failed |
| JSON export | user file | project structure recovery |
| attachment ZIP | user file | file recovery |
| rejected-data isolation | IndexedDB key from permission-denied config | RLS/auth rejected offline edits |
| Supabase cloud | projects/tasks/connections rows | remote source of truth |
| tombstones | task/connection tombstone tables | deletion reconciliation |
| disaster backup | disaster backup services | emergency recovery |

## Missing Task Triage

Ask:

- Was the task deleted, archived, or completed?
- Is it in trash or archived recovery UI?
- Was the device offline?
- Did the user switch accounts?
- Was there an import, migration, or sync conflict?
- Does cloud have a tombstone?
- Does local IndexedDB have the task?

## IndexedDB Corruption

Relevant config:

- `INDEXEDDB_HEALTH_CONFIG.CHECK_ON_INIT = true`
- `INDEXEDDB_HEALTH_CONFIG.ON_CORRUPTION = 'prompt-recovery'`

Expected behavior:

- detect corrupted records
- avoid crashing runtime with invalid cached data
- prompt or recover through cloud where possible
- preserve fallback snapshots when available

## Permission Denied Recovery

Relevant config:

- `PERMISSION_DENIED_CONFIG.ON_PERMISSION_DENIED = 'isolate-and-notify'`
- retention: 7 days
- max isolate size: 10 MB
- emergency export: enabled

If RLS rejects offline edits:

1. isolate rejected payload
2. notify user
3. offer export/copy/retry where supported
4. do not silently drop data

## Attachment Recovery

Check:

- task attachment metadata
- storage object path
- signed URL freshness
- scan metadata
- deleted attachment state
- attachment ZIP export/import availability

Do not treat missing signed URL as missing file; signed URLs expire.

## Import Recovery

Relevant services:

- `import.service.ts`
- `import-file-validation.helpers.ts`
- `import-preview.helpers.ts`
- `import-execution.helpers.ts`
- `import-backup-conversion.helpers.ts`

Checklist:

1. validate file format
2. preview imported structure
3. preserve client IDs
4. avoid destructive merge by default
5. verify task and connection counts
6. save recovered project locally before cloud push

## Unknown-owner RetryQueue Evidence

When the RetryQueue quarantines records for an owner the current account cannot claim, the bytes stay on the device under the sentinel owner `__legacy_unknown__`. Do not delete them and do not relabel them as the signed-in user.

Inspect-only path:

1. Open the dashboard sync panel and look for the 本机旧记录 row (`legacy-device-review-row`). It appears only when evidence exists.
2. Export it explicitly; the file is a device evidence package (`scope: inspect-only-device`), not a recovery package.
3. When restoring a complete backup that carries `localState.legacyRetryReviewDevice`, the restore stage appends the snapshots to `nanoflow.retry-queue.legacy-review-device-archive` and leaves the active quarantine key, owner, queue and pending actions untouched.

Boundaries:

- A damaged or foreign-schema device archive reports `coverage: blocked` and must still export the raw bytes that remain.
- `schemaVersion: 4` stage snapshots require `legacyReviewDeviceArchiveLocalStorageValue`; invalid content fails closed as `invalidSlot('retryQueue')`.
- Packages without the field keep restoring; absence is not proof that the device held no evidence.

Contract: [../contracts/legacy-retry-device-evidence.md](../contracts/legacy-retry-device-evidence.md).
## Recovery Verification

### Strict restore boundaries

The IndexedDB adapter captures all five primary stores before replacing them.
Malformed rows, unsupported key paths, unknown database upgrades and an
unattributable owner block replacement; they are not filtered into a seemingly
valid rollback image. Input and owner scope are detached before asynchronous
preflight. A synchronous failure while scheduling clear/put aborts the whole
transaction so other connections cannot observe a committed empty table.

Marker acquisition failure must not remove another run's marker. Recovery
diagnostics retain the acquisition/cleanup outcome and distinguish uncertainty
from a successful rollback. Keep the original database and evidence exports
when strict restore cannot establish its preconditions.

Conflict settlement retains original fallback rows and records a versioned
SHA-256 acknowledgement instead of repeating entire payloads in marker keys.
Capacity exhaustion blocks settlement rather than deleting retained evidence.
Older marker formats remain readable. Automatic promotion alone does not
authorize removal of a concurrent fallback writer's data.

### Primary raw evidence

Primary evidence captures projects, tasks, connections, metadata and sync
cursors in one existing-database readonly cursor transaction. Each row carries
its physical primary key and observed object-store schema. Missing or unread
stores, aborts and wrong schemas are explicit coverage failures, not empty
tables. The device-scoped envelope has ownerProven=false and restorable=false;
retaining a foreign row does not attribute it to the exporting account.
Date and nonfinite numeric physical keys, including compound-key leaves, use
versioned descriptors so split JSON serialization preserves their types.
Complete backup also requires every captured physical entity ID to appear in
the fixed authoritative projection, with matching project assignment where
known. Extra/newer memory entities are allowed. Missing or ambiguous coverage
uses the typed raw-evidence exit instead of replacing memory with old rows.

The primary value codec is iterative. Ordinary JSON rows keep their shape;
special structured-clone values use a flat StructuredCloneGraph envelope with
reference IDs, preserving cycles/shared references, Map/Set entries, binary
buffers and view offsets, Blob/File bytes, dates and special scalars. Ordinary
object and Error accessors are inspected without invocation; exotic subclasses
and proxies are outside this guarantee. Per-row node, entry, depth and binary-byte budgets return
explicit partial evidence and paths when exhausted. Such a descriptor is an
inspection aid, never a complete replacement for the retained database bytes.
The generic raw-evidence serializer retains its independent rejection rules.
Raw download can serialize the already encoded primary graph separately when
the generic whole-package node budget is exceeded. Companion fields are then
encoded independently; unavailable fields carry omission markers and partial
reason codes. This is a per-row/per-field bound, not a global output-size bound.
Assembly uses object composition rather than string placeholders.

Minimum:

```bash
npm run docs:context7:validate
npm run test:run:services
```

If import/export changed:

```bash
npm run test:run:services -- --runInBand
```

If UI recovery changed:

```bash
npm run test:run:components
```

## Recovery Change Checklist

1. Prove no data path silently discards local user edits.
2. Prove deleted/archived state remains recoverable within retention.
3. Prove imports preserve IDs.
4. Prove cloud rejection has an isolation/export path.
5. Update [../contracts/sync-contract.md](../contracts/sync-contract.md) and [../contracts/security-contract.md](../contracts/security-contract.md) if semantics change.
