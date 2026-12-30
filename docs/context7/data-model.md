---
title: NanoFlow Data Model
status: canonical
audience: ai-agent, maintainer
last_verified: 2026-06-09
source_paths:
  - src/models/index.ts
  - src/models/core-types.ts
  - src/models/focus.ts
  - src/models/parking-dock.ts
  - src/config/sync.config.ts
---

# NanoFlow Data Model

NanoFlow uses client-generated string IDs and Last-Write-Wins timestamps across persisted entities. This page summarizes the fields AI agents most often need when reading or changing code.

## ID and Revision Rules

- New persisted entities use `crypto.randomUUID()`.
- IDs are stable across local storage, cloud sync, import/export, undo, and retry queues.
- Do not create temporary IDs that later require server-side mapping.
- `updatedAt` in TypeScript models and `updated_at` in Supabase rows are the LWW revision fields.
- `deletedAt` / `deleted_at` represent soft deletes and tombstones.

## Task

Canonical TypeScript source: `src/models/core-types.ts`.

Core fields:

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | `string` | client-generated task ID |
| `title` | `string` | short task title |
| `content` | `string` | Markdown task body; sync queries must include it |
| `stage` | `number | null` | workflow stage |
| `parentId` | `string | null` | tree parent |
| `order` | `number` | local ordering |
| `rank` | `number` | rank ordering |
| `status` | `'active' | 'completed' | 'archived'` | task lifecycle |
| `x`, `y` | `number` | Flow view position |
| `createdDate` | `string` | creation timestamp |
| `updatedAt` | `string | undefined` | LWW revision |
| `completedAt` | `string | null | undefined` | stable completion timestamp |
| `deletedAt` | `string | null | undefined` | soft delete timestamp |
| `attachments` | `Attachment[] | undefined` | attachment metadata |
| `tags` | `string[] | undefined` | labels |
| `priority` | `'low' | 'medium' | 'high' | 'urgent' | undefined` | priority |
| `dueDate` | `string | null | undefined` | due date |
| `parkingMeta` | `TaskParkingMeta | null | undefined` | Parking Dock metadata |
| `attentionMeta` | `TaskAttentionMeta | null | undefined` | task sidecar notes |

Planning fields:

| Field | Type |
| --- | --- |
| `expected_minutes` | `number | null | undefined` |
| `cognitive_load` | `'high' | 'low' | null | undefined` |
| `wait_minutes` | `number | null | undefined` |

## Connection

Canonical TypeScript source: `src/models/core-types.ts`.

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | `string` | client-generated connection ID |
| `source` | `string` | source task ID |
| `target` | `string` | target task ID |
| `title` | `string | undefined` | label |
| `description` | `string | undefined` | detail |
| `relationKind` | `reference` or `dependency` or omitted | Explicit business meaning. Omitted or SQL `NULL` preserves an unclassified historical relation. |
| `deletedAt` | `string | null | undefined` | soft delete timestamp |
| `updatedAt` | `string | undefined` | LWW revision |

`Task.parentId` is the source of the task tree. Flow derives its structural edges from the current task data. A saved `Connection` is addressed by its own ID in Flow, Text, sync, and export. Multiple saved relations can share endpoints with one another or with a structural edge. Endpoint equality alone never removes a record or supplies missing business meaning. The Flow editor accepts a classification on an existing relation only with its connection ID. Omitting the classification while editing text preserves the stored value. Explicit changes use the same durable write, sync, and backup path.
Before applying a cross-device structure restore locally, the client rejects an active child newly attached to the deleted root or an active incident connection absent from the delete manifest. The server repeats those guards when executing the restore.

Task-only restore receipts are owner-bound terminal records in `task_structure_task_only_restore_receipts`. They preserve the original operation and manifest digests, expected deletion timestamp, restored revision, and restore operation ID. The `sync_restore_task_only_v1` RPC restores only the deleted root into the unassigned lane after validating manifest witnesses; it never reconstructs children or connections. If a full structural restore completed on another device, the queue reads the bound manifest, pulls the project once, and settles the local action.

## Project

Project fields are mapped from Supabase `projects` rows and stored in `ProjectStore`.

Important fields:

- `id`
- `name` / `title`
- `description`
- `createdDate` / `created_date`
- `updatedAt` / `updated_at`
- `version`
- `deletedAt` / `deleted_at`
- `tasks`
- `connections`

`Project.updatedAt` participates in synchronization and conflict handling.

## Attachment

Canonical TypeScript source: `src/models/core-types.ts`.

| Field | Type |
| --- | --- |
| `id` | `string` |
| `type` | `'image' | 'document' | 'link' | 'file'` |
| `name` | `string` |
| `url` | `string` |
| `thumbnailUrl` | `string | undefined` |
| `mimeType` | `string | undefined` |
| `size` | `number | undefined` |
| `createdAt` | `string` |
| `signedAt` | `string | undefined` |
| `scanMetadata` | `AttachmentScanMetadata | undefined` |
| `deletedAt` | `string | undefined` |

Attachments use a private Supabase Storage bucket named `attachments`.

## Black Box

Canonical TypeScript source: `src/models/focus.ts`.

`BlackBoxEntry` captures unstructured text or speech-derived thoughts.

Important fields:

- `id`: client UUID
- `projectId`: project or `null`
- `userId`: owner
- `content`: captured text
- `date`: `YYYY-MM-DD`
- `createdAt`
- `updatedAt`: LWW revision
- `completedAt`
- `isRead`
- `isCompleted`
- `isArchived`
- `snoozeUntil`
- `snoozeCount`
- `deletedAt`
- `syncStatus`: `'pending' | 'synced' | 'conflict'`
- `localCreatedAt`
- `originalAudioDuration`
- `focusMeta`

## Focus Preferences

Canonical TypeScript source: `src/models/focus.ts`.

Defaults come from `FOCUS_CONFIG`.

| Field | Default / Meaning |
| --- | --- |
| `gateEnabled` | `true` |
| `strataEnabled` | `true` |
| `blackBoxEnabled` | `true` |
| `maxSnoozePerDay` | `FOCUS_CONFIG.GATE.MAX_SNOOZE_PER_DAY` = `3` |
| `routineResetHourLocal` | `0` |
| `restReminderHighLoadMinutes` | derived from Parking config, 90 minutes |
| `restReminderLowLoadMinutes` | derived from Parking config, 30 minutes |
| `updatedAt` | LWW preference revision |

## Parking Dock

Canonical TypeScript source: `src/models/parking-dock.ts`.

`DockTaskStatus` values:

- `pending_start`
- `focusing`
- `suspended_waiting`
- `wait_finished`
- `stalled`
- `completed`

`DockEntry` key fields:

- `taskId`
- `title`
- `sourceProjectId`
- `status`
- `load`: `'high' | 'low'`
- `expectedMinutes`
- `waitMinutes`
- `waitStartedAt`
- `lane`: `'combo-select' | 'backup'`
- `zoneSource`: `'auto' | 'manual'`
- `isMain`
- `dockedOrder`
- `manualOrder`
- `sourceKind`: `'project-task' | 'dock-created'`
- `systemSelected`
- `recommendedScore`
- `relationScore`
- `relationReason`

`CURRENT_DOCK_SNAPSHOT_VERSION` is `7`.

## Sync Field Selection

Canonical source: `src/config/sync.config.ts`.

Task cloud queries must include:

- `content`
- `attachments`
- `parking_meta`
- `attention_meta`
- `updated_at`
- `deleted_at`
- planning fields: `expected_minutes`, `cognitive_load`, `wait_minutes`

Dropping `content` from task sync fields is a known data-loss class.

## Offline command receipt identity (2026-11-28)

`public.sync_command_log.command_digest` is a nullable SHA-256 digest of a versioned business-command identity. It is nullable by design so historical receipts are not silently reinterpreted: a NULL digest produces `reconciliation-pending` rather than an acknowledgement. The identity is reconstructed from the retained envelope and owner and excludes deployment/transport metadata, allowing a legitimate retry after a deployment change while rejecting entity, command, intent, patch, clock, or owner drift.

The owner-scoped `sync_apply_offline_command(jsonb)` and `sync_get_offline_command_status(jsonb)` RPCs return the identity/digest when available. `sync_command_log` remains forced-RLS and capability-gated; the command transport is not enabled merely by adding this column.

The focus/routine upsert forward migration adds no entity columns. It changes only the conflict-update owner predicate and zero-row rejection in `sync_upsert_focus_session(jsonb)` and `sync_upsert_routine_task(jsonb)`.

## Attachment upload retry safety (2026-11-28)

A signed-URL generation failure after Storage upload does not issue an immediate hard delete. The durable attachment-upload intent retains the owner/project/task/attachment path for retry; this prevents a stale cleanup request from deleting an object reused by a later successful retry. Hard deletion remains an explicit cleanup/outbox path and still requires owner-scoped path validation.


## Attachment cleanup checkpoint semantics (2026-11-29)

The cleanup Edge Function treats cleanup_logs checkpoint persistence as required maintenance state. If the checkpoint insert fails, the function returns 503 and does not report a successful scan/cursor advance; this prevents a silent cursor stall after the first page. Storage deletion remains claim-token guarded and retryable.

## Attachment storage generations (2026-11-29)

`Attachment.storageGeneration` identifies one immutable Storage object incarnation while the attachment entity ID remains stable. New uploads, retries, imports, and restores persist one UUID generation before uploading and reuse it for every replay. A restore uploads to the new generation before publishing active metadata; it never reactivates the retired object path. Legacy attachments without this field continue to resolve to the legacy `{attachmentId}.{ext}` path. Cleanup and purge receipts carry the exact generation-bound path, so an old worker cannot delete a later restored upload. Export and backup round trips preserve the field, while legacy payloads remain readable.

## Attachment storage generations (2026-11-29)

`Attachment.storageGeneration` identifies one immutable Storage object incarnation while the attachment entity ID remains stable. New uploads, retries, imports, and restores persist one UUID generation before uploading and reuse it for every replay. A restore uploads to the new generation before publishing active metadata; it never reactivates the retired object path. Legacy attachments without this field continue to resolve to the legacy `{attachmentId}.{ext}` path. Cleanup and purge receipts carry the exact generation-bound path, so an old worker cannot delete a later restored upload. Export and backup round trips preserve the field, while legacy payloads remain readable.

## Focus conflict archive records (2026-11-29)

Owner-scoped dead-letter storage now supports an independent `focus-conflict-archive:<owner>` record in the existing queue-backup IndexedDB object store. An archive entry preserves the complete `DeadLetterItem`, action/item SHA-256 digests, the exact owner/session identity, the remote Focus session readback and `readAt`, with decision `keep-remote-preserve-local`. It is not an ACK, synced receipt, or cursor advancement.

Archive and dead-letter records are changed with a compare-and-write readwrite transaction and readback. Same-identity/same-payload archive is idempotent; same identity with different payload is rejected. Owner/fence loss, transaction failure, mirror failure, or unknown readback keeps the source dead letter visible. Owner restore filters only exact archived material and never treats an unavailable archive lookup as proof that a source may be discarded.

## Widget notification identities (2026-12-29 candidate)

`public.widget_notify_events.webhook_id` remains the transport-level idempotency key and preserves the original PWA-direct or database-outbox UUID. The additive nullable `semantic_event_id` is a partial-unique cross-channel claim used only for equivalent Focus lifecycle notifications. Its current format is `widget-focus-v1:<owner>:<session>:<start|end>`; non-lifecycle events and legacy rows remain `NULL` and continue to use transport identity.

The column is compatible with the deployed Edge revision before it is populated: the new migration must be applied before the Edge writer that uses it. No historical row is rewritten, deleted, or assigned a guessed semantic key. The Android dirty-push dedupe accepts any non-empty event identity up to 256 characters, so this change does not require an APK update or a UUID-only client assumption.
