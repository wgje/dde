---
title: Sync Debugging Runbook
status: canonical
audience: ai-agent, maintainer, operator
last_verified: 2026-12-21
source_paths:
  - src/app/core/services/sync/
  - src/services/sync-coordinator*.ts
  - src/services/conflict-*.ts
  - src/config/sync.config.ts
  - src/utils/browser-network-suspension.ts
  - src/services/task-record-tracking.service.ts
  - src/services/project-operation.service.ts
  - src/services/durable-local-write-failure-telemetry.ts
---

# Sync Debugging Runbook

Use this runbook when NanoFlow shows stale data, missing cloud changes, repeated retry items, conflicts, or unexpected offline behavior.

## First Principles

### Manual sync that stays busy

The dashboard labels the awaited stage: frozen local storage recovery, conflict handoff recovery, RetryQueue replay, ActionQueue replay, then diagnostic readback. A busy screenshot alone cannot distinguish a hung request from a large sequential batch. Preserve the queue and inspect the stage and individual last-result evidence before attributing the incident.

Manual RetryQueue calls use a 10-item / 15-second slice budget, checked between operations; an explicit smaller item limit remains supported. This is not an in-flight network deadline. Automatic callers retain their existing scheduling policy. A slice ending with pending items is not remote confirmation, and archived review evidence is not a synced action. The real-component fixture `/#/dev-preview/dashboard/queue-retrying-dark` opens the waiting stage without running a replay; `queue-blocked` and `queue-blocked-result` cover a manual attempt and its explicit blocked outcome.

Browser resume protection is bounded. Hidden, online, and BFCache resume signals may arm a short grace period, but classifying an internal suspension error never starts or extends it. Manual retry waits only for the current grace to end and then enters the normal queue budget; it does not renew that grace.

When replay is deferred or readback remains unproven, retain the RetryQueue/ActionQueue identity and original payload for a later reconciliation. A local error, failed request, or non-success status is not proof that the cloud write failed because the request may already have applied remotely. Do not clear site data to force a transition; reconcile the retained operation before claiming either success or failure.

### Durable local-write failure evidence

Task-structure and project-operation local persistence failures emit one fixed issue message and operational-log mirror, `Local durable mutation failed`, only at durable pre-commit boundaries. Its allowlisted tags are `eventType=local_persistence_failure`, `stage`, `reason`, `entityType`, and `operation`; it does not include payload, content, IDs, or arbitrary error text. Use the tags to distinguish `queue-frozen`/`storage-failed` from owner incarnation loss, retry-supersession or restore fencing, unsupported storage, and quota errors. The original local logger retains the native error for local diagnosis.

### Monitoring coverage and quota policy (2026-12-21)

| Boundary | Evidence and regression seam |
| --- | --- |
| Task/connection/structure durable commit and local snapshot | `task-record-tracking.service.spec.ts`: result stage/reason, unchanged UI on failure, stale-owner suppression |
| Project create/update/delete/import snapshot | `project-operation.service.spec.ts`: rollback, exportable original state, owner switch |
| ActionQueue enqueue, including attachments/preferences/focus/routine entries | Shared enqueue observer; current owner uses the strict supersession persistence path, not the legacy non-strict method. `action-queue.service.spec.ts` verifies actual strict failure, lease contention and protected restore |
| Queue storage freeze | `action-queue-storage.service.spec.ts` and `disaster-backup.service.spec.ts`: one transition event; export retained even when telemetry throws |
| RetryQueue durable write/removal and terminal evidence | `retry-queue-durable-telemetry.spec.ts`, `retry-queue-legacy-review-preservation.spec.ts`: final failure only, fallback success stays local, IDB transaction abort is a storage failure, stale session never inherits replacement owner |
| Uncaught startup/window/promise/Angular failures | Existing startup buffer, SDK global handlers and `GlobalErrorHandler`; persistent chunk recovery failures bypass initial recovery-noise filtering |
| SDK import failure/offline delivery | `sentry-lazy-loader.service.spec.ts`: bounded retry, capture-time owner, offline diagnostic-only transport. Replay bypasses the offline wrapper because the SDK otherwise queues it before `shouldStore` |
| Production source attribution | Manual production upload builds hidden JS maps, stages them privately, uploads release-bound artifacts to `dde-tj/nanoflow`, strips maps before deploy, then validates public artifacts |

Errors use `sampleRate=1` **before** bounded deduplication: at most 60 distinct events per minute per page, one representative per key per minute, 256 tracked keys. Structured Logs permit only the local-persistence allowlist and 30 keys/minute. Repeats are counted locally; the next eligible error includes the suppressed count. Trace sampling remains 5%, session Replay is 0%, error Replay is 10%; console payloads are not mirrored into Logs. These are per-page controls, not an organization-wide billing cap. Offline storage has 30 envelope slots and may be unavailable/full; it is best effort and never shares business queue tables.

Expected offline, explicit cancellation, stale owner and writer contention remain local diagnostics. Generic fetch, unexpected constraint violations and unexpected IndexedDB aborts must not be globally ignored merely by message/name. Inherited business entity IDs/payloads are scrubbed; local-persistence events additionally discard arbitrary inherited context and breadcrumbs.

Source maps are never public artifacts. The production workflow requires a valid browser DSN and a step-scoped CI `SENTRY_AUTH_TOKEN`; an absent token or failed private upload blocks release instead of silently deploying without symbolication. No post-build debug-ID injection is used: release + upload URLs match the exact already-hashed JS, preserving Angular service-worker integrity. Official references checked through Context7: `/getsentry/sentry-javascript/10.32.1` (v10 top-level Logs settings) and `/getsentry/sentry-cli` (release/URL hidden-map matching, validation and upload). Runtime lockfile version must still be checked separately.

Known boundaries: a hard renderer crash/OOM, JS disabled, a blocked ingest endpoint, permanent offline/IDB denial, exhausted server quota, SDK never loading, and server-only errors without server instrumentation cannot be guaranteed captured by a browser SDK. No client event query can establish absence of these failures. Release closure requires an authenticated browser flow, a deliberately tagged safe telemetry receipt, private sourcemap readback and release-scoped issue/log/drop queries; unit tests alone are not production proof. Never promise every future error is observable or infer screenshot quota exhaustion from a generic save-failure toast.

`queue-frozen` is a storage/readback fail-closed state, not a generic label for every failed local mutation. Owner restoration, restore barriers, writer/lease contention, and unsupported capabilities can block or defer the same write without proving quota exhaustion. Do not unfreeze, clear queues, or discard evidence merely to obtain a different status; first preserve the queue/evidence and identify the emitted stage and reason.

An exact task queue-only replay that cannot complete its durable handoff must enter durable deferred settlement rather than returning a fake `retry-scheduled` result and stopping every later action. Preserve its action/operation/payload identity, retain retry count for a controlled deferral, and schedule backoff. Independent actions may continue; dependents of a deferred create remain paused. Failed local settlement still stops the pass. ActionQueue passes process at most 8 attempts / 15 seconds between operations and schedule a fenced continuation after releasing the lease; no processor is raced against a timer or allowed to keep writing after lease release. A retained first batch must not starve unseen later rows.

Continuation passes share the scheduler retry timer. The controller retains owner/generation-scoped retry deadlines and rearms the earliest retained retry after a continuation cohort, so a zero-delay continuation cannot consume the only wakeup. An intervening local mutation pass respects the remaining delay. Ordinary scheduler requests retain future timers; a lease-unavailable result schedules a bounded retry. Explicit queue clearing cancels the old timer. These deadlines are in memory; after a cold reload only validated persisted reconciliation deadlines can be reconstructed. Other cold rows use the existing processing path rather than an inferred one-second deadline; rows blocked before examination still need a later trigger. Explicit manual sync may inspect a retained operation before its automatic deadline, while processor reconciliation, held/auth/protocol/storage and dependency guards remain enforced. A successful create wakes retained dependents even when they occurred earlier in queue order. The `deferred`/`retryable` flags alone are not a classification contract: task replay deferral requires its exact error code, reason, action kind and entity evidence, and terminal business decisions retain precedence.

The read-only `sync_check_protocol` probe aborts after 10 seconds and releases its shared promise. A late success cannot enable writes; transient failures retain the existing cooldown before a fresh probe. Write RPC deadlines remain unchanged. ActionQueue task replay now checks a complete authoritative task snapshot before replay and after an ambiguous dispatch failure: an already-matching write settles without another upsert; unreadable results remain pending for reconciliation. Queue identity and original payload remain durable, while this ActionQueue path does not add RetryQueue `lastFailure.remoteOutcome` metadata. A deployment/version match alone does not establish recovery of a particular phone queue.

Do not start by changing merge logic. Establish which layer is failing:

1. local store state
2. IndexedDB persistence
3. retry queue
4. Supabase auth/session
5. cloud query field selection
6. LWW timestamp comparison
7. tombstone handling
8. UI status rendering

## Explicit queue snapshot settlement

An explicit owner-scoped snapshot save must report success only after durable readback matches the captured full action payload, not merely after localStorage or the IndexedDB write request succeeds. A mismatch returns false to the mutation caller and retains the current owner's freeze; it must not authorize dropping the original operation. Old-owner saves still verify that owner's durable bytes, without freezing or thawing the newly active owner. Capture the candidate before awaiting storage so subsequent in-memory edits cannot change the evidence being checked.

Readback equality is necessary but not sufficient for concurrent writers: a stale full replacement can overwrite another context's committed action and then read back consistently. Audit snapshot writes against the durable mutation contract as well; do not solve this by clearing queues or unconditionally unioning removed operations back into the outbox.

## Conflict count without readable details

A positive conflict count with an empty detail list is an unread/failed-read state, not evidence that the conflict was resolved. The dashboard keeps the conflict count and shows an explicit retry-read action; it must not choose local/cloud data or delete evidence to remove the badge. Repeated failed reads retain this state. A later successful read restores the normal comparison and resolution controls.

Use the isolated real-component fixture `/#/dev-preview/dashboard/conflicts-unavailable` for the unread state and `/#/dev-preview/dashboard/conflicts` for the readable result. Each visit creates fresh in-memory state; neither URL resolves a conflict, changes durable storage, nor contacts the cloud.

## Historical operation evidence is not a current remote baseline

When a conflict record has no `remoteSnapshotFresh: true` project snapshot, operation-level `remoteEntity` values are historical evidence from individual failed writes. Keep them visible for audit, but do not use them to populate the current remote task list or generate automatic resolution recommendations. The dashboard must require a fresh remote baseline before showing/applying system suggestions. Use `/#/dev-preview/dashboard/conflicts-stale-snapshot` to verify the stale-evidence state without cloud or durable writes.

## Fast Triage

| Symptom | Likely layer | First evidence |
| --- | --- | --- |
| UI changed but cloud did not | RetryQueue or push failure | retry queue contents, sync logs |
| Cloud changed but UI did not | pull/merge/cursor | project cursor, cloud query result |
| Task content disappeared | task field selector or mapper | `FIELD_SELECT_CONFIG`, row mapper |
| Deleted connection reappeared | tombstone handling | connection tombstone query |
| Project push rejects | remote freshness or clock uncertainty | project push conflict error |
| Repeated "Failed to fetch" | connectivity or circuit breaker | network probes, circuit breaker state |
| User loses access after offline edits | RLS permission denied path | rejected-data isolation |

## Evidence Collection

Collect:

- active user ID
- active project ID
- online/offline state
- local task count and connection count
- last project sync cursor
- pending retry queue item count
- latest Sentry breadcrumbs for `sync`
- failing Supabase error code after `supabaseErrorToError()`
- whether `content` appears in task select fields

## Local Store Check

Inspect owner stores:

- `TaskStore.getTasksByProject(projectId)`
- `ProjectStore.getProject(projectId)`
- `ConnectionStore.getConnectionsByProject(projectId)`

If local stores are correct but UI is wrong, inspect component or computed state.

If local stores are wrong but IndexedDB is correct, inspect restore/merge path.

If IndexedDB is wrong, inspect persistence and local write path.

## IndexedDB Check

Relevant service:

- `src/app/core/state/store-persistence.service.ts`

Check:

- project exists
- task count matches expected
- connection count matches expected
- data validation warnings/errors
- localStorage fallback key `nanoflow.idb-fallback.<projectId>`

## Cloud Pull Check

Relevant services:

- `project-cloud-list.service.ts`
- `project-detail-loader.service.ts`
- `project-data.service.ts`
- `task-sync-query.service.ts`
- `connection-sync-*.ts`

Check:

- expected user ID passed to Supabase client provider
- RLS result is not silently empty because of auth mismatch
- task select includes `content`
- cursor has safety lookback
- tombstones are queried and applied

## Cloud Push Check

Relevant services:

- `project-push.service.ts`
- `project-save-*.ts`
- `task-sync-push.service.ts`
- `connection-sync-*.ts`

Check:

- remote freshness query result
- local and remote `updated_at`
- conflict error type
- retry queue enqueue result
- terminal rejection state

## Conflict Check

Relevant services:

- `conflict-detection.service.ts`
- `conflict-resolution.service.ts`
- `conflict-auto-resolver.service.ts`
- `conflict-storage.service.ts`

Check:

- local timestamp
- remote timestamp
- clock sync reliability
- soft delete state
- dirty field protection window

## Required Commands

For a code change touching sync:

```bash
npm run docs:context7:validate
npm run test:run:services
```

For broader verification:

```bash
npm run test:run:verify
```

For E2E-critical paths:

```bash
npm run test:e2e
```

## Fix Pattern

1. Reproduce with a targeted test or existing failing lane.
2. Identify the failing layer.
3. Fix the owner service, not the symptom UI.
4. Add a regression test for the invariant.
5. Update [../contracts/sync-contract.md](../contracts/sync-contract.md) if the invariant changes.

## Frozen queue recovery and evidence export

- A writable localStorage mirror does not prove durable queue recovery. Wait for the IndexedDB backup and owner-scoped readback; compare normalized complete action snapshots, not just action/operation IDs.
- Frozen retries await asynchronous persistence without overlapping attempts. Stop invalidates late results. Retry exhaustion may be restarted by an explicit recovery attempt; a failed mirror probe must not block the real IndexedDB fallback.
- “下载队列材料” exports queue recovery material with explicit coverage. “导出安全包” is the local evidence export for legacy review, conflicts and recovery state; deferred cloud coverage remains explicit. Neither action resolves conflicts or clears browser storage.
- Isolated real-component previews: `/#/dev-preview/feedback/sync-frozen`, `/#/dev-preview/feedback/sync-review`, and `/#/dev-preview/feedback/sync-exported`. The export interaction is memory-only and the result link performs no export.
- Candidate tests and deployed assets are not proof that an existing phone queue recovered. Preserve site data and require device-bound export, loaded-build and durable readback evidence before claiming production closure.


## Storage read failures versus corrupt snapshots

- A denied `localStorage.getItem()` is an I/O/access failure, not proof that the stored queue JSON is corrupt. Keep the original bytes untouched and attempt the owner-scoped IndexedDB restore.
- Only a value that was successfully read and then fails structure/JSON validation is corruption evidence; preserve the source and fail closed if no valid durable copy can be restored.
- If both the local mirror and durable IndexedDB restore fail, freeze writes and keep the queue exportable. Do not translate a single localStorage read exception into a storage-disaster claim.

## Conflict handoff settlement boundaries (2026-12-03 candidate)

- Queue acceptance (`queued`/`deferred`) is not completed conflict resolution. Retain the active conflict until the exact owner/session/fingerprint handoff settles; never clear a replacement conflict.
- A completed queue action must retry exact stored-conflict retirement before queue removal. A failed retirement is retryable, not permission to orphan the conflict record.
- Legacy random-operation handoffs may be reused only when a unique held action matches owner, project, conflict fingerprint, payload digest, and canonical payload. Competing decisions must remain intact and fail closed; never append another competing write or overwrite the saved decision.
- Conflict suggestions require an explicitly fresh remote snapshot. Historical operation evidence remains inspectable but cannot substitute for current remote task content or counts.
- At writer claim only, quota recovery may reclaim expired, schema-valid, key-bound writer metadata for the same owner without a live local holder, then retry persistence exactly once. Restore sentinels, malformed records, other owners, queues, conflicts, and business data are not reclamation targets. A raw-value recheck narrows cross-tab renewal races but is not an atomic cross-tab lock. Heartbeat failures retain fail-closed ownership-loss semantics.
- These are candidate code/test contracts, not production or phone-recovery proof. Keep existing site data and require deployed-build, owner-scoped durable queue/conflict readback, and device evidence before closure.

## Durable conflict identity and late evidence (2026-12-03)

- Freeze the decision-bound preimage during required/reserved/effects-applied/complete. Keep distinct later observations outside the frozen fingerprint; do not truncate unexported payloads or collapse attempts by action ID.
- Complete retirement promotes only pending late evidence. Older observations move to historical export evidence rather than becoming another pending conflict forever. An exact owner/action/operation/digest/fingerprint/reservation receipt fences crash recovery from the replacement record.
- Legacy fingerprint drift is repairable only from the exact validated durable queue decision; preserve the drifted snapshot rather than replacing it without evidence.
- Save re-reads and merges under one IndexedDB readwrite transaction. Only transaction completion proves commit; individual request success does not. Context7 `/mdn/content` checked 2026-12-03: [Using IndexedDB](https://developer.mozilla.org/en-US/docs/Web/API/IndexedDB_API/Using_IndexedDB), [transaction complete](https://developer.mozilla.org/en-US/docs/Web/API/IDBTransaction/complete_event).
- Owner/session fences are rechecked after awaited retirement, and completion reads back remaining conflicts before clearing active state. Quota/access failure remains fail-closed; no queue or business payload is reclaimed.

- Per-record backpressure rejects a conflict record above 8 MiB before any replacement or fallback mirror write. Existing bytes remain intact and capture reports failure, so callers retain the original pending action. This is not automatic export or quota recovery; export/review is required before retrying a genuinely oversized payload. Repeated identical content or timestamp-only observations do not allocate additional project snapshots.

- Retirement keeps an acknowledged durable receipt so an old localStorage mirror cannot resurrect a completed decision. Pending reads/counts omit acknowledged records; safety exports explicitly include them. New actual conflict saves reopen pending status. Identical late snapshot content is coalesced across observation timestamps without dropping distinct edits.

- RetryQueue 删除保护在 IndexedDB 提交后仍核对镜像。实际缺失的镜像可通过非 fallback 回读。读取失败、无法解析、版本未知或队列 ID 缺失或重复时保留原始证据和 pending fence，并记录 `retry-queue.mirror-envelope-unreadable`。
- fallback 提升必须与 save 共用同一 IndexedDB readwrite 事务的重读/合并边界；只有 transaction.oncomplete 后才能清镜像。回归覆盖提升跨 complete 竞态及 put success 后事务 abort，禁止旧镜像覆盖完成凭据。

- fallback 迁移后的 getConflict/getAllConflicts 返回值必须基于事务后持久状态重新合并，避免数据库已退役但界面仍收到迁移前 handoff；单条和列表都覆盖完成竞态。

## 2026-12-04: retained identity, paused session and frozen conflict resume

A retained account ID/email is not a cloud-session or online proof. The sidebar reads SyncState and uses one status slot: a confirmed expiry shows a re-login action instead of the ordinary sync summary. SyncStatus uses cloudSyncPausedReason only as pause evidence, not proof of sign-out. An authenticated onSessionRestored event clears the old cloud pause even if sessionExpired was already false; a cached account alone must never clear it.

On cold password sign-in, AuthService attaches the SDK listener before the credential request so the accepted SIGNED_IN transition can settle expiry. The resume path never expires an anonymous session or turns an unclassified refresh failure into expiry. Keep existing expiry stable while refresh is in flight, and gate new terminal transitions on the current owner/client/session fence. To exercise the sidebar separately from real authentication, use /#/dev-preview/sidebar/mobile-session-expired-dark and /#/dev-preview/sidebar/mobile-session-restored-dark.

Conflict selection with an existing durable handoff resumes that original decision, never silently submits the newly clicked replacement. If the queue is frozen, retryFrozenStorage first reuses the owner-fenced persistence/readback path; failed retry reports storage-paused and preserves the payload. A confirmed clearQueueFreeze resets storageFailure and asynchronously wakes handoff recovery/queue processing only while the captured owner/load fence remains current. Export safety evidence before manual cleanup; no forced unfreeze, storage deletion, ID remapping or auth.users edits.

Regression seams: SessionManager session-restored event, SyncStatus real templates, sidebar real template, ActionQueue storage readback + requester wakeup, failed-save/owner-change paths, DisasterBackup frozen replay export. Native details collapses operation evidence without removing it. Preview: /#/dev-preview/feedback/sync-expired, sync-paused, sync-restored and /#/dev-preview/dashboard/conflicts, resolved. Fixtures are memory-only, not phone/production recovery proof.

External reference checked with Context7 /supabase/supabase-js: getSession retrieves a stored session; account presence alone is not authenticated server authorization. SDK API behavior is version-dependent; no SDK upgrade is included here.

Integration doubles for ActionQueueProjectProcessors must expose queueFrozen; batch terminal-conflict and shared processor fixtures now model it explicitly. ProjectOperation assertions distinguish a recovery request from observed recovery progress. The first expanded matrix caught missing test-double shape and stale toast expectations; these are corrected rather than bypassed.

Production follow-up: retained legacy review evidence can make status red while embedded/compact templates incorrectly fall through to cloud-success text. Both now prioritize legacyReviewCount; embedded and full panels share the same legacy-review export template. Counts remain preserved, not auto-replayed or acknowledged. Real embedded preview: /#/dev-preview/feedback/sync-review-embedded.


## 2026-12-04 explicit-choice receipt convergence

- Supabase JS RPC `{ data, error }` reports transport/database errors separately from application statuses inside `data`; HTTP 200 is not settlement. Context7 `/supabase/supabase-js` checked this response boundary and RPC error extraction in this run.
- A persisted rejection is replayed unchanged by `sync_resolve_operation_replay`; never re-stamp that operation or silently change its payload/ID. For allowlisted stale upsert rejection only, load a complete owner-scoped project and compare the actual RPC serialization surface (project, tasks, connections and tombstones), excluding only timestamp/version counters. The rejected entity's observed timestamp must reach its rejection watermark. Missing timestamp, missing deletion evidence, extra/duplicate entity, different fields, permissions or stale identity remain HOLD.
- A matching graph is an independent convergence confirmation, not a claim the rejected operation wrote it. Pass confirmed cloud timestamps to both foreground/background settlement; exclude the settling action from pending overlays, retaining all other queued actions.
- Await the registered durable recovery controller for foreground clicks, then require exact retained retirement evidence before reporting completion. Empty/failed reads alone never prove success. A different new selection must not overwrite an active durable decision.
- Regression seams: project-conflict-direct-sync.service.spec.ts, sync-rpc-client.service.spec.ts, project-operation-conflict-handoff-resume.controller.spec.ts, project-conflict-convergence-backup.integration.spec.ts. Real IDB tests retain original payload/operation receipt through snapshot failure and archive original evidence on success. These are synthetic/local, not proof of phone recovery or deployment.
- Real component preview: /#/dev-preview/dashboard/conflicts before, /#/dev-preview/dashboard/resolved after; click a choice. Opening the result performs no write. The preview is fresh in-memory only and does not contact the cloud.


### 2026-12-04 冲突选择与恢复分流

冲突中心已有持久化选择时只显示“继续完成原选择”，不再展示会被原决策覆盖的新选择按钮。恢复入口不会创建新选择；记录已经变化或缺失时保留当前状态并刷新。处理中重新读取列表不会解锁重复提交，成功提示只在确认完成且当前列表没有该冲突时出现。真实差异仍保留，不能把继续重试当作必然解决。

开发隔离预览：`/#/dev-preview/dashboard/decision-pending` 为保留原选择但未完成，`/#/dev-preview/dashboard/decision-ready` 为可完成原选择；点击“继续完成原选择”。结果静态页 `/#/dev-preview/dashboard/resolved` 不执行处理。均为内存虚拟数据，不访问云端或改动用户数据。

The initial conflict modal now routes a noncompleted choice/plan to the persistent conflict center with a non-cancel pending result; active evidence is not cleared. Success text no longer attributes a resumed durable decision to the newly clicked strategy. Original nonconverged stale decisions remain HOLD; this UI/routing change is not safe supersession and does not claim those records can yet be completed.

When the Sync Center falls back to a raw queue export, it reports the strict backup failure using bounded recovery export categories. Raw artifacts support inspection.

Cross-queue reservation admission checks any existing localStorage copy of the exact retry row against its IndexedDB preimage before mutating the live queue. A mismatched mirror stops repeated reservation attempts until the evidence is reconciled.
