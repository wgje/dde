# Release convergence registration — 2026-12-07

## Status

- Worktree: `D:\Code\dde-release-20261206`, branch `codex/workspace-root-release-20261206`.
- `releaseStatus = PARTIAL_NOT_DEPLOYED`. `productionProof = false`; `productionWrites = 0`; no Git write was performed by this agent.
- The worktree intentionally contains staged and unstaged work from the integration task. Clearing it requires a reviewed commit/push or an owner-approved reset; no reset/clean is used to manufacture a clean tree.

## Landed in this agent's write set and verified green

| Area | File | Evidence |
|---|---|---|
| Local mutation journal schema, planner, retirement, auth guard | `src/services/queue-backup-local-mutation-journal.ts` | new file |
| Journal service: prepare, seal, full-wipe retirement | `src/services/queue-backup.service.ts` | `queue-backup.service.spec.ts` 117/117 |
| Auth A-B-A guard before/inside/after queue write | `src/services/queue-backup.service.ts` + journal spec | journal spec 15/15 (gates 0/1/2/3) |
| DataSafety restore retires prepared journal | `src/services/data-safety-indexeddb-action-queue-local-state.ts` | 117/117 incl. late-token rejection case |
| DataSafety adapter matrix | `data-safety-indexeddb-adapter.spec.ts` | 84/84 |
| Task recorder unchanged behaviour | `task-record-tracking*.spec.ts` | 53/53 |
| Scale measurement harness (not a default spec) | `scripts/measurements/queue-backup-local-mutation-journal.scale.spec.ts` | 100 and 500 edits pass; 1000 OOM |

`npx tsc --noEmit` exit 0 after every change.

## Measured write amplification (real fake-IDB, bounded hot row)

| Edits | hot window | history rows | hot bytes | IDB puts | puts/edit | elapsed |
|---|---|---|---|---|---|---|
| 100 | 64 | 100 | 105,677 | 1,200 | 12.00 | 401 ms |
| 500 | 64 | 500 | 106,060 | 6,000 | 12.00 | 3,943 ms |
| 1000 | 64 | 1000 | 106,062 | — | 12.00 | 8,398 ms (steady-state case) |

The owner record keeps only the newest 64 entries; all history remains row-backed and exportable. The full scale matrix (12/12) passed with `scripts/measurements/vitest.scale.config.mts`, including a 1000-edit steady-state case.

## Recorder wiring status

`TaskRecordTrackingService.runRecordAndUpdateDurably` now calls `commitLocalMutationDurablyForOwner` in the order `reserve snapshot -> prepare journal -> commit snapshot -> seal -> publish UI/undo` (see `src/services/task-record-tracking.service.ts:393-520`). A failed or blocked commit returns without publishing the UI. This supersedes the earlier "NOT wired" note.

## Open, non-negotiable before release

1. Full default test matrix, lint, demo-preview coverage and strict production build must pass on the exact candidate bytes.
2. Supabase migration `20261207090000_connection_identity_version.sql` is a reviewed candidate, not applied. Owner-floor SQL sandbox passed 11/11; real PostgREST HTTP and production readback remain HOLD.
3. Supabase migration `20261206070000_task_structure_revision.sql` remains untracked/unapplied; production migration parity is not established.
4. Cloudflare production deploy requires `workflow_dispatch` on `main` with `deploy=true`; `version.json` gitSha must equal the deployed commit.
5. Owner approval is required before stage/commit/push; this agent has not performed a Git write.

`productionProof=false`; `productionWrites=0`; `POSTGREST_HTTP=UNVERIFIED`; `releaseStatus=PARTIAL_NOT_DEPLOYED`.
