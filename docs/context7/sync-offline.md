---
title: Sync and Offline Behavior
status: canonical
audience: ai-agent, maintainer, operator
last_verified: 2026-12-27
source_paths:
  - src/config/sync.config.ts
  - src/app/core/services/sync/
  - src/app/core/state/store-persistence.service.ts
  - src/services/sync-coordinator*.ts
  - src/services/focus-conflict-*.ts
  - src/services/action-queue-identity.helpers.ts
  - src/services/action-queue-owner-dead-letter-restore.helpers.ts
  - src/services/action-queue-storage.service.ts
  - src/services/queue-backup-deadletter-write.helpers.ts
---
Project deferred results are classified by their structured project error marker, so network and SDK readiness waits remain budget-neutral in the real queue classifier. When the same result already transferred a durable project payload to RetryQueue, ActionQueue settles that source action instead of retaining a duplicate replay. An SDK initialization rejection checks the session fence before writing sync state or telemetry.
Project deferred results are classified by their structured project error marker, so network and SDK readiness waits remain budget-neutral in the real queue classifier. When the same result already transferred a durable project payload to RetryQueue, ActionQueue settles that source action instead of retaining a duplicate replay. An SDK initialization rejection checks the session fence before writing sync state or telemetry.
# Sync and Offline Behavior

## Pull revisions and conflict triage

A clean pull is not a write. `projectForPull` keeps the validated entities and device viewport but reuses the observed cloud version and timestamp when content matches after validation. It never turns a real conflict, local-only draft, or known pending change into confirmation. The write-intent revision from `smartMerge` still applies to an actual merge that needs uploading. Optional null/missing plan fields, empty tag collections and identical delete markers are not opposing edits.

Manual refresh checks the active project generation, auth identity, complete local projection and both owner-scoped write queues before applying a read. A null detail response or local-only tombstones cannot prove absence. Late acknowledgements must not unlock subsequent edits. Empty Dock hydration and a logical-day change with no daily slots must not manufacture Focus writes. Existing pending writes and conflict evidence stay recoverable. Keep `OFFLINE_COMMAND_CAPTURE_V1` off at boot while legacy delivery still owns writes.

The Dashboard's conflict-card refresh is not a project resync. Two fresh, matching full reads for the card's owner and project supply a candidate remote snapshot. A guarded IndexedDB transaction compares the observed conflict fingerprint and rejects replacement on cancellation, ambiguous fallback evidence, completed resolution or handoff. It preserves the original local draft, prior remote evidence, pending deletes and operations without pushing to the cloud, settling a queue entry or advancing a pull cursor.

## Project links during startup

A matching project-manifest watermark can reuse local catalog entries for startup. A partial local catalog cannot establish that a project is missing. Opening an unresolved project link requests the owner-scoped catalog in the background. The app keeps the link while the result is pending and can reject a missing project after a complete catalog read for the current session.

An ordinary offline NetworkError from the delta cursor is deferred like a suspended browser request. The last durable cursor is retained and the next online pass retries the read; this path does not create a user-facing sync failure.

## Unknown outcome replay fence

When a write times out or is aborted after dispatch, the queue must keep the
operation in `unknown` until a receipt and entity check proves that replay is
safe. Only task upsert currently has a dedicated reconciliation callback.
Project, connection, black box, and task delete entries fail closed and remain
exportable until their entity specific receipt reconciliation is available.

The retry queue fence is persisted before any later attempt. A missing, corrupt,
or unverified fence is not evidence that the remote write was absent.

The dashboard's manual reconciliation projects every `cloud-missing` or
`remote-divergent` black-box review into a per-operation restore candidate.
`remote-divergent` means the owner-scoped remote row was read successfully and
differs from the retained local version; it is not an unknown outcome. The
candidate keeps the original evidence and exposes a user-confirmed new-operation
action. Old operation IDs are never replayed, including receipt-consumed cases;
archiving the remote evidence is a separate explicit action. The candidate never
silently creates a replacement remote write.

## Exact dead-letter duplicate coalescing (2026-12-27)

Owner-scoped dead-letter reads, snapshot/append transactions, recovery archive
merges, exact removal, and export coalesce only persisted-canonical exact copies
of the same evidence. Raw representations remain preserved; different reasons or
payloads and different operation identities remain distinct and continue to fail
closed on ambiguity. Coalescing is idempotent: it never authorizes replay, never
discards a distinct conflict side, and must not inflate the projected count by
re-importing exact duplicates from IndexedDB or localStorage.

Recovery matching additionally uses JSON-shaped canonicalization so an IndexedDB
field stored as `undefined` and the same field omitted by JSON are treated as
one persisted fact. Raw representations remain preserved for inspection and
export; different reasons, payloads, operation identities, or other concrete
values still fail closed as ambiguity.

The live queue and localStorage mirror use the JSON-shaped comparison when
merging survivors after Focus, project, or task replay conflict settlement.
IndexedDB retains exact raw representations for export and audit. Startup
reconciliation checks both the mirror and the durable rows against archive
evidence before publishing the combined view. The Focus settlement also filters
its earlier durable readback against the latest verified archive, including
entries added by a peer tab. Differing payloads, failure reasons, and operation
identities remain visible as separate evidence. Their shared identity never
authorizes an ambiguous replay.

## Retry queue fallback proof and pressure readback

IndexedDB remains the durable authority for RetryQueue. A localStorage mirror may
carry an owner-bound `idbFallbackProof` when IndexedDB has not yet confirmed the
same snapshot. An ordinary IndexedDB save must not clear that proof or overwrite
the mirror while it contains unrelated mirror-only rows. Proof settlement requires
every fallback row to be present in the committed IndexedDB snapshot, except rows
already covered by a provable local-removal fence. Unrelated mirror-only rows keep
the proof for reload recovery; a malformed or foreign-owner proof keeps the pending
removal fence and original bytes untouched.

Pending removal readback also rejects queue-id corruption and lifecycle drift where
the mirror row still carries the same owner, queue id, operation id, and business
payload but a different persisted identity field. Storage-pressure recovery clears
only after an exact full-envelope readback; the localStorage write probe must read
back its own bytes, and a silent no-op or concurrent overwrite leaves pressure mode
active. Unknown-outcome marker verification checks the localStorage mirror first and
then the durable IndexedDB snapshot before clearing its fail-closed fence, so a lagging
mirror cannot falsely freeze an already durable marker. Owner/session identity is
rechecked after IndexedDB awaits before any proof, mirror, or pending-fence settlement.

## Deferred retry and conflict parity safeguards

Detached `RetryDeferredError` rows use an in-memory schedule keyed by owner/session epoch, queue generation, queue id, operation id, and payload fingerprint. A deferred project parks only that project so unrelated projects continue; the schedule never mutates durable rows and never suppresses `unknown` outcomes, which must reconcile first. Reconciliation-inconclusive reasons use the normal polling interval, while `operation_in_progress` keeps the short retry delay. Manual retry grants one bounded check and still respects owner, lease, and unknown-outcome fences.

Conflict content comparison normalizes only writable task collections where omitted/null and an empty array are equivalent (`tags`, `attachments`). Non-empty values, malformed identities, duplicate IDs, and actual field differences remain visible and selectable; an aligned summary must not hide a real `createdDate` or other substantive difference.

## Reload durability witness (2026-12-18)

The reload checkpoint reader reads only the owner-scoped durable snapshot, RetryQueue and project cursors. It does not invoke full-export attachment, conflict, external-source or recovery-history readers while writer quiescence is held: even an attachment list operation can claim a writer lease and reject the checkpoint. Omitted evidence is not represented as a verified empty outbox. Full recovery-package export still uses its strict attachment readers and preserves all recovery evidence; snapshot validation, owner/auth fences and exact queue/cursor comparisons remain required for reload.

Text and Flow deferred-view recovery uses the same verified local checkpoint as a version reload. The app rechecks the owner and local-input witness after releasing the writer barrier, then reopens the same route with a document-level Angular service-worker bypass. The recovery preserves Cache Storage, registrations and pending writes. An offline session or an incomplete checkpoint stays on the current page.

The actual Dashboard recovery download and Settings safety download use DisasterBackupService. Its full localState now includes owner-scoped localMutationRecovery from the same bridge as the IndexedDB data-safety adapter. Restore preflights the inner owner/digest before mutation, imports evidence without making historical actions runnable, and captures inspect-store expected writes in the action-queue stage pre-image for CAS rollback. Reload checkpoint reads intentionally omit the history export to keep reload scheduling bounded. The complete recovery export keeps the full snapshot-authority history and computes its binding digest with a separate bounded 256 MiB canonical budget, so a legitimate history just above the generic 64 MiB identity ceiling remains exportable without changing the digest format or dropping evidence.

Local mutation recovery captures the auth incarnation before its first asynchronous read and passes that same fence through current-marker and historical settlement paths. Settlement rechecks the fence after its final header write and aborts before commit on a changed incarnation. Inspect-only recovery JSON records explicit undefined paths plus Date/negative-zero type paths, preserving the persisted identity digest after download. Invalid imported path metadata is retained in unreadableImports; it cannot become runnable work and does not prevent exporting other evidence.

Recovery export distinguishes shared-source purity from current-owner completeness. Known foreign-owner RetryQueue residuals remain partial/mixed source evidence and are excluded without reading/exporting their payloads. Complete disk reads, safe owner properties, exact owner-row agreement with an active scope/epoch-validated memory provider, and complete removal fences are required for a restorable owner projection. Unknown owners, unsupported rows, unexplained partial reads, memory-only rows and mismatches still block a full package. Provider absence, destruction, scope mismatch and ambiguity have separate inspect reasons; export never instantiates RetryQueueService to manufacture coverage. Foreign counts are recorded independently, and source storage remains untouched.

New `localState.retryQueueCoverage` writes use schema 2 and record actual owner completeness, including false for incomplete reads. Restore rejects incomplete or contradictory schema-2 coverage before preview or mutation. Historical packages without coverage, and historical schema-1 coverage without the owner-completeness marker, retain their existing validated restore path without being upgraded to completeness proof. Newly generated incomplete packages must never omit the marker or masquerade as legacy packages to bypass this check. Provider scope, generation and registration epoch are checked across asynchronous evidence capture and final package construction; registration changes invalidate the proof.

A version reload reads owner-scoped queue, dead-letter and removal records plus the legacy slot in one successful readonly IndexedDB transaction. Explicit verified absence can represent an empty durable queue; restore APIs returning null cannot. Corrupt/unreadable storage, legacy ambiguity and mismatched owners remain unavailable evidence. The coordinator rechecks owner, auth fence and checkpoint barrier after the asynchronous read. Reload requires every captured in-memory/durable fingerprint and the existing local snapshot checkpoint; durable-only dead-letter evidence is allowed because it is inspect-only and loaded after reload, while missing or changed captured dead letters still fail closed. This change does not activate a service worker early, clear cache or remove pending records.

Clean persistence timers preserve local snapshots without creating a new project timestamp or cloud command. Per-owner project edit generations and captured ChangeTracker evidence distinguish new edits from already durable project handoffs; partial task-only handoffs do not confirm a whole project. Queue presence alone cannot suppress a newly tracked fact after a session reset: coverage requires matching owner, current payload and executable write intent. A save success may clear dirty state, field locks and tracked changes only when the current tracker evidence still matches the request evidence; changed or unreadable evidence remains local and requires another check. Tracking state resets at the session boundary. A retained legacy `pendingSync` flag alone is not an executable write intent; automatic reconstruction without an outbox/journal remains unverified and is not silently counted as synchronized.

A rejected `stale_task_payload` task response with empty `changedFields` is not proof of matching content. Direct/RetryQueue writes and ActionQueue replay perform a fresh complete writable-row comparison, check owner/session/lease identity, deletion fields and exact microsecond timestamps, then reconcile only an authoritative match. The actual stale rejection may omit operation/entity receipt IDs; those omissions are retained verbatim and cannot become a fabricated server acknowledgement. Current-row agreement is separately established and audited, including fallback settlement, conflict and unknown outcomes. Concurrent local edits retain their version. The original rejected RPC response stays in the audit alongside separate reconciliation evidence; current content agreement never rewrites the historical response as applied.

NanoFlow is offline-first. The application should feel saved immediately after local user actions, then synchronize cloud state in the background.

## Golden Path

Read path:

```text
IndexedDB -> UI state -> background cloud refresh -> merge -> persist locally
```

Write path:

```text
user action -> local stores -> UI update -> IndexedDB save -> debounced cloud push -> RetryQueue on failure
```

Core rule: user data is never intentionally discarded to make cloud state look clean.

## Retained conflict recovery

The shared status panel opens the recovery queue without choosing a version. Focus
inspection reads the durable owner-scoped item and the exact cloud session, then
compares the displayed evidence again before archiving or enqueueing. A changed
auth fence or either changed snapshot invalidates the comparison. A local choice
is queued and read back before its source can be archived. A keep-cloud receipt
is distinct from a verified refresh of the active editor. Automatic panel folding
does not write a new Focus session, and changing visibility preserves queue and
terminal journal evidence. Generic retry, dismiss and clear exclude review items.

Older Focus dead letters can omit `baseUpdatedAt` and `baseOperationId`. When the durable source and current remote row are structurally valid for the same owner and session, a strictly newer server `updated_at` still proves a recoverable revision conflict even if the remote business snapshot clock is older. A remote row whose revision did not advance and whose business snapshot predates the source remains invalid evidence.

Expired RetryQueue rows discovered during mirror hydration and expired or exhausted background retries surface through the existing owner-scoped review status after evidence is written and read back. Background slices log the exhaustion without showing a generic network-error toast. Keep the original operation ID and payload for recovery, and retain the queue row if terminal evidence cannot be confirmed. An existing unresolved conflict read from durable storage for the same owner and project keeps later conflict evidence in the same review lifecycle across page reloads. Only a newly opened conflict prompts again.

## Local Persistence

`StorePersistenceService` writes project snapshots to IndexedDB:

- projects
- tasks
- connections
- meta

The service verifies write integrity after saving by checking project existence and task/connection counts. On failure it retries once. If the retry fails, it can write an emergency fallback snapshot to localStorage.

Relevant config:

- `SYNC_CONFIG.LOCAL_AUTOSAVE_INTERVAL = 3000`
- `SYNC_CONFIG.DEBOUNCE_DELAY = 3000`
- `INDEXEDDB_HEALTH_CONFIG.CHECK_ON_INIT = true`
- `INDEXEDDB_HEALTH_CONFIG.ON_CORRUPTION = 'prompt-recovery'`

## Cloud Sync

Supabase sync is split into focused services under `src/app/core/services/sync/` and coordinator services under `src/services/`.

Important concepts:

- Project list and detail loading
- Batched RPC when available
- Sequential fallback when RPC is missing or transiently broken
- direct project upsert with remote freshness checks
- tombstone loading and retention
- RetryQueue for failed writes
- Recognized PostgreSQL transaction aborts (`40001`, `40P01`, `55P03`) defer ActionQueue and RetryQueue with the original operation identity and retry budget.
- polling instead of default Realtime

Task structure operations compare `parking_meta` in the captured task state and the stored row. The keep-children and restore RPCs treat SQL `NULL` and JSONB `null` as two representations of an unset value. Other values use exact JSONB equality. The comparison leaves stored metadata and existing receipts intact.

Relevant config:

| Config | Value |
| --- | --- |
| `SYNC_CONFIG.CLOUD_LOAD_TIMEOUT` | `30000` |
| `SYNC_CONFIG.POLLING_INTERVAL` | `600000` |
| `SYNC_CONFIG.POLLING_ACTIVE_INTERVAL` | `120000` |
| `SYNC_CONFIG.REALTIME_ENABLED` | from `FEATURE_FLAGS.REALTIME_ENABLED`, default false in project rules |
| `SYNC_CONFIG.CURSOR_SAFETY_LOOKBACK_MS` | `30000` |
| `SYNC_CONFIG.DIRTY_PROTECTION_WINDOW_MS` | `600000` |
| `SYNC_CONFIG.TOMBSTONE_RETENTION_MS` | 30 days |
| `SYNC_CONFIG.MAX_RETRY_QUEUE_SIZE` | `100` for localStorage queue |
| `SYNC_CONFIG.MAX_RETRY_QUEUE_SIZE_INDEXEDDB` | `1000` |

## Last-Write-Wins

LWW uses timestamps:

- TypeScript models: `updatedAt`
- Supabase rows: `updated_at`

Stores use `updatedAt` plus `deletedAt` as revision equality. This means callers must update `updatedAt` whenever business fields change.

Remote freshness checks compare local and remote timestamps. If timestamp comparison is uncertain because clocks differ, the sync layer can reject direct push and surface a conflict-style error rather than silently overwrite remote state.

## Soft Deletes and Tombstones

Soft deletes use:

- TypeScript models: `deletedAt`
- Supabase rows: `deleted_at`

Tombstones protect deletion propagation. Do not remove tombstone logic unless replacing it with an equivalent recoverable sync strategy.

Trash retention is 30 days in product behavior. Tombstone retention config is also 30 days.

## Retry and Durability

Retry behavior is durability-first.

`SYNC_DURABILITY_CONFIG`:

- `DROP_POLICY = 'soft-overflow'`
- `STORAGE_PRESSURE_MODE = 'memory-fallback'`
- `CURSOR_STRATEGY = 'max-server-updated-at'`

RetryQueue overflow should not silently drop user writes. If storage pressure prevents normal queueing, use the established isolation, notification, or emergency export paths.

### Project retry handoff

Project rows that arrive in RetryQueue are handed to the current owner's
durable ActionQueue with the original ownerUserId, operationId, project
identity, task-delete intent, and replay payload. The RetryQueue row is only
settled after the ActionQueue write has been durably confirmed; an empty action
ID keeps the original row and records a retry attempt without claiming cloud
success. Conflict archival must continue to block while either queue contains
the exact owner/project operation.

RetryQueue mirrors in IndexedDB and localStorage may rewrite lifecycle fields
such as createdAt, retryCount, and lastFailure. Recovery compares the stable
owner/operation/entity/payload identity first, then selects the newest retry
state (retryCount, failure timestamp, createdAt). A payload or identity
divergence remains inspect-only and fail-closed. Foreign-owner rows remain
evidence only and never become part of the current owner's restorable queue.

## Permission Denied Handling

`PERMISSION_DENIED_CONFIG.ON_PERMISSION_DENIED = 'isolate-and-notify'`.

When RLS or auth changes reject pending writes, do not simply discard local data. The intended behavior is:

1. isolate rejected data
2. notify or offer recovery/export
3. keep enough context for user-controlled resolution

## Network Strategy

The app is conservative with realtime traffic:

- default path uses polling
- active polling interval is shorter than idle polling
- returning to an idle project shortens a later scheduled poll to the active interval. It preserves an earlier deadline and the current project and owner fences.
- connectivity probe recovers after VPN or network changes
- mobile sync config can pause or reduce sync on background, low battery, cellular, or weak network

Mobile sync highlights:

- `MOBILE_SYNC_CONFIG.PAUSE_WHEN_BACKGROUND = true`
- `MOBILE_SYNC_CONFIG.DISABLE_ATTACHMENT_SYNC_ON_CELLULAR = true`
- `MOBILE_SYNC_CONFIG.DISABLE_AUTO_SYNC_ON_LOW_QUALITY = true`

## Field Selection Rule

Supabase task reads must include `content`. Current task field selectors also include attachments, tags, priority, due dates, planning fields, `parking_meta`, and `attention_meta`.

Never optimize task reads by dropping `content`; that can overwrite local task bodies with empty content during merge.

## Conflict Handling Services

Conflict-related services live in `src/services/`:

- `conflict-detection.service.ts`
- `conflict-resolution.service.ts`
- `conflict-auto-resolver.service.ts`
- `conflict-storage.service.ts`

Use the existing Result Pattern and error conversion. Supabase errors should go through `supabaseErrorToError()`.


## Focus console protocol priming

Focus-session, routine-task and routine-completion replay with a durable operation
ID must prime the existing Sync RPC protocol check when the capability starts
disabled. The protocol client remains responsible for accepted-version/epoch
auto-enable; callers must not force the feature flag or use legacy table writes.
After the await, recheck the captured owner, session runtime generation and
replay lease before invoking a mutation RPC. A missing operation ID, unavailable
probe or rejected protocol retains the operation locally without remote success.
Protocol priming runs in background replay, never as a prerequisite for rendering
the workspace or editing local text.

After protocol priming, recheck the browser suspension window immediately before
selecting the write RPC. A hidden page or newly armed reconnect grace period during
the probe must return SYNC_OFFLINE with retryable/deferred evidence and must not
dispatch any focus, routine-task or completion mutation.

Capture the session runtime generation in the mutation caller before awaiting
capability priming, then revalidate that generation and owner after the await.
Even an already-enabled capability returns through a microtask; a boolean checked
inside the helper before return is not a sufficient post-await identity fence.

When `sync_upsert_focus_session` reports `stale_payload=true`, the remote snapshot
is newer and remains authoritative; retain the rejected local snapshot as a
terminal, owner-scoped dead letter rather than retrying the same LWW write. The
sync-status warning must call this a remote-newer conflict, not data loss, and its
download action must export complete pending actions and dead-letter payloads.
Do not dismiss the dead letter or clear browser storage automatically.

Remote-newer, deleted-remote-newer, local optimistic conflicts, stale delete skips, and conservative merge skips are expected outcomes. They call `SentryLazyLoaderService.captureExpectedState()` with an allow-listed operation and status, emit `operation.expected_state_total` plus a structured warning Log, and do not create a Sentry Issue. The original conflict evidence and local intent still stay persisted for user recovery. Terminal persistence failure, replay exhaustion, unclassified rejection, and permission failure remain error events.

For an exact Focus receipt reporting a changed base revision, filter by `operation:focus.base_revision status:conflict` in Logs or on that counter. Repeated reads of the last 64 such operations in the same session do not emit again. Pending predecessors and mismatched receipts are not counted as confirmed conflicts. Log release and environment come from SDK initialization, not application payloads. No operation or session identifiers are sent.

A durable dead-letter append projects JSON-equivalent mirrors once for the live queue and localStorage, without changing the exact IndexedDB evidence or settlement rules. Folding the Dock is a local view change, not a new Focus revision. A verified keep-remote decision is checked even when the foreground read returns an older business timestamp; the owner, operation, local snapshot and durable queue must still match.
When savedAt intentionally moves backwards, the exact operation receipt and unchanged shadow must match before replacing the selected local copy. Active journals, owner drift, divergent bytes, and pending edits stop this refresh. The original decision and its retained evidence remain separate from the live copy.

Retry queue rounds run inside `runObservedRetryQueueRound()` and `SentryLazyLoaderService.traceOperation('sync.retry_queue', 'sync.round')`. Each completed round emits `sync.round_duration_ms` and `sync.round_total` with only `trigger=manual|auto` and `result=success|partial|blocked|failed`. Child Supabase requests inherit the active root Span so performance queries preserve parent-child relationships instead of dropping `no_parent_span`.

Full and compact-expanded sync panels must provide the same retained-focus conflict explanation and ActionQueue export as the embedded panel. The export includes complete queued operations, not account-wide project entities, sync cursors or attachments.

Queue recovery is a prerequisite for claiming cloud-save status, not a prerequisite for editing. Sync status subscribes to the current-owner ActionQueue storage load state and retains neutral/unknown status until loaded; an empty in-memory queue during hydration does not prove there are no dead letters. Unsubscribe on component teardown and re-evaluate when the auth owner changes.

Focus pull freshness uses the snapshot's valid ISO savedAt business timestamp, not the trigger-managed row.updated_at server cursor. Missing/invalid business or supplied local baseline evidence rejects the remote candidate without clearing local state. A non-null ended_at also requires a coherent terminal snapshot (focusMode false, no active nested session, savedAt not before the end). A legacy ended-only mutation with an old active snapshot is unknown, not an empty or auto-reopened session. This safe-read guard does not provide a complete cross-device end-state reconciliation channel; preserve original bytes for inspection and export.

Focus exit identity must use the original shared session ID. The exit snapshot retains `session.focusSessionId` and `focusSessionStartedAt` while setting `focusMode=false`; cloud sync updates that same owner-scoped record with `endedAt`. Clearing `focusSessionContext` before the exit snapshot is built mints a new UUID and leaves the original active row open, so a later pull reopens the overlay. The ended ID remains as last-session evidence until the next `enterFocusMode` allocates a new ID; it is not an active-session signal. Regression coverage: `dock-engine.service.spec.ts` and `dock-cloud-sync.service.spec.ts`.

## Focus snapshots: unknown version evidence

The Focus exit candidate saves the terminal snapshot and its operation in the
same owner-scoped IndexedDB record. A later working snapshot carries the pending
close forward. Recovery reuses the stored operation ID, end time and revision
evidence. A successful local enqueue hands responsibility to ActionQueue. Cloud
confirmation still follows the ordinary receipt and conflict handling. The
disaster backup test checks that a newer working snapshot and the older pending
close survive export and restore together. Startup keeps the owner journal even
when the legacy shadow wins snapshot selection. Unknown or conflicting journal
records remain available in backup. Recovery reads the durable queue, dead
letters and archive in one owner-scoped IndexedDB transaction. An unreadable
archive defers the frozen close. While the owner is active, transient read or
enqueue failures retry in the background with a delay capped at 30 seconds.
Each retry uses the stored operation and checks durable queue and archive
evidence again. A verified user resolution that preserves the exact close in
the archive allows journal retirement without replay. The retirement compares
the observed journal with the current stored entry so a stale tab cannot remove
a different version. A dismissal receipt for the same owner, session, operation
and frozen payload also retires the close journal without replay. A conflicting
receipt retains the journal for inspection. Older dismissal receipts remain readable.
The disaster backup pairs a matching receipt with the original journal entry in
inspection-only form. Restoring the snapshot retains both records, and startup
only reads executable journal entries. When the durable queue contains no matching
action, stale pending actions in another tab do not override a verified dismissal.
The background scheduler compares terminal Focus snapshots without the save
timestamp or server revision. It uses a confirmed cloud read or a durable queue
handoff as the comparison baseline. Restored snapshots require their exact queue
receipt before they qualify. Dock changes continue through the existing revision
check. A terminal Dock edit saved before queue handoff carries an owner-scoped
pending marker in the same IndexedDB snapshot. Startup schedules that edit before
cloud pull can replace it. Immediate Dock edits set the marker with their local
snapshot. Starting another Focus session waits for the previous terminal edit to
reach the local queue. Terminal edits reserve a journal operation before queue
commit so a restart reuses the same operation and frozen payload. The journal
records preparation even when the chosen revision stays the same. The periodic
push defers an existing journal to recovery. Verified queue or resolution evidence
suppresses a new push for the same terminal snapshot. Settling the journal also
resumes the latest pending edit for the same owner and session if its retry budget expired.
The same transaction retains an inspect-only settlement with the original operation,
snapshot and outcome so a second tab can verify that the operation was retired.
Restart deduplication compares only the latest durable settlement for that owner and session.
Refreshing the save timestamp or server revision alone does not create an operation.
Terminal comparison uses the same first-selection field precedence as snapshot hydration.
Older cloud baseline fingerprints are normalized when read.
A later user edit can restore a value from an earlier settlement and still reach the queue.
Clearing a pending marker verifies the exact stored snapshot and its latest evidence in one
IndexedDB transaction. A live journal for the same session keeps the marker pending.
The first local save after applying a newer cloud snapshot also retains the accepted cloud
baseline so restarting between local save and queue handoff preserves a subsequent reversion.
A pending terminal edit carries this baseline in its localStorage fallback until IndexedDB
commits. Recovery validates the fallback's owner and session and promotes the baseline with
the edit. Backup and restore preserve both forms. Cloud baselines are inspect-only.
A recovered prepared close supplies the predecessor
for subsequent edits from the same revision. The close journal keeps its original
operation ID.
Export filters exact dismissed dead letters
from the local mirror using the same durable receipts.

Focus snapshot business time and database arrival/cursor time are distinct. Automatic pull uses explicit valid session_state.savedAt and consistent ended_at evidence; missing or contradictory evidence is not permission to replace local state. Do not manufacture savedAt from server updated_at.

The RPC status reconciliation-pending represents insufficient/conflicting logical-version evidence, not applied, unauthorized or a confirmed newer remote business snapshot. FocusConsoleSyncService returns a retryable deferred failure with reason focus-snapshot-reconciliation-pending and the original operation ID. Keep the original payload and queue entry, audit the unknown decision, and retain export/replay capability. Never add a fresh timestamp or current server CAS to an old queued payload automatically.

A future logical-clock server migration requires compatible clients first and an explicit owner-scoped reconciliation/CAS recovery flow. Parser support alone does not resolve historical conflicts or authorize a production migration. Sidebar/dashboard conflict controls must not clear retained snapshots merely to remove the failure indicator. See the production recovery ledger for candidate-versus-production evidence.


The dashboard dead-letter view consumes DeadLetterItem.action.id, failedAt and reason, not flat item IDs/timestamps/errors. Invalid dates render unknown. Retained remote Focus conflict entries have both view and method-layer retry/dismiss protection; their presence prevents clear-all, while ordinary entries retain individual actions. The complete-queue export uses downloadEscapeExport and never acknowledges or removes operations. Real-template tests cover these controls and the render-to-click race.


Sidebar controls enforce the same retained-Focus restrictions as the dashboard, including method-layer checks of the current matching action and clear-all protection. Template-only retry guards are not sufficient; compact/full dismiss controls are also disabled. Durable pending settlement must recognize the exact structured reason with retryable/deferred flags; processor logging alone is not proof of queue retention.


Durable settlement recognizes focus-snapshot-reconciliation-pending only with both boolean retryable and deferred true, after terminal business-reason precedence. It preserves the retry budget and uses the existing base deferral delay, with a distinct diagnostic reason. Real parser-to-IndexedDB restart/export tests verify retention. This does not implement long-term reconciliation backoff or legacy CAS recovery; do not activate the logical-clock SQL on this evidence alone.


The shared withTimeout helper rejects an already-aborted external signal before allocating a timer, even for an already-resolved input promise. The supplied promise was started by its caller and is still observed for rejection, preventing cancellation from introducing an unhandled rejection; this helper cannot undo side effects already started outside it. Later abort/timeout paths keep their existing listener cleanup.


## Legacy retry evidence retention and manual feedback

A legacy connection or black-box upsert with an unknown remote outcome can settle from a fresh domain-apply receipt when one local command mirror binds the same owner, device, operation, entity, baseline, and normalized intent. The server receipt binds the original mirror clock. Stale, missing, and mismatched receipts keep the existing retry item and never grant replay. Project operations with child effects require a separate proof.

Quarantine preserves the first envelope and adds later same-ID operation/payload/reason evidence as flat retainedVersions instead of replacing history. Exact repeated business evidence is idempotent without rewriting timestamps, while conservative local BlackBox repair may retry. Backup validation and merge preserve incoming top-level and retained versions, enforce same owner/queue identity and detect active-queue overlap. Unknown-owner evidence is existence-only and is never claimed by the logged-in account. Manual queue checks report unresolved/pending evidence rather than interpreting void runner completion as all cloud writes succeeding. These controls do not automatically replay legacy payloads or resolve historical Focus conflicts.


### Flow 视口仅本地持久化（2026-11-27）

Flow applies the latest task projection on the next animation frame. A one-shot timer also applies the projection if Chromium suspends that frame. The two callbacks share one cancellation boundary, so an update runs once and teardown cancels both callbacks.

生产 projects schema 与现有 RPC serializer 都没有 viewState/scale/position 云端字段。流程图平移、缩放及首次 fit 的 viewport 状态是本地项目元数据：按账号和项目保存本机视口偏好，沿用旧快照中的视口作为回退，平移和缩放不触发完整项目快照写入，不标记实体 dirty、不置 pendingSync、不调度远端全项目保存。真实节点拖动仍是 task position mutation，继续原有 durable outbox/重试同步，不与 viewport 混淆。已有实体 debounce 不取消、不清 dirty，项目/owner 代际变化后旧 viewport 回调拒绝写入。视口随离线快照保留，可导出和按原项目 ID 恢复；本变更不声称新增云端视口同步，也不修复真实实体写缺 operationId 的剩余谱系问题。

## Durable project-save write plans (2026-11-28)

A project save without an existing operation ID first creates a durable owner-scoped ActionQueue project mutation. The payload includes the frozen project snapshot, the task/connection write set, delete set, and explicit task write intent. The first cloud RPC is not dispatched before that durable enqueue succeeds; an enqueue failure is reported as unsynchronized rather than remote success.

The write plan is derived from ChangeTracker evidence. Unchanged snapshot entities are excluded, while existing durable leaf operations with an owner and operation ID are not duplicated by the project plan. Replay keeps the original parent operation and derives child operations through the existing batch path. Historical project actions without a write plan remain frozen and continue fail-closed legacy review. Backup validation checks the plan shape and accepted intent values; it does not invent intent for old payloads.

Explicit cloud-backed project create, metadata update, import, and delete already enqueue a durable owner-scoped action before publishing local state. Finalization retains the local snapshot and delegates cloud replay to that action. It does not mark the active project dirty or schedule a second project save. Deleting the active project therefore does not enqueue a write for its replacement.

Viewport fit, pan and zoom are local owner-scoped metadata only. They do not dirty tasks or schedule a project cloud save. A real task position edit remains a task mutation with its own durable identity.

### Save ingress safety follow-up

Local-only projects and the local-mode user return before queue resolution. Missing queue capability never falls back to a first RPC. The command snapshot is deeply cloned before the asynchronous durable enqueue boundary. Existing leaf operations only cover the same owner, project, entity payload and write intent; an older pending action cannot suppress a newer edit. Missing update-field evidence blocks metadata acknowledgement instead of guessing a full task upsert. On network suspension, task retry handoff uses the frozen write-plan intent even after the live ChangeTracker has been cleared.

## Durable command identity and replay fencing (2026-11-28)

Offline command replay is bound to the complete business command identity, not to an operation ID alone. The identity includes the owner, operation/entity identity, command, intent, normalized result patch, logical clock, dependency IDs, field versions, and version baseline; transport/deployment metadata is intentionally excluded. `sync_apply_offline_command` returns `rejected` for a same-owner operation-ID collision with a different identity and `reconciliation-pending` for historical receipts whose identity cannot be proven. The client replay adapter and unknown-outcome owner coordinator must require the same identity before acknowledging a receipt.

`IndexedDbOfflineCommandStore.commitLocalChange` checks an existing operation ID and writes the command, projection, audit, and conflict evidence in one readwrite transaction. Concurrent different-content submissions therefore reject without replacing the prior projection or audit; identical submissions remain idempotent. Once a command reaches `acked`, `rejected`, or `superseded`, the same operation identity cannot be recaptured into a replayable status; terminal evidence is preserved. This preserves Exportable, Restorable, Replayable, and Explainable guarantees.

When the projection and domain-apply capabilities are enabled together, deletion and restoration become visible in the command projection only after a matching successful domain receipt. A failed restore retains the tombstone. A successful restore records its operation version separately from the field clocks, so an older pending edit or delete cannot replay across it. Terminal admission results keep the winning version and previous retry evidence. Dedicated task-only and tree-structure restore RPCs still use their own structure revisions. Joint activation requires reconciling their deletion receipts with the projection lifecycle and verifying concurrent restore and command replay. Existing tombstones with unproven origin require reconciliation evidence. A delayed delete older than the recorded restore version is also ignored when only the projection capability is active. Both dedicated restore RPCs have reproduced a live task with a retained projection tombstone in rollback-only PostgreSQL fixtures. The offline ingress, projection trigger and new admission path use the same entity lock key. The dedicated and legacy paths still need a common locking contract.

Existing IndexedDB rows populated by the projection RPC may contain flat clocks. The local command coordinator converts complete clocks to its internal shape before comparing a mutation. If stored clock evidence is malformed, capture stops before replacing the projection or writing a new command or audit. The original projection remains exportable. The additive owner-scoped projection RPC returns the restore version with the shadow projection. The client records this version even when a restore changed no fields. On older servers the prior read RPC remains usable during rollout.

The forward migrations are `20261128100000_offline_command_receipt_identity.sql` and `20261128090000_atomic_focus_routine_owner_upsert.sql`. Both remain capability/deployment gated; local and remote focused tests are not production deployment proof.

## Project conflict recovery and terminal handoff (2026-12-01)

An explicit local or mixed conflict decision creates one new write intent from the estimated server time and the observed remote entity timestamps. Persist the prepared payload before fallback and replay the same bytes; do not change content under an existing operation ID. Remote choices preserve their source timestamps, and selecting a version does not implicitly restore a tombstone.

`ProjectConflictDirectSyncService` carries the independently fetched `remoteProject` in the durable conflict handoff. An explicit null records an unavailable baseline for that handoff; an absent field retains old-format compatibility. The payload digest covers this baseline, while the original conflict fingerprint still guards compare-and-delete.

`hasTerminalConflicts` crosses task batch, batch executor and flight coordination into ActionQueue. A parent action stops ordinary failure retries only after durable conflict capture; an unavailable store or incomplete mixed-batch handoff defers without consuming the failure budget. A later successor keeps its own command payload, deletion intent and operation identity. Central notification follows durable capture and the pending-conflict lifecycle; a failed save must never announce that evidence reached the conflict center.

Project conflict settlement archives only historical failed intentions whose owner, project, original complete snapshot and deletion intent are proven superseded by the completed decision. The archive retains the original failure and resolution evidence, is distinct from remote acknowledgement, and participates in full queue backup/restore. Unproven records remain inspectable; digest, clone or storage errors must preserve a retryable handoff. Merge durable and mirror/runtime sources before selecting archive candidates, and use compare-and-write so a concurrent update is not overwritten.

Startup reconciles dead letters against both the owner archive and exact removal receipts. This prevents another tab from restoring a failed row after a retry or dismissal. A different payload or failure record remains inspectable.

Retry, dismissal, and clearing update the shared mirror after the owner-scoped removal commits. Publication removes the observed failure from the latest mirror and preserves other entries, including failures that exist only in the mirror. Backup export can still capture the original failure while the removal is pending.

Manual project retry reads the resolution archive and pending queue in one owner-scoped write transaction, using an archive seal prepared outside that transaction. It distinguishes archived, unmatched and identity-conflict outcomes: only unmatched intent can be re-enqueued; a changed payload under the same action/operation identity remains inspectable and cannot be retried as that original operation. A safety export with this ambiguity retains both payloads and archive evidence with `metadata.restorePolicy: 'inspect-only'`; public restore rejects it before writes, and strict replay identity checks remain unchanged.

The dashboard distinguishes entity count from historical operation count, labels task counts explicitly, and uses a fresh remote project for current diagnosis while preserving old operation evidence and its provenance. Preview fixtures exercise actual components in memory and do not write production data.

IndexedDB rule: complete unrelated asynchronous work, including cryptographic digests, before opening the write transaction. Wait for transaction completion and read back durable state before removing the conflict binding. Primary reference: [idb transaction lifetime](https://github.com/jakearchibald/idb#transaction-lifetime). This external rule was checked through Context7 `/jakearchibald/idb`; repository behavior is established by local source and regression tests.

### Dashboard-only remote selection (2026-12-04)

A stored conflict can be resolved from the dashboard without an active popup conflict. The remote-selection fence accepts an unchanged null popup state, but still rejects a popup arriving or changing during snapshot persistence. Snapshot failure retains the same durable selection; retry does not fetch a new baseline or create a new decision identity.

`ProjectConflictCaptureService.loadRemoteProjectForResolution` reads a fresh owner/session-fenced baseline without saving a new conflict or notifying another capture. Resolution keeps the original conflict cutoff and operation evidence for exact archival. Actual conflict ingress still uses durable capture and its notification lifecycle. Real IndexedDB integration covers requirement, reservation, owner snapshot, failure archive and retirement; in-memory UI previews alone do not prove this path.

## Durable Focus deduplication and partial RPC receipts

Focus snapshot deduplication compares the complete persisted snapshot (stable object-key ordering; only root savedAt is excluded). An owner-scoped fingerprint becomes reusable only after durable enqueue succeeds. Identical in-flight snapshots share the same durability promise; a failed enqueue, a newer request or destruction must not certify an older snapshot. Changes to tasks, timers, routine slots and nested focus state remain enqueue-worthy.

An applied or idempotent-replay receipt with stalePayload=true is partial evidence, not acceptance of the complete local payload. Connection sync follows its remote-newer recovery path without normalizing the full local payload to the server timestamp. Cloud restore retains the exact receipt, marks the step blocked, and records an unknown LWW decision. Last-write explanations preserve the prior full-payload version and omit absent optional fields so JSON export/readback retains the same meaning.

The psql entry point scripts/init-supabase-checked.sql checks platform-owned Auth, Storage, Vault and API roles before including the immutable init-supabase.sql application bootstrap; it never fabricates those prerequisites. Existing guarded pg_cron scheduling remains unchanged. This source change is not a migration or authorization to replay initialization on production.

## Local development Demo safety

Development demos use UUID loopback subdomains. Reset changes origin and preserves every original queue, snapshot and manifest; it does not enumerate or delete databases. Refresh retains stable client-generated fixture IDs. Seeding excludes authenticated caches, waits for durable project persistence before granting receipts, and rechecks local owner around asynchronous Dock/BlackBox operations. Dev auto-login cannot sign the Demo into a real account. Direct preview composition omits normal workspace initialization and uses component-scoped memory providers; production and strict/nonlocal configuration never enables the Demo HTML bootstrap.

Routine completion event-ID collisions compare stored owner/routine/date before replay acknowledgement. Mismatch is quarantined with a receipt, without event or aggregate mutation. The client retains the original pending payload using bounded reconciliation polling and its exact RPC receipt; it never invents a replacement event ID.

## Incremental LWW precision contract (2026-12-07)

PostgreSQL timestamp/timestamptz resolution is one microsecond (fractional precision 0–6), and timezone-qualified instants are converted to UTC. Official documentation was queried through Context7 (`/websites/postgresql`, datetime types) on 2026-12-07: https://www.postgresql.org/docs/current/datatype-datetime.html . A JavaScript Date millisecond tie is not proof of an equal database instant.

The delta task/connection dedupe must compare the original updatedAt strings with the same precise comparator used by the project cursor. Only identical IDs are deduplicated. Equivalent instants retain the later input object; missing/malformed timestamp fallback remains the existing contract. Payloads, IDs, content and original timestamp strings are not rewritten. The algorithm remains one pass with one Map entry per ID; it does not introduce an all-pairs scan.

Independent task and connection delta reads replay the complete timestamp boundary instead of discarding rows by the shared cursor's entity-rank/ID tie-break. A late-visible task at the current connection cursor timestamp must still reach the protected LWW merge. The candidate next cursor is clamped to the existing cursor to preserve monotonic progress. Exact keyset ordering within each table and the durable snapshot-before-cursor commit remain unchanged. This boundary replay does not prove recovery of transactions whose old timestamps become visible only after the bounded lookback has passed.

The selected payload and nextCursor must agree even when a newer microsecond record precedes an older one. Advancing the cursor still requires the existing durable merge boundary; this fix adds no acknowledgement, replay, queue mutation or database migration. Export/restore retains original IDs, queues and cursor representation. Regression evidence and production status are tracked separately in `docs/audits/2026-12-07-full-chain-continuation.md`; a local precision fix is not evidence that every conflict or production data path is closed.

## Recovering a task after keeping its children

The recovery plan checks the delete operation receipt and affected structure revisions. When the original structure can no longer be safely restored, **仅恢复任务** returns the parent task to the unassigned lane and preserves the children's current positions. Existing task content and connection records keep their current state. A local-only historical record without a receipt can support task-only recovery when the local project still owns the deleted task. The full local inverse requires the captured counts and witnesses for every changed task and saved relation. A legacy receipt without that evidence can support task-only recovery when the original deleted task still matches. A project copy with remapped IDs retains the source receipt as evidence. Cross-device recovery needs a matching server receipt. The Sync contract describes the queue and server acknowledgements.

The recovery confirmation checks the same operation again before writing. If a connection or task hierarchy changed after review, the trash keeps the task and tells the user what changed so they can reopen the plan. A persistence failure is reported separately. The boolean restore API is still available to existing callers; the trash uses a typed outcome to preserve the reason.

### Owner-tenured projection pull and local reconciliation

The projection pull captures the authenticated owner and local generation. It checks the generation after the response and again inside the same IndexedDB readwrite transaction that checks and installs the projection. Compatibility requests to the legacy projection RPC use the same owner's session for that request; an expired legacy request cannot retry with a different session. Missing legacy restore metadata retains the stored restore frontier. An offline command whose local projection preimage changed rereads it and recomputes the command before writing the command, projection, audit and conflict evidence together. The LocalStorage fallback uses a single synchronous envelope read/check/write in the current tab. IndexedDB, the primary path, provides transaction isolation across connections.

### Concurrent writes during task structure settlement

Keep-children and restore operations protect the tasks and saved connections in their queued write set until settlement. Project mirrors, ordinary entity replays and conflict handoffs check that set before remote writes. A batch can still send unrelated entities. A whole-project conflict handoff waits while any protected member is pending or the owner queue cannot be verified.

A frozen project update waits for authoritative local hydration before reconciling stale structure. The original queued payload and delete baselines remain available for export and inspection. A changed replay payload gets a stable derived operation ID. A stale upsert cannot create a new delete intent.

### Frozen mirror authority and malformed-plan coverage (2026-12-12)

A structural plan must contain the complete supported version, kind, project/root identity, nonempty members with pre/post values, and connection IDs. A malformed or incomplete plan gives unknown coverage: defer all mirrors for that owner/project, retain the original action, and allow unrelated projects to proceed. Do not infer that an empty footprint means no protected dependencies.

A delete-only write without its frozen entity row keeps its original delete direction and CAS baseline. An active hydrated row alone is not evidence to turn that delete into an upsert. For tasks with equal structural revisions and equal structure, newer timestamps can establish authority for content and Dock fields; equal revisions with conflicting structure remain ambiguous. Rebase comparison and derived operation identity cover every serialized task field, including expected/cognitive/wait values and recovery metadata, so changed payloads cannot reuse an old operation key. The original queued action remains exportable and inspectable.

If an invalid structural action stays pending, its project's mirrors intentionally stay deferred. Export the original action and recovery diagnostics, identify its operation/owner/project, and resolve or retry the structural operation through the recovery flow. Do not clear the queue, replace its operation ID, fabricate a baseline, or silently release the fence to make synchronization look successful.

## Attachment restore hold evidence and manual release (2026-12-13 candidate)

A restore persists owner/run intent before requesting a remote hold. Held, unknown and local transaction outcomes remain durable independently of restored entity arrays. Confirmed backup import preserves owner-matching registry evidence before preparing entity mutation; imported records remain read-only and never trigger release. Persistence failure stops entity restoration. Rollback retains the evidence of the attempt.

Manual release persists its CAS intent before RPC, fences reads and writes by owner/auth generation, and serializes a run's release mode. A thrown release may have committed: it records an unknown outcome and requires review rather than silently retrying. Published/settled require durable local completion; abandoned requires proved rollback or never-started evidence. Digest mismatch, missing server evidence or imported receipts cannot be adopted automatically. Local completion, server release and queue settlement remain separate results. These are candidate client contracts; deployment and physical end-to-end acceptance remain separate.


### Attachment protection finalization (2026-12-13 candidate)

Restore transaction finalization persists the attachment hold outcome after verified queue settlement and before deleting the restore journal or reopening writers. Startup takeover uses the stable action-queue restore identity plus the source kind/checksum to locate the original live hold; takeover run IDs are not treated as original hold IDs. Missing legacy records do not create authority. Ambiguous, malformed or mismatched evidence blocks finalization and retains the journal. A completion-evidence storage error preserves completed data for forward finalization rather than rolling the restored project back. Manual release success requires both the server receipt and a matching durable terminal receipt; identity changes redact returned server/record data.

Manual verification reads the server run without resending release. A verified-holding abandoned run may be explicitly retried only after a fresh server read matches the original run, digest and object count; the local registry CAS returns it to `abandon-pending`, and a different mode or uncertain record is never re-armed. Only an original digest/mode/count matched terminal receipt with durable release intent may settle local review through revision CAS. Missing/stale/holding/identity-changed evidence never becomes release success, and a missing original digest is never adopted automatically.


## Recovery export and RetryQueue source divergence (2026-12-14 candidate)

Full recovery export reads owner-scoped RetryQueue IndexedDB and localStorage sources. The runtime keeps one current operation per entity; different queue or operation identities across persistence sources are not two actions to replay. Strict export must reject ambiguous identities and payloads rather than choose a timestamp winner. It must preserve both stored sources. This rejection does not mean the browser may clear the queue or bypass pending-write navigation protection.

An explicit inspect-only evidence export is separate from the complete recovery package. It records both owner-scoped source projections, read coverage, `restorable:false`, and `selection:none`; it never merges them back into the live queue. Unattributed and foreign-owner material must not be included as current-owner data. Whole localStorage envelopes are not proven owned merely because their item array is owned. A partial read must be reported as incomplete, and an evidence download must not be described as full recovery. Raw bytes that cannot be safely attributed remain in the original local storage.

Attachment upload export uses `snapshotPendingUploadsForExport` rather than the runtime tolerant list/cleanup path. It does not delete malformed records or turn IndexedDB errors into an empty outbox. Owner-proven malformed records are inspect-only evidence; unowned bytes and divergent valid sources fail closed. Reload checkpoints retain their separate compatibility contract.

`saveToStorageSync()` is a synchronous beforeunload fallback and must attach the existing unresolved-IDB proof. An IDB success is not proof that a historical localStorage source can be discarded. Storage supersession requires evidence of the durable predecessor; equal entity or queue IDs alone do not prove that a different operation is safe to replace. Candidate storage fixes require regression coverage for normal refresh, concurrent writers, delayed commits, fallback recovery, and strict export. See `docs/android-widget-artemis-acceptance.md` for current device evidence; these contracts do not claim the candidate is deployed or the existing device divergence is resolved.

## Conflict decision settlement

### Attachment stale-response fulfillment and queue projections (2026-12-18 candidate)

An attachment-only operation may carry an older unrelated body. A rejected `stale_task_payload` response with known changed fields is not an ACK. Its original operation and rejection remain audit evidence. Only a fresh owner/session/fence-bound complete task row, no tombstone, equal attachment/identity/lifecycle fields and an exact newer server revision can prove the attachment intent already fulfilled. Comparison evidence retains the complete attempted and remote rows plus both relevant and ignored differences. Other intents and replay preflight still compare the full write row. Inconclusive proof defers the original operation; it does not manufacture an empty aligned conflict.

Reconciled proof must be durably recorded before timestamp absorption or operation completion. An audit persistence failure retains the original operation for deferred retry; a catch path cannot turn that failure into success. Unsupported attachment stale-response fields also defer, without fabricating a content-aligned conflict. This candidate does not establish the upstream source of a delayed stale snapshot.

When unrelated fields differ, fulfillment never assigns the newer server timestamp to the old task body. Newer local edits remain intact. Sidebar and Dashboard read the same owner-scoped RetryQueue projection, independently of the cached SyncState count. Unread or malformed owner storage is unknown, never confirmed empty or saved-cloud; it blocks aligned archival. Audit restore deduplicates exact attempts rather than operation IDs, preserving distinct rejected/retried/reconciled attempts within the existing bounded live log. The original recovery package remains the source for overflow evidence. These are local candidate contracts, not production acceptance. No external SDK API changed (`CONTEXT7: N/A`).

Settling an active conflict clears only the error captured for that project and conflict round, after a complete durable read confirms the active record is retired and both queues are idle. Clearing the conflict view does not advance the sync cursor or clear authentication, network, background notice or cloud-pause state. A replacement conflict or failed read keeps the error for inspection. Errors emitted before conflict capture must retain their originating project identity before they can bind to the subsequent captured conflict.

RetryQueue to ActionQueue local persistence may share the outer writer lease only through an explicit capability bound to that exact live lease. Ordinary processing cannot borrow merely because the service instance already holds a matching owner/global lock. Stale, forged, foreign-owner and released capabilities fail closed; only the outer holder releases the cross-tab lock. Deferred handoff retains the original retry operation without consuming the retry budget.

Conflict resolution persists both snapshots before applying a decision. A stale remote acknowledgement retires the old handoff without treating it as success; the next explicit choice loads a fresh remote baseline and uses a new decision identity. When a stale response arrives during a durable handoff, `ProjectConflictDirectSyncService` owner-scopes a full project reread that bypasses the short-lived request de-duplication cache, requires the server `remoteUpdatedAt` watermark, and performs a second identical graph read before accepting the snapshot. If the watermark or graph is unstable, the operation remains deferred and the old payload is retained. The refreshed local and remote snapshots are persisted with `remoteSnapshotFresh: true`, the active conflict projection and open modal event are updated together, and only then is `review-required` with `stale-decision` returned. The retired handoff remains exportable dead-letter evidence and is never replayed with its old payload. If transition or dead-letter persistence fails, the operation is `archive-pending`/deferred rather than marked resolved; a retired receipt is replay-safe and recovery retries archival after restart. Existing structural write fences still defer the whole project write. Endpoint identity conflicts require an explicit local or remote choice. Conflict exports retain source fingerprints, field differences, prior complete local/remote snapshots and retired handoff identity. Structured merge failures are session-scoped; retained snapshots survive reload, but the transient failure view does not.

Conflict surfaces inherit the shared theme CSS variables and use the existing `data-color-mode` contract. They do not maintain an independent light/dark palette or font stack. Development previews cover dark content and both light/dark empty states.

Conflict action text uses the shared strong-text token; filled primary actions darken the theme color to preserve text contrast across the supported light and dark themes.


## Tombstone conflict decisions and evidence (2026-12-14 candidate)

A permanent remote task tombstone is a deletion decision, not an editable empty task. The original task ID cannot be recreated through ordinary local overwrite, selective merge or project replay. Local choices must fail before submitting an impossible same-ID write and retain their conflict evidence. Accepting a fresh cloud snapshot remains an explicit project-wide decision; exporting evidence does not authorize a cloud write or mark a pending item as synced.

Conflict capture preserves both the attempted queue payload and the current local task when the store has advanced. The recovery projection retains the newer current local task; the attempted payload and remote evidence remain separately inspectable. Mobile sidebars display one compact summary and route detailed review to the Dashboard queue; the tools, account and bottom actions have independent layout space.

Narrow tombstone acceptance requires an exported canonical preimage of current target tasks, incident connections and affected children. The digest is checked again under the local writer and before durable settlement. Current authoritative facts are persisted with the previous conflict snapshot retained before removal. Exact queued target operations must reach durable evidence retirement; unrelated pending operations remain replayable. Missing local targets are explicit idempotent preimages, never guessed remote emptiness.

## Unknown-owner RetryQueue device evidence (2026-12-16)

Legacy review quarantine can hold bytes written by an owner the current account cannot claim. Those bytes stay under the sentinel owner `__legacy_unknown__` and are never attributed to the signed-in user. This change adds a device-only read path next to the existing owner-scoped review evidence.

- `legacyRetryReviewDeviceRecovery` in the escape export and `localState.legacyRetryReviewDevice` in the complete package carry `{ schemaVersion: 1, scope: 'inspect-only-device', capturedAt, coverage, verifiedAbsent, foreignEvidenceCount, snapshots[] }`. Each snapshot keeps the verbatim `rawValue` plus `state: parsed | damaged`.
- The device archive `nanoflow.retry-queue.legacy-review-device-archive` is append-only and idempotent by snapshot digest. Restore appends to that archive; it never rewrites the active quarantine key, assigns an owner, enqueues a pending action, or triggers sync.
- A damaged or foreign-schema archive degrades `coverage` to `blocked` but must not suppress export of the bytes still present in the quarantine key.
- Local restore stage snapshots move to `schemaVersion: 4`, which requires `legacyReviewDeviceArchiveLocalStorageValue` to be a nullable string and validates it with the archive parser. Invalid content maps to `invalidSlot('retryQueue')` instead of silently dropping device evidence. Schema versions 2 and 3 remain readable.

Field-level contract: [contracts/legacy-retry-device-evidence.md](contracts/legacy-retry-device-evidence.md).

## Replay owner-session and v4 archive fences (2026-12-16)

The retry runner captures the owner/session/epoch at the start of each queue slice and carries that immutable fence through the awaited remote operation, success or terminal settlement, and durable finalization. An owner change during replay, including an A to B to A ABA that restores the same item ID and fingerprint, invalidates the slice. The runner reports zero remote successes for that stale slice and does not remove or rewrite the new owner queue row.

When the stale result is a failed remote attempt, the old owner hidden row remains isolated and its retry evidence may be durably incremented; this does not count as a remote success and never mutates a current-owner row.

Restore stage identity for schema v4 includes the raw `legacyReviewArchiveLocalStorageValue` bytes. Decode validates the archive against the pre-image `ownerUserId` before apply; malformed envelopes and explicit foreign-owner claims fail closed. Apply and rollback read-back detect archive-only byte drift and preserve the original bytes.

## Owner-private dual-source hold (2026-12-16 candidate)

Settings exposes a separate evidence flow for RetryQueue source divergence: export the current owner's two source projections, preview an imported bundle, retain it in an isolated held store, and download the validated original bundle again. The tagged codec retains operation identity and supersession evidence without choosing a source. Foreign/unknown rows are counted but their payloads remain only in the original storage. Missing storage, failed reads, and incomplete coverage are distinct outcomes.

Content identity and envelope integrity use separate digests. Import and read-back validate both, while an owner/auth-session/epoch fence prevents stale account work from being accepted as the current owner's result. Held import never mutates or replays the live queue. This evidence round trip therefore does not resolve live-source divergence or make a previously blocked complete recovery package exportable. See [the sync contract](contracts/sync-contract.md#owner-private-dual-source-evidence-hold-2026-12-16-candidate) for the write and integrity boundaries.

## Focus conflict recovery enqueue barrier (2026-12-17)

Apply-local recovery holds an owner-scoped processing barrier while the replacement action is durably enqueued, read back, and the original conflict evidence is sealed. Queue processing resumes only after the archive seal; an online worker cannot consume the replacement before recovery verifies its identity. Failed read-back keeps the original dead letter and evidence exportable.
恢复队列镜像合并会保留可选字段的省略形态，避免持久化读回把同一 operation 分成两条 canonical action。Focus 恢复在读回唯一替代 operation 后才封存原冲突。

Focus recovery also coalesces memory observations with optional object-undefined omissions only when the complete comparison signature matches one unique durable identity. The strict persisted canonicalizer and payload-bound operation ID remain unchanged. Unsupported values, memory-only actions, changed business facts, identity collisions and reservation differences stop before mutation. Existing duplicate dead letters remain verbatim; an unrelated incoming failure can append without compacting them. A collision with ambiguous existing identity still fails closed. Full disaster export/restore regression includes duplicate originals followed by appended superseded evidence.

New explicit recovery operations use a validated JSON representation before computing their payload-bound identity and enqueueing. Archives keep JSON-safe primary evidence plus lossless source observations (original persisted signature and explicit undefined-property paths), including each durable source representation. Archive validation, JSON export/restore and replay filtering verify these observations before accepting source removal. Different business content or operation identity remains a conflict; old receipts do not acknowledge a changed payload.

After sealing an archive, ActionQueueStorage reads back the digest-validated archive record and applies its observation-aware filter to both memory and the localStorage mirror. This removes every proven archived representation immediately, while retaining unmatched concurrent facts. Missing readback, changed source content or unrecorded evidence fails closed; a durable empty queue alone never authorizes replacing newer memory facts.

Project-save background preflight awaits the deferred Supabase SDK client and rechecks the session generation before authentication or remote writes. Network-awareness deferral and configured-client initialization failure return an explicit deferred result; ActionQueue retains the original operation without consuming a failed attempt. Missing configuration and real write failures do not inherit this marker. Local text durability remains independent: draft protection happens synchronously, while snapshot/journal activation completes asynchronously before the task projection commits.


Task conflict diagnostics normalize stored JSONB null and SQL NULL for parking/attention metadata before comparing an explicitly present payload field. Missing keys and snake-case-first alias precedence remain unchanged; non-null metadata changes remain differences. The guarded migration checks the exact helper preimage/postimage, private ACL, owner and search path. It changes no task rows, timestamps, receipts, tombstones or pending operations. The inverse rollback is guarded too; SQL regression uses synthetic fixtures and rolls back. A corrected empty field-difference list alone is not a sync acknowledgement.

Production builds patch the pinned Angular 19.2.25 worker after HTML hash generation and before artifact-manifest generation. The worker validates `/index.html` bytes against its own manifest on cache hits and old-version copies, repairing only with verified network bytes. Upstream SHA-256/anchor drift fails the build; business storage and unrelated caches are untouched. A valid cached entry remains available offline; an invalid entry is not accepted as the selected version. See `scripts/patch-ngsw-index-integrity.cjs` and its actual-worker regression scenarios.

Dashboard manual-pass receipts retain the confirmed remote-success title, while the rendered backlog and review claims derive from current owner-scoped queue readiness, complete conflict reads and current retained evidence. Count/list disagreement or unavailable reads render unconfirmed state. Archive completion therefore removes obsolete review text and navigation without modifying the historical operation, success receipt or conflict evidence. The development-only `dashboard/queue-completed-before` and `dashboard/queue-completed-result` fixtures mount the real Dashboard with memory-only services; direct result navigation performs no synchronization.

## Command replay crash and writer boundary (2026-12-18 candidate)

The capability-gated command replay candidate persists a `sent` claim in the existing owner-scoped command store before dispatch. A failed claim performs no cloud call; the original operation ID, payload and baseline remain unchanged. A failed local ACK after a possible remote apply leaves the command possibly sent. On restart, both `sent` and `unknown` commands require exact-command receipt reconciliation before any resend. Missing or ambiguous proof never releases dependent commands. A durable matching ACK is required before a dependent becomes ready.

The owner coordinator passes its lifecycle-generation closure into the replay callback. The Angular service acquires the existing global ActionQueue writer lease for the complete replay round and rejects unavailable, memory-only, signal-less or aborted handles. Processor checks combine owner generation, auth identity and lease validity around asynchronous work and immediately before dispatch. A stale runtime retains the original evidence and stops before the next command. Only the handle acquired by this round is released.

These changes retain the existing default command-capture flag and do not replace the legacy synchronization path. The candidate requires crash/reopen, storage failure, owner switch and lease-loss regression evidence plus target deployment readback before production completion can be claimed. A task with a self-contained creation captured as its first projection records the operation IDs needed to replay that history. Delete and restore can then rebuild the local command projection in business order after a stale arrival, retaining conflict evidence with the original commands. When a referenced command is missing, capture retains the new local command and records the incomplete history in its audit. A received projection that supersedes the local view does not establish a complete local command history. The local reconstruction preserves an earlier command's persisted send state. A known edit in the deletion interval stays pending for review, and the sent claim rechecks the hold atomically. Projection-only pull retains locally witnessed holds because the server projection does not include full command ancestry. The server shadow projection rebuilds tasks from a witnessed creation and owner-scoped command history in HLC order. In shadow mode, it skips reconstructions when a field or lifecycle version lacks a corresponding log entry, or when domain receipts exist. In domain-apply mode, a newly received task edit whose closest previous successful lifecycle operation is a delete can be rejected after a confirmed restore. An older deleted interval can still be checked after a second restore. The receipt includes the intervening delete and latest confirmed restore. Each boundary must match a successful same-owner domain receipt. The delete audit context is set by the reviewed domain trigger before invoking the delete RPC; the migration does not alter function-level GUC configuration or require stronger migration-role permissions. The candidate also reconciles a single already-applied text edit when the command receipt, RPC receipt, exact audit ID, delete receipt, and locked task row prove one contiguous write sequence. The restore receipt is rebound to the final corrective audit, includes every changed field and applies an explicit restore title as the last write. Original commands and both restore audits remain available. Additional writes, multiple interval edits, incomplete interval receipts and unsupported fields leave the restore pending when that sequence cannot be proved. A fully versioned projection merge, including a tombstone or restore frontier, becomes a forward-only checkpoint: newer local commands can dispatch while older operations remain held for review. An incomplete lifecycle pull preserves the prior history and stays held until a complete checkpoint arrives. Authenticated multi-device acceptance remains open.

## Historical local mutation recovery (2026-12-18 candidate)

A committed snapshot may advance before a prepared mutation journal entry activates. Startup recovery inspects the historical candidate, digest, exact marker, receipt and committed journal independently of the current snapshot. A higher current ordinal alone does not acknowledge an operation. Exact durable actions, or a verified committed-and-activated full task upsert carrying the historical changed business values, can prove durable handoff. Partial attachment writes cannot cover task content. This is local handoff evidence, never a cloud ACK.

Covered entries settle atomically under owner/auth and retirement guards. Their original intent remains intact with a retained disposition and explanation; recovery neither restores the old snapshot nor enqueues old payloads. Missing, ambiguous or uncovered evidence stays held. The reload checkpoint requires the settlement to finish and read back before accepting an empty prepared set. Export/restore keeps these original journal and snapshot authority records inspectable. Focused tests and a private evidence replay do not replace deployment and browser acceptance.

Data-safety downloads preserve explicit undefined fields as JSON-safe path metadata bound to the original persisted digest. Import validates paths and digest before reconstructing those fields; omission never silently changes the original identity.

Reload checkpoint snapshot writes must run through the exact prepared barrier's authorized `offline-snapshot` mutation. The snapshot service awaits durable admission before claiming its continuation, so a boolean continuation option alone cannot grant permission under a quiesced barrier. The outer authorized writer remains active until the asynchronous snapshot commit completes; ordinary writers remain paused and owner/auth fences still apply.


## Conflict-center replay and presentation boundary (2026-12-20 candidate)

Task deletion replay uses a detailed purge result instead of collapsing every non-success into a boolean failure. Only an exact task conflict with confirmed durable evidence transfers the ActionQueue item to local resolution; it is never marked remotely synchronized. Missing persistence, a different task identity, owner/session drift or an expired writer fence retain the original operation. RetryQueue handoff and legacy boolean adapters remain compatible.

Background conflict reads retain the selected tab. Task choices survive a new conflict round only when the owner, exact local/remote task pair and deletion basis remain unchanged and that task is still selectable. Changed choices require confirmation; application still validates the fresh whole-conflict fingerprint. Stable project/task tracking preserves mounted rows.

Customer feedback uses a dedicated safe-text formatter rather than raw queue reasons, operation IDs or internal error codes. The dashboard has no technical-details disclosure; queue rows, failure rows, legacy review and merge-blocked states keep actionable copy only. Raw diagnostics remain unchanged in storage, logs and recovery exports. This is presentation isolation, not evidence removal or acknowledgement. Real-component dashboard previews cover failures and background refresh using memory-only services; local tests and preview checks are not production acceptance.

Unknown conflict reasons and legacy-review quarantine codes also use generic customer-safe labels. Active and archived legacy records retain their exact reason in closed details and unchanged exports. The paired dashboard/failures-task-write-result direct preview seeds a pending original delete without invoking retry or claiming cloud success.

## Bounded manual reconciliation continuation (2026-12-22 candidate)

A manual ActionQueue pass retains its initial action-ID/operation-ID membership across the existing eight-item/time-budget slices. Each original operation is examined at most once in that scope. New actions, changed operation identities, owner or queue-generation changes, lease loss, frozen storage and deferred network processing cannot inherit manual retry privileges. Automatic passes still respect the durable reconciliation deadline. No receipt or unknown-outcome proof is relaxed.

A temporary task reconciliation read failure uses an owner- and operation-bound delay starting at one second and doubling up to thirty seconds. The retry count and deadline survive queue normalization, export, restore, and restart. Each attempt uses the existing preflight and receipt checks. Existing temporary-read entries scheduled by earlier releases become eligible based on the original attempt time. An RPC that is still in progress keeps the one-second delay. Evidence that requires historical reconciliation keeps the ten-minute polling interval.

Inconclusive task proofs retain versioned, payload-free phase/reason/receipt diagnostics. The task replay processor carries them into the existing owner/operation-bound reconciliation retry metadata; normal user messages remain unchanged. The real IndexedDB disaster export, import and reopened-provider tests exercise preservation of this metadata without ID remapping or cross-owner deadline reuse. Fresh remote comparisons and full losing-version evidence retain their existing independent audit path.

Focused tests establish these internal boundaries, not end-to-end multi-device completion. Production acceptance must still verify the deployed revision, the original queue, a valid full recovery export and the final remote state. A raw evidence download marked non-restorable is not a full recovery package and does not authorize replay.

Full-recovery active RetryQueue disk projection applies only owner-scoped, complete, stable settled removal-journal entries whose runtime strict/structured payload identity digest exactly matches the persisted row. This precedes unknown-outcome annotations; it does not delete source rows, raw bytes or fences. Changed payloads, changed operation IDs, pending/foreign/invalid fences and unprovable identities cannot authorize filtering. This avoids treating a proven settled stale mirror as an active disk/memory divergence while retaining the inspect-only original evidence.

Manual Dashboard retry first forces a Supabase Auth health reachability probe when network state permits. A failed probe leaves both durable queues and their evidence untouched and returns an explicit “network not restored” result. A successful probe can release the Supabase client's stale offline latch through the existing connectivity event path; only then does the dashboard continue the existing owner-scoped RetryQueue and ActionQueue replay, without bypassing lease, frozen-storage, session or conflict-recovery gates. This probe does not reconcile unknown outcomes or mark prior operations as acknowledged.


## 手动恢复与黑匣子重放（2026-12-22）

- 用户点击“立即同步”时，连通性探测使用独立的 20 秒上限；后台自动探测仍使用 5 秒，避免慢速 Auth health 响应被误判为离线。
- 带 operationId 的黑匣子 RetryQueue 项目在 legacy 直写前先执行 sync_check_protocol 能力协商。协商失败或客户端被拒绝时继续保留 pending 事实，不会静默降级为无幂等直写。
- 该恢复路径必须保持 owner 隔离、可重放和可导出；队列状态只有在持久化确认后才可从 UI 视图移除。

## RetryQueue 冲突证据与远端新鲜度（2026-12-22）

终态 RetryQueue 冲突在进入解决器前必须取得 owner-scoped 的完整远端项目快照。快照的
`updatedAt` 至少达到 RPC 返回的 `remoteUpdatedAt`，并且项目字段、任务 `content`、任务
标识及连接引用都必须通过结构校验；缺失、过旧、owner/auth fence 漂移或结构不完整时，
`remoteSnapshotFresh` 为 false，原始本地操作、RPC 响应和本地/远端证据均保留，不能盲目重放
或把该状态显示为“冲突已解决”。

冲突字段比较只将明确允许的 `null`/省略/空数组等价情形归一化；真实标题、正文、标签、
连接端点和删除状态差异仍必须进入可导出证据。Dashboard 的手动同步按钮在成功或失败结算
前显示阶段状态，结算后重新读取 owner-scoped 队列和证据；仍有积压时显示“仍有待同步”，
而不是把一次 RPC 返回或旧计数当作全部完成。

## RetryQueue storage readback diagnostics (2026-12-26)

On startup, an interrupted removal stays pending while its exact row appears in either IndexedDB or the localStorage mirror. If IndexedDB has already committed the removal and the remaining mirror rows match the observed predecessor, an explicit queue recheck archives the exact old row before refreshing the mirror and settling the removal fence.

RetryQueue readback failures carry a bounded `failurePath` tag. It separates missing IndexedDB removal proof, IndexedDB readback, retained removal, divergent localStorage predecessor, mirror byte mismatch, unreadable mirror and unsupported storage without adding queue, owner or entity IDs to telemetry. A divergent mirror remains untouched and its pending removal stays unconfirmed; the classification is diagnostic evidence, not permission to replay or discard either copy.

## 页面恢复交互优先边界（2026-12-22）

Interaction-first `light` resume must not await remote-readiness probes or cancel an already scheduled connectivity recovery. Only a recovery that runs its own remote-readiness probe cancels the scheduled connectivity recovery. Heavy resume with remote probes disabled also preserves that scheduled recovery. Either path may continue its existing queue and Realtime work without claiming remote completion. This keeps network latency out of the foreground interaction path. Heavy reachability probes receive the current recovery-flight guard, and lifecycle timeout invalidates the flight so a late probe cannot start subsequent recovery stages.

When the browser reports online while the configured Supabase client still reports offline, the sync runtime re-arms the existing background connectivity recovery and flushes any recovery intent held while offline. The foreground remains interactive. Only the normal connectivity and session checks can release the offline state and continue queued work.

Connection RetryQueue replay that receives a `remote-newer` RPC result now performs a fresh owner-scoped full-project read bounded by the server `remoteUpdatedAt` before persisting conflict evidence. A successful read stores the complete remote project and matching remote connection as `remoteSnapshotFresh:true`; a missing, stale, or failed read keeps `remoteSnapshotFresh:false` and preserves the original local operation plus timestamp evidence. The client never invents a remote entity or removes the retry item without durable evidence.

The fresh read is accepted only when the matching remote connection's `updatedAt` is at least the RPC `remoteUpdatedAt`. An older read is treated as unverified evidence and cannot unlock conflict resolution.

Offline command replay validates every owner-scoped command row before building the dependency frontier. Malformed, duplicate-identity, or otherwise invalid rows are retained in an owner quarantine with their raw record; if that quarantine write fails, the drain stops before dispatching further commands. Valid independent branches may still replay after quarantine succeeds, and an invalid row never grants a dependency ACK.

Invalid-row quarantine keys include the original row key and update timestamp so a repeated drain is idempotent while a changed raw row remains separately exportable.


Unknown outcome 对账成功的队列项在当前切片立即视为已处理，避免旧失败状态在持久删除前重复压住后续同项目操作；真正未知的项目继续 fail-closed。

## Conflict digest compaction and legacy evidence archive (2026-12-27)

`payloadDigest` and `conflictFingerprint` are canonical SHA-256 digests (`sha256:<64hex>`), not serialized payloads. Handoff receipts and conflict fingerprints must stay bounded; a new conflict must not embed the previous full payload into the next digest. `remote-project-selection:` payload digests keep their parseable prefix format and are not hashed.

Legacy records that stored raw canonical JSON in these fields are migrated archive-first: the exact raw value is written to `nanoflow-conflict-legacy-digests` before the bounded conflict record is rewritten with compact digests. If the archive write fails, or an unknown legacy digest appears inside the commit transaction, the save aborts and the original record and fallback mirror remain untouched. Active handoff reservation IDs keep legacy raw matching; `isSameLocalHandoffIdentity` and canonical handoff checks accept both legacy raw and compact digests.

The archive is export-only evidence, not a pending conflict: `getAllConflicts({ includeLegacyDigestEvidence: true })` and conflict-evidence export include `legacyDigestEvidence`; normal UI reads do not load it. Restore archives those entries first and strips the envelope from the main conflict record. Genuinely oversized new evidence still fails closed at `MAX_CONFLICT_RECORD_BYTES`.
