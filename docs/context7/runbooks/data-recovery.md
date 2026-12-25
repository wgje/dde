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
  - src/services/guards/unsaved-changes.guard.ts
  - src/services/indexeddb-health*.ts
  - src/services/legacy-retry-review-reconcile-evidence.ts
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

## Project Navigation With Pending Sync

An in-app project switch uses the local pending-edit flag to decide whether to
attempt a save and show a warning. Entries already waiting in the background queue
remain available for sync and export while the user navigates. A queued entry for
the same project cannot prove that a more recent edit was saved. If the save
attempt fails or times out while the edit still needs persistence, the guard
keeps the current project unless the user confirms leaving.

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

## BlackBox reconcile evidence

BlackBox legacy review observations are stored under the current owner key
nanoflow.retry-queue.legacy-review-reconcile-evidence.<owner>. Each observation
retains the local entry, the remote entry when readable, receipt identity/status,
decision, reason and stable digests. The overlay is inspect-only evidence; it is
not a queue and must never be replayed automatically.

Recovery order:

1. verify owner and auth fence;
2. reconcile receipt and remote row;
3. persist and read back the observation;
4. only then settle, queue a verified replay, or present a user-confirmed restore.

If persistence, readback, owner validation, or capacity checks fail, keep the
original legacy review bytes and do not enqueue or archive. Data Safety and
Disaster Backup exports include this owner-scoped overlay; restore merges equal
IDs idempotently and rejects same-ID content conflicts. A missing field in an
older backup remains compatible. The settings restore pre-image captures the
raw reconcile-evidence slot only when present and restores the exact bytes on
rollback; rollback does not normalize, replay, or delete observations.
## Recovery Verification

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
