---
title: NanoFlow Architecture
status: canonical
audience: ai-agent, maintainer
last_verified: 2026-12-14
source_paths:
  - src/app/core/state/stores.ts
  - src/app/core/state/store-persistence.service.ts
  - src/app/core/services/sync/
  - src/services/
  - src/app/features/
---

# NanoFlow Architecture

NanoFlow is an Angular 19 standalone-component application using Angular Signals for state, IndexedDB for local persistence, Supabase for cloud services, and GoJS for graph rendering.

The fixed toast stack clips horizontal entry animation overflow while retaining vertical scrolling.

Production builds use AOT explicitly. Standalone signal inputs are declared with `input()` and should not be layered with the legacy `@Input` decorator; this keeps lazy-loaded components free of runtime decorator metadata.

## Stack Baseline

| Layer | Technology |
| --- | --- |
| Frontend | Angular 19.2, standalone components, OnPush change detection |
| State | Angular Signals, `signal()`, `computed()`, `effect()` |
| Local persistence | IndexedDB, `idb-keyval`, localStorage fallback for emergency paths |
| Cloud backend | Supabase Auth, PostgreSQL, Storage, Edge Functions |
| Graph rendering | GoJS 3.1 |
| Error monitoring | Sentry `@sentry/angular` 10.57, lazy-loaded; errors, logs, traces, and allowlisted Application Metrics |
| Tests | Vitest 4, Playwright 1.48 |
| Language | TypeScript 5.8 strict mode |

## State Stores

The canonical stores live in `src/app/core/state/stores.ts`.

| Store | Responsibility |
| --- | --- |
| `TaskStore` | `tasksMap`, task lookup, project task index, parked task index |
| `ProjectStore` | `projectsMap`, active project ID, active project |
| `ConnectionStore` | `connectionsMap`, project connection index |

Store rules:

- Store structure is flat.
- Use `Map` and `Set` for O(1) lookup where appropriate.
- Signals can use `{ equal: () => false }` for mutable Map/Set updates.
- Do not add a facade store or aggregate store.
- Services inject concrete stores directly.
- Revision equality is based on `updatedAt` plus `deletedAt`.

## Main-view Task Visibility

`ProjectStateService.tasks` retains every task entity in the current project, including archived and deleted tasks, so canonical project reconstruction and exports keep the original IDs and content. Main-view lists derive from `visibleTasks`, which excludes tasks with `deletedAt` or `status === 'archived'`.

Stages, unassigned tasks, root-task options, unfinished Markdown items, and task checklist counts share this projection. A Flow archive action therefore hides the same entity from Text immediately after the status update; cancelling archive restores the original entity to these lists. Archiving a parent does not hide its still-active descendants. The trash selector continues to read the complete task collection.

Regression coverage lives in `project-state-task-visibility.spec.ts` and the isolated real-component `demo-task-archive-preview.component.spec.ts`.

The sidebar sync summary counts owner-scoped legacy review entries and ActionQueue records requiring explicit conflict recovery. The dashboard uses the same ActionQueue classification. Its queue badge also includes pending writes and ordinary failures.

## Core Service Areas

| Area | Key paths | Responsibility |
| --- | --- | --- |
| Sync | `src/app/core/services/sync/`, `src/services/sync-coordinator-project-refresh.service.ts` | cloud load, push, retry queues, tombstones, polling, project refresh |
| Persistence | `src/app/core/state/store-persistence.service.ts` | IndexedDB project snapshots, integrity verification, fallback backup |
| Task operations | `src/services/task-operation*.ts`, `src/services/task-*` | create, update, move, delete, undo/redo |
| Focus and Black Box | `src/services/black-box*.ts`, `src/app/features/focus/` | capture, Gate, Strata, Focus preferences, offline audio cache |
| Parking Dock | `src/services/dock-*.ts`, `src/app/features/parking/` | dock entries, scheduling, focus console, reminders |
| Flow | `src/app/features/flow/` | GoJS templates, layout, events, diagram lifecycle |
| Observability | `src/services/sentry-lazy-loader.service.ts`, `src/services/sentry-metrics-policy.ts`, `src/services/web-vitals.service.ts`, `src/services/logger.service.ts` | lazy Sentry capture, allowlisted Application Metrics, categorized logging |

## Sentry Application Metrics

`SentryLazyLoaderService` owns metric emission and the top-level `Sentry.init()` lifecycle. Before SDK initialization, distribution and counter calls enter a bounded 50-item queue; after initialization they are dispatched through `@sentry/angular.metrics`. `beforeSendMetric` validates the typed allowlist in `sentry-metrics-policy.ts`, enforces metric type/unit/value constraints, and removes user identity, Replay IDs, tokens, task identifiers, and arbitrary attributes.

Web Vitals emit `browser.web_vitals.*` distributions with `rating` and `synthetic`, plus the existing transaction measurements. App lifecycle recovery emits `resume.interaction_ready_ms`, `resume.background_refresh_ms`, and one `resume.fast_path` counter per recovery ticket. Metrics remain best-effort and cannot change sync, persistence, or recovery outcomes.

## Recovery package export

The Focus Gate recovery action is a read-only evidence export boundary. `FullRecoveryDownloadService` captures an auth identity fence before reading `ProjectStateService.getProjectsWithCurrentData()` and rechecks the fence before creating a download. It never acknowledges or completes the Gate and never clears RetryQueue, ActionQueue, conflict, cursor, or recovery evidence. Repeated clicks are serialized by its `exporting` signal.

The package includes local recovery evidence even when a retryable cloud read fails. `DisasterBackupService` marks `coverage.includesCloudUserState=false` and records the deferred table/reason in diagnostics while preserving local project, queue, conflict, cursor, and replay material. Authentication, permission, upgrade, validation, business-rule, and foreign-key errors remain fail-closed. The Gate click handler consumes the rejected promise after the service has shown its user-facing error so one failure does not become a second unhandled-rejection report.

The development preview states `gate-recovery-export-before` and `gate-recovery-export-result` exercise this boundary with an in-memory exporter; they do not create files, touch storage, or perform network writes.

The IndexedDB data-safety export reads the primary `projects`, `tasks`, `connections`, `sync_cursors`, and `meta` stores in one readonly transaction and waits for transaction completion before building the package. Request errors, transaction errors, and aborts fail closed; a missing required store is reported rather than replaced with an empty snapshot. Other databases and localStorage remain separate consistency domains and are not presented as one global cut.

The isolated offline projection pull adapter distinguishes malformed RPC envelopes/rows from an empty result. It retains malformed current-owner material in owner-scoped quarantine before any valid row from that response is applied; failure to persist the evidence rejects the pull. Explicitly foreign rows are excluded rather than copied into the current owner's evidence. This shadow projection path still does not hydrate domain Stores or advance an atomic domain cursor.

When a project route appears inaccessible during a catalog refresh, wait for the target project's decision. Other loaded project rows do not settle that decision. If the refresh is still pending at the deadline, cancel the attempted navigation quietly. Report a missing project only after the current-session catalog can reject it. The metadata sync checks its captured session again after the snapshot write and before publishing catalog authority or caching the result. A write that finishes after an account change cannot settle project routes for the new account. The metadata response merges into the current local project list after the session check, preserving pending projects added while the request was in flight. A cloud catalog miss initiates a bounded probe for the requested project under the current session. The workspace and post-login navigation use the same project-specific denial evidence. An inconclusive probe leaves the current route in place. The guard checks the navigation identity after awaiting the probe so a late denial cannot redirect a newer navigation.

## Rendering Model

Angular components should be standalone and use `ChangeDetectionStrategy.OnPush`. Angular 19 function APIs such as `input()`, `output()`, and `viewChild()` are preferred for new code.

Mobile behavior is a hard architectural boundary:

- Text view is the default mobile view.
- Flow view must be loaded on demand.
- GoJS diagrams must be destroyed and recreated across view transitions.
- A hidden live diagram under `visibility:hidden` is not allowed.

The lazy startup tier orchestrator retains a workspace handoff reported before initialization. After initialization, P1 warms the interaction layer and P2 starts synchronization through its existing readiness rules. This ensures an already rendered workspace can register task settlement notifications even when workspace handoff completes before the startup controller loads.

## Android browser launches

The shared head in `index.html` remembers whether Chrome offered installation before the deferred banner mounted. It retains only a boolean in the current page. `PwaInstallPromptService` takes that flag after registering its own listeners. Both handoff and early `appinstalled` remove the bootstrap listeners. Browser-native installation remains under user control. An accepted install can leave the current tab in browser mode, so only the actual display mode determines whether this window is standalone.

On supported Android browser tabs, `WorkspaceSidebarPanelComponent` delegates the fullscreen toggle to `AndroidBrowserFullscreenService`. A tap requests document fullscreen. The browser's fullscreen and media-query events determine the button state, including after system Back. Installed windows and Android app referrals skip this control. DOM fullscreen provides no Android widget or TWA identity.

## Flow Graph Architecture

GoJS rendering is isolated in the Flow feature. The event path is:

```text
FlowTemplateService -> flow-template-events.ts -> FlowEventService
```

Flow view must not mutate sync or persistence behavior directly. It should emit domain-level events that services handle.

The Flow model tracks the last applied task coordinates separately from GoJS's live drag coordinates. Both coordinates are included in the projection fingerprint because a reconciled task can move without a new timestamp. Once the same project is ready, a coordinate-only reconciliation updates the graph on the existing canvas without rerunning viewport initialization.

On touch devices, the link tool starts when the initial touch is within the edge port's actual bounds. The touch hit area expanded by GoJS can overlap the task body at low zoom. The position mutation path remains available from the task body.

Switching between the mobile and desktop layouts replaces the Flow canvas host. The lifecycle controller disposes the diagram attached to the old host, configures the new host and its input tools, and renders the current project projection.

Tree traversal must be iterative and capped by `FLOATING_TREE_CONFIG.MAX_SUBTREE_DEPTH = 100`.

## Persistence Architecture

Local persistence stores per-project snapshots:

```text
ProjectStore / TaskStore / ConnectionStore
  -> StorePersistenceService
  -> IndexedDB projects/tasks/connections/meta stores
```

`StorePersistenceService` verifies written task and connection counts after IndexedDB writes. If IndexedDB write verification fails, it retries once and can fall back to a localStorage emergency backup.

Project snapshot writes attach transaction completion/error/abort handlers before enqueueing requests. A synchronous enqueue failure aborts the entire transaction and waits for its terminal event before reporting failure, so earlier project/child writes or stale-record pruning cannot commit independently. Explicit aborts reject the writer instead of leaving its promise pending.

## Cloud Architecture

Supabase provides:

- Auth and user identity
- PostgreSQL tables with RLS
- private Storage bucket named `attachments`
- Edge Functions for transcription, widget APIs, cleanup, virus scan

Cloud data access should use typed mappers and centralized error conversion through `supabaseErrorToError()`.

## Dependency Rules

- Services may inject concrete stores and focused sub-services.
- Do not create new global state libraries.
- Do not introduce reverse imports from `services/` into forbidden app layers.
- Keep sync, persistence, UI rendering, and feature workflow responsibilities separate.
- Reuse existing config constants instead of duplicating timing, quota, or threshold values.

## Focus control across tabs

The Focus leader lease protects shared Dock operations. An inactive follower can use the ordinary Focus entry to request control. The entry opens a confirmation action, and only that action attempts the existing lease transfer. The user can retry entering Focus after the transfer. An active follower uses the takeover control in the Focus header.

## Preview isolation and Focus/Flow lifecycle boundaries (2026-11-28)

Development previews mount real Flow, Focus, Gate and capture leaves with component-scoped memory providers. Preview-only Focus triggers can suppress the global workspace event, and an embedded Gate can opt out of body-scroll locking while preserving the parent overflow value. These seams do not alter the ordinary workspace event path.

Flow palette previews may receive an explicit local Black Box projection. The production palette still reads the normal focus store when no projection is supplied; the optional projection prevents a preview from reading account-wide state.

## Android widget owner-context instance identity (2026-12-14)

### Minimal bootstrap entry candidate (2026-12-16)

Before the ordinary application starts, the bootstrap flag and the minimal-entry route select a separate composition root under `src/widget-bootstrap/`. Malformed bootstrap envelopes stay in this entry for rejection instead of falling through to the workspace. The island reads the existing official Supabase session, reuses the owner/ticket/nonce protocol and explicit callback surface, and does not construct the ordinary workspace, AuthService, business stores, queues, router or unsaved-change Guard. Auth subscription precedes the session read; later auth events fence out a stale read result, and business processing is scheduled outside the auth callback stack.

Android uses a new fixed bootstrap session `0x4E460002`, distinct from the ordinary `96375` session and the previous B1 bootstrap session. This preserves old pages while preventing the new entry from reusing a B1 workspace with pending-write protection. The minimal route remains after request consumption so reload cannot initialize the workspace inadvertently. Neither this architecture nor focused tests prove Native callback acceptance, ACTIVE binding or production deployment; those need separate read-back and repeat-launch acceptance.

The bootstrap island enables fixed diagnostic categories and safe failure text in the shared protocol client; raw transport errors and response-derived messages must not flow through the callback controller into logs or status text. Main likewise emits a fixed startup label for sensitive URLs. Router providers load in the ordinary startup import phase. A shared lightweight parameter reader serves entry classification, worker bypass and full request parsing without pulling route intent into the initial static closure. The one-shot bypass predicate retains its separate compatibility semantics and never authorizes a bootstrap request.

Owner-context bootstrap carries the Android widget's locally stored instance UUID for its device and host slot. For an existing owner, the authenticated server may legally return that same UUID after validating the device proof, installation, user, and host binding. The Web client therefore treats an equal response UUID as a valid historical identity hint, not as a nonce echo; non-UUID or out-of-scope values still fail closed.

This equality does not authorize a binding. The owner-context phase has no widget token: the owner subject, bootstrap nonce, ticket identity, device/installation/host scope, and post-invoke session fence must all match. Binding authority is granted only by the final register callback after the pending owner/instance pair is committed. Android selects or confirms the owner UUID from its own persisted identity state and rejects cross-owner conflicts.

Regression coverage lives in `widget-owner-context-bootstrap.spec.ts` and `widget-bootstrap-ticket.spec.ts`, including same-owner historical instance reuse on both legacy and ticket paths.
## External widget navigation authority (2026-12-13)

The exported widget provider requires `android.permission.BIND_APPWIDGET`. System lifecycle callbacks and app-created PendingIntents retain their authority; an arbitrary app broadcast cannot borrow the stored widget credential. A shell command may itself hold this permission, so security verification uses a different unprivileged application UID and the system broadcast delivery record.

Public Activity extras and public/deferred Web startup URLs are navigation inputs. Historical `mark-gate-read` and `mark-gate-complete` intents open Focus tools and discard the target entry instead of mutating data. The startup action resolver repeats the safe navigation boundary. User-pressed Gate controls retain the dedicated native durable replay or in-app action path; an entity UUID is never proof of user intent.

Widget credential requests require a valid hosted Supabase origin pinned in BuildConfig. A missing or placeholder pin rejects bootstrap before secure writes, even when a runtime URL names a syntactically valid project. Stored and archived uninstall origins must equal the pin. Rejection preserves binding, pending bootstrap and outbox evidence.

Android browser and TWA bootstrap callback navigation waits for an explicit user gesture. Dispatch alone does not prove navigation succeeded: the in-memory callback stays available for retry or intent fallback until explicit dismissal or document teardown. It is not persisted as a token-bearing URL.
Bootstrap request identity includes both the opaque ticket and ticket ID, even when the nonce is unchanged. A late completion from a prior ticket cannot publish its callback or prevent the renewed request from running; the gesture-wait deduplicator uses the same ticket boundary.
Chrome reference checked through Context7 on 2026-12-13: https://developer.chrome.com/docs/android/intents states that Chrome does not launch external applications for Intent URIs initiated without a user gesture. The TWA callback uses a synchronous user action for both custom-scheme and intent fallback paths; timers are not a replacement for that gesture.

## Conflict center and compact sync surface (2026-12-17)

The conflict center owns recovery decisions and evidence export. Sidebar sync status is a compact entry point only; it does not render recovery controls. Focus/task replay actions remain available in the center across light, dark, desktop, and mobile layouts. Dead-letter headings report actionable ordinary failures only; preserved remote Focus and task-replay identity conflicts remain visible for explicit recovery but are excluded from that actionable count.
ActionQueue restore merge preserves omitted optional fields so durable recovery readback deduplicates mirrored operations before conflict archival.
Conflict center aligned-content settlement re-reads remote state, compares substantive project/task/connection content, checks owner queues, then archives via durable handoff while preserving historical evidence.
The queue center exposes storage protection and an owner-fenced local-only recheck through `ActionQueueService.retryFrozenStorage`. A successful durable readback restores local writability only; it does not claim cloud synchronization. Recovery rows show domain labels and concise reasons, with original errors and operation IDs retained in collapsed diagnostic details.
The archive-aware queue evidence export stays reachable during storage protection or explicit conflict recovery, independently of strict full-recovery eligibility; its queue-only scope remains explicit.
Focus RPC operation/payload mismatch remains a terminal evidence-bearing conflict instead of a generic transient retry; the center routes it through explicit recovery and excludes it from ordinary actionable failure counts.
- Explicit Focus recovery can preserve multiple pending attempts only when owner, session and the entire business fact match exactly after excluding LWW timestamps. Different content stays blocked; each superseded attempt remains independently digest-verified and exportable.
