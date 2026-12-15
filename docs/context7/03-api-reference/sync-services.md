---
title: Sync Services API Reference
status: canonical
audience: ai-agent, maintainer
last_verified: 2026-12-15
source_paths:
  - src/app/core/services/sync/
  - src/services/sync-coordinator*.ts
---

# Sync Services API Reference

## Service Groups

| Group | API responsibility |
| --- | --- |
| project list/detail | load project metadata and full project payloads |
| project push/save | push project rows and child entities |
| task sync | query, map, push, delete, position, stale result handling |
| connection sync | query, push, delete, tombstone handling |
| retry queue | enqueue, store, process, retry, capacity, circuit state |
| cursor | persist and advance sync watermarks |
| polling/realtime | active/idle cloud refresh |
| coordinator | application-level sync orchestration |

## RetryQueue completion contract

`RetryQueueService.processQueue()` and `processQueueSlice()` return a
`RetryQueueSliceResult`; callers must not treat a resolved promise as proof
that cloud writes succeeded.

| Field | Meaning |
| --- | --- |
| `processed` | items examined or terminally handled in this slice, including expired/terminal cleanup; not proof of a synced write |
| `remoteSuccessCount` | remote writes that were also durably settled locally; this is the only field safe for “synced” user messaging |
| `remaining` | durable items still waiting after the slice |
| `completed` | this slice reached a normal stop point; `remaining > 0` still means work is pending |
| `earlyReturnReason` | gate that stopped the slice before it consumed the queue |
| `blocked` | pending item ids grouped by blocker, with entity/operation/retry metadata |

Manual-sync UI must render `earlyReturnReason` or `blocked.byReason` instead
of a generic success toast. A settle failure is not a success: if processed
item removal cannot be durably confirmed, `remoteSuccessCount` stays zero and
the item remains in `remaining`. Unknown outcomes remain blocked through
`reconciliation-pending` and are never replayed merely because a button was
clicked.

## Required Behaviors

- Use `supabaseErrorToError()` for Supabase errors.
- Preserve `content` in task queries.
- Use tombstones for deletes.
- Keep failed writes recoverable.
- Keep local-first UI behavior.

## Where To Look

| Need | Path |
| --- | --- |
| project freshness | `project-push.service.ts` |
| full project load | `project-detail-loader.service.ts` |
| cloud project list | `project-cloud-list.service.ts` |
| task mapper | `task-row.mapper.ts` |
| retry storage | `retry-queue-storage.service.ts` |
| retry runner | `retry-queue-runner.service.ts` |
| sync cursor | `project-sync-cursor.service.ts` |
| active project refresh | `sync-coordinator-project-refresh.service.ts` |

