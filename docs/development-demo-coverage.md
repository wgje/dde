# Development Demo coverage inventory

Source audit: 2026-11-27. Source registration, component tests, and browser evidence are separate. This inventory describes current registered fixtures; it does **not** claim every normal UI branch or rendered acceptance is complete.

## Registered normal fixtures

All links use `/#/dev-preview/<widget>/<state>`. Names below are exact registry states. The ordinary Demo catalog loops over the same registry and opens standalone previews in new tabs; it never mounts example services in the working workspace.

| Widget | Registered states | Real UI covered |
|---|---|---|
| controls | login-ready, login-complete, signup-ready, reset-email, reset-password, project-create, delete-confirm, config-help, gate-actions, gate-quick-input, gate-transcription | real login/signup/password-reset forms, new-project/delete-confirm/config-help dialogs and outlined gate quick-input/transcription controls; all callbacks are memory-only |
| knowledge | bound, preview, unbound | actual knowledge chip, binding form and standalone content popover with virtual text/children |
| task | active, completed, archived, sidecar, sidecar-summary, sidecar-expanded, parking-only, parking-planning, combined-expanded, combined-parked, combined-mobile, combined-mobile-parked, combined-save-result, combined-attention-result, siyuan | actual task card/editor, independent parking planning and task-attention groups, bound virtual knowledge block |
| filters | top, top-search, top-selected, top-empty, top-mobile, stage, stage-selected, root, root-selected, mobile, mobile-scope, mobile-selected, mobile-stage, mobile-stage-selected, mobile-root, mobile-root-selected | actual searchable Text header and inline stage/root controls; combined 390×844 mobile fixture, 48 virtual roots, local-only selection and fresh instances |
| sidebar | default, tablet, mobile, rename, rename-mobile, description-edit, description-edit-mobile, expired, relogin-result, mobile-exception-stack, mobile-sync-review, mobile-sync-review-dark, desktop-sync-review, desktop-sync-review-dark, long-name | real workspace sidebar with virtual projects; outlined rename/description editors operate on virtual projects only; expired and relogin-result mount the real login modal wired to in-memory callbacks only; exception stack combines mobile, expired identity, configuration help, lazy tool fallbacks and deferred sync placeholder; desktop/mobile sync fixtures keep only one compact status entry and route recovery work to the center |
| text-layout | default, mobile, tablet, editing, mobile-editing, reading, mobile-reading, long-editing, more-open, filter-selected, delete-pending, mobile-collapsed, mobile-stage-open | real Text layout and task editor, outlined desktop/mobile editing, reading and long-content states, filter and delete results, collapsed sections and expanded mobile actions |
| task-tree | expanded, collapsed, mobile, connections, connections-incoming, connections-both, connections-collapsed | actual stage card and incoming/outgoing task connection controls |
| desktop-dock | console, main, backup, waiting, planner, planner-complete, low-load, no-detail, wait-presets, radar-preview, radar-panorama, radar-overflow, radar-groups | actual console stack, radar and planner quick-edit panel |
| dock | create, created, mobile-entry, mobile-open | inline task form, transparent collapsed mobile entry, and directly mounted result drawer; real component fixture tested in demo-dock-preview.component.spec.ts |
| flow | normal, sidecar, parked, focused, search, detail, detail-completed, detail-edit, detail-edit-mobile, detail-linked-text, detail-linked-flow, detail-linked-dock, detail-parked, detail-parked-mobile, detail-save-result, detail-attention-result, legend, overview, overview-collapsed, overview-mobile | real GoJS model/canvas and SVG minimap; formal body/sidecar/port helpers; actual detail editor and completion result; minimap legend |
| inbox | panel, mobile, recorder, recording, transcription, strata | actual Black Box panel/date groups/entry/text input/recorder, mobile inbox, historical strata |
| black-box | unread, read, completed | actual individual entry actions/result states |
| focus | full, minimal, gate, daily, daily-add, daily-completed, fragment, scene, zen, burnout | actual status HUD, gate card, daily slot including its add form, and normal focus-scene/zen leaves |
| focus-decision | decision, countdown | actual pending-decision and fragment-countdown leaves |
| status | normal, focusing, waiting, queued, waiting-done, stalled, minimal | actual task status machine normal rows |
| settings | appearance, light, dark, system, focus, focus-off, routines, routines-completed, all | actual appearance/focus/routines sections |
| settings | data, data-preview, data-done, safety-preview, safety-done, attachment, attachment-done, siyuan-relay, siyuan-direct, siyuan-cache, backup-setup, backup-resume, backup-enabled, backup-list, backup-preview, backup-done | actual transfer, SiYuan and backup sections with virtual import/restore/directory data; no real permissions/files/network |
| recovery | before, structure-before, restored | actual trash dialog, operation preview and virtual restoration result |
| dashboard | status, resync-timeout-before, resync-timeout-result, queue, review, review-recover-unknown, review-recover-unknown-result, review-sync-before, review-sync-result, legacy-device-before, legacy-device-before-dark, legacy-device-result, failures, failures-task-write, failures-task-write-result, failures-focus, failures-focus-dark, failures-focus-result, failures-task-replay, failures-task-replay-dark, failures-task-replay-result, conflicts-aligned, conflicts-aligned-result, conflicts-design, conflicts-design-result, conflicts-design-dark, conflicts-metadata-only, conflicts-metadata-only-result, conflicts-connection-only, conflicts-connection-only-result, conflicts-queue-blocked, conflicts-queue-blocked-result | actual dashboard sync action and pending-queue/retry result; review-sync-before/result exercise the prominent 核对并同步 button against an owner-scoped exported historical record using memory-only reconciliation, with the source evidence archived and the foreign-owner record untouched; resync-timeout-before/result cover the separate conflict-tab cloud-refresh action; failures-task-write covers the recorded task-delete failure with concise customer-safe copy while raw evidence remains in export/log records; its paired direct result keeps the original task delete pending in the in-memory queue and explicitly reports no cloud success; legacy-device-before/result cover inspect-only unknown-owner export with no sync/archive and no action on result links; failure fixtures mount flat Focus and task-replay recovery decisions backed by memory-only recovery stubs, with direct result states that perform no action; review/review-archived and conflicts-tombstone light/dark fixtures cover retained evidence and explicit cloud deletion; conflicts-aligned/conflicts-aligned-result mount the real zero-difference alignment footer and memory-only confirmation failure without clearing history; conflicts-design/conflicts-design-result/conflicts-design-dark mount the real Dashboard and task diff in light before, retained result and dark states without network or storage writes; conflicts-metadata-only/connection-only cover zero-choice whole-project differences, while conflicts-queue-blocked/result cover exact queue blockers and memory-only recovery with direct result links that perform no action or cloud/storage write |

| flow-controls | batch-toolbar, batch-toolbar-mobile, batch-delete, cascade-assign, delete-confirm, link-type, link-action, link-action-parent, link-delete-hint, connection-preview, connection-edit, connection-parent, toolbar, toolbar-mobile, toolbar-link | actual ready Flow menus, dialogs, toolbar and editable connection |
| flow-panels | palette, palette-unassigned, palette-blackbox, palette-history, right-panel | actual Palette and project panel with explicitly scoped inbox data |
| text-lists | unassigned, unassigned-mobile, unassigned-edit, unfinished, unfinished-mobile, mobile-todo, mobile-todo-collapsed, delete-single, delete-children | actual normal Text helper lists, drawer and delete controls |
| focus-shell | trigger, gate-overlay, gate-recovery-export-before, gate-recovery-export-result, gate-complete | real entry button, full gate overlay, and memory-only recovery export before/result |
| feedback | sync, sync-compact, mobile-sync-review, sync-upgrade-required, toast-success, toast-info, update-ready, update-applied, pwa, parking-reminder, parking-eviction | real ready sync/toast/install/parking/version-update feedback |
## What “covered” means here

- **Fixture leaf**: a registered example mounts the real component or its actual extracted UI leaf. This proves source reuse, not every combination.
- **Ordinary shell**: structural containers/navigation are exercised by the ordinary Demo; they do not need a second fake layout or isolated duplicate.
- **Remaining normal gap**: an in-scope normal visible component has no registered fixture yet. The finite list below is the current backlog.
- **Out of scope**: authentication, initial-loading and error/conflict recovery states were excluded by the agreed normal-application scope. Native Android widgets are not Angular Web UI and are not covered by these browser previews.

## Current completion boundary

- The registry is the authoritative inventory of explicit examples, including sidecar editor, SiYuan, Dock/planner, Flow, Text regroup and delete, settings, Focus and update outcomes. Counts are emitted by the preview coverage guard.
- The previous missing source-fixture items 1–5 are now implemented and registered. The normal Demo panel derives its examples from this same registry; no separate hand-maintained four-card subset.
- Real native PiP windows, timers expiring in wall-clock time, actual microphone/file/extension permissions and remote writes are intentionally not executed by virtual examples. Their real UI is represented where safe, not claimed as production integration proof.
- Full shell navigation remains ordinary Demo coverage, while leaf examples use isolated state. Not every possible state combination, drag-and-drop topology algorithm or animation intermediate frame is part of this normal-state matrix.
- Latest root combined focused run: **24 files / 264 tests passed**; typecheck and scoped ESLint passed. Browser checks observed ready sidecar editor fields, SiYuan body/child blocks plus bind/delete/reload, desktop Dock/planner, Flow connection editor/palette, mobile todo, backup preview and installation prompt. Rendering and production build gates remain separate from these focused checks.
- Flow screenshots were disrupted by live HMR navigation; actual Canvas export and diagram/model/minimap geometry were nonempty. A stable no-live-reload acceptance port is used for final screen verification. Do not infer screen visibility from mock tests.
## Scope exclusions, not missing implementation

- Real login or password-reset submission, account consent, auth callback, bootstrap failure/loading hints, generic error boundary/page/not-found and migration/error/storage escape recovery dialogs.
- Offline banners, conflict difference/choice panels and failed-operation/dead-letter states are exceptional/recovery states, not the chosen normal-state fixture matrix.
- Real file/directory permission prompts, network synchronization, credential use, actual backup transaction and external application launching remain deliberately absent from virtual examples. Their labels/buttons may be real; their effect is safely replaced.

## Ordinary persistent Demo

- Existing task/Flow/Dock/Black Box samples remain on the isolated development origin.
- `nanoflow.demo-fixtures.v1` records generated UUID identities and durable seeded receipts. Project/task display names and arbitrary task order are not sample identity.
- First upgrade preserves cached projects and adds the identified fixture once. Removing a seeded sample does not recreate it on reload. Explicit Demo reset changes to a new UUID localhost origin; the original state and receipts remain intact.
- Dock seeding waits on reactive hydration, and only grants a seeded receipt after snapshot persistence. A memory fallback is not a durability guarantee.
- Black Box waits for local hydration and creates each missing sample durably; unrelated existing inbox entries do not suppress first-time samples.


## Current integration checkpoint

The asset recovery warning uses the real Toast at feedback/update-asset-recovery. Selecting 立即刷新 shows the memory-only deferred outcome also available at feedback/update-deferred. Direct result links take no action.

- Direct links: `/#/dev-preview/<widget>/<state>`; changing scenario remounts the fixture, refresh restores its in-memory baseline.
- Aligned-conflict direct links: `/#/dev-preview/dashboard/conflicts-aligned` shows one task with no substantive differences plus retained historical operation evidence and the normal “确认一致并归档” action; clicking it only reports that the memory-only preview did not claim cloud settlement. `/#/dev-preview/dashboard/conflicts-aligned-result` opens the retained-evidence result directly and never performs the action on load.
- Unknown scenario renders explicit not-found and never loads a workspace.
- Dev-only lightweight bootstrap bypasses normal workspace/auth/telemetry initialization; production route table excludes previews.
- Ego tested real task card archived badge, Dock creation result, Black Box entry, recovery before/result and Dashboard queue clear then reload baseline.
- Default no-isolation combined lane repaired with per-case module isolation: 12 files / 132 tests passed, including ParkingDock and DemoBanner.
- Ordinary Demo panel is default expanded with real settings/focus/status/recovery sections and optional direct-link listing; production/real workspace never mounts it.

## Angular application selector inventory (not preview acceptance)

The earlier source scan listed 96 production selector files under src/app (dev-preview infrastructure excluded). These classifications describe architecture, not executable preview coverage. The CI guard additionally discovers Angular components outside that directory and without a `.component.ts` filename; use the contract and current guard output for enforcement.

| Selector | Source | Classification |
|---|---|---|
| `app-project-shell` | `src/app/core/shell/project-shell.component.ts` | ordinary Demo structural shell |
| `app-workspace-bootstrap-failure` | `src/app/core/shell/workspace-bootstrap-failure.component.ts` | out of agreed normal-state scope |
| `app-workspace-login-required-overlay` | `src/app/core/shell/workspace-login-required-overlay.component.ts` | out of agreed normal-state scope |
| `app-workspace-overlays` | `src/app/core/shell/workspace-overlays.component.ts` | ordinary Demo structural shell |
| `app-workspace-session-status-overlays` | `src/app/core/shell/workspace-session-status-overlays.component.ts` | out of agreed normal-state scope |
| `app-workspace-shell-core` | `src/app/core/shell/workspace-shell-core.component.ts` | ordinary Demo structural shell |
| `app-workspace-sidebar-panel` | `src/app/core/shell/workspace-sidebar-panel.component.ts` | ordinary Demo structural shell |
| `app-workspace-sidebar` | `src/app/core/shell/workspace-sidebar.component.ts` | ordinary Demo structural shell |
| `app-workspace-startup-hint-overlays` | `src/app/core/shell/workspace-startup-hint-overlays.component.ts` | fixture leaf: startup-hint/* |
| `app-flow-batch-delete-dialog` | `src/app/features/flow/components/flow-batch-delete-dialog.component.ts` | fixture leaf: flow-controls/* |
| `app-flow-batch-toolbar` | `src/app/features/flow/components/flow-batch-toolbar.component.ts` | fixture leaf: flow-controls/* |
| `app-flow-cascade-assign-dialog` | `src/app/features/flow/components/flow-cascade-assign-dialog.component.ts` | fixture leaf: flow-controls/* |
| `app-flow-connection-editor` | `src/app/features/flow/components/flow-connection-editor.component.ts` | fixture leaf: flow-controls/* |
| `app-flow-delete-confirm` | `src/app/features/flow/components/flow-delete-confirm.component.ts` | fixture leaf: flow-controls/* |
| `app-flow-link-action-menu` | `src/app/features/flow/components/flow-link-action-menu.component.ts` | fixture leaf: flow-controls/* |
| `app-flow-link-delete-hint` | `src/app/features/flow/components/flow-link-delete-hint.component.ts` | fixture leaf: flow-controls/* |
| `app-flow-link-type-dialog` | `src/app/features/flow/components/flow-link-type-dialog.component.ts` | fixture leaf: flow-controls/* |
| `app-flow-minimap-legend` | `src/app/features/flow/components/flow-minimap-legend.component.ts` | fixture leaf: flow/* |
| `app-flow-minimap` | `src/app/features/flow/components/flow-minimap.component.ts` | fixture leaf: flow/* |
| `app-flow-overview-panel` | `src/app/features/flow/components/flow-overview-panel.component.ts` | fixture leaf: flow/overview* |
| `app-flow-palette` | `src/app/features/flow/components/flow-palette.component.ts` | fixture leaf: flow-panels/* |
| `app-flow-right-panel` | `src/app/features/flow/components/flow-right-panel.component.ts` | fixture leaf: flow-panels/* |
| `app-flow-task-detail` | `src/app/features/flow/components/flow-task-detail.component.ts` | fixture leaf: flow/* |
| `app-flow-toolbar` | `src/app/features/flow/components/flow-toolbar.component.ts` | fixture leaf: flow-controls/* |
| `app-flow-view` | `src/app/features/flow/components/flow-view.component.ts` | ordinary Demo structural shell |
| `app-mobile-black-box-drawer` | `src/app/features/flow/components/mobile-black-box-drawer.component.ts` | fixture leaf: inbox/* |
| `app-mobile-drawer-container` | `src/app/features/flow/components/mobile-drawer-container.component.ts` | ordinary Demo structural shell |
| `app-mobile-todo-drawer` | `src/app/features/flow/components/mobile-todo-drawer.component.ts` | fixture leaf: text-lists/mobile-todo*, both expanded and initialized-collapsed states |
| `app-focus-mode` | `src/app/features/focus/focus-mode.component.ts` | ordinary Demo shell; no isolated global-store preview by design |
| `app-focus-session-trigger` | `src/app/features/focus/components/focus-session-trigger.component.ts` | fixture leaf: focus-shell/* |
| `app-black-box-date-group` | `src/app/features/focus/components/black-box/black-box-date-group.component.ts` | fixture leaf: inbox/* |
| `app-black-box-entry` | `src/app/features/focus/components/black-box/black-box-entry.component.ts` | fixture leaf: black-box/* |
| `app-black-box-panel` | `src/app/features/focus/components/black-box/black-box-panel.component.ts` | fixture leaf: inbox/* |
| `app-black-box-recorder` | `src/app/features/focus/components/black-box/black-box-recorder.component.ts` | fixture leaf: inbox/* |
| `app-black-box-text-input` | `src/app/features/focus/components/black-box/black-box-text-input.component.ts` | fixture leaf: inbox/* |
| `app-gate-actions` | `src/app/features/focus/components/gate/gate-actions.component.ts` | fixture leaf: controls/* |
| `app-gate-card` | `src/app/features/focus/components/gate/gate-card.component.ts` | fixture leaf: focus/* or status/* |
| `app-gate-overlay` | `src/app/features/focus/components/gate/gate-overlay.component.ts` | fixture leaf: focus-shell/* |
| `app-strata-layer` | `src/app/features/focus/components/strata/strata-layer.component.ts` | fixture leaf: inbox/* |
| `app-strata-view` | `src/app/features/focus/components/strata/strata-view.component.ts` | fixture leaf: inbox/* |
| `app-parking-dock` | `src/app/features/parking/parking-dock.component.ts` | ordinary Demo structural shell |
| `app-parking-notice` | `src/app/features/parking/parking-notice.component.ts` | fixture leaf: feedback/parking-* |
| `app-dock-console-stack` | `src/app/features/parking/components/dock-console-stack.component.ts` | fixture leaf: desktop-dock/* |
| `app-dock-daily-slot` | `src/app/features/parking/components/dock-daily-slot.component.ts` | fixture leaf: focus/* or status/* |
| `app-dock-focus-scene` | `src/app/features/parking/components/dock-focus-scene.component.ts` | fixture leaf: focus/* or status/* |
| `app-dock-fragment-countdown` | `src/app/features/parking/components/dock-fragment-countdown.component.ts` | fixture leaf: focus-decision/* |
| `app-dock-inline-task-form` | `src/app/features/parking/components/dock-inline-task-form.component.ts` | fixture leaf: dock/* |
| `app-dock-mobile-drawer` | `src/app/features/parking/components/dock-mobile-drawer.component.ts` | fixture leaf: dock/* |
| `app-dock-pending-decision` | `src/app/features/parking/components/dock-pending-decision.component.ts` | fixture leaf: focus-decision/* |
| `app-dock-planner-quick-edit-panel` | `src/app/features/parking/components/dock-planner-quick-edit-panel.component.ts` | fixture leaf: desktop-dock/* |
| `app-dock-planner-quick-edit` | `src/app/features/parking/components/dock-planner-quick-edit.component.ts` | fixture leaf: desktop-dock/* |
| `app-dock-radar-zone` | `src/app/features/parking/components/dock-radar-zone.component.ts` | fixture leaf: desktop-dock/* |
| `app-dock-status-machine-pip` | `src/app/features/parking/components/dock-status-machine-pip.component.ts` | out of agreed normal-state scope: native PiP window |
| `app-dock-status-machine` | `src/app/features/parking/components/dock-status-machine.component.ts` | fixture leaf: focus/* or status/* |
| `app-dock-zen-mode` | `src/app/features/parking/components/dock-zen-mode.component.ts` | fixture leaf: focus/* or status/* |
| `app-text-delete-dialog` | `src/app/features/text/components/text-delete-dialog.component.ts` | fixture leaf: text-lists/* |
| `app-text-stage-card` | `src/app/features/text/components/text-stage-card.component.ts` | fixture leaf: task-tree/* |
| `app-text-stages` | `src/app/features/text/components/text-stages.component.ts` | ordinary Demo structural shell |
| `app-text-task-card` | `src/app/features/text/components/text-task-card.component.ts` | fixture leaf: text-layout/reading |
| `app-text-task-connections` | `src/app/features/text/components/text-task-connections.component.ts` | fixture leaf: task-tree/* |
| `app-text-task-editor` | `src/app/features/text/components/text-task-editor.component.ts` | fixture leaf: text-layout/long-editing |
| `app-text-unassigned` | `src/app/features/text/components/text-unassigned.component.ts` | fixture leaf: text-lists/* |
| `app-text-unfinished` | `src/app/features/text/components/text-unfinished.component.ts` | fixture leaf: text-lists/* |
| `app-text-view-loading` | `src/app/features/text/components/text-view-loading.component.ts` | out of agreed normal-state scope |
| `app-text-view` | `src/app/features/text/components/text-view.component.ts` | ordinary Demo structural shell |
| `app-auth-callback` | `src/app/shared/components/auth-callback.component.ts` | out of agreed normal-state scope |
| `app-conflict-task-diff` | `src/app/shared/components/conflict-task-diff.component.ts` | out of agreed normal-state scope |
| `app-demo-banner` | `src/app/shared/components/demo-banner.component.ts` | ordinary Demo structural shell |
| `app-error-boundary` | `src/app/shared/components/error-boundary.component.ts` | out of agreed normal-state scope |
| `app-error-page` | `src/app/shared/components/error-page.component.ts` | out of agreed normal-state scope |
| `app-migration-recovery` | `src/app/shared/components/migration-recovery.component.ts` | out of agreed normal-state scope |
| `app-not-found` | `src/app/shared/components/not-found.component.ts` | out of agreed normal-state scope |
| `app-offline-banner` | `src/app/shared/components/offline-banner.component.ts` | out of agreed normal-state scope |
| `app-pwa-install-prompt-banner` | `src/app/shared/components/pwa-install-prompt-banner.component.ts` | fixture leaf: feedback/pwa |
| `app-reset-password` | `src/app/shared/components/reset-password.component.ts` | fixture leaf: controls/reset-password |
| `app-sync-status` | `src/app/shared/components/sync-status.component.ts` | fixture leaf: feedback/sync* |
| `app-toast-container` | `src/app/shared/components/toast-container.component.ts` | fixture leaf: feedback/toast*, feedback/update-* |
| `app-knowledge-anchor-popover` | `src/app/shared/components/knowledge-anchor/knowledge-anchor-popover.component.ts` | fixture leaf: knowledge/* and task/siyuan |
| `app-knowledge-anchor` | `src/app/shared/components/knowledge-anchor/knowledge-anchor.component.ts` | fixture leaf: knowledge/* and task/siyuan |
| `app-config-help-modal` | `src/app/shared/modals/config-help-modal.component.ts` | fixture leaf: controls/* |
| `app-conflict-modal` | `src/app/shared/modals/conflict-modal.component.ts` | out of agreed normal-state scope |
| `app-dashboard-modal` | `src/app/shared/modals/dashboard-modal.component.ts` | fixture leaf: dashboard/* |
| `app-delete-confirm-modal` | `src/app/shared/modals/delete-confirm-modal.component.ts` | fixture leaf: controls/* |
| `app-error-recovery-modal` | `src/app/shared/modals/error-recovery-modal.component.ts` | out of agreed normal-state scope |
| `app-login-modal` | `src/app/shared/modals/login-modal.component.ts` | fixture leaf: sidebar/relogin-result |
| `app-migration-modal` | `src/app/shared/modals/migration-modal.component.ts` | out of agreed normal-state scope |
| `app-new-project-modal` | `src/app/shared/modals/new-project-modal.component.ts` | fixture leaf: controls/* |
| `app-settings-modal-appearance` | `src/app/shared/modals/settings-modal-appearance.component.ts` | fixture leaf: settings/* |
| `app-settings-modal-backup` | `src/app/shared/modals/settings-modal-backup.component.ts` | fixture leaf: settings/* |
| `app-settings-modal-focus` | `src/app/shared/modals/settings-modal-focus.component.ts` | fixture leaf: settings/* |
| `app-settings-modal-routines` | `src/app/shared/modals/settings-modal-routines.component.ts` | fixture leaf: settings/* |
| `app-settings-modal-siyuan` | `src/app/shared/modals/settings-modal-siyuan.component.ts` | fixture leaf: settings/* |
| `app-settings-modal-transfer` | `src/app/shared/modals/settings-modal-transfer.component.ts` | fixture leaf: settings/* |
| `app-settings-modal` | `src/app/shared/modals/settings-modal.component.ts` | ordinary Demo modal shell; composed from the same extracted sections; no duplicate full service-backed preview |
| `app-storage-escape-modal` | `src/app/shared/modals/storage-escape-modal.component.ts` | out of agreed normal-state scope |
| `app-trash-modal` | `src/app/shared/modals/trash-modal.component.ts` | fixture leaf: recovery/* |

## 2026-11-27 final ready-route acceptance

Ego Lite TaskSpace 53 traversed all **141/141** registered URLs on the temporary `4203` no-live-reload acceptance server. Each matched its declared heading and mounted actual Angular component descendants; no unknown-scenario fallbacks. Receipt: `C:/Users/MI/ego/dde-complete-20261127/coverage-render.json`. This is route/mount evidence, not an assertion that every action/animation was exercised.

Additional actual interactions: SiYuan bound form -> chip, virtual open -> actual content popover, removal -> no chip, refresh -> baseline; task sidecar-expanded showed attention/planning inputs without manual edit selection; inbox text submit created visible entry; desktop planner showed missing/complete planning controls. No real microphone, file, authorization or external knowledge-base access was performed.

Flow screenshot capture continued to timeout with a pending navigation report even on `4203` with live reload disabled. Model, Canvas buffer and minimap contain data, but this tool limitation is recorded rather than reclassified as a visual pass. Full pixel/mobile/HMR/production artifact acceptance is not claimed by this receipt.

## Development-preview CI contract (2026-11-27 follow-up)

The source-accounting table above is an inventory, **not** proof that every listed selector has an independently runnable preview. The executable contract is now `scripts/contracts/demo-preview-contract.json`; do not treat an ordinary component unit test as a preview fixture.

### Adding or changing a visible component

1. Mount the **real production component** in a component-scoped memory fixture under `src/app/dev-preview/`. Reuse actual templates; do not duplicate a screenshot-shaped approximation.
2. Register a stable `widget/state` in `demo-preview-registry.ts`, and implement its explicit renderer in the standalone preview page; the compact Demo catalog links every registry entry without mounting workspace examples. The initial state must already display the new UI, without a preliminary click. Virtual task IDs are generated with `crypto.randomUUID()`.
3. Add a fixture spec that asserts the actual component is mounted on the first render. Cover relevant interaction/result states and instance/reload reset behavior. Do not request microphone, file/directory permissions, real authentication, network services or durable user storage to demonstrate a UI state.
4. Add the production selector to `selectorFixtureHints` with its registered `scenario` and real fixture `test`. A parent fixture can cover a child only when that child is actually rendered in the chosen state. For a production component TS change, update its mapped preview entry or fixture spec in the same change; an old mapping alone is insufficient. HTML/style-only updates can reuse the existing live fixture.
5. Run `npm run quality:guard:demo-preview`, the preview specs, typecheck and scoped lint. An intentional exclusion requires a specific reason in `exceptions`; an empty reason or a placeholder mapping is not coverage.

### What the CI check protects

- `.github/workflows/test-full-suite.yml` has a once-per-run `demo-preview-coverage-gate`. The four Vitest shards depend on it.
- The job checks the registry and changed UI contract, then executes the entire preview fixture suite and the gate's own positive/negative regression tests. It does not merely check that test filenames exist.
- PR comparisons use the PR base SHA. Push comparisons use the previous SHA. Manual dispatch uses the previous commit. Missing/invalid history must fail rather than be reported as an empty UI diff.
- Registry entries require an explicit renderer; grouped states and a catch-all branch must not hide an unknown widget. Duplicate URLs, missing fixture tests and stale mapped scenario URLs are errors.
- Mapped selectors must occur in reachable real component templates. Unused imports, HTML comments, unrelated tests and invented selector mappings do not satisfy coverage. Every mounted preview fixture needs its importing fixture spec, even before a production selector points at it.
- Existing unmapped components are **not automatically grandfathered as covered**. A changed unmapped component is blocked until it gets a preview or a justified exception. Non-UI code is not forced to have a visual example.

### Honest remaining coverage boundary

There are still separate integration surfaces without an isolated normal-state fixture: full Flow/Text/Focus workspace containers, legacy dock planner/zen wrappers, workspace/sidebar containers, and authentication/error/recovery wrappers. The startup-hint overlay now has its own real-component leaf fixture. Their leaf examples or ordinary unit tests are not equivalent to rendering those containers. The guard intentionally exposes such a gap when that component is changed; it must not be silenced with a fictitious mapping.

This gate is a source/fixture-test contract, not pixel-perfect browser verification, HMR verification or proof of every possible UI state. New state branches in an existing component still need representative fixture states and human review. Flow screenshot acceptance remains unresolved as recorded above. No browser was replaced or connected to Chrome by this follow-up.

GitHub merge enforcement additionally requires an administrator to mark `demo-preview-coverage-gate` as a required status check in the repository's branch rules. A local workflow edit alone does not change remote branch protection; this follow-up does not claim that setting was applied.

### Latest follow-up verification

- `npm run quality:guard:demo-preview`: GREEN, 141 scenarios, 22 changed components, `baseline: working-tree` (staged/unstaged/untracked changes included).
- `npx vitest run src/app/dev-preview src/tests/scripts/demo-preview-coverage.spec.ts`: 19 files / 159 tests passed, including 18 gate regression tests. Flow detail tests emitted Angular sanitization warnings; they did not fail.
- `npm run typecheck`, scoped ESLint and `git diff --check`: passed (Git emitted a workflow line-ending normalization warning).

### 2026-12-12 mobile Focus and desktop wall preview

- New `dock/mobile-focus`, `dock/mobile-focus-open`, and `dock/mobile-focus-preview` scenarios mount the real `DockConsoleStackComponent` and `DockMobileDrawerComponent`; the preview state replaces the main card with the transparent wall preview and restores it after the drawer close transition.
- Desktop `desktop-dock/main` and `desktop-dock/radar-preview` now render the quiet main card and left-wall candidate preview inside one full-width 660px stage.
- `npm run quality:guard:demo-preview`: GREEN, 262 scenarios, 5 changed components, `baseline: working-tree`.
- Focused preview suite: 6 files / 65 tests passed. Ego Lite checked desktop at 1440x900 and mobile at 390x844, including drawer geometry and wall-preview replacement.
- Full `app-parking-dock` Focus chrome remains covered by its component regression suite, not an isolated full-workspace fixture; the existing exception remains explicit.
- Workflow YAML parsed successfully; all four test shards depend on the preview job; test environment preparation precedes preview tests. The manual-dispatch `fullSHA~1` baseline has a passing regression test.
- No remote CI run, production build, full-repository test run or browser/HMR re-verification was performed by this follow-up. No commit, push or release was made.

## 2026-12-05 safe Demo reset

Development Demo workspaces use dedicated UUID localhost subdomains; resetting navigates to a new one without deleting the prior origin, IndexedDB, queues or localStorage. Legacy 127.0.0.1 storage remains intact. Production and authenticated workspaces cannot run reset. Fresh project receipts are granted only after owner-scoped snapshot persistence succeeds. Preview fixtures remain memory-only and production routes still omit them.

## Login first-confirm regression preview (2026-12-05)

`controls/login-ready` mounts the actual `app-login-modal` with isolated fake
credentials. One submit removes the dialog/backdrop host. `controls/login-complete`
is a directly mounted result, not an action. These explicit development fixtures
extend the authentication normal-state exclusion narrowly; they never instantiate
AuthService or access network/storage. The coordinator regression separately proves
the real SIGNED_IN-before-signIn-result race and stale-owner safety.

## 2026-12-06 Flow delete interaction coverage

- Direct preview `flow/detail-delete-mobile` mounts the actual mobile detail action; clicking delete opens the actual FlowDeleteConfirmComponent rather than immediately mutating a fake tombstone. Cancel retains the original task; confirm updates only this fixture and removes the selected detail.
- `flow/detail-delete-confirm-mobile` and `flow/detail-deleted-mobile` initialize confirmation/result UI without executing a delete action. Every direct-link instance is memory-only and fresh.
- These leaf fixtures do not mount the full FlowView orchestrator. Production owner/selection/async deletion orchestration is separately verified by its real-view integration regression, not claimed by the leaf fixture.

- Batch deletion modal keyboard/close result: `flow-controls/batch-delete` and `flow-controls/batch-delete-result` use a real modal with a memory-only dismissal result; direct result does not perform a deletion.

- Text association selection: `task-tree/connections` mounts two same-target rows. `task-tree/connections-located` opens directly on the memory-only result.
## 2026-12-14 独立只读恢复证据入口（非 Angular）

- 入口：`/recovery-evidence.html?ngsw-bypass`。它是不经过 `index.html`、`main.ts`、Angular Workspace、AuthService、RetryQueueService、SimpleSyncService 或 Service Worker 注册的独立静态页。
- 预览：`/recovery-evidence.html?preview=fixture&state=before` 与 `/recovery-evidence.html?preview=fixture&state=result`。两个状态都使用真实 DOM renderer 与纯合成数据；零 auth、零 fetch、零 storage 读取、零 raw reader 调用；result 只展示，不下载。
- 例外原因：该入口必须保持非 Angular 才能证明“不加载业务 bootstrap”。它无法挂到 `/#/dev-preview/` 的真实组件 fixture 中；standalone fixture 就是真实 DOM 入口的合成数据状态。
- 验收范围：入口合约、zero business storage writes、no SW registration、no replay、foreign owner isolation、auth timeout、显式下载和 Blob URL cleanup 均由 `src/recovery-evidence/*.spec.ts` 与 `src/tests/recovery-evidence-entry-contract.spec.ts` 覆盖。
- 边界：raw evidence 是 `restorable:false`、`selection:'none'` 的 inspect-only 文件；不选 winner、不合并两侧、不写回队列。partial/覆盖不完整会显式标注，不能当作完整恢复包。
- CSP/适配：viewport 允许用户缩放；CSP 的 `style-src 'unsafe-inline'` 仅服务于入口自身注入的样式，没有内联脚本。

## 2026-12-15 手工更新暂缓反馈

`feedback/update-ready` 的真实 Toast 按钮只调用内存暂缓样例；`feedback/update-deferred` 展示真实警告 Toast；`feedback/update-deferred-result` 直接展示结果，不会自动执行更新。用例映射在 `demo-feedback-preview.component.spec.ts`，不接触 SW、缓存、真实队列或云端。

## 2026-12-15 Gate callback layering

- `startup-hint/gate-callback-layer-before` and `startup-hint/gate-callback-layer-result` mount the real Gate overlay together with the real startup hint overlay.
- Callback overlay is `z-[10010]`: above Gate `9999` and Gate completion `10000`; Toast uses `10005` so its actions remain above Gate and completion, while the callback remains above Toast.
- The preview result banner uses a dev-only layer above Gate and `pointer-events:none`; it is positioned away from the return button.
- The fixture uses memory-only Gate providers and memory-only callback actions; it does not read storage, write files, call the network, or perform an external jump.
- Root can verify the real callback button with browser `elementFromPoint`; the focused spec also checks the real Gate and callback overlay, the `z-[10010]` class, and the in-memory result.

## 2026-12-15 Gate update action hit coverage

The startup-hint/gate-toast-update-before and startup-hint/gate-toast-update-result scenarios mount the real Toast before the real Gate, matching production order. The before action only writes an in-memory result; direct result entry performs no action. Root Ego reproduced HEADER interception at the original Toast layer 9999 and BUTTON hit at 10005; a real click produced the isolated result. The fixture does not call reload, auth, queue or cloud services.
## 2026-12-15 Gate 未登录可达性候选

`focus-shell/gate-auth-modal-before` mounts the real Gate with an expired-session login entry. Clicking it opens the real LoginModal in a fixed layer at zIndex 10050 while the Gate stays mounted at 9999; the modal is memory-only and performs no authentication.

`focus-shell/gate-auth-modal-result` mounts the same real LoginModal directly, without executing login. Gate read/complete state is untouched in both fixtures, and keyboard shortcuts are suppressed while any modal is open.

Ego real-browser development preview acceptance passed: clicking the Gate login entry opens the real modal and the modal input is hit-testable; key 1/2 while the modal is open does not write Gate state; cancel keeps the Gate with no status change; the result URL mounts the modal without executing login. This is development acceptance only, not production or physical-device acceptance.

## 2026-12-17 Sync diagnostics merge guards

The real Dashboard queue center now has `dashboard/queue-storage`, `queue-storage-dark`, `queue-storage-failed` and `queue-storage-result` fixtures. The before links initially show storage protection and the local recheck action; clicking only changes fixture memory and leaves pending actions intact. The direct result link performs no recheck or cloud write and explicitly distinguishes local writability from cloud confirmation. `demo-dashboard-preview.component.spec.ts` verifies initial mounting, failure retention, interaction, reset and direct result entry. Focus recovery rows reuse the existing `failures-focus*` fixtures; original errors remain in collapsed diagnostics.
`dashboard/failures-focus-identity` initially mounts the real explicit Focus recovery actions for an operation/payload mismatch, without treating the isolated evidence as an ordinary retryable failure. No cloud call or durable write runs on entry.

- `dashboard/failures-*` and the queue spec keep the actionable failed-operation heading separate from `deadLetterCount`: preserved remote Focus and task-replay identity conflicts remain visible for recovery but are excluded from the actionable failure count.
- `sidebar/desktop-sync-review` and `desktop-sync-review-dark` mount the real compact sync entry; the sidebar preview provider must set `mountSyncStatus` for both mobile and desktop review states while applying mobile layout only to `mobile-sync-review*`.
- `settings/retry-hold-*` and `widget-bootstrap/*` registry assertions, plus the memory-only `sidebar/relogin-result` LoginModal fixture, remain required merge-guard coverage.

## 2026-12-17 Conflict projection and queue recovery previews

`dashboard/conflicts-metadata-only`, `conflicts-metadata-only-result`, `conflicts-connection-only` and `conflicts-connection-only-result` mount the real Dashboard and `app-conflict-task-diff`: task choices stay at zero, project/connection differences render explicitly, and the whole-project footer exposes local/remote/merge choices.

`dashboard/conflicts-queue-blocked` mounts an aligned conflict whose matching ActionQueue and project RetryQueue entries list their exact blockers. Clicking the footer recovery action clears only preview memory and reveals the aligned confirmation footer. `conflicts-queue-blocked-result` seeds the post-recovery state directly without calling queue, settlement or storage APIs. None of these fixtures reads durable user storage or calls the network.

## 2026-12-22 Manual sync and bounded conflict refresh previews

- `dashboard/review-sync-before` mounts the real top-level 核对并同步 action with synthetic exported owner-scoped historical evidence. Clicking it rechecks that record before processing ordinary queues; the result is explicit and the original evidence is retained. A foreign-owner record is not acted on.
- `dashboard/review-sync-result` mounts the memory-only result directly and does not execute reconciliation or queue processing.
- `dashboard/resync-timeout-before` and `dashboard/resync-timeout-result` cover the separate conflict-tab 重新读取云端 action and its bounded unconfirmed result; this read-only refresh does not claim to retry queue evidence.
- `dashboard/review-recover-blackbox-divergent` and `dashboard/review-recover-blackbox-divergent-result` mount the real legacy BlackBox conflict choice: remote-divergent is explicit, keeping remote and archiving is separate from creating a new operation from the retained local version, and the direct result link performs no action.
- `demo-dashboard-preview.component.spec.ts` verifies the prominent sync button interaction, direct result link, bounded conflict-refresh transition, and zero network or durable-storage calls.

## Historical task position recovery preview

The real Dashboard renders the recovery choice at dashboard/queue-position-recovery. Select **恢复拖动位置** to apply the fixture action in memory and show the local-save result. The dashboard/queue-position-recovery-result fixture opens the result directly. Both fixtures use the same production component with a memory-only recovery service.
