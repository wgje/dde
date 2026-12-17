# Sync logic closure register — 2026-12-17

## Scope, snapshot, and evidence boundary

- Worktree: `C:/Users/MI/.codex/worktrees/conflict-production-20261214/dde`
- Branch: `codex/task-metadata-null-20261217`
- Local HEAD observed during this audit: `89168b348557db1a3fb1da1bffc72e7e80d87a4f` (merge containing `c98a1c6d` and `742d7c1f`).
- This is a source, focused-test, and coordinator-reported operational ledger—**not a release receipt**. `productionProof=false`; exact production write count and deployed-byte parity are `UNVERIFIED`.
- The worktree was dirty during the audit, including active `SyncStateService` / `SyncCoordinatorConflictService` error-binding changes. No frozen source hash or clean full-suite result is claimed for those files; affected points below are explicitly marked or `UNVERIFIED`.
- `COVERED` below means the named source paths were inspected and the listed focused tests passed on this worktree. It does not mean every branch, device, deployment, or background topology is closed.

## Actual production/live evidence and remaining work

Coordinator-reported evidence (not independently repeated from this document):

- `c98a1c6d` is live in production. A real legacy RetryQueue item was successfully handed off and settled. A manual local conflict choice successfully archived the conflict.
- A residual `syncError` remained after that manual conflict settlement. This is a real live observation; local tests do not erase it. On a subsequent original-workspace refresh, the coordinator observed the sidebar state `已保存云端`, the status page `数据已保存云端`, pending 0, conflicts 0, and preserved project body. This is separately reported live UI evidence, not proof that the residual-error root cause is closed locally or deployed.
- Current local source contains `742d7c1f` (conflict sync-error recovery) and merge `89168b34`. Deployment of `742d7c1f`/`89168b34`, deployed-byte parity, production readback, and authenticated re-verification are `UNVERIFIED`.
- **Error-binding ordering finding (local fix implemented, production `UNVERIFIED`):** `ProjectSaveBatchExecutorService.createProjectMetadataConflictResult` calls `setSyncError('检测到版本冲突')` before the upper `captureConflict` / `publishNewConflict` path sets an active conflict. The pre-fix worktree bound only when `conflictData` already existed, so an error-first conflict lost project scope. The current worktree passes explicit `conflictProjectId` from project and terminal-conflict batch paths; pending bindings complete only for the matching project/epoch and fail closed for missing scope, different projects and replacements. Focused regression tests pass locally; deployment, readback and production re-verification remain `UNVERIFIED`.
- **Restore/export boundaries:** the coordinator-reported restore-package download completed, but `.schemaVersion=2` fields `exportKind` and `restorable` were not yet read back and verified, so this is not a declared complete restorable package. The current Dashboard export downloaded `retry-queue-raw-evidence` with `restorable:false` and reason `retry-queue-memory-evidence-unavailable`; the memory-registry provider chain remains unresolved.
- **PR157 CI finding:** the earlier CI red was caused by `docs/context7/sync-offline.md` not carrying the implemented contract. Root is updating that document to the actual behavior; no CI waiver is claimed.
- **Browser/Ego boundary:** root is investigating an Ego false storage-space-close report. No new Ego, browser, or physical-device acceptance is claimed.

## 1. Local mutation / outbox

**Status:** COVERED by source + focused tests; real crash/reopen and production delivery `UNVERIFIED`.

- **Actual entry points:** `TaskRecordTrackingService` → `ActionQueueService.commitLocalMutationDurablyForOwner`; `ProjectSaveFlightCoordinatorService.save()` → `enqueueNewProjectSave` → durable project action; `TaskOperationAdapterService`, attachment and theme writers → `enqueueDurablyForOwner`; `ActionQueueService.enqueueDurably` / `enqueueManyDurably`.
- **Persistence:** two-database saga across `nanoflow-offline-snapshots` (authority snapshot/receipt/current rows) and `nanoflow-queue-backup` (`queue-backup:<owner>` plus local-mutation journal). Journal phases are `prepared` → `activated` or `blocked`, carrying owner, intent identity and payload binding.
- **Owner / unknown fencing:** `commitLocalMutationDurablyForOwner` captures owner, auth identity fence and owner-storage loaded fence, then rechecks `guard.isCurrent()` before reserve, prepare, snapshot commit and journal activation. `LocalMutationStartupRecoveryService.recover` requires the exact current authority snapshot marker and matching candidate/payload binding; malformed, missing, retired-owner or mismatched evidence returns `HOLD`, never a generic re-enqueue.
- **Success settlement:** a prepared journal entry is not executable. Only a committed snapshot proof may seal it through `activateLocalMutationJournal`; this admits a local outbox write, not a remote ACK.
- **Conflict evidence / recovery:** owner-prefixed local recovery inspection rows (`__local-mutation-inspect:<owner>:`) and retained queue/snapshot journal bytes support export and rollback. Startup recovery reconstructs only the exact current snapshot intent rather than scanning history for arbitrary replay.
- **Focused tests (all pass):** `local-mutation-commit.integration.spec.ts` (16), `queue-backup-local-mutation-journal.spec.ts` (19), `action-queue-durable-enqueue.controller.spec.ts` (3).
- **Unverified:** browser crash at every interleaving, real quota/IDB failure, simultaneous multi-tab admission, physical device, deployed-build parity.

## 2. ActionQueue → RPC

**Status:** COVERED by source + focused tests; current live RPC/schema parity for all entities `UNVERIFIED`.

- **Actual entry points:** `ActionQueueService.processQueue()` → `ActionQueueProcessingController.processQueue()` (automatic/manual); registered processors handle `task:create|update|delete`, `project:create|update|delete`, `connection:create|update|delete`, focus/routine/preference and attachment actions. Project batches enter through `ProjectSaveFlightCoordinatorService.save` → `BatchSyncService.saveProjectToCloud` → `ProjectSaveBatchExecutorService`.
- **Persistence:** pending actions/dead letters use `ActionQueueStorageService` (signals + IndexedDB/localStorage owner mirrors/backup); project content uses `ProjectOfflineSnapshotService` durable authority. `SyncRpcClientService` wraps task/project/connection upserts and deletes, including explicit task-delete CAS maps and operation IDs.
- **Owner / unknown fencing:** processing captures owner, queue-view generation and project-mutation generation; processors revalidate queue/project view + auth/session fence. `SyncRpcClientService.invokeRpc` requires a valid `operation_id`, checks `isCurrent` before/after awaits, forwards `AbortSignal`, and maps `unauthorized`, `reconciliation-pending`, stale/conflict statuses without pretending success. An unavailable writer lease, unknown owner storage or frozen queue defers processing and preserves the original action.
- **Success settlement:** processors call `markActionSyncedRemotely` only for applied/idempotent outcomes; lifecycle distinguishes `remoteSuccessCount` from `settledRemoteSuccessCount`; durable removal settles the exact processed action for the owner. Remote conflict, stale payload, skipped delete or unknown response is not an ACK. `lastSyncTime`/sync-error recovery is gated by queue idleness (`markSyncRecoveredIfIdle`).
- **Conflict evidence / recovery:** project/task/connection terminal conflicts are persisted through `ConflictStorageService.saveConflict` / `captureActionQueueConflict`. Deferred failures keep their retry schedule and original payload; terminal failures become retained dead letters. Offline-command shadow acceptance and `reconciliation-pending` are explicitly not domain ACK; original operation identity remains for reconciliation/replay.
- **Focused tests (all pass):** `action-queue-project-processors.service.spec.ts` (60), `batch-sync.service.spec.ts` (61), `retry-queue-action-queue-supersession.spec.ts` (39), `project-deferred-retry-contract.spec.ts` (3), `simple-sync-runtime.controller.spec.ts` (22).
- **Unverified:** deployed RPC/schema boundary for every entity, authenticated live RLS/ACL, cross-device readback, complete processor matrix.

## 3. RetryQueue → ActionQueue

**Status:** COVERED by source + focused tests; reported live legacy handoff exists; full live replay matrix `UNVERIFIED`.

- **Actual entry points:** `SimpleSyncRuntimeController.startRuntime()` starts the RetryQueue loop and installs `setupRetryQueueHandler()`. `handleProjectRetry` hands project retries to ActionQueue; task/connection/blackbox handlers replay through their sync paths. `RetryQueueRunnerService` processes slices and classifies success, retry, permanent failure and unknown-outcome results.
- **Persistence:** `nanoflow-retry-queue` IndexedDB plus `nanoflow.retry-queue` localStorage fallback, owner partitioning, queue-backup mirror, unknown-outcome fences and removal-fence keys (`nanoflow.retry-queue.removal-fences.v1.*`). Project handoff is `enqueueDurablyForOwner(..., { deferProcessing: true })` before RetryQueue removal.
- **Owner / unknown fencing:** `handleProjectRetry` rejects missing `sourceUserId`; if ActionQueue owner storage is unknown it calls `reloadFromStorageForCurrentOwner` and otherwise defers. Failed/unknown enqueue throws a retry-deferred error so the RetryQueue row remains. Runner slices carry owner-session generations and supersession identity; ActionQueue may borrow an outer held lease for the nested handoff, but a foreign/ambiguous row is never replayed as the current owner.
- **Success settlement:** RetryQueue remote-success counting requires both replay success and durable removal (`settledRemoteSuccessCount`). Project handoff succeeds only after durable ActionQueue acceptance; unknown/reconciliation-pending paths retain the original row/evidence.
- **Conflict evidence / recovery:** permanent RetryQueue failures capture conflict evidence or enter terminal removal/dead-letter paths; legacy/unknown-owner material remains inspect-only. Removal fences prove exactly what was removed; supersession compares owner, operation, entity and payload identity. Manual checks report unresolved/held work rather than converting void runner completion to success.
- **Focused tests (all pass):** `retry-queue-action-queue-supersession.spec.ts` (39), `project-deferred-retry-contract.spec.ts` (3), `simple-sync-runtime.controller.spec.ts` (22), `retry-queue-cleanup-owner-scope.spec.ts` (4).
- **Live/remaining:** coordinator reports one real legacy RetryQueue item handed off and settled on `c98a1c6d`; this is external live evidence. Full live replay for all entities/error classes and post-fix production readback remain `UNVERIFIED`.

## 4. Pull / hydration

**Status:** COVERED by source + focused tests; real cloud hydration and device startup `UNVERIFIED`.

- **Actual entry points:** `UserSessionService.setCurrentUser` → `loadSessionDataForCurrentUser` → `loadProjectsForSession`; startup snapshot/offline prehydrate in `user-session-base`; cloud reads in `ProjectDataService.loadProjectListMetadataFromCloud`, `loadProjectsFromCloud`, `pullProjects`, `loadFullProjectOptimized`; incremental flow in `DeltaSyncCoordinatorService` and `ProjectSyncCursorService.checkForDrift`.
- **Persistence:** local-first startup reads the committed offline snapshot/authority, applies pending local actions, renders valid projects, then starts background metadata/delta sync. Launch snapshots are metadata-only and use `ProjectStateService.setProjectsMetadataOnly`; they never replace authoritative task/connection stores. Delta merge writes the offline snapshot before committing the delta cursor.
- **Owner / unknown fencing:** `DeltaSyncCoordinatorService.captureDeltaSession` binds owner, auth fence and session generation; after awaits it requires ActionQueue pending-write state not `unknown` and RetryQueue owner snapshot `ready`, otherwise keeps local data and cursor. `ProjectStateService.resolveWriteOwner` rejects mismatched owners. Hint-only startup owners remain metadata placeholders until confirmed.
- **Success settlement:** `ProjectOfflineSnapshotService.saveOfflineSnapshotAndWait` must confirm durable authority/snapshot persistence before the delta cursor advances. Cloud pull failure preserves local state; background shell hydration persists only after successful load. Local render is not cloud-sync proof.
- **Conflict evidence / recovery:** pending local actions are projected onto startup snapshots before render. `SyncCoordinatorConflictService` publishes conflicts with fresh remote snapshots, versions and pending-delete metadata; restored persisted conflict snapshots are explicitly marked `remoteSnapshotFresh: false`.
- **Focused tests (all pass):** `delta-sync-session-boundary.spec.ts` (10), `delta-sync-coordinator.service.spec.ts` (24), `project-data-offline-snapshot.spec-harness.spec.ts` (1), `user-session.service.spec.ts` (165).
- **Unverified:** cold-start/cross-device hydration, all 429/auth-refresh/network interleavings, live cloud page sizes, mobile keyboard/focus, production readback.

## 5. Conflict resolution / archive

**Status:** COVERED by source + focused tests; live local-choice archive reported; error-order fix implemented and focused-green locally; deployment and final production `syncError` state `UNVERIFIED`.

- **Actual entry points:** `ProjectOperationConflictService.resolveConflict`, `resolveConflictWithPlan`, `confirmAlignedConflict`, `resumeConflictResolution`, `resolveRemoteTombstoneConflict`; Dashboard/Conflict modal build plans from the unified projection. `SyncCoordinatorConflictService.clearActiveConflict` is the terminal state-close path.
- **Persistence:** `ConflictStorageService` stores owner-scoped rows (`nanoflow-conflicts` / `conflicts`, ID `owner::project`) with owner-scoped localStorage fallback (`nanoflow.conflict.*`). Records retain local/remote snapshots, `fieldConflicts`, `operationConflicts`, `historicalConflictSnapshots`, `historicalOperationConflicts`, pending-delete evidence and `localHandoff` states (`required`/`reserved`/`effects-applied`/`complete`). Resolution archives are `ProjectConflictResolutionArchive` records with owner, identity, item/action/evidence digests and source copies.
- **Owner / unknown fencing:** resolution captures owner, session generation and auth fence; durable writes recheck session context, expected resolution fingerprint, owner storage readiness and queue idleness. `confirmAlignedConflict` requires fresh remote read, no project pending actions/retry and no pending task delete. `resolveConflictWithPlan` preserves explicit whole-task local/remote choices, including hidden fields; full-project merge is a separate `resolveConflict('merge')` / `smartMerge` path. Stale/unknown/mismatched input fails closed and retains the conflict.
- **Success settlement:** `persistResolvedConflictDurably` → `directConflictSync.executeDurably` → `settleProjectConflictHandoff`; the resolved snapshot must persist and read back, the conflict record must be retired/archived, and only then can the captured active conflict clear. `742d7c1f` and current dirty-worktree work target clearing only the exact captured conflict error after durable settlement and queue idleness.
- **Conflict evidence / recovery:** `conflict-evidence-export.ts` exports field/operation/historical evidence and originals; local handoffs resume an existing reservation without creating a new decision; remote tombstone resolution requires prior evidence export. The set-before-capture path now carries explicit project scope from `ProjectSaveBatchExecutorService`; `SyncStateService` completes a pending binding only for matching project/epoch and clears only the exact binding after settlement and queue idleness. Missing scope, different projects and replacement conflicts fail closed; string matching alone never binds an unrelated project.
- **Focused tests (all pass):** `project-conflict-resolution-settlement.spec.ts` (25), `project-operation-conflict-remote-settlement.spec.ts` (17), `project-conflict-alignment-regression.spec.ts` (14), `conflict-content-diff.helpers.spec.ts` (8), `sync-coordinator-conflicts.service.spec.ts` (13), `conflict-evidence-export.spec.ts` (18), plus final error-binding follow-up `sync-state.service.spec.ts` (41), `batch-sync.service.spec.ts` (62), `project-save-batch-executor.structural-fence.spec.ts` (9).
- **Live/remaining:** coordinator reports a live manual local choice archived successfully on `c98a1c6d`, but `syncError` remained; an original-workspace refresh later showed saved-cloud, zero pending/conflicts and preserved body. The explicit error-first project binding is implemented and focused-green only in the local dirty worktree, not deployed/read back; no new Ego/browser verification is claimed.

## 6. Fallback / reopen

**Status:** COVERED by source + focused tests; real browser crash/reopen and production fallback `UNVERIFIED`.

- **Actual entry points:** ActionQueue/RetryQueue/ConflictStorage load paths; `ActionQueueOwnerReloadController.reload`; RetryQueue storage/fallback load and raw-evidence reader; `ProjectOfflineSnapshotService.loadStartupOfflineSnapshot` / `SnapshotDurableAuthority.readCommittedCurrent`; `UserSessionService.recoverInterruptedDataSafetyRestoreForCurrentUser`.
- **Persistence:** ActionQueue and RetryQueue keep IndexedDB primary plus owner-scoped localStorage fallback/raw sources; ConflictStorage keeps `nanoflow-conflicts` and `nanoflow.conflict.*` fallback; offline snapshots use `nanoflow-offline-snapshots` current/receipt/snapshot lineage. RetryQueue removal fences are write-once per exact identity; legacy inline/localStorage records remain read-only evidence unless an exact committed proof exists.
- **Owner / unknown fencing:** owner reload stages data, verifies owner/generation before publication and restores preimage on stale/failed publication. Conflict fallback reads only matching owner records; unknown/foreign rows are counted as evidence. Offline snapshot startup requires complete `current → receipt → snapshot` bytes; malformed/incomplete lineage yields `HOLD`/no-ACK. Source coverage gaps report `unknown`.
- **Success settlement:** reopened queues become usable only after owner-scoped readback and fence checks complete (`completeLoad('ready')`/activation). Storage failure keeps original rows/evidence and enters freeze/deferred handling rather than deleting or acknowledging them.
- **Conflict evidence / recovery:** raw evidence readers report both IDB/localStorage coverage, malformed/unknown counts and removal fences; fallback merges retain historical conflict/snapshot evidence without overwriting unproven legacy bytes. Queue backup and local-mutation journals remain for restart/rollback.
- **Focused tests (all pass):** `conflict-storage.helpers.spec.ts` (27), `queue-backup-snapshot-handoff-authority.spec.ts` (14), `offline-snapshot-durable-authority.spec.ts` (24), `action-queue-deadletter-idb-recovery.spec.ts` (8), `conflict-storage-delete-commit-boundary.spec.ts` (2), `retry-queue-storage-idb-read-settlement.spec.ts` (9), `retry-queue-storage-safety-closure.spec.ts` (25).
- **Unverified:** browser quota/IDB-open failure/crash interleavings, legacy profile migration, mobile storage eviction, deployed fallback parity.

## 7. Multi-tab

**Status:** COVERED by source + focused tests; real multi-window desktop/mobile `UNVERIFIED`.

- **Actual entry points:** `SyncWriterLeaseService.requestLease`; `ActionQueueSyncWriterLeaseService.acquire` (including `borrowHeldLease` for nested handoff); `TabSyncService` (`nanoflow-tab-sync` BroadcastChannel); `LocalBackupUiRestoreWriterQuiescenceService` and `beginLocalBackupUiRestoreWriter`.
- **Persistence:** lease uses Web Locks first, then IndexedDB `nanoflow-sync-lease` + BroadcastChannel heartbeat/TTL (15 s), with memory-only fallback when disabled or unavailable. Tab presence/edit locks carry `ownerUserId`, timestamps and TTL. Restore writer/heartbeat metadata is owner-scoped in localStorage; expired metadata is reclaimed narrowly without touching queues/conflicts/sentinels.
- **Owner / unknown fencing:** ActionQueue flush requires a non-memory lease; unavailable/stale lease yields `lease-retry-later`/`lease-unavailable` and keeps rows. Nested RetryQueue→ActionQueue handoff borrows the outer lease without releasing it. Restore quiescence blocks writes while active and fails on lost ownership; owner transitions have an explicit pending-owner guard.
- **Success settlement:** only the lease holder commits cloud flush, ActionQueue settlement or lastSyncTime; other tabs keep local writes and wait for retry. Restore release removes only its exact owner/run metadata after readback; stale owner publication is rejected and preimage restored.
- **Conflict evidence / recovery:** tab messages carry owner identity; lock/heartbeat and active-writer evidence are retained; quiesced queue/conflict writes remain in original stores for retry. Duplicate representations are compared by exact identity/content, not ID alone. Web Locks are origin-scoped and explicitly do not solve old/new-origin dual-write.
- **Focused tests (all pass):** `sync-writer-lease.service.spec.ts` (20), `tab-sync.service.spec.ts` (28), `local-backup-ui-restore-writer-quiescence.service.spec.ts` (34), `action-queue-owner-storage-concurrency.integration.spec.ts` (9).
- **Unverified:** real two-tab browser timing, denied Web Locks/IDB fallback behavior, old/new origin migration, physical Android/iOS.

## 8. Export / restore

**Status:** COVERED by source + focused tests; real file/directory/cloud package restore and production acceptance `UNVERIFIED`.

- **Actual entry points:** `DisasterBackupService.buildLocalBlob` and local-state reader; `buildConflictEvidenceExport`; `ActionQueueService.downloadEscapeExport`; `QueueBackupService` owner backup/archive restore; `LocalBackupUiRestoreStageService.restore`; `LocalBackupUiRestoreStartupRecoveryService.recover`; action-queue escape restore.
- **Persistence:** queue backup uses owner-keyed records (`queue-backup:<owner>`, `dead-letter-backup:<owner>`, `dead-letter-removal:<owner>`) and QueueBackup IDB. Restore writes durable pre-image/journal/marker plus authority witness before mutation; conflict archive decode/apply validates pre-image owner and raw bytes before removal.
- **Owner / unknown fencing:** export/restore is owner-scoped; mismatched owner, foreign claims, malformed envelopes, missing source coverage and stale authority fail closed. Restore uses auth/session/owner fences and writer continuations; an interrupted restore blocks startup data loading. Unknown-owner evidence is inspect-only and cannot be claimed by import.
- **Success settlement:** restore applies through staged checkpoints, reads back resulting stores and only then advances/clears the marker; failure/stale ownership restores pre-image and retains the journal. Archive success requires verified readback; evidence export is not an implicit remote-settlement ACK.
- **Conflict evidence / recovery:** restore preserves original IDs, operation IDs, pending queues, conflict originals, field/operation evidence, historical snapshots and source observations. Replay filtering/archiving must prove exact source removal; restores do not mint a new operation ID or timestamp for an old payload.
- **Focused tests (all pass):** `disaster-backup.service.spec.ts` (53), `local-backup-ui-restore-stage.service.spec.ts` (28), `action-queue-escape-restore.integration.spec.ts` (12), `conflict-evidence-export.spec.ts` (18).
- **Live/remaining:** a restore package download completed, but `.schemaVersion=2` `exportKind`/`restorable` readback is `UNVERIFIED`; the Dashboard export produced `retry-queue-raw-evidence` with `restorable:false` (`retry-queue-memory-evidence-unavailable`), leaving the memory-registry provider chain unresolved.
- **Unverified:** File System Access/directory permissions, large attachment/ZIP restore, cloud backup provider, real mobile file picker, production owner package restore, `.schemaVersion=2` package fields, raw-evidence memory provider recovery, Ego/browser acceptance (paused for root's false space-close investigation).

## 9. Account switch

**Status:** COVERED by source + focused tests; real auth-provider/2FA/multi-account production switch `UNVERIFIED`.

- **Actual entry points:** `AuthService` auth-state/owner transition and `AuthOwnerTransitionController`; `UserSessionService.setCurrentUser`; `SessionRuntimeResetRegistry.resetAll('owner-change'|'clear-local-data')`; `UserSessionLayer1.applyOwnerChangeCleanup`; `ActionQueueOwnerReloadController.reload`; RetryQueue owner cleanup; conflict storage owner index.
- **Persistence:** all owner-scoped stores are partitioned by owner: offline snapshots/authority, ActionQueue/RetryQueue and queue backup, conflict rows (`owner::project`), fallback keys, parked/Black Box state. Previous-owner rows remain owner-scoped/exportable and are not copied into the new owner bucket. `clearAllLocalData` is a separate full-wipe path with preflight.
- **Owner / unknown fencing:** `AuthOwnerTransitionController` captures generation/current/pending owner and rejects stale/consumed/reentrant transitions; `user-session-layer-6` rechecks session guard before/after async cleanup and load. `ProjectStateService.resolveWriteOwner` rejects mismatched owners; queue owner-session epochs/supersession reject foreign rows; unknown-owner evidence stays device-local and is not claimed.
- **Success settlement:** `setCurrentUser` prepares owner change, commits the auth transition synchronously, resets runtime/project/queues/conflict/realtime state, reloads current-owner queues, refreshes conflict counts and loads current-owner data. Reset/cleanup failure blocks the transition. Conflict error recovery must remain owner/project/conflict-bound and never clear another conflict's error.
- **Conflict evidence / recovery:** conflict records, local handoffs, archives and error bindings carry owner/project identity; old-owner evidence is retained/exportable and current-owner replay cannot consume foreign/unknown rows. Sync-error clearing must require durable settlement, exact project/conflict identity and queue idleness.
- **Focused tests (all pass):** `user-session.service.spec.ts` (165), `auth-owner-transition.controller.spec.ts` (20), `retry-queue-cleanup-owner-scope.spec.ts` (4), `action-queue-owner-storage-concurrency.integration.spec.ts` (9), `sync-coordinator-conflicts.service.spec.ts` (13).
- **Unverified:** real auth callbacks/token refresh/2FA, simultaneous accounts/devices, old-origin storage, production owner switch, account deletion/wipe approval, physical-device reload.

## Focused test receipt

All runs used `npx vitest run --config vitest.config.mts` against this worktree. The historical audit snapshot recorded **34 focused spec files / 835 tests passed** across six separate invocations before the final error-binding patch (not one monolithic suite; cross-cutting files count once in the aggregate):

| Chain coverage | Focused specs (passed tests) |
| --- | --- |
| Local mutation/outbox + ActionQueue/RPC + RetryQueue handoff | `local-mutation-commit.integration` 16; `queue-backup-local-mutation-journal` 19; `action-queue-durable-enqueue.controller` 3; `action-queue-project-processors.service` 60; `batch-sync.service` 61; `retry-queue-action-queue-supersession` 39; `project-deferred-retry-contract` 3; `simple-sync-runtime.controller` 22 |
| Pull/hydration + conflict settlement/archive | `delta-sync-session-boundary` 10; `delta-sync-coordinator.service` 24; `project-data-offline-snapshot.spec-harness` 1; `project-conflict-resolution-settlement` 25; `project-operation-conflict-remote-settlement` 17; `project-conflict-alignment-regression` 14; `conflict-content-diff.helpers` 8; `sync-coordinator-conflicts.service` 13; `conflict-evidence-export` 18 |
| Fallback/reopen + multi-tab + export/restore | `conflict-storage.helpers` 27; `queue-backup-snapshot-handoff-authority` 14; `offline-snapshot-durable-authority` 24; `action-queue-deadletter-idb-recovery` 8; `conflict-storage-delete-commit-boundary` 2; `retry-queue-storage-idb-read-settlement` 9; `retry-queue-storage-safety-closure` 25; `sync-writer-lease` 20; `tab-sync.service` 28; `local-backup-ui-restore-writer-quiescence` 34; `action-queue-owner-storage-concurrency.integration` 9; `disaster-backup.service` 53; `local-backup-ui-restore-stage.service` 28; `action-queue-escape-restore.integration` 12 |
| Account switch / owner fences | `user-session.service` 165; `auth-owner-transition.controller` 20; `retry-queue-cleanup-owner-scope` 4; plus owner/concurrency specs listed above |

The focused runs emitted expected stderr from negative-path simulations (invalid IndexedDB capability, simulated storage/lease failures, aborted signals, Black Box read denial); no test failed. This is focused evidence, not a full matrix or production receipt.

The final error-binding follow-up invocation ran five spec files and passed **130/130 tests**: `sync-state.service` 41, `sync-coordinator-conflicts.service` 13, `batch-sync.service` 62, `project-save-batch-executor.structural-fence` 9, and `batch-sync-structural-fence.integration` 5. `npm run typecheck` also exited 0 on the current dirty worktree. Neither result is a frozen-snapshot or production receipt.

## Unverified and closure rules

The following remain **UNVERIFIED** until target-bound evidence exists:

- Full Vitest matrix, build, full lint/security gates and CI for a frozen final source snapshot. The dirty-worktree `npm run typecheck` and focused tests above do not replace those gates.
- `c98a1c6d` vs local `742d7c1f`/`89168b34` deployed-byte parity; live production `syncError` clearing and authenticated readback.
- Deployment/readback of the scoped error-first binding fix. Its local regression passes, but production behavior remains `UNVERIFIED` until the target build is deployed and authenticated conflict-settlement readback proves the exact residual error clears without crossing project identity.
- Real browser crash/reopen, quota/IDB/localStorage fallback, multi-window Web Locks/BroadcastChannel timing, Ego/browser acceptance and physical Android/iOS behavior.
- Full authenticated cloud RPC/RLS/schema/readback for every project/task/connection/focus/routine/attachment path, live backup/restore and operator acceptance.
- Any production write count, release authorization, rollback execution or release conclusion. **Coverage is not completion.**
