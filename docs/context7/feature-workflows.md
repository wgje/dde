---
title: Feature Workflows
status: canonical
audience: ai-agent, maintainer
last_verified: 2026-06-09
source_paths:
  - src/app/core/shell/workspace-sidebar-panel.component.ts
  - src/app/core/shell/workspace-sidebar-focus-tools-load-state.controller.ts
  - src/app/features/text/
  - src/app/features/flow/
  - src/app/features/focus/
  - src/app/features/parking/
  - src/services/dock-*.ts
  - src/services/black-box*.ts
  - src/app/core/services/sync/project-sync-cursor.service.ts
  - src/services/queue-backup-deadletter-write.helpers.ts
  - src/services/delta-sync-coordinator.service.ts
  - src/app/core/services/sync/project-offline-snapshot.service.ts
  - src/services/offline-snapshot-write-order.controller.ts
---

# Feature Workflows

This page summarizes the major user-facing workflows and the architecture boundaries that protect them.

## Parking and task sidecar separation

Parking owns scheduling (`expected_minutes`, `wait_minutes`, `cognitive_load`), parking/focus markers and the park action. Task sidecars project only attention, risk, resources and tags. Text and Flow render independent groups and call the same context-only summary. The split changes no schema, ID, draft persistence or sync write path; planning-only tasks must not create sidecar markers or wings. Text editor read mode keeps its context-only sidecar summary as a sibling of the parking planner; leaving edit mode must not hide attention context. Direct fixtures: `task/combined-preview` and `task/combined-mobile-preview`.

## Independent save acknowledgements

Text/Flow planner state is aggregated from the latest request for each field, not the latest request overall. A failed field stays failed until that field is saved, a separate pending field keeps the aggregate pending, and owner/task retirement invalidates old tickets. Projection refreshes are not acknowledgements. Planner/attention draft cleanup requires a current per-field revision, including identical-value retries. The tracker carries no payloads and changes neither persistence nor queue order. Planner patches capture only requested fields at enqueue; normalization runs inside the recorder FIFO callback using the authoritative execution task. Adjacent queued edits must not restore old minutes/load or resurrect explicitly cleared values.

## Attention commands and durable execution

New Text/Flow attention rows receive a client UUID when created and retain it through rapid edits before acknowledgement. Attention requests copy row bytes and allocate missing client UUIDs before waiting in the recorder FIFO. At execution, normalization uses the authoritative task's metadata: preserved pinned state and existing-row creation timestamps; update timestamps are assigned at execution. A missing target returns false rather than acknowledging a no-op. The request remains a replacement of the submitted row list, not an implicit union that resurrects removed rows. Failed enqueue cannot publish changed local state. Full task content and stable attention IDs remain in the outbox payload for inspection/replay.

## Durable recorder and conflict cleanup lifecycle

The recorder reserves its tail barrier before running a mutator, so synchronous reentrant submissions join the same FIFO. Each barrier is released on success or rejection; only the exact current tail can clear the queue. Caller failures remain observable, later commands continue, and destroyed recorders reject new submissions. Session retirement invalidates old commands without allowing a new writer to overlap old in-flight IO.

A resolved-conflict action at local-handoff `complete` remains a durable recovery anchor until conflict deletion succeeds. A retry must repeat conflict cleanup before removing that action, without repeating already-applied snapshot/publication effects. Missing conflicts still require canonical owner-bound completed-action removal, not broad queue cleanup.

## Owner dead-letter durability boundary

Old-owner terminal settlement waits for a dead-letter IndexedDB transaction to commit before publishing its local mirror and removing the exact pending action. The append reads and merges the latest owner record in the same transaction, rejects identity collisions/malformed owner evidence, and never evicts an existing recovery action at capacity. Migration seeds from local storage apply only when the owner has no durable dead-letter record; an existing empty record is authoritative and must not resurrect a dismissed snapshot. A completed handoff reuses its first valid removal authorization so an aborted pending-action delete can resume without changing recovery identity. Current-owner durable retry settlement now uses the same committed append path, verifies unique full action and local-handoff identity before retry and removal, and checks the captured owner/storage generation across awaits and inside each mutation. Owner/session retirement before the updater preserves pending recovery evidence; a removal already durably committed can be reported without publishing into the replacement session. Legacy synchronous dead-letter entry points and snapshot writers remain separate audit surfaces.

## Missing-processor timeout quarantine

Processor registration must finish before aged actions can be quarantined. The processing loop awaits `moveToDeadLetterDurably`, counts only committed recovery/removal, and stops on persistence failure, missing/changed identity or retired owner/writer lease. It reuses the exact owner-scoped durable terminal controller, preserves the original timeout reason and retry budget, authorizes completed handoffs before quarantine, and retains incomplete handoffs. A memory-only writer cannot quarantine protected handoff evidence. Legacy processor-internal synchronous quarantine and manual snapshot writers are not covered by this path.

## Text View

Text view is the default daily workflow and the default mobile surface.

Use it for:

- fast task creation and editing
- hierarchical organization
- filtering and search
- Markdown content editing
- mobile-first task management

Architectural expectations:

- Text operations go through task services and stores.
- Edits persist locally first.
- UI should not wait for cloud sync before reflecting user input.

## Flow View

Flow view uses GoJS to visualize task structure and relationships.

Use it for:

- graph inspection
- spatial task organization
- relationship lines and labels
- PNG, SVG, or Markdown context export

Rules:

- Flow view is not the mobile default.
- Flow should be lazy-loaded.
- Do not keep GoJS diagram instances alive under `visibility:hidden`.
- Destroy and recreate diagrams when view lifecycle requires it.
- Flow events are decoupled through `FlowTemplateService -> flow-template-events.ts -> FlowEventService`.

## Parking Dock

Parking Dock is for tasks that should be paused without being lost.

Key concepts:

- parked tasks are still tasks
- parking metadata lives on tasks through `parkingMeta`
- dock entries can point to project tasks or dock-created inline tasks
- wait timers, reminders, main-task state, and focus transitions are part of dock state

Important status values:

- `pending_start`
- `focusing`
- `suspended_waiting`
- `wait_finished`
- `stalled`
- `completed`

User-facing dock behavior:

1. Park a task from Text or Flow.
2. Optionally set reminder, wait, load, or expected time.
3. Let Dock or Focus Console promote work when appropriate.
4. Complete, suspend, resume, or return task context.

## Focus Mode

Focus Mode is a higher-level execution workflow. It includes:

- Gate: review pending Black Box entries
- Strata: resurface completed or historical items
- Focus Console: execute docked or selected tasks
- fragment phase: small interlude tasks and breaks

Core limits:

- `FOCUS_CONFIG.GATE.MAX_SNOOZE_PER_DAY = 3`
- speech transcription quota is 50 per day
- Strata displays up to 30 days

Focus session state uses versioned snapshots. `FocusSessionStateV2` includes command center tasks, combo-select tasks, backup tasks, routine slots, high-load counters, and burnout state.

## Black Box

Black Box is for quick capture before organization.

Text capture:

- offline capable
- creates `BlackBoxEntry`
- processed later through Gate or Focus flows

Speech capture:

- records audio locally
- caches offline audio when needed
- sends audio to Supabase Edge Function `transcribe`
- uses Groq `whisper-large-v3`
- deletes or stops retaining audio after transcription workflow as implemented by capture services

## Task Sidecar / Attention Metadata

Task sidecar information is stored in `attentionMeta`.

It is an attention summary layer, not a graph topology layer. It should not create new Flow nodes or links.

Use it for:

- risks
- blockers
- waiting notes
- user-written attention items
- compact badges in Text and Flow surfaces

## Android Widget

The Android widget path uses:

- Android TWA host package `app.nanoflow.twa`
- Supabase Edge Functions for registration, summary, notifications, and actions
- optional FCM dirty push
- fallback refresh paths when FCM is unavailable

Widget-related Edge Functions:

- `widget-register`
- `widget-summary`
- `widget-notify`
- `widget-black-box-action`
- `widget-focus-action`

If `android/app/google-services.json` or FCM secrets are missing, the widget path should degrade to manual refresh, unlock-triggered refresh, or WorkManager periodic refresh.

Widget summary content and operation eligibility are separate. A title retained in a Focus snapshot does not authorize a missing, archived, completed, deleted, or inaccessible project task. Only an explicitly `dock-created` task with an inline title, no source project, and no known task row can use the inline fallback. Legacy unclassified snapshot content remains inspectable rather than being guessed into an actionable task. Lookup uses a task-ID set and task/project maps, avoiding a per-slot database query. Task-row existence is checked even with zero accessible projects, so a known inactive/foreign row cannot become an apparent missing-row inline fallback.

Task deep links resolve against the current project task projection. The global task cache is only a rejection hint; it cannot authorize another project's task. Route project identity, owner generation and target availability are checked at initial resolution, retry and final publication, including deferred centering. Archived/deleted targets fall back to the workspace; completed task history remains navigable under the existing web contract. Isolated real-controller previews are `/#/dev-preview/task-deep-link/valid-before`, `archived-before`, and `cross-project-before`, with corresponding `*-result` links that execute no action on load. These fixtures do not prove native launcher or cloud settlement.

Native Focus replay confirms a matching `ok/action/taskId` business receipt, rather than HTTP status alone. Existing server receipts omit `operationId`; when supplied it must match. Malformed or mismatched success bodies retain the original operation for retry. Gate replay requires a current nonempty widget-instance identity. A rejected optimistic Gate update may restore its durable preimage only when owner, instance, publication epoch, selected entry and optimistic summary still match; later publication wins. Missing proof uses a review state rather than inventing confirmation. Privacy enablement removes temporary Gate preimages without removing original replay evidence. These are source contracts; final native tests and device acceptance are recorded separately.

## Import, Export, Trash, and Recovery

Recovery tools are part of the core product, not auxiliary features.

Supported paths:

- JSON export/import for structured project data
- attachment ZIP export/import for files
- trash restoration for deleted and archived tasks
- local desktop auto-backup where supported
- disaster backup and rejected-data isolation paths

High-risk changes must preserve recoverability and avoid irreversible deletion.

## 侧栏工具按可见意图与首屏后延迟加载

`WorkspaceSidebarPanelComponent` 在 mobile + sidebar-open 的 after-render write 阶段，以 untracked 调用现有 onToolsIntent；桌面端在首屏交接后延迟 1500ms 准备 Focus/录音动态组件。录音仍受 isBlackBoxEnabled 偏好控制。无 hover 触屏打开侧栏即可准备动态组件，桌面端也不再要求先悬停或点击占位按钮；实现不把 Focus/录音模块改为首屏静态依赖，也不等待模块后才显示 Text。

`WorkspaceSidebarFocusToolsLoadStateController` 每次尝试保留 idle/loading/ready/failed 状态。模块未返回时约15秒截止到 failed，显示现有中文重试入口；重新显式激活建立新 attempt，晚到旧结果不改变已失败状态。deadline 不删除缓存、队列或用户数据；后台 timer throttling 不等于严格15秒墙钟保证。组件准备不自动切换专注、不自动录音、不触发麦克风许可。

组件回归覆盖移动关闭不预载、移动打开无 hover 自动准备、桌面首屏后延迟准备两工具、不抢焦点、loading/failure/retry可见、失败无渲染重试循环。控制器测试覆盖超时、晚到结果、重试与销毁。它们不证明真实网络、麦克风或生产功能已恢复。来源：`src/app/core/shell/workspace-sidebar-panel.component.ts`、`src/app/core/shell/workspace-sidebar-focus-tools-load-state.controller.ts`；用户说明见 handbook/02-use-nanoflow/04-focus-mode.md 与 05-black-box.md。


## Mobile sidebar viewport resize safety

The shell normalizes its window provider once at the viewport-resize host boundary and passes the same provider to listener registration and the lazy resize controller. A browser default uses window; an explicit no-window provider remains a no-op. Cleanup and generation fencing discard late callbacks. Import failures remain visible as warnings, while a missing provider cannot be misreported as a chunk failure. This boundary is independent of Flow viewport persistence: Flow pan/zoom is local owner-scoped snapshot state and does not initiate task cloud writes.

## Black Box SVG action semantics

Entry, panel, mobile drawer and Strata restore icons use inline 24-unit SVGs with
`currentColor`, rounded strokes and hidden decorative semantics. Visible labels
remain the primary meaning: read, complete, delete, pending sync and restore.
Actions are visible without hover; rows wrap rather than overflow on narrow screens.
This changes presentation only: durable methods, sync decisions, confirmation,
keyboard shortcuts and local-first persistence are unchanged.

## Mobile Dock transparent entry

The collapsed mobile Dock uses a transparent label/count and upward chevron with a 44px touch target. In Focus the current task card owns the available viewport; the Dock entry stays visually subordinate. Isolated development previews: `/#/dev-preview/dock/mobile-entry` (tap to open), `/#/dev-preview/dock/mobile-open` (expanded result), `/#/dev-preview/dock/mobile-focus` (Focus main task), `/#/dev-preview/dock/mobile-focus-open` (drawer over the task), and `/#/dev-preview/dock/mobile-focus-preview` (candidate preview). Fixture data stays in page memory only.

The expanded drawer keeps a 44px drag handle and follows the pointer after a 6px activation threshold. The same gesture can reverse direction; release chooses compact, expanded, or closed from distance and velocity. At the top of the list, a downward gesture can hand off to the drawer, while normal list movement keeps scrolling. In Focus, selecting a candidate replaces the sheet with a transparent wall preview; closing it returns to the current task, while confirming emits the task switch only after explicit action. Keyboard ArrowUp/Home expands and ArrowDown/End collapses before closing. Reduced-motion mode removes decorative transforms while retaining the same states and controls. The ready expanded result is `/#/dev-preview/dock/mobile-expanded`; all fixtures remain virtual and local to the preview.

Desktop Focus keeps the quiet console card centered while the radar supplies sparse candidate and waiting rails. A selected candidate opens a text-first preview on the left wall with the confirmation action attached to the preview; the main card does not move. Isolated real-component previews: `/#/dev-preview/desktop-dock/main` and `/#/dev-preview/desktop-dock/radar-preview`.

## Archived task visibility boundary

`ProjectStateService.visibleTasks` is the shared main-view projection for stage tasks, unassigned tasks, root options, unfinished items and checklist item counts. It excludes soft-deleted and `status === 'archived'` entities while `tasks()` and validated whole-project snapshots retain the complete entities so unarchive and export can restore the original ID/content. Do not apply this view projection to synchronization serializers, metadata shells, or backup payloads.

### Focus conflict compare-and-archive entry (2026-11-29)

`SyncStatusComponent` offers a guarded “compare and archive local copy” action for a preserved remote-newer Focus dead letter. It reads the exact remote session ID through `FocusConsoleSyncService.readFocusSessionById`, validates owner/session evidence, then calls the owner-scoped atomic archive API. It never retries the stale mutation, changes active Focus state, advances sync cursors, or treats the result as an ACK. Missing remote evidence, owner changes, unknown results, and archive failures keep the original dead letter and export path visible.

## Entity processor durable quarantine boundary (2026-12-06)

Connection, task, preference, and focus/routine processors await `moveToDeadLetterDurably` before treating legacy isolation as complete. The stop guard distinguishes “continue normal processing” from “quarantine unconfirmed”: a false acknowledgement must neither become successful removal nor fall through into a cloud mutation. Only a `dead-letter` acknowledgement with the captured owner and processor lease still current can display the completed-isolation notice. Throws and unconfirmed outcomes preserve pending evidence; original foreign/unknown owner metadata is not relabelled.

Regression entry: `src/services/action-queue-entity-quarantine.integration.spec.ts` covers delayed acknowledgement, failed/missing/retry results, owner changes, lease retirement and unchanged source payload. Coordinator verified 4 related files /52 tests. This is processor contract evidence with a mocked facade, not proof of every real-IDB or remote RPC path. Full ActionQueue integration remained RED in seven project legacy-API assertions at the recorded worker run; project integration must be rerun after its owner finishes.

A separate snapshot-authority regression exposes two currently unfinished boundaries: generic backup can remove a completed conflict handoff, and same action/operation IDs can conceal removal of incomplete handoff metadata. See `src/services/queue-backup-snapshot-handoff-authority.spec.ts`; do not declare global conflict cleanup closed until generic writes and legitimate exact-authority transitions both pass.

### Generic snapshot vs exact handoff authority (2026-12-06)

`QueueBackupService.backupQueue` now uses a `generic-snapshot` intent: it may refresh sync bookkeeping and unrelated actions, but cannot remove or rewrite existing local-handoff payload/evidence, including completed handoffs. Duplicate replacement identities and stripping/promoting/downgrading evidence reject without changing the persisted snapshot or `savedAt`. The strict read-modify-write path remains responsible for identity-bound handoff transitions, activation, completed cleanup and durable deadletter authorization; full wipe remains a separately named operation.

Coordinator acceptance: the original two snapshot-authority RED cases are now included in 14 passing regressions. Six real backup/held-action/cleanup/terminal/append suites pass 175 assertions; full TypeScript check and scoped lint pass. This closes the generic `backupQueue` boundary only: it is not proof that every other updater, deadletter snapshot writer, cursor or remote function is correct.

### Public quarantine facade acceptance

The public facade rejects foreign `sourceUserId` / `userId` / handoff owner hints and unknown current-owner storage before authorization. Captured queue-view/owner fences remain active through durable staging. A foreign payload is retained for inspection without relabelling or freezing a replacement owner's queue. The facade regression uses real service/settlement code but the existing mocked backup boundary; separate fake-IDB terminal/archive suites supply persistence evidence.

After project assertion convergence, coordinator reran every `src/services/action-queue*.spec.ts` using `vitest.config.mts`: **45 files /802 passed /0 failed /0 skipped**, log `tmp/quarantine-all-coordinator-final.log`. This supersedes the earlier seven project RED assertions for this invocation, without erasing their historical failure evidence. Generic deadletter snapshots and parked checkpoints still have separate RED regressions and remain outside this acceptance claim.

### Durable parking and dead-letter removal receipts (2026-12-06)

Parked delta checkpoints commit entries and cursor together; publish the memory cursor only after a current-owner durable ACK. Failed/aborted/unavailable saves preserve the previous cursor. Generic dead-letter snapshots merge against the latest record without deleting concurrent archives. Explicit retry/dismiss/clear uses complete observed recovery identity plus removal evidence; removal history must not be silently evicted by count, otherwise stale snapshots can resurrect resolved records. Full canonical recovery evidence remains stored; storage growth/compaction and UI reconciliation after failed dismissal remain open review items.

Offline task-delete replay sends a per-entity baseline map. An outer `applied`/`idempotent-replay` flag is insufficient: require a nested deletion receipt with nonnegative integer `deleted_count` and an explicit empty `skipped_ids`. Missing/malformed/skipped receipts remain unsuccessful and inspectable. Forward migration `20261206040000_offline_task_delete_domain_receipts.sql` preserves the reviewed live/fresh-init function and patches only task-delete translation and acknowledgement; unknown preimages or altered postimages abort. This is local candidate evidence, not a production deployment.

Coordinator regressions: dead-letter capacity RED -> five suites/172 assertions GREEN; delete receipt RED six failures -> three suites/35 assertions GREEN; migration source contract four assertions GREEN. Actual SQL trigger contract covers eight synthetic scenarios with a controlled delete-RPC result, not end-to-end business RPC execution. Production task-upsert soft-delete resurrection, live-source/ledger convergence, retention, attachment lifecycle and broader combinations remain unclosed.

### Task soft-delete / explicit restore forward boundary (2026-12-06)

Forward candidate `20261206050000_task_delete_replay_boundary.sql` patches only the reviewed private task helper. It binds live and legacy-init source hashes, owner, SECURITY DEFINER, search_path and existing ACL; preserves wrapper/replay/LWW and returns durable `remote-newer` receipts for soft-deleted or tombstoned tasks. Ordinary task write intents cannot revive deleted rows even within the one-second timestamp grace. A `task_soft_delete` label alone is not restore authority: missing/empty deletion values and conflicting snake/camel aliases are rejected. Valid explicit null restoration remains subject to LWW and preserves unrelated fields. Owner-scoped DELETE audit remains a fallback for legacy purges without tombstones.

Actual local public-RPC scenarios exercise four ordinary intents across three clock offsets (12 cases), explicit restore, stale/missing/empty/conflicting restore, durable rejection replay, real purge RPC, tombstone identity and foreign-owner denial. Both exact live-equivalent helper and fresh-init helper paths, repeat migration and unknown-source/ACL/search_path negative gates have evidence. This is not production deployment or whole-chain acceptance; productionWrites=0 and productionProof=false. Retention/attachment/cursor/restore integration obligations remain.

### Dead-letter selected recovery and two UI entry points (2026-12-06)

The Dashboard renders actual `DeadLetterItem` fields: `action.id`, `reason`, `failedAt`. Its former `id/error/timestamp` bindings passed an undefined action id and hid the reason/date. Dashboard and SyncStatus now pass the complete observed recovery item through the public queue facade; id-only ambiguous retries/dismissals fail closed. Retry cannot replace a pending record that collides by action/operation identity, payload, timestamp, local commit baseline or handoff; an existing exact pending record keeps its current retry/processing bookkeeping. Duplicate in-flight clicks do not launch duplicate retries.

Dismiss/clear retain immediate local feedback, but unconfirmed durable removal merges the original observed evidence back into the current view and local export mirror without overwriting concurrent archives. Generation fences prevent reset/owner ABA results from republishing. Overlapping successful removals suppress older failure callbacks; ephemeral acknowledgement tracking is released when the overlapping operations finish. Optional local mirror failure after an actual IDB removal does not turn a committed removal into failure. Dashboard no longer announces durable clear before ACK; failed retries use the existing concise warning channel.

Regression evidence: new deterministic mocked boundary18 cases and real fake-IDB storage/service3 cases cover abort rollback, exact same-id selection and stale snapshot suppression. Real-component ready previews exist for Dashboard failures/dismissed/dismiss-failed and feedback sync-failures/sync-cleared; fixture interactions do not call durable user storage or network. Latest broad invocation58files945pass; this is not full project/production closure. Full canonical tombstone scalability, broader restore-stage combination failures, deployment and remaining chain inventory stay open.


### Dead-letter append and delta-session completion boundaries (2026-12-06)

Explicit dead-letter removal authority now also covers the strict append path: the archive row and owner-scoped removal ledger are read in one IndexedDB transaction before merging. An exactly dismissed stale item or seed cannot be republished; a fresh failure with distinct complete recovery identity remains available. Foreign/malformed removal evidence and read/write aborts refuse acknowledgement while retaining the previous durable image. Removal evidence still stores full canonical strings; scalable compact/indexed retention remains OPEN, not solved by silently evicting history.

Delta checks capture owner/session generation before acquiring the client and recheck it after cursor reads, network results and projection. Late successes and failures from a superseded session return no candidate and cannot contaminate replacement-session state, including A-to-B-to-A. Concurrent same-owner cursor reads retain a newer committed combination cursor rather than regressing either timestamp or id tie-breaker. Current-session failures remain observable; task selects still include content and keyset/safety-lookback behavior is unchanged.

Verification is scoped: dead-letter/restore shared-worker integration 65 files/1171 passed; cursor/pagination/SimpleSync integration 7 files/234 passed/66 existing skips. The earlier two restore-stage failures were deterministically traced to fake IndexedDB records leaked from processor tests; per-test factories fix fixture isolation without weakening production rollback verification. These are local candidate results, not whole-objective or production proof.


### Delta completion authority and retired pagination (2026-12-06)

DeltaSyncCoordinator captures the explicit owner, Auth identity fence and runtime reset generation before the first asynchronous step. It validates the continuation before applying rows, before and after the durable offline snapshot wait, and after cursor commitment. A replaced identity, same-owner credential generation change, A-to-B-to-A transition, or clear-local-data runtime reset cannot commit an old cursor or publish completion/errors into the replacement session. Queue readiness checks remain mandatory and are not identity authority. Snapshot failure in the current session still reports an error and does not acknowledge cursor advancement.

ProjectSyncCursor checks its captured session before each tasks/connections keyset query and before schema fallback. An already-issued request is not forcibly cancelled; its late result is discarded and no next page is sent. The deterministic 1000-row race moves from two requests to one per retired table without altering active-session pagination, content selection, original owner payloads, or the safety lookback.

Shared-lane validation also exposed fake-timer resurrection in SyncCoordinator specs: restoring timer spies after useRealTimers reinstalled a stale fake setTimeout while vi.isFakeTimers returned false. Restore spies first, then real timers, and assert the suite leaves no fake clock. This fixes test-lifecycle contamination; production writer-ownership checks remain fail-closed. Fixed-order sync/attachment/quiescence 3 files/175 passed; broader 75 files/1539 passed/66 existing skips. Scope receipt: tmp/delta-completion-terminal-receipt-20261206.json. No production write, deployment, or blanket all-chain proof.


### Offline snapshot acknowledgement and replacement order (2026-12-06)

A waited snapshot save in hint-only startup state throws OfflineSnapshotWriteDeferredError instead of acknowledging a skipped write. Fire-and-forget hint-only saves remain nonthrowing and write nothing. DeltaSync treats this typed pause as deferred, leaves its cursor unchanged and does not capture it as an unexpected exception; the original durable/local bytes remain available and the normal ready-state retry remains reachable.

Within a snapshot service instance, owner-scoped full replacements are serialized. Only a newer successfully settled request can supersede an older deferred retry; merely requesting a newer snapshot is insufficient. A write with neither localStorage nor IndexedDB success must fail rather than advancing the local settled-request boundary. Existing one-copy fallback remains supported. Queue waits stay inside the existing writer-quiescence lifetime, and different owners do not block each other.

This is not cross-tab serialization or a cryptographically bound snapshot receipt. Cross-instance ordering, all cursor consumers, and sustained storage failure recovery remain review scope. Actual fake-IDB tests cover skipped writes preserving both original copies, the real Delta-to-snapshot cursor boundary, stale storage-lease retry, overlapping full saves and newer-attempt total failure. A prior shared-suite timeout fixture now drains both serialized requests before clearing globals; the retained per-test writer assertion prevents hidden active-writer leaks. Final shared integration:82files/1801passed/66existingSimpleSyncskipped/0failed; full typecheck passed. Source/log hashes:tmp/offline-snapshot-ack-terminal-receipt-20261206.json. No production change or release proof.

## Flow mobile detail layout and size (2026-12-07)

The mobile detail drawer uses the surrounding theme. Its primary row shows complete or undo, add child, and More. More reveals parking planning, reminders, add sibling, archive, and delete. Delete uses the existing confirmation. Clicking More temporarily lifts a manual height cap, animates the drawer toward the intrinsic height within the viewport limit, and scrolls the action area into view when needed. Closing restores the manual cap. Reduced motion applies the target layout directly. Real in-memory fixtures: `flow/detail-actions-mobile`, `flow/detail-actions-more-mobile`, and `flow/detail-drag-released-mobile`.

Mobile navigation keeps its historical compact face (6px padding, 16px icon, existing border/radius/theme) within a separate transparent 44px touch target. Its shared TemplateRef and drawer-boundary positioning are unchanged. Pointer/focus feedback follows the small rounded face. The template is projected outside its declaration host, so feedback must not depend on host-context ancestry. Real fixtures cover expanded and collapsed navigation, sidebar/text events and fresh initialization.

## Flow detail gesture elasticity (2026-12-07)

TaskDetailResizeController coalesces the newest pointer sample per frame in pixel space. The real component temporarily owns a pixel height without CSS height transitions, bounds resting size by intrinsic content and container/viewport room, applies bounded increasing rubber-band resistance outside that range, and uses a critically damped return before restoring auto height. Only bounded vh values reach the parent; overshoot is presentation-only. Close, task/project/mobile-scope change, multitouch cancellation, blur, resize, visibility change and destroy cancel listeners/frames. Reduced-motion skips rebound. Real ready/result fixtures: flow/detail-drag-mobile and flow/detail-drag-released-mobile; entering the result does not trigger a gesture or task write. This changes no original colors, borders, or business action handlers.
