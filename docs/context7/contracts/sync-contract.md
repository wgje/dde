---
title: Sync Contract
status: canonical
audience: ai-agent, maintainer
last_verified: 2026-11-09
source_paths:
  - src/config/sync.config.ts
  - src/app/core/services/sync/
  - src/app/core/state/store-persistence.service.ts
  - src/services/conflict-*.ts
  - src/services/local-backup-ui-restore-*.ts
  - src/app/shared/modals/settings-modal/local-backup-ui.service.ts
---

# Sync Contract

This contract defines behavior that sync-related code must preserve.

## Invariant Summary

| ID | Invariant | Verification evidence |
| --- | --- | --- |
| SYNC-001 | Local writes update UI before cloud confirmation. | service/component tests for local mutation path |
| SYNC-002 | Failed remote writes enter a retry or isolation path. | retry queue tests, permission denied tests |
| SYNC-003 | LWW uses `updatedAt` / `updated_at`. | model, mapper, conflict tests |
| SYNC-004 | Soft deletes use `deletedAt` / `deleted_at` and tombstones. | tombstone tests |
| SYNC-005 | Task reads include `content`. | field selector tests or config audit |
| SYNC-006 | Project snapshots are verified after IndexedDB writes. | persistence tests |
| SYNC-007 | Retry queue overflow does not silently discard user work. | queue capacity tests |
| SYNC-008 | Permission denial isolates or exports rejected local data. | permission denied flow tests |
| SYNC-009 | Realtime is optional; polling is a valid fallback. | polling/realtime tests |
| SYNC-010 | Delta cursor advances from server-observed timestamps when enabled. | cursor tests |

## Local-First Write Contract

Required flow:

```text
user intent
  -> domain service
  -> concrete Signal store
  -> immediate UI state
  -> local persistence
  -> debounced cloud push
  -> retry/isolation on failure
```

Disallowed flow:

```text
user intent
  -> await cloud write
  -> then update UI
```

Exceptions must be explicit administrative flows and documented.

## Read Contract

Required flow:

```text
IndexedDB or local snapshot
  -> render usable UI
  -> background cloud refresh
  -> merge by revision and tombstones
  -> persist merged local state
```

Cold start should not require successful Supabase access for local-mode work.

## Conflict Contract

Conflict resolution is timestamp-based unless a feature implements a more specific merge.

Rules:

- Local and remote timestamps must be comparable before direct overwrite.
- If remote state is newer, direct push must not overwrite it silently.
- If a remote tombstone exists and local does not reflect deletion, treat it as a conflict or deletion signal.
- Clock uncertainty must not produce silent destructive overwrite.

## Field Selector Contract

Task selectors must include:

- `content`
- `attachments`
- `parking_meta`
- `attention_meta`
- planning fields
- `updated_at`
- `deleted_at`

Dropping fields is a data-loss risk.

## Tombstone Contract

Tombstones exist to prevent deleted entities from resurrecting.

Required behavior:

- deletion creates or observes tombstone state
- pulls process tombstones
- tombstones are retained for the configured retention window
- merge logic respects deleted state

## Retry Queue Contract

RetryQueue behavior:

- accepts failed writes
- deduplicates where appropriate
- preserves enough payload for replay or recovery
- handles capacity using durable-first strategy
- exposes terminal or rejected states when replay cannot proceed

Attachment replay fence tests wait for the observable upload-start call before
switching owner or releasing a deferred upload. This keeps the test aligned
with the asynchronous queue boundary while preserving the production fence:
after an owner change, the original owner's attachment bytes, task metadata,
retry handoff, and pending-upload removal remain untouched.

The task-row mapper contract test covers this rejection path.`n`nRemote task rows without a string content field are rejected before tombstone
materialization. They must not be normalized into an empty body, because that
would turn an incomplete response into visible data loss.

Connection replay keeps two retry paths explicit: the unfenced callback is named
`enqueueRetry`, while an ActionQueue replay fence uses
`ConnectionRetryEnqueueService.enqueueConnectionUpsertFromActionQueue()` and
the durable `RetryQueueService.commitConnectionReplay()` path. The callback
name does not change behavior; it prevents the durable ActionQueue contract
guard from confusing a retry callback with the legacy synchronous queue API.

ActionQueue processor tests run with shared Vitest modules in some matrix lanes.
Their harness reset must clear one-shot mock return queues for `findItemForOwner`
and `isQueueViewCurrent` before restoring the normal defaults. A stale one-shot
value must never change a later owner's retry payload or queue-view decision.
When a durable task processor lacks its required `QueueProcessorContext`, it
fails closed by returning `defer-retry` with `SYNC_TASK_WRITE_FAILED`; it must
not perform a remote write, acknowledge the action as synced, or move it to a
dead-letter terminal state.

## Local Backup Restore Contract

The settings restore is an owner-scoped transaction across local persistence layers. It must keep writers quiescent while stages run, preserve queue `operationId` values, and compensate in reverse stage order when a stage fails.

Terminal finalization verifies the QueueBackup result digest against a durable queue snapshot, then updates and reads back the current owner's local queue mirror while the restore journal and quiescence evidence remain. If this fails, the completed/finalizing marker is retained so startup recovery can retry after matching owner, journal, queue, and quiescence evidence expires. After finalization, the settings flow reloads ActionQueue and compares in-memory pending and dead-letter queues with durable read-back before reporting success; unknown or mismatched recovery evidence fails closed and remains available for diagnosis.

## Owner-private dual-source evidence hold (2026-12-16 candidate)

The dual-source hold bundle preserves the current owner's IndexedDB and localStorage queue rows separately. It is not a complete project recovery package, a live-queue reconciliation, or replay authorization. Foreign and unattributed payloads remain untouched at their original source; the bundle includes only exclusion counts and read coverage for them. Source read errors and size/count limits must fail closed rather than masquerade as an empty queue.

The lossless tagged codec preserves original operation IDs and supersession proofs, rejects accessors and noncanonical encodings, and bounds bytes before parsing. `contentDigest` identifies canonical owner-private content and coverage; `bundleDigest` additionally binds client and capture metadata. An immutable owner/auth-session/epoch fence is checked after awaited work and immediately before the isolated store write. Stored records must pass full decode and digest checks before idempotent reuse or re-export. A fence lost after commit is reported as persisted-but-unconfirmed, never ordinary success.

Import first previews both sources and then persists only to the held evidence store. It does not replace live queue rows, select a timestamp winner, clear a runtime fence, or enqueue an action. The settings result and original-bundle download must keep this limited scope explicit. Complete recovery export remains blocked while live-source identity or payload divergence is unresolved.

Held records remain reachable after closing the panel or reloading: an owner-indexed key cursor lists bounded pages of content digests without reading bundle values or maintaining a duplicate metadata store. A selected digest must pass a fresh owner-fenced full read, decode and integrity check before download. Account changes retire old list/download runs. A write timeout stops late request callbacks and attempts transaction abort; confirmed non-write/abort is distinct from an unconfirmed commit. An uncertain outcome must remain visible and can be reconciled through the saved-record entry or idempotent re-import.

## Sync Change Checklist

Before merging sync changes:

1. Identify which invariant IDs are touched.
2. Update tests for those invariants.
3. Verify field selectors still include required fields.
4. Verify soft-delete/tombstone behavior.
5. Verify local-first UX path.
6. Update [../sync-offline.md](../sync-offline.md) and this contract when semantics change.

## Additional replay and owner-isolation invariants (2026-11-28)

| ID | Invariant | Verification evidence |
| --- | --- | --- |
| SYNC-011 | A durable offline operation ID cannot acknowledge a different business command. | `offline-sync-command-replay-adapter.spec.ts`, `offline-sync-owner-capture-coordinator.service.spec.ts`, receipt-identity migration contract |
| SYNC-012 | Historical receipts without a verifiable command identity remain unknown/reconciliation-pending. | replay adapter/coordinator unknown-outcome tests and `20261128100000_offline_command_receipt_identity.sql` |
| SYNC-013 | IndexedDB command identity check and command/projection/audit writes are one transaction. | `offline-command-store.spec.ts` concurrent collision and fault-injection tests |
| SYNC-014 | Focus-session and routine-task conflict updates include an atomic owner predicate and reject zero-row updates. | `20261128090000_atomic_focus_routine_owner_upsert.sql`, migration contract, synthetic two-owner barrier harness |

A green local contract or synthetic database harness is candidate evidence only. Production proof requires target-bound migration application, readback of function/schema hashes, owner-isolation smoke, and rollback evidence.

## Receipt identity and retry closure (2026-12-01)

A replay binds the unchanged operation UUID, owner, entity kind/ID and logical payload. Deployment epoch, Git SHA and client origin do not change intent. A legacy receipt is upgraded only when its retained raw digest proves exact equality; otherwise return `reconciliation-pending / legacy_receipt_identity_unproven`, preserving original receipt, queue, payload and operation ID.

`operation_in_progress` means the operation lock is busy; it cannot acknowledge a mutation or become a permanent domain result. Retry the same operation after the lock is released. Routine task/completion and preferences propagate the exact reconciliation deferred classification through ActionQueue, IndexedDB close/reopen and export, without consuming the five-attempt terminal budget.

Every success-shaped offline ingest status requires command identity and nested domain proof, including skipped task IDs and stale/no-op results. Accepted transient domain failures (`40P01`, `40001`, `55P03`) use bounded same-ID domain retries and retained attempt history. The INSERT-only projection is not repeated; a newer projection fences an old retry. Unknown identity remains on HOLD.

Project delete requires a finite matching `base_updated_at`; missing/invalid inputs produce durable rejects. Tombstoned tasks accept only the FK-required parent detach after physical deletion, with other business fields unchanged. Audit, export and restore preserve original IDs and task content.

Public behavioral seams are the SQL files under `supabase/tests/database`, the real two-session `scripts/tests/db-chain-concurrency.py`, and ActionQueue reconciliation integration specs. Synthetic evidence remains distinct from production application and authenticated readback.

## Connection semantics and task-only recovery

`connections.relation_kind` carries `reference` or `dependency`. Existing null and legacy missing values are read as unknown. Old writers that omit the field or send an explicit null preserve previously saved semantics. Offline domain application maps camelCase connection fields to the RPC payload at the call boundary, retaining the persisted envelope, operation ID and digest.

After a keep-children deletion, restoring the original structure requires a matching owner/project operation manifest and the expected member revisions. A task-only restore uses a separate durable queue intent and RPC. Its binding includes the original operation, project, deleted root, deletion instant and manifest digest. Queue acknowledgement requires a matching terminal response. If a concurrent full restore settles the operation, replay reads the owner-scoped manifest again to confirm settlement. The task-only RPC restores the root to the unassigned lane and preserves descendants, task content and the saved connection deletion state.

The three migrations must run in version order before clients start selecting `relation_kind` or submitting `sync_restore_task_only_v1`. Rehearse both reviewed dispatcher bodies and run the connection identity, offline replay and recovery SQL tests before applying a selected production migration.
