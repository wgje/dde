---
title: Source Map
status: canonical
audience: ai-agent, maintainer
last_verified: 2026-12-16
source_paths:
  - src/
  - supabase/
  - scripts/
  - docs/context7/
---

# Source Map

This page routes common implementation questions to the canonical documentation page and the most relevant source paths.

## Retrieval Routing

| Question | Read this doc first | Then inspect these paths |
| --- | --- | --- |
| What is NanoFlow? | [overview.md](overview.md) | `README.md` |
| How is application state stored? | [architecture.md](architecture.md) | `src/app/core/state/stores.ts` |
| How are projects persisted locally? | [sync-offline.md](sync-offline.md) | `src/app/core/state/store-persistence.service.ts` |
| How does Supabase sync work? | [sync-offline.md](sync-offline.md) | `src/app/core/services/sync/`, `src/services/sync-coordinator-project-refresh.service.ts` |
| How are task rows mapped? | [data-model.md](data-model.md) | `src/app/core/services/sync/task-row.mapper.ts`, `src/models/core-types.ts` |
| Which fields must task sync include? | [data-model.md](data-model.md), [sync-offline.md](sync-offline.md) | `src/config/sync.config.ts` |
| How is unknown-owner RetryQueue evidence exported or restored? | [contracts/legacy-retry-device-evidence.md](contracts/legacy-retry-device-evidence.md) | `src/services/legacy-retry-review-backup.helpers.ts`, `src/app/core/services/sync/retry-queue-legacy-review.service.ts`, `supabase/functions/_shared/backup-utils.ts` |
| How do task operations work? | [architecture.md](architecture.md) | `src/services/task-operation*.ts`, `src/services/task-*.ts` |
| How does Flow view render? | [feature-workflows.md](feature-workflows.md) | `src/app/features/flow/`, `src/config/layout.config.ts` |
| How is GoJS lifecycle constrained? | [agent-rules.md](agent-rules.md) | `src/app/features/flow/components/flow-view.component.ts`, `src/app/features/flow/services/` |
| How does Parking Dock work? | [feature-workflows.md](feature-workflows.md), [data-model.md](data-model.md) | `src/models/parking-dock.ts`, `src/services/dock-*.ts`, `src/app/features/parking/` |
| How does Focus Mode work? | [feature-workflows.md](feature-workflows.md), [data-model.md](data-model.md) | `src/models/focus.ts`, `src/app/features/focus/`, `src/services/gate.service.ts`, `src/services/black-box*.ts` |
| How does speech transcription work? | [api-edge-functions.md](api-edge-functions.md) | `src/services/speech-to-text*.ts`, `supabase/functions/transcribe/`, `src/config/focus.config.ts` |
| How does the Android widget work? | [feature-workflows.md](feature-workflows.md), [api-edge-functions.md](api-edge-functions.md) | `android/`, `supabase/functions/widget-*`, `docs/android-widget-host-scaffold.md` |
| How are errors reported? | [api-edge-functions.md](api-edge-functions.md), [operations-security.md](operations-security.md) | `src/services/global-error-handler.service.ts`, `src/services/sentry-lazy-loader.service.ts`, `src/services/logger.service.ts` |
| How are external-source knowledge anchors hydrated? | [architecture.md](architecture.md), [sync-offline.md](sync-offline.md) | `src/app/core/external-sources/external-source-link.service.ts`, `src/app/core/external-sources/external-source-link.store.ts`, `src/app/shared/components/knowledge-anchor/` |
| How should an AI agent modify the repo? | [agent-rules.md](agent-rules.md) | `AGENTS.md`, `.github/instructions/*.instructions.md` |
| How are docs kept Context7-ready? | [context7-maintenance.md](context7-maintenance.md) | `context7.json`, `llms.txt`, `scripts/validate-context7-docs.cjs`, `scripts/contracts/check-context7-coupled-changes.cjs`, `.github/workflows/context7-refresh.yml` |

## Source Ownership Boundaries

| Boundary | Primary owner paths | Do not bypass |
| --- | --- | --- |
| State stores | `src/app/core/state/stores.ts` | No facade store aggregation |
| Local persistence | `src/app/core/state/store-persistence.service.ts`, `src/app/core/state/persistence/` | Do not write unrelated caches as the source of truth |
| Cloud sync | `src/app/core/services/sync/`, `src/services/sync-coordinator*.ts` | Do not perform ad hoc Supabase writes from UI components |
| Task operations | `src/services/task-*`, `src/services/*operation*.ts` | Do not mutate task graphs directly from rendering code |
| Flow rendering | `src/app/features/flow/` | Do not mix GoJS lifecycle with sync ownership |
| Text workflow | `src/app/features/text/` | Preserve mobile-first behavior |
| Focus workflow | `src/app/features/focus/`, `src/services/gate.service.ts`, `src/services/black-box*.ts` | Preserve quota, Gate, Strata, and offline capture behavior |
| Parking Dock | `src/app/features/parking/`, `src/services/dock-*.ts`, `src/models/parking-dock.ts` | Preserve dock snapshot compatibility |
| Supabase functions | `supabase/functions/` | Keep secrets server-side |
| Validation scripts | `scripts/` | Prefer adding focused validators over broad manual checks |

## High-Risk Change Areas

Use broader verification for these paths:

- `src/config/sync.config.ts`
- `src/app/core/services/sync/`
- `src/app/core/state/store-persistence.service.ts`
- `src/models/core-types.ts`
- `src/models/focus.ts`
- `src/models/parking-dock.ts`
- `supabase/migrations/`
- `supabase/functions/`
- `src/app/features/flow/`
- `src/app/features/parking/`
- `src/app/features/focus/`

High-risk changes usually require targeted tests plus one wider verification lane from [development.md](development.md).

## External-source reactive hydration

`KnowledgeAnchorComponent.links` reads external-source links inside an Angular
`computed`. `ExternalSourceLinkService.activeLinksForTask()` and
`firstActiveLinkForTask()` must return owner-filtered local state synchronously
without mutating signals in that reactive evaluation. They schedule
`ensureLoaded()` on a microtask; the existing loader then applies its owner fence,
loads durable local links, and performs the background remote refresh.

Do not use `untracked` to make old-owner data visible or disable restore writer
quiescence to avoid NG0600. Owner changes must immediately return an empty link
view until the new owner's hydration is published. The regression in
`external-source-link.service.spec.ts` verifies both computed getters, deferred
cache loading, and publication of the new owner's links without NG0600 warnings.

## Mobile Parking Dock drawer

`DockMobileDrawerComponent` owns presentation-only drawer visibility, grouped task
rows, preview selection, dialog focus and reduced-motion styling. Its inputs are
fed by `ParkingDockComponent`; confirming a preview emits `taskConfirmed` and
uses the existing parent task-selection path. Merely opening a preview must not
change the current task. Read-only followers may inspect tasks, not promote them.

At narrow widths, `DockInlineTaskFormComponent` places the title on its own row
and lane/load controls in two columns. Drawer rows and action controls retain
44px-or-larger touch targets. The sheet uses a rounded top edge, inset task rows,
and a low-contrast footer separator; reduced-motion disables sheet animation
and task-row transitions. No snapshot schema, API or sync ownership changes.

Relevant source: `src/app/features/parking/components/dock-mobile-drawer.component.*`,
`src/app/features/parking/components/dock-inline-task-form.component.ts`, and
`src/app/features/parking/parking-dock.component.*`. Focused regression coverage is
in `src/app/features/parking/components/parking-dock.component.spec.ts` and
`dock-inline-task-form.component.spec.ts`; production verification remains separate.


### Text, sidebar and settings presentation (2026-12-04)

The Text shell uses `TextViewHeaderComponent` for task-scope search. Shared
`text-pane-controls.css` gives disclosures and create actions a flat treatment;
filters retain their existing events and mobile sizing. The mobile editor keeps
secondary actions under More. No sync or authoritative store projection changes.

Settings are presentational leaves (`settings-modal-{focus,routines,transfer,
siyuan,backup}`) that emit typed events to the existing modal handlers. Feature
help appears on delayed hover or feature-name activation. Queue-only restore
continues through the existing `SettingsModalQueueRestoreComponent`; it must not
be replaced with a project restore confirmation.

Ready, isolated previews are registered under `text-layout/*`, `filters/*`,
`sidebar/*`, and `settings/*`. Their providers are memory-only; the editor draft
storage token defaults to the original browser functions in normal workspaces.
The explicit test token prevents previews from accessing durable user drafts.


The text task-scope chooser returns keyboard focus to its trigger on close after the panel has detached. Its normalized search and selected root ID feed the existing Text stage filter projection.

Text stages retain one vertical flow at all widths. Only settings leaves import
`settings-section-layout.css` for left-label/right-control alignment. Stage height
and disclosure rotation share a 320ms eased transition, opt out for reduced
motion, and retain task nodes during reversal. Summary headers share 44px height.

## Workspace chain review additions

- `main.ts`, `src/utils/widget-bootstrap-entry-location.ts` and `src/widget-bootstrap/`: pre-workspace minimal Android bootstrap entry, session bridge, shared protocol client and callback surface. See runtime dependency-isolation and session-race specs; physical repeat-launch/read-back remains separate.
- `src/services/retry-queue-dual-source-hold-bundle.ts` and `retry-queue-dual-source-hold-store.ts`: owner-private dual-source evidence codec, isolated persistence and validated re-export. Settings transfer supplies explicit preview/confirm; this is held evidence, not live-queue reconciliation or complete working-state recovery.

- `src/utils/demo-workspace-origin.ts` and `src/services/demo-workspace.service.ts`: development-only UUID-origin routing and non-destructive reset; origin source is not a cloud account.
- `src/utils/demo-fixture-manifest.ts`, `src/services/user-session-layer-5.service.ts`, `src/services/black-box.service.ts`, `src/services/dock-engine.service.ts`: durable seeding receipts, account exclusion and async owner checks.
- `src/app/dev-preview/demo-workspace-preview.component.ts`: real Demo controls on isolated memory providers, default/result links; full current registry retained.
- `scripts/init-supabase-checked.sql`: psql prerequisite check plus immutable bootstrap. Managed synthetic SQL fresh-init and identity-collision regression now pass; not production evidence.
- `docs/audits/2026-12-05-workspace-chain-review.md`: exact source/main inventory, review dispositions, historical RED and current candidate verification.

- Routine completion identity guard: `supabase/migrations/20261205032000_routine_completion_event_identity_guard.sql`; local rollback-only regression in `supabase/tests/database/routine-completion-identity-regression.sql`. The checked bootstrap rejects existing application tables before DDL.
- Production preview import isolation: three Angular file replacements in `angular.json`; development implementations stay available without application guards in the isolated bootstrap. Production stats map replacement bytes to original paths; inspect bytesInOutput and emitted code, not path names alone.

- `DockFocusSceneComponent.backdropInteractive`: ParkingDock binds it to canMutateDock. Followers retain the visual scrim but pointer events pass through so safety export/navigation remain reachable. Direct memory fixtures focus/follower-recovery and focus/follower-exported cover the boundary.

- `resolveLocalDockFocusChromePhase` projects shared Focus state for both project content and sidebar chrome. A read-only follower keeps those surfaces visible and interactive. `ParkingDockComponent` makes the display console inert and pointer-transparent for followers and during session transitions. The takeover control stays available. The `desktop-dock/follower-overlay-before` and `desktop-dock/follower-overlay` previews exercise pointer hit testing.
## Sync diagnostics and recovery UI (2026-12-17)

- `focus-conflict-recovery.service.ts` holds an owner/auth/storage-fenced cross-tab writer lease through enqueue/readback/archive. New replacement IDs bind source and exact payload; legacy attempts are preserved as unacknowledged evidence before explicit continuation.
- `focus-replay-identity-conflict.helpers.ts` retains typed RPC mismatch provenance; `focus-conflict-archive*.helpers.ts` validates identity binding and includes superseded attempts in archive export/restore and replay filtering. Storage integration tests exercise real IndexedDB, duplicate sources, both decisions and competing tabs.

- `DashboardModalComponent.recheckLocalStorage`: owner/auth-fenced local storage recheck without dispatching queued operations; `queue-storage*` real-component previews cover ready, dark, failed and direct result states.

- `src/app/shared/modals/dashboard-modal.component.{ts,html,css}`: `actionableDeadLetterFailureCount` drives the failed-operation heading while `deadLetterCount` remains the evidence-list gate; preserved Focus and task-replay conflicts stay visible for explicit recovery without inflating actionable failures.
- `src/app/shared/components/sync-status.component.*` and `src/app/core/shell/workspace-sidebar-panel.component.html`: desktop and mobile sidebar sync surfaces use the single-line `sidebarSummary` entry only; recovery instructions, export and archive controls stay in the center panel.
- `src/app/dev-preview/demo-{dashboard,sidebar}-preview.*`, `demo-preview-registry.ts` and their specs: memory-only previews cover Focus/task-replay recovery decisions, `relogin-result` real LoginModal layering, and `desktop-sync-review*`; sidebar provider mount state must cover both mobile and desktop review states without treating desktop as mobile.
