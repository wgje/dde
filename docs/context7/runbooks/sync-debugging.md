---
title: Sync Debugging Runbook
status: canonical
audience: ai-agent, maintainer, operator
last_verified: 2026-06-09
source_paths:
  - src/app/core/services/sync/
  - src/services/sync-coordinator*.ts
  - src/services/conflict-*.ts
  - src/config/sync.config.ts
---

# Sync Debugging Runbook

Use this runbook when NanoFlow shows stale data, missing cloud changes, repeated retry items, conflicts, or unexpected offline behavior.

## First Principles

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
