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
  - src/services/legacy-retry-review-reconcile-evidence.ts
  - src/services/black-box-sync-push.service.ts
  - src/app/core/services/sync/retry-queue-legacy-review.service.ts
  - src/app/shared/modals/settings-modal/local-backup-ui.service.ts
---

# Sync Contract

## Unknown outcome contract

`unknown` is a durable state, not a retry suggestion. A timeout or abort after
dispatch must not be replayed solely because the local queue still contains the
item. Replay requires an entity specific receipt/entity reconciliation result;
otherwise the item and its unknown-outcome fence remain pending for export,
inspection, and a later verified reconciliation. Task and connection writes with a classified unknown outcome leave inline backoff immediately. Server-confirmed transaction rollbacks can still retry within the budget.

At the request throttle boundary, an exhausted structured remote failure keeps its classified type, stable code, and safe diagnostic cause. Browser suspension checks must tolerate unreadable error objects, and every rejected request must settle even when its diagnostics cannot be normalized.

This contract defines behavior that sync-related code must preserve.

Flow drop events snapshot coordinates on the originating diagram and hand off every completed gesture to the existing durable writer before teardown can replace the event. Cloud scheduling retains its own debounce. If GoJS is still processing a gesture transaction, a diagram refresh waits and reapplies the current task projection after the transaction finishes. Pending refreshes are bound to the original diagram and project owner. Task selection resolves against the active visible task projection. The project route uses current catalog access and keeps an accessible route open while its local projection arrives. The compact status counts a task handoff once while its ActionQueue and RetryQueue entries share an exact owner, operation, project, task, intent and payload. A predecessor covered by an exact reservation confirmed on both queue rows also counts with its successor. Expanded and compact summaries use the same total. Confirmed catalog denial reports a rate-limited warning with fixed tags.

## Invariant Summary

Deferred retry suppression is owner/payload fenced and never bypasses unknown-outcome reconciliation. After an inconclusive dispatch, a fresh full row with matching structural fields can prove state convergence without proving that the RPC applied. This path requires an absent response and receipt, respects the existing session and deletion guards, and preserves the receipt classification if reconciliation remains pending. Conflict parity normalizes only writable empty task collections; substantive fields remain selectable.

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

Task structure replay can settle an already-matching full row before dispatch even when its valid remote timestamp is older than the local edit timestamp. It requires complete field equality, matching owner and task/project identity, a live lease, a stable session and absent deletion evidence. The original operation is recorded in a durable read-only reconciliation audit before queue settlement, with no RPC receipt or cloud-write success credited. Timestamp constraints still apply to post-dispatch and other write intents.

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

Batch preloads share results only for the same project set and current cache revisions. Account changes and project invalidations retire older reads. Incomplete or out-of-scope batches cannot seed empty caches. Full-project hydration requests fresh deletion evidence.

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

### Foreground conflict review

The sync center owns foreground review while its window is open or loading. A background conflict event keeps its stored evidence available to the sync center. The modal coordinator checks foreground ownership before and after loading the separate conflict dialog so it cannot make the current review controls inert.

### Historical task upsert reconciliation

A historical task review can confirm an exact cloud state match. The active RetryQueue's replay verdict alone cannot authorize a historical write. A divergent or absent cloud row leaves the original exported record available for review without sending the operation again.

### BlackBox unknown-outcome reconciliation

An owner-scoped BlackBox legacy review reconciliation returns the decision together with a complete, inspect-only observation: the local preimage, any remote preimage, a digest of the remote business fields, receipt identity/status (or explicit absent/unqueryable/unreadable state), observation time and reason. The reconcile-evidence overlay is keyed by owner and keeps the quarantined queue record bytes and its evidence digest unchanged.

Persist and read back this evidence before settling, replaying or offering a new-operation restore. If the evidence write/readback fails, do not enqueue, replay, archive or restore; retain the original review record. Capacity is bounded at 256 observations per owner; exceeding it blocks further reconciliation rather than evicting prior evidence. Imported observations are inspect-only and never trigger replay. Data Safety export, Disaster Backup and restore rollback preserve the owner-scoped envelope; foreign-owner or malformed evidence fails closed.

Ordinary unknown-outcome queue replay is fail-closed for project, connection, BlackBox and task delete unless that exact operation has a verified receipt/entity reconciliation. If the RetryQueue handler has no reconciliation capability, retain the original item and retry count. Only an explicit replay verdict can clear its unknown-outcome marker. Other projects remain eligible for processing.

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

### RetryQueue deletion and stale-writer confirmation

An IndexedDB readwrite transaction must reject a row that the writer still intends to persist under its observed operation identity when that predecessor has disappeared from the transaction snapshot. This typed predecessor-missing result must not fall back to a localStorage winner or silently filter the in-memory evidence. Fresh operation IDs remain distinct intents. Record committed durable observations immediately after transaction success, before awaited removal verification or fallback settlement; a failed later readback cannot erase an observation of a completed write.

Long-lived merge tombstones and unconfirmed local-removal generations have different lifetimes. Capture removal generations for persistence and settle only matching generations after durable removal and mirror readback confirmation. Failed writes, identity conflicts and evidence-preserving fallback writes retain pending generations. A settled tombstone retains its own generation after its pending token is removed. Explicit rollback clears only its captured generation; an absent pending token is not evidence that an older cleanup owns the current tombstone. Late settlement cannot clear a later deletion of the same key. Capacity and unknown-outcome pressure recovery must use the same protected fallback-save boundary, retaining raw mirror rows and pressure while a removal remains unconfirmed.

Removal fences are stored as fixed-length SHA-256 identity digests (owner, queue id, original operationId presence/value, payload proof) rather than full fingerprint strings. The authoritative durable representation uses immutable per-record localStorage keys under `nanoflow.retry-queue.removal-fences.v1.`: pending keys include generation and recordedAt, while settled keys are stable per exact digest. Each record carries `schemaVersion`, original owner/queue/digest/generation/state/recordedAt. Settled keys are write-once and must never be overwritten, rewritten, or deleted by generation cleanup or legacy compatibility code. After the matching settled record is durably read back, cleanup may best-effort remove only that exact pending key; if cleanup fails, the pending evidence remains and is harmless beside the immutable settled fence. The legacy single-key `nanoflow.retry-queue.removal-fences.v1` snapshot is read-only compatibility input and must not be rewritten.

Startup loads only unresolved pending fences (plus legacy pending records); it must not enumerate or materialize lifetime settled history. For each concrete load, persist, or removal candidate, compute its exact digest and probe the corresponding settled storage key synchronously in O(1); keep only current-instance pending state and rows matched by the current queue/session in memory. The observation threshold of 2,048 unique identities is advisory only: an explicit capacity snapshot may scan the journal for observation/alerting and report counts, malformed entries, and whether the threshold was crossed, but crossing it must never reject a removal or enter pressure. There is no TTL, LRU, forced eviction, or artificial lifetime cap; real storage quota failures follow the existing fail-closed pressure path while preserving the original queue and existing fences. Strict owner export must enumerate the per-key journal only in the explicit export path and preserve each key's original bytes, owner, and source; restore must validate key↔record↔owner and persist the trusted journal write-once directly without enqueueing queue work or blind foreign merging/deletion. A legacy global snapshot is exported read-only.

An explicit queue recheck can resume a blocked local removal. It reads both stores under the current owner and retains each exact affected operation in the owner-scoped historical review before resuming persistence and readback. A fallback mirror must have a valid owner-bound proof and contain the same normalized rows as IndexedDB. Its exact JSON comparison treats omitted optional properties and undefined object properties equivalently. The ordinary mirror still checks its observed predecessor. Divergent mirrors, unprovable evidence, or loss of the owner or writer fence leave recovery unconfirmed. This action does not dispatch the archived operation or complete a cloud conflict.

Behavioral coverage: `retry-queue-storage-stale-predecessor.integration.spec.ts`, `retry-queue-storage-export-mirror.integration.spec.ts`, capacity and unknown-outcome specs, plus existing runner finalization, quarantine and restore regression suites. These are candidate contracts; they do not authorize live dual-source reconciliation or establish production acceptance.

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

## RetryQueue raw preimage and removal confirmation

A local removal binds the owner, queue ID, original operationId presence/value and provable payload identity. Missing, own undefined, null, empty and populated operation IDs are different observations. A UUID synthesized for an in-memory legacy repair is not evidence that the original durable row changed. Preserve raw provenance until the repair commits, and bind its original identity when removing the repaired row.

Strict JSON and structured-clone proofs have different roles. A structured proof can identify an original IndexedDB preimage for a local removal; it does not authorize replay of an otherwise unprovable mutation. Unknown proofs never compare equal and must not fall back to a broad queue-ID deletion. Removal readback includes blocked rows. Pending removals across every owner must be checked before replacing memory with a storage reload; read failures remain unknown.

IndexedDB verifies the written queue within the write transaction. After commit, removal confirmation checks that the exact removed operation is absent, so another tab can commit unrelated work without blocking settlement. If the localStorage mirror changes before readback, preserve its current bytes and leave the write unconfirmed.

Session reset detaches pending requests before releasing active throttle slots. An executor aborted before it starts cannot invoke its network callback. An already dispatched write without a receipt still requires normal unknown-outcome reconciliation. Project metadata writes pass the request signal through to the RPC and ignore responses after cancellation. A retired project batch retains its original owner for any retry handoff and cannot update the current session's sync status, including when the request rejects.

For descriptor-provable removals, a pending per-generation fence is written before the destructive queue/storage mutation unless an exact settled fence for that candidate is already confirmed. If descriptor proof, SHA-256 identity hashing, settled lookup, or fence persistence fails, the original rows and existing fences are retained and the operation fails closed; a partial multi-record journal failure or quota failure may leave an orphan pending fence that blocks reload until resolved, but must not clear or replay the original payload. Settled writes are write-once at the stable exact-digest key and are never overwritten by later writers. After durable queue and mirror readback confirmation, the immutable settled record is written and read back; only then may the exact pending key be cleaned up. If the settled write fails, the pending token and pending fence remain for retry; if pending cleanup fails, the pending evidence remains beside the settled fence. Legacy global snapshots and any older in-memory-only fence are read-only compatibility inputs; they do not authorize overwriting the per-key ledger. Explicit restore persists validated owner-scoped journal originals directly before queue restoration and never enqueues them as retry work. This candidate is verified only by local tests and still requires target-bound deployment/readback before production claims.

## Protocol negotiation for task replay

A transient protocol capability probe failure is recorded separately from a confirmed unavailable protocol. The former keeps the exact operation and uses the short recovery backoff; the latter remains on the slower reconciliation cadence. An invalid successful response is inconclusive and is eligible for a new probe after cooldown. Keep the default deployment epoch for a valid legacy response that omits it. Browser network suspension during visibility/online recovery remains deferred only for the browser grace window and is retried immediately after resume; it must not consume the normal protocol cooldown. If the foreground browser is online but the Supabase client still reports offline, a blocked request can start the existing coalesced, rate-limited health probe. The transport never dispatches the blocked business request itself; only the normal owner-scoped queue can retry it after the health check.

A lazy modal asset load failure offers the same durable checkpoint as an explicit asset recovery. The page reload is allowed only after the owner-scoped evidence is verified and the post-release fence is current. The warning is reported once per online page with the affected modal type and without the request URL or user data.

## Dock snapshot hydration

After restoring and normalizing a Dock snapshot, record the hydrated state as the persistence baseline before the next Angular effect. Applying saved state alone retains its original business timestamp and does not enqueue a new Focus operation. Hydrating routine slots from the server persists the merged state locally at the existing business timestamp. If a local edit is awaiting the persistence effect, the effect still schedules that edit. Wait expiration and later edits pass through the ordinary persistence and sync paths.

When an IndexedDB removal commits but its normal localStorage mirror retains the old row, the same owner session may retry mirror settlement. Require the current captured removal generation and exact row identity, and match the rest of the owner mirror against the observed IndexedDB predecessor. Archive the old row and confirm that the mirror preimage is unchanged before using the normal mirror writer and readback. Independent operation or payload drift keeps the evidence pending.

Snapshot admission allocates the owner ordinal before asynchronous chunk encoding. An unused ordinal has no receipt and grants no authority. Startup checks the prepared journal when the current pointer is absent. Committed evidence with unreadable lineage keeps recovery pending.

Startup projection respects the entity write set of queued project updates. Metadata operations preserve current tasks, connections and viewport, and a planned update cannot recreate an absent or deleted project during startup. Distinct queued project edits retain their operation IDs when either update carries a frozen plan.

A captured ordinary offline checkpoint is bound to its auth incarnation through IndexedDB commit and mirror publication. After owner retirement its original reservation remains exportable. A delayed write or fallback from the retired incarnation cannot publish a new current snapshot or acknowledge a cursor.

A recovery mutation rebuilt from a verified current snapshot must pass that exact baseline to the snapshot write transaction. On lineage mismatch retain the reserved candidate and prepared evidence without changing current, minting a receipt, or activating outbox actions. This guard is a prerequisite for explicit historical intent recovery.

The queue panel offers explicit recovery for a selected owner-scoped committed historical position edit. Recovery holds the writer barrier, verifies the original receipt and current snapshot baseline, and proves related predecessors absent across retry stores. It seals a new position operation before settling the original receipt as retained history. The UI reports local durability separately from cloud sync.

On the sync dashboard, the queue tab counts pending ActionQueue entries and confirmed owner-scoped RetryQueue entries. Failed operations and historical review records remain available in the queue details. While either queue is unconfirmed, show a lower bound for known pending work or show the unconfirmed state.

After a remotely confirmed task operation has been durably removed from ActionQueue, emit one owner-scoped notification per affected project from the settled processing pass. Normal release of the writer lease must not revoke an already-earned owner-view notification. A lost lease, a retired owner generation, or an unconfirmed settlement must not publish it. The receiving tab waits for foreground connectivity and clear local writes, then uses a fresh owner-scoped project read and the ordinary guarded remote merge. Because the shared pull cursor can be newer than the receiving Store, this read bypasses the cursor fast path. It updates the view without rewriting the shared snapshot or advancing the shared cursor.

RetryQueue verifies supersession changes against the raw persisted mirror and IndexedDB using the same owner and operation identities. When a verified orphan reservation is cleared from an expired item, the next retry slice archives that item under its existing identity and verifies durable removal. If evidence or removal cannot be persisted, the item remains eligible for a later archive attempt without a new remote write.

A receiving tab can still remember an action already settled in another tab. Before resuming the refresh, reconcile its in-memory task queue using an owner-scoped IndexedDB queue read and matching action and operation identities from the removal journal. Preserve the refresh hold when the reads are inconclusive, a newer project write is pending, or the local view changes during the read.

Task merge takes both coordinates from the newer task version. A local lock on either coordinate protects the full pair. A read-only merge retains the input version timestamp so the next remote update can be compared against the last actual write.

An inconclusive peer refresh retains its notification for up to two bounded read retries under the same account and active project. It still waits for foreground connectivity and clear local writes. Local runtime traces record notification receipt, deferral, and read attempts without account IDs or task content.
