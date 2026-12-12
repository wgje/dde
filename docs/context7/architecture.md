---
title: NanoFlow Architecture
status: canonical
audience: ai-agent, maintainer
last_verified: 2026-11-10
source_paths:
  - src/app/core/state/stores.ts
  - src/app/core/state/store-persistence.service.ts
  - src/app/core/services/sync/
  - src/services/
  - src/app/features/
---

# NanoFlow Architecture

NanoFlow is an Angular 19 standalone-component application using Angular Signals for state, IndexedDB for local persistence, Supabase for cloud services, and GoJS for graph rendering.

Production builds use AOT explicitly. Standalone signal inputs are declared with `input()` and should not be layered with the legacy `@Input` decorator; this keeps lazy-loaded components free of runtime decorator metadata.

## Stack Baseline

| Layer | Technology |
| --- | --- |
| Frontend | Angular 19.2, standalone components, OnPush change detection |
| State | Angular Signals, `signal()`, `computed()`, `effect()` |
| Local persistence | IndexedDB, `idb-keyval`, localStorage fallback for emergency paths |
| Cloud backend | Supabase Auth, PostgreSQL, Storage, Edge Functions |
| Graph rendering | GoJS 3.1 |
| Error monitoring | Sentry 10, lazy-loaded |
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

## Core Service Areas

| Area | Key paths | Responsibility |
| --- | --- | --- |
| Sync | `src/app/core/services/sync/`, `src/services/sync-coordinator-project-refresh.service.ts` | cloud load, push, retry queues, tombstones, polling, project refresh |
| Persistence | `src/app/core/state/store-persistence.service.ts` | IndexedDB project snapshots, integrity verification, fallback backup |
| Task operations | `src/services/task-operation*.ts`, `src/services/task-*` | create, update, move, delete, undo/redo |
| Focus and Black Box | `src/services/black-box*.ts`, `src/app/features/focus/` | capture, Gate, Strata, Focus preferences, offline audio cache |
| Parking Dock | `src/services/dock-*.ts`, `src/app/features/parking/` | dock entries, scheduling, focus console, reminders |
| Flow | `src/app/features/flow/` | GoJS templates, layout, events, diagram lifecycle |
| Observability | `src/services/sentry-lazy-loader.service.ts`, `src/services/logger.service.ts` | lazy Sentry capture, categorized logging |

## Recovery package export

The Focus Gate recovery action is a read-only evidence export boundary. `FullRecoveryDownloadService` captures an auth identity fence before reading `ProjectStateService.getProjectsWithCurrentData()` and rechecks the fence before creating a download. It never acknowledges or completes the Gate and never clears RetryQueue, ActionQueue, conflict, cursor, or recovery evidence. Repeated clicks are serialized by its `exporting` signal.

The package includes local recovery evidence even when a retryable cloud read fails. `DisasterBackupService` marks `coverage.includesCloudUserState=false` and records the deferred table/reason in diagnostics while preserving local project, queue, conflict, cursor, and replay material. Authentication, permission, upgrade, validation, business-rule, and foreign-key errors remain fail-closed. The Gate click handler consumes the rejected promise after the service has shown its user-facing error so one failure does not become a second unhandled-rejection report.

The development preview states `gate-recovery-export-before` and `gate-recovery-export-result` exercise this boundary with an in-memory exporter; they do not create files, touch storage, or perform network writes.

## Rendering Model

Angular components should be standalone and use `ChangeDetectionStrategy.OnPush`. Angular 19 function APIs such as `input()`, `output()`, and `viewChild()` are preferred for new code.

Mobile behavior is a hard architectural boundary:

- Text view is the default mobile view.
- Flow view must be loaded on demand.
- GoJS diagrams must be destroyed and recreated across view transitions.
- A hidden live diagram under `visibility:hidden` is not allowed.

## Flow Graph Architecture

GoJS rendering is isolated in the Flow feature. The event path is:

```text
FlowTemplateService -> flow-template-events.ts -> FlowEventService
```

Flow view must not mutate sync or persistence behavior directly. It should emit domain-level events that services handle.

Tree traversal must be iterative and capped by `FLOATING_TREE_CONFIG.MAX_SUBTREE_DEPTH = 100`.

## Persistence Architecture

Local persistence stores per-project snapshots:

```text
ProjectStore / TaskStore / ConnectionStore
  -> StorePersistenceService
  -> IndexedDB projects/tasks/connections/meta stores
```

`StorePersistenceService` verifies written task and connection counts after IndexedDB writes. If IndexedDB write verification fails, it retries once and can fall back to a localStorage emergency backup.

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

## Preview isolation and Focus/Flow lifecycle boundaries (2026-11-28)

Development previews mount real Flow, Focus, Gate and capture leaves with component-scoped memory providers. Preview-only Focus triggers can suppress the global workspace event, and an embedded Gate can opt out of body-scroll locking while preserving the parent overflow value. These seams do not alter the ordinary workspace event path.

Flow palette previews may receive an explicit local Black Box projection. The production palette still reads the normal focus store when no projection is supplied; the optional projection prevents a preview from reading account-wide state.

## External widget navigation authority (2026-12-13)

The exported widget provider requires `android.permission.BIND_APPWIDGET`. System lifecycle callbacks and app-created PendingIntents retain their authority; an arbitrary app broadcast cannot borrow the stored widget credential. A shell command may itself hold this permission, so security verification uses a different unprivileged application UID and the system broadcast delivery record.

Public Activity extras and public/deferred Web startup URLs are navigation inputs. Historical `mark-gate-read` and `mark-gate-complete` intents open Focus tools and discard the target entry instead of mutating data. The startup action resolver repeats the safe navigation boundary. User-pressed Gate controls retain the dedicated native durable replay or in-app action path; an entity UUID is never proof of user intent.

Widget credential requests require a valid hosted Supabase origin pinned in BuildConfig. A missing or placeholder pin rejects bootstrap before secure writes, even when a runtime URL names a syntactically valid project. Stored and archived uninstall origins must equal the pin. Rejection preserves binding, pending bootstrap and outbox evidence.

Android browser and TWA bootstrap callback navigation waits for an explicit user gesture. Dispatch alone does not prove navigation succeeded: the in-memory callback stays available for retry or intent fallback until explicit dismissal or document teardown. It is not persisted as a token-bearing URL.
Chrome reference checked through Context7 on 2026-12-13: https://developer.chrome.com/docs/android/intents states that Chrome does not launch external applications for Intent URIs initiated without a user gesture. The TWA callback uses a synchronous user action for both custom-scheme and intent fallback paths; timers are not a replacement for that gesture.
Session-expired sidebar relogin initializes relogin mode and opens the existing LoginModal through the modal coordinator. Only the current session email is prefilled; no credential is read or submitted, and local tasks remain untouched. The login modal applies `initialEmail` once, so a user edit is never overwritten.

## Explicit signout recovery and publication fence (2026-12-13)

`SupabaseClientService.signOut()` holds client publication immediately over the entire operation: browser resume grace, an optional five-second reachability probe for a stale offline flag, and remote session revocation. The publication deadline includes the 120-second fetch ceiling plus a 15-second reserve for the preflight work. A failed probe rejects before `auth.signOut()`; it does not clear the local session or wake background sync recovery. The existing signout scope is unchanged.

User notices classify listener readiness, suspended or failed network requests, server failures and invalid sessions without displaying raw transport messages. An ambiguous response does not justify promising that remote revocation did not happen. Pending local queue evidence remains preserved and must be reconciled independently of successful session signout.
