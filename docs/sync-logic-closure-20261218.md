# Sync closure continuation — 2026-12-18

## Scope and baseline

The objective remains closure of every sync chain, with implementation shared by the coordinator and DeepSeek 1214 workers. The latest user limit is one concurrent worker. A working recovery button, a command registry, or a green focused suite alone does not complete this objective.

Source baseline: `eedd7ff7d94382151f98db66c7c5cb72b5af6098`, branch `codex/sync-chain-closure-20261218`, isolated checkout `C:/Users/MI/.codex/worktrees/conflict-production-20261214/dde`. The unrelated `D:/Code/dde` checkout is preserved. Exact-root context adapter completed with `rootIdentityVerified=true`; the connected direct MCP remains rooted at the main checkout.

This is a design and investigation register. It preserves the historical [2026-12-17 ledger](sync-logic-closure-20261217.md) rather than rewriting its earlier holds. New implementation and publication require their own receipts.

## Latest verified production boundary

Cloudflare canonical deployment `e2d97f0a-da46-442d-b5bf-340ec2a16231` reports production/main/success and commit `0efbb8318e8023c4f60a6b0dbd9881e5218ea0cc`. The original authenticated Ego tab loaded `main-362O3WOR.js`. PRs [160](https://github.com/wgje/dde/pull/160) and [161](https://github.com/wgje/dde/pull/161) contain the preceding repairs. Production [run 50192017011](https://github.com/wgje/dde/actions/runs/50192017011) passed 1,504 test files: 16,598 tests passed, 77 skipped, zero failed. These are that revision's CI results, not a rerun for the investigations below.

On the original account, recovery recheck, replay, aligned archive, offline edit, reconnect and reload succeeded on the preceding release. Readback after the final release retained the edited task, original IDs and expected owner. The recovery package downloaded from the final release passed current import validators, original-ID checks and conflict/audit preservation checks. Restoring that package over the real profile was not performed. Resolved conflict evidence remains in the package; its presence is not a current active-conflict count.

On 2026-12-18, after exporting the original recovery package and receiving explicit authorization to operate the continuing acceptance goal, the Gate's normal read action produced one pending retry. The real production sync button progressed from one pending operation through syncing to one synchronized item; ActionQueue, RetryQueue and sync-status records then each showed zero. The conflict center showed no actionable conflict. Reload retained the task content and reached the cloud-saved status. No entry was completed/deleted and no storage was cleared. Cloudflare MCP readback again bound this existing production deployment to `0efbb8318e8023c4f60a6b0dbd9881e5218ea0cc`; it is not proof that the candidate branch is deployed. Browser viewport emulation is not physical-device acceptance. Two screenshot attempts timed out while DOM snapshots remained usable, so no screenshot completion is claimed.

## New reproducible gaps

### R1 — request may have applied but restart treats it as unsent (local candidate verified)

`OfflineSyncCommandReplayProcessor.replayOne()` calls the transport before persisting any transition from pending to possibly sent. Only afterward does `persistResult()` save ACK, rejection or unknown. If the remote applies and the local ACK transaction fails, the durable row remains pending. A new processor instance dispatches it again without calling receipt reconciliation. `replayOfflineSyncCommand()` also reconciles `unknown` but not `sent`.

A coordinator-owned isolated regression uses the actual `IndexedDbOfflineCommandStore` with fake-indexeddb, commits one command, injects failure only for the ACK update, and opens a new store instance against the same database. Its required event trace is `[reconcile]`; the baseline produces `[dispatch]`. This is a RED failure, not a hypothetical risk or proof that the current production user suffered a duplicate domain mutation. Remote idempotency can limit damage but does not replace the required unknown-outcome protocol.

Required repair:

1. Before any command/entity/legacy dispatch, durably claim the original command as possibly sent using the existing store transaction and expected-state comparison. Confirm immutable command identity before network I/O. Storage failure means zero outbound requests.
2. Recover sent and unknown commands through exact-command receipt reconciliation. An unavailable or ambiguous receipt stays unknown. Only a proven absent/replayable receipt permits retry under the original operation ID and baseline.
3. Save the exact outcome before releasing dependent commands. Failed outcome persistence leaves a recoverable possibly-sent record; it never reverts to unsent.
4. Propagate the coordinator's owner-generation guard into replay. Recheck after each asynchronous boundary and before dispatch/settlement. A retired owner runtime cannot send the next command.
5. Hold the existing durable sync writer lease for the whole replay round, including reconciliation. A sent-to-sent state comparison alone cannot stop another tab from reading an in-flight command as absent. Do not introduce another lease system.

Source boundary: `offline-sync-command-replay-processor.ts`, `offline-sync-command-replay-adapter.ts`, `offline-sync-owner-capture-coordinator.ts` and its Angular service. The outer coordinator checks owner before and after awaiting replay, but its replay callback currently does not receive the current-owner closure used by pull. The service does not acquire a writer lease around this drain. Further RPC-level authorization is not a substitute for stopping retired runtime work.

The isolated candidate now implements the pre-dispatch durable claim, sent/unknown reconciliation, owner-generation fence and existing global durable writer lease. Fresh reconciliation saves the complete RPC result, original command and prior audit in a unique flat attempt record atomically with command/audit settlement. Failed claim means zero dispatch; failed proof persistence means no ACK or dependent release. A resend throwing after a fresh readback retains both the readback and transport failure. Enum-only legacy callers remain compatible without fabricating a fresh receipt. Default capture flag and server schema are unchanged.

Worker verification reported 22 files / 281 passing tests, typecheck success and scoped lint with no errors (three warnings, including the adapter file-length warning). Root independently reran seven focused files / 132 tests, typecheck, exact source hashes and the original unchanged crash reproducer (1/1 pass). Phase3 was reproduced RED before the patch (13 failed / 7 passed). These are local candidate results, not deployment, device, or full nine-chain acceptance. Final contract/release checks remain separate.

### R2 — delete/edit/restore delivery order changes restored content

The current pure reconcile policy fails this deterministic model scenario:

| Input | HLC physical part | Patch |
|---|---:|---|
| Initial projection | — | content = original |
| Delete | 200 | empty |
| Ordinary edit on another device | 300 | content = offline edit |
| Explicit restore | 400 | empty |

Delivering edit, delete, restore yields `offline edit`; delivering delete, edit, restore yields `original`. Both replicas are restored and have the same command set. The baseline regression expects equal visible fields and lifecycle, and fails. Empty restores are explicitly supported by existing policy tests, so this cannot be dismissed by inventing a new payload requirement.

Root cause: tombstoned edits return the unchanged projection while edits received before the tombstone remain in its retained field state. A later empty restore exposes these order-dependent fields. Independent lifecycle clocks alone do not make the field register converge.

The user selected deterministic command-order restoration: an empty restore brings back the content visible immediately before deletion in the HLC/device/operation order; edits ordered during the deleted interval remain recoverable evidence. They do not change that restored content. This is a confirmed product rule, not an implementation or production proof. Required acceptance includes all delivery permutations, repeated delivery, empty and nonempty restore, older delayed restore/delete, same-clock device/operation tie-breaks, and export/restore between arrivals. Preserve both complete command versions and explain why a field is visible or retained as evidence. Do not silently revive a deleted entity, discard the blocked edit, or ship a client-only semantic change while the server advertises the old capability.

Candidate design, pending implementation review: retain a versioned, owner/entity-bound checkpoint and the full immutable command set after it, then iteratively fold a deterministic total order. A delete freezes the state at that position, ordinary edits while deleted only add evidence, and an explicit restore reopens the frozen state before applying its own patch. A late command must recompute the affected lifecycle interval instead of deciding from the currently visible tombstone alone. Repeated operation IDs must have identical meaning; conflicting identities are quarantined. Legacy projections lacking a provable checkpoint/history cannot be silently relabeled as this capability. No history compaction is safe before device acknowledgement and an exportable recovery checkpoint. Client/server persistence and readback must agree before enabling the policy.

The isolated implementation boundary is two new pure-fold files plus later additive coordinator/server capability work. Canonical order must be locale-independent: numeric physical/logical HLC, then UTF-8 byte order for device ID and operation ID; canonical JSON and digest must be shared by TypeScript and PostgreSQL. Same operation ID plus the same digest deduplicates; a different digest is quarantined and blocks convergence. A late command before a compacted frontier requires a full rebuild or `checkpoint-base-gap`, never an in-place patch. Permanent delete is terminal. The fold may only materialize one final delta and must not invoke v1 domain side effects while recomputing.

The isolated fold-v2 candidate is now implemented and independently regression-tested, but remains disabled and unintegrated. It retains immutable owner/entity-bound journal entries, validates the checkpoint before every append, uses UTF-8 byte ordering for deterministic HLC ties, preserves prototype-named JSON fields, and appends later commands to blocked quarantine instead of discarding them. Identity conflicts retain both complete command versions. The candidate still does not prove server-authenticated checkpoint completeness, hydrate the live stores, or provide transactional client/server materialization; those remain HOLD items before enabling the capability.

Non-empty restore patches and re-creation after permanent delete remain product/API questions. The v2 capability must stay disabled until journal completeness, cross-language golden vectors, server transactional materialization and task write-intent/tombstone enforcement exist. Verification receipt for this fold boundary: independent adversarial model 5/5 and repository fold/boundary specs 39/39 passed; these are local candidate results, not deployment or multi-device acceptance. The independent boundary review reproduced ten failures before the repair: foreign owner/entity inputs now throw before admission, blocked checkpoints retain the complete canonical input set with exact deduplication, malformed JSON-compatible inputs remain exportable, and contradictory lifecycle metadata fails parsing. Full server authenticity and journal completeness remain distinct unproved boundaries.

Relevant server boundary includes `20261211122000_sync_command_domain_tombstone_admission.sql` and `20261211123000_offline_projection_restore_version_readback.sql`; deployment status and behavior of all later overrides must be verified before proposing a production migration. No new migration has been executed for R2.

Read-only production verification on 2026-12-18 bound the Supabase MCP to `fkhihclpghmmtbbywvoj`. The migration ledger records the admission migration as `20261211170050` and restore readback as `20261211170454`; these are remote ledger versions, not the local filename timestamps. Current `sync_apply_command_projection()` definition MD5 is `f707c821abd511e7a91922c18d4cdaa9`; it returns without retaining an ordinary edit when a tombstone is present and retains existing fields on an empty restore. Current domain admission guard MD5 is `f48ff04e048269d4ddf5c9e42a6d7338`. This confirms that changing only the client reducer would leave a server policy mismatch. No production business mutation or schema change was performed for this readback.

### Producer and acceptance-gate source audit

The independent read-only worker traced actual full-snapshot windows:

- `ProjectSaveFlightCoordinatorService` retains a frozen project across queued flights. `BatchSyncService` and `ProjectSaveBatchExecutorService` continue from that snapshot after preflight/tombstone/project/connection awaits. `ProjectSaveTaskBatchService` can enqueue its old task under attachment intent after failure.
- `ActionQueueAttachmentProcessorsService.finalizeUploadedAttachment()` rereads the task after upload, but its follow-up payload is assembled before durable-enqueue awaits. Later local edits can therefore be newer than that frozen payload.
- `TaskRecordTrackingService` also captures full task payloads for narrow attachment intent. Task payloads carry the task timestamp rather than an independent baseline field.

These observations establish asynchronous windows and payload provenance candidates, not the exact upstream producer of the historical operation. A frozen command retaining old unrelated fields is not by itself invalid: later facts must not be copied into the same operation ID or granted a newer baseline. A producer fix must prove intent/baseline/snapshot binding and preserve later facts as separate operations; transport must restrict application to actual intent fields. Blindly rereading the latest task before dispatch would change immutable command meaning and is not an accepted repair.

The gate audit found no currently wired normal close/defer action. Visible and keyboard actions mark read or complete. `snooze()` and `forceBypass()` exist in the service but are not exposed by the overlay; calling them through page internals is not an acceptance workaround. The global settings switch disables the feature rather than deferring this entry. Read entries may reappear after the 30-minute cooldown. Do not mutate that unrelated entry just to declare the sync acceptance finished.

## Nine-chain acceptance register

Prior source/focused coverage remains historical evidence. None of the following rows becomes complete merely because the previous ledger lists a passing spec.

| Chain | Required closure evidence | Current remaining work |
|---|---|---|
| Local mutation / outbox | UI mutation, authoritative projection, command/journal/audit commit; crash recovery with original IDs | Audit every durable producer; legacy two-database saga is distinct from atomic command-store projection |
| ActionQueue / RPC | Exact owner/command receipt, durable settlement, retained failures | Verify entity-by-entity remote support and rejection/unknown branches |
| RetryQueue / handoff | Durable destination before source retirement; ambiguous outcomes reconciled | Original attachment-intent recovery passed; upstream stale-snapshot producer remains UNKNOWN |
| Pull / hydration | Owner and pending-write fences; durable projection before cursor | Exercise two-device offline/online delivery and lifecycle permutations; R2 is RED |
| Conflict resolution / archive | Complete fresh comparison, actionable shared UI, durable archive with both versions | Original aligned archive passed; final completion-banner production click still blocked by unrelated gate |
| Fallback / reopen | Crash at each write/dispatch/ACK boundary; no silent loss or blind replay | R1 local crash regression is GREEN; quota/eviction/legacy migration remain separate scenarios |
| Multi-tab / writer | One durable writer; owner/lease loss stops subsequent work | Whole-round durable writer lease is implemented and focused tests pass; actual two-tab timing remains |
| Export / restore | Original IDs, pending/recent actions, full conflicts, cursor/metadata restored and replayed deterministically | Final package validators passed; isolated real restore/replay and browser interruption matrix remain |
| Owner switch | Old runtime fenced throughout awaits; no cross-owner reads, dispatch or settlement | Replay closure now reaches inner loop with focused owner/lease tests; broader authenticated owner-switch acceptance remains |

For every entity/command, record producer, durable admission, actual dispatcher, server capability and receipt, projection/hydration, conflict evidence, and recovery route. Explicitly distinguish unsupported/quarantined commands from sendable commands. Structural move/order/reference operations, attachments, parking/Black Box, preferences, focus and routines require their actual paths; a task-only pass does not cover them.

## Read-only closure audit (2026-12-18)

The owner-generation/pull tests protect the shadow projection, but `pullAndApplyOfflineSyncProjections()` still does not hydrate `TaskStore`, `ProjectStore`, or `ConnectionStore`. The remote v2 pull is a full projection read, not a durable incremental cursor transaction. A future implementation must persist projection/checkpoint, authoritative domain snapshot, and the applied cursor atomically, or keep separate fail-closed cursors. Do not treat the shadow path as UI sync closure.

Restore validation previously had a late deep-record validation boundary: top-level package shape was checked before writes, while nested command/audit/conflict schema and key collisions were fully checked during command-store restore. The current isolated branch adds shared deep validation and read-only stored-collision preflight before recovery markers, main database or local-state writes. The final restore repeats owner/key/collision validation inside its existing transaction/lock, preserving rollback and old-package compatibility. Root independently reran eight restore/store files: 226/226 passed; read-only review found no blocking defect. Valid preflight may initialize a previously absent IndexedDB schema; it performs no business-record writes. Export still reads IndexedDB entities/cursors and the command store in separate snapshots; a concurrent write can produce a mixed package. A consistency protocol must cover all durable writers, not merely the sync writer lease; a stable double-read hash alone cannot exclude ABA.

The existing prehydrate path can still call full `setProjects()` after owner confirmation. A startup race test must prove an old snapshot cannot overwrite newer authoritative task/connection state. Owner cancellation semantics also need to be explicit for already-admitted local capture: preserve it only in the old owner-scoped queue, never dispatch it after the fence; otherwise add per-item generation checks. These are open closure items, not solved by R1 replay fencing.

### Client route inventory

Static inspection of `OFFLINE_SYNC_COMMAND_KINDS`, `OFFLINE_SYNC_SERVER_DOMAIN_COMMANDS` and `OFFLINE_SYNC_INTENTIONALLY_QUARANTINED_COMMANDS` finds 41 registered kinds: 30 have an envelope route, 11 are intentionally quarantined, with no overlap or unclassified kind. This proves client classification only. It does not prove deployed server translation, producer wiring, or authenticated smoke for those 30.

| Entity | Registered | Envelope routes | Kinds held in quarantine |
|---|---:|---:|---|
| project | 4 | 4 | none |
| task | 14 | 13 | attachments.update |
| connection | 5 | 4 | delete |
| black_box_entry | 3 | 2 | delete |
| focus_routine | 1 | 0 | update |
| attachment | 3 | 0 | create, update, delete |
| preference | 3 | 2 | delete |
| focus_session | 3 | 2 | delete |
| routine_task | 3 | 2 | delete |
| routine_completion | 2 | 1 | update |

The separate legacy-RPC dispatcher has a task attachment route; the actual owner-capture service installs the envelope dispatcher. Blob upload outbox and legacy domain operations must be audited separately rather than counted as envelope coverage. No route was enabled merely to make this table complete.

## Verification and change ownership

### Startup snapshot race candidate (ae52f44b)

The startup path now captures owner-bound revisions from TaskStore, ConnectionStore and ProjectStore before asynchronous snapshot reads. It checks them before applying entities or persisting a pending-action projection. Queue persistence also checks session generation: a same-owner, same-revision result from an earlier load must not persist after a newer load starts. Selection changes do not invalidate entity hydration, and a still-valid current selection survives snapshot application.

Eight new public-path cases use real Stores behind the session boundary: prehydrate followed by a direct task/connection write, nonempty queue/read races, anonymous and local mode writes, owner transition, superseded same-owner loads, and selection-only hydration. The selection case and superseded queue case each failed before their corresponding repair. Root verification: 14 files / 426 tests passed, typecheck passed, scoped lint 0 errors with one pre-existing seedProjects length warning, and secret/encoding/coupled guards passed. This is local candidate evidence, not production or multi-device proof. The first ae52f44b CI attempt failed the Chinese handbook coupling guard before executing the local matrix; the missing mapped handbook update is being supplied rather than bypassing the guard.

The subsequent Store hardening patch advances revisions when empty batches first materialize project-index keys, preserves unchanged object references in mixed bulk writes, and restores last-input sequential semantics for duplicate project IDs. Its three regressions failed before repair. The startup fence now also includes a monotonic authoritative-catalog revision, so empty catalog transitions and catalog ABA cannot look like a no-op. Root independently reran six startup/Store/data-safety files: 263/263 passed; the worker reported typecheck and two-file lint green. The complete local contracts also passed: 160 files / 1562 tests. Local-mode performance tests passed 8/8. Preview coverage guard passed with 374 scenarios and zero changed components; no component/template/style was changed by this candidate.

Known revision boundaries remain explicit: mutable objects/public Map references can be changed without a setter, and the owner string alone is not an incarnation fence. Current startup callers combine revisions with session generation; this does not establish a universal writer protocol for consistent export. Inconsistent ownership/index repair is not fully represented by Store revisions. Keep fold-v2 disabled and this PR Draft while server semantics, live projection/cursor atomicity and authenticated multi-device acceptance remain incomplete.

The coordinator supplied the R1 design and independent RED reproducer. Separate DeepSeek 1214 workers were assigned dispatch/recovery and owner/lease write sets; both newly configured workers returned provider 429 before delivering a patch. A third worker completed the producer/gate read-only investigation and was reassigned the dispatch/recovery write set serially. Earlier worker sessions also hit provider 429. No effective runtime model claim is made without authoritative turn metadata.

Do not weaken a regression to obtain green or delete retained operations/conflicts. Required order: targeted RED-to-GREEN tests, existing replay/coordinator/lease/data-safety tests, typecheck, scoped lint, relevant contract/documentation gates, clean task-scoped publication, current CI, production source readback and authenticated acceptance. Visible changes additionally need real-component previews and the development-preview coverage guard. Keep the command capture flag at its existing default during this work.

### Primary-database export candidate

The five primary stores now share one readonly transaction and export waits for transaction completion. Missing stores, request errors and transaction aborts reject instead of yielding a complete-looking package. The real fake-indexeddb suite aborts after all five read requests succeed and verifies rejection; a concurrent readwrite update confirms task and cursor values in the package come from one generation. This closes the primary-database read boundary only; command-store, queue, snapshot and localStorage reads still lack a shared global cut. Root passed the adapter's 95 tests and the demo seed suite's 8 tests (103 combined), typecheck, and scoped lint (0 errors, 3 length warnings). Current SHA `47d9c8f4` CI ended with one failed test job, one skipped deploy job and one successful Pages preview check. Its three demo seed failures came from a prototype-only test fixture missing the session fence surface; the fixture is corrected without weakening the production fence. New-revision CI remains a separate receipt.

### Project snapshot write atomicity

`StorePersistenceService.writeProjectSnapshot()` previously queued project and child writes without a surrounding abort boundary. A later synchronous DataCloneError could reject the method while the earlier requests still committed. Its transaction waiter also omitted the abort event, leaving an explicitly aborted save pending. Real fake-indexeddb regressions reproduced both failures (2 failed / 1 passed) before the change. The repaired writer attaches terminal handlers first, aborts on synchronous enqueue failure and awaits termination before rethrowing. The three transaction cases and ten existing delta-persistence integration cases pass independently. This is a narrow local transaction guarantee, not projection/cursor cross-boundary atomicity.

### Delta cursor timestamp boundary

The shared cursor orders `(updatedAt, entityType, id)`, but task and connection tables are queried independently and in parallel. A connection at timestamp T can advance the cursor before a same-T task becomes visible. The composite filter previously rejected that task, despite its still being inside the timestamp lookback query. The direct unit regression was RED (the returned task list was empty) and now passes. Delta drift replays the complete timestamp boundary while still rejecting rows with strictly older timestamps, then clamps the candidate cursor to `max(existing, rows)` so durable cursor progress never regresses. Existing protected LWW merge reads boundary rows idempotently and does not write ActionQueue/RetryQueue. Six focused suites passed 64/64. A separate review notes replaying unchanged rows may cause unnecessary projection/snapshot work, and the current v1 connection preflight can still rethrow an already-existing identity conflict; those are optimization/error-reporting follow-ups. This guarantee is bounded by the lookback timestamp: an arbitrarily long open transaction can surface an older timestamp after the query has advanced beyond it.

### Shadow projection RPC response boundary

The isolated RPC adapter previously converted any non-array response to `{ applied: 0, skipped: 0 }` and silently omitted malformed rows from valid arrays. The change now fails closed on a non-array response after retaining its original response in owner-scoped quarantine. Malformed current-owner rows are independently quarantined with unique UUID keys before any valid row from that response is applied; persistence failure rejects without applying rows. Explicitly foreign owner bindings remain excluded and are not copied into the current owner's quarantine. Explicit malformed versions are also retained instead of being downgraded to the legacy versionless shape. Owner-generation is rechecked after each evidence write. RED-to-GREEN evidence: the initial adapter tests failed four new cases; after the full repair, RPC adapter/reducer/owner-generation/shadow-network/coordinator suites passed 60/60. Typecheck, scoped lint (0 errors), diff-check, Context7/handbook/coupled guards passed. This remains a shadow projection path; it does not hydrate domain Stores, advance a durable atomic cursor, or establish that the historical production conflict came from this response path.

Final local candidate verification for the primary-database export change: six related adapter, session and recovery-roundtrip files passed 357/357 tests; full contracts passed 160 files / 1562 tests. Typecheck passed, scoped lint had no errors, diff-check and secret/encoding/coupled/handbook guards passed. The preview guard reported 374 scenarios and zero changed components. These are candidate receipts, not new production deployment.

Ego lifecycle remains separate: the current process disables its documented 30-minute agent-space auto-close, and the original space remains present. Round 20 observed the original agent-owned space and a cloud-saved status with no dialog; the production script remained `main-362O3WOR.js`. Desktop/taskbar launch arguments were read back; the system Start Menu entry remains unchanged at its permission boundary. Historical individual disappearances are UNKNOWN, never assumed to be user actions.
