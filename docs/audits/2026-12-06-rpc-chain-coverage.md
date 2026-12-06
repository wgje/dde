# Sync RPC / RLS Chain Coverage Audit — 2026-12-06

## Scope and evidence boundary

- Read-only against production Supabase project `fkhihclpghmmtbbywvoj` (confirmed via `get_project_url`). No production DDL, business RPC execution, queue replay, row mutation, or payload/user-data read was performed. `productionWrites=0`, `productionProof=false`.
- Repo source target: dirty `D:\Code\dde` at `c60e1e07c2fbe16a9393185110f6040695323221` (branch `codex/ng0600-reactive-hydration-20261126`), plus the clean review tree `D:\Code\dde-review-20261205` where the 2026-12-01 catalogue lives. DDE's direct CodeGraph is bound to `D:\Code\dde`; code mappings below are from that index unless marked otherwise. This task only claims/writes the lease on this report.
- Live evidence: `tmp/logic-chain-live-catalog-20261206.json` (catalog counts, 8 core RPC body MD5s, observedAt 2026-12-05T17:00:46Z) plus fresh read-only `execute_sql` catalogue queries over `pg_proc`, `pg_policy`, `pg_class`, `pg_trigger`, `information_schema`, and `supabase_migrations.schema_migrations`.
- `docs/audits/2026-11-28-database-chain-audit.md` is used only as historical context. Its differences (40 vs 42 tables; TRUNCATE-granted core tables) are superseded by the 2026-12-05 catalogue, which reports 42 public tables, RLS on all, `authenticatedTruncate=0`, `invalidIndexes=0`, `unvalidatedConstraints=0`.

Reachability caveat: the task-upsert and delete gaps below are live on the normal (RPC) paths. The offline command-envelope defect additionally requires `OFFLINE_COMMAND_CAPTURE_V1` to be enabled (default false).

## Method

1. Exact call sites from CodeGraph/`rg`: `SyncRpcClientService.invokeRpc` with a closed `SyncRpcName` allowlist (13 names), plus direct literal `.rpc()` sites (probes, tombstone batch read, server time, `sync_check_protocol`, `sync_pull_offline_projections`).
2. Live function signatures/ACL/`prosecdef`/`search_path`/body MD5 read from `pg_proc`; source bodies matched after CRLF->LF normalisation against every migration + `scripts/init-supabase.sql` in the dirty tree and the review tree.
3. RLS/policies/grants/triggers read from `pg_policy`, `pg_class`, `pg_trigger`; no row data read.
4. Test mapping from contract specs under `src/tests/contracts/` and focused specs under `src/app/core/services/sync/` and `src/services/`.

## Reachability summary

- Client transport is the closed allowlist in `src/services/sync-rpc-client.service.ts` (`SYNC_RPC_NAMES`). All 13 names exist in production and are `authenticated`-executable, `anon`-non-executable.
- Live function body hash for `sync_apply_offline_command` and `sync_increment_routine_completion` matches a reviewed source body exactly; `sync_upsert_task`, `sync_upsert_focus_session`, `sync_upsert_routine_task`, and `sync_upsert_user_preferences` only match `scripts/init-supabase.sql` (fresh-init), not a forward migration in the dirty tree.
- `sync_upsert_project`, `sync_upsert_connection`, `sync_upsert_blackbox_entry`, `sync_delete_tasks` public wrappers match the reviewed replay-digest wrappers; the private `__unguarded_20260628` helpers match the reviewed postimages for project/connection/blackbox but the live `sync_delete_tasks__unguarded_20260628` matches only `init-supabase.sql` (not a forward-migration postimage).

## Live RPC catalogue (selected, read-only)

Signatures: every core sync RPC is `(payload jsonb) returns jsonb`, `SECURITY DEFINER`, owner `postgres`, no `anon`/`PUBLIC` EXECUTE, `authenticated` EXECUTE; `search_path` includes `pg_catalog, public, extensions, pg_temp` (except helpers with narrower reviewed paths).

| RPC | live body md5 | ACL (auth/svc) | notes |
|---|---|---|---|
| sync_upsert_task | e9362d1b5bfa8e83489a0b81f694dc4f | X / - | matches init only |
| sync_upsert_task__unguarded_20260628 | a663e46d0e8fe0e3133b192c8e63ac0f | - / - | equals reviewed pre-boundary body; 20261205060000 boundary not in ledger |
| sync_upsert_project | 466d7ce9bba96fc9ee2bba6adc4679b0 | X / X | replay-digest wrapper |
| sync_upsert_project__unguarded_20260628 | 5764a6bcb748ff7f70546fbcefa64873 | - / - | reviewed stale-noop postimage |
| sync_upsert_connection | cb9c4fc4efffa24ff62fd37972697c45 | X / X | replay-digest wrapper |
| sync_upsert_connection__unguarded_20260628 | fdcb737166c84f502f2a1f4c551bd8f2 | - / - | reviewed stale fail-closed postimage |
| sync_delete_tasks | 003542d1c8f835c8f8f02529b7900cf6 | X / X | replay+bounded wrapper |
| sync_delete_tasks__unguarded_20260628 | a4709f70276ceab3d954e656a552bc12 | - / - | equals reviewed CAS postimage hash; no literal body in dirty-tree migration |
| sync_delete_project | 973e5b36c3d77b35ab832361c950b5b5 | X / X | replay wrapper |
| sync_delete_project__unguarded_20260628 | 68a78511151e785b4777b25554b9b5bc | - / - | CAS baseline + soft_delete_project path |
| sync_apply_offline_command | d82b8c21348a4b2a9d63e58c657a6afa | X / X | reviewed `20261201012000` |
| sync_upsert_focus_session | e4d3b628b8b6cde57b36f73edd9bd7c7 | X / X | matches init only |
| sync_upsert_routine_task | 98f34e7abe6b655c396803aa7a1f22b3 | X / X | matches init only |
| sync_upsert_user_preferences | e5c76546b7ee44482286ef677ab17237 | X / X | matches init only |
| sync_increment_routine_completion | 82ab96dfd0a643722b4f6716f887bf7c | X / - | reviewed `20261123115247` |
| sync_upsert_blackbox_entry | f833e368b59a9268b13dd6443e9e692a | X / X | replay wrapper; `__unguarded` 28b76f9c1c521c0ab35801f0ccc1ac21 |
| sync_check_protocol | ed0828b0f0fd7222db0e9dd2ccf3f48f | X / - | SECURITY INVOKER |
| sync_pull_offline_projections | 26842856b12197e144e6dde5328cce68 | X / - | SECURITY INVOKER, reads `sync_command_projection` |
| sync_get_offline_command_status | a4d42dee11b42c5b013262fc0078af4b | X / X | SECURITY INVOKER; reviewed status body |

## Chain-by-chain coverage

Status legend: **CLOSED** = source + live body + ACL + entry validation + tests mapped; **SOURCE-DB-DRIFT** = live body has no reviewed forward-migration postimage receipt (fresh-init only); **DEFECT** = deterministic semantic gap between client/replay contract and live DB behaviour; **NOT-REACHABLE** = version present but no live client path.

### 1. sync_upsert_task — CLOSED (entry) / drift on helper receipt
- Source: `SyncRpcClientService.upsertTask` (allowlist line 108/123, call 293) → `TaskSyncPushService.pushTaskViaSyncRpc`; offline replay via `OfflineSyncCommandReplayAdapter.taskUpsert` (envelope path) and legacy `pushTask`.
- Live: wrapper md5 `e936…` is the write-intent guard (advisory lock, replay resolve, write-intent quarantine, changed_fields overlay). Helper md5 `a663…` is the reviewed pre-boundary body.
- Entry validation confirmed live: owner check `projects.owner_id = auth.uid() AND deleted_at IS NULL` (`FOR SHARE NOWAIT`), existing-row project/owner check, protocol fence, `sync_mode` (live `normal`), `sync_extract_local_updated`/base_updated_at, skew grace 1s, per-intent field preservation in `batch_upsert_tasks`, `task_content_type_invalid` reconciliation-pending, payload/replay digest, advisory entity + operation locks via `sync_resolve_operation_replay`.
- RLS/triggers: `tasks` RLS on, auth SELECT/INSERT/UPDATE, no DELETE. Live task triggers are `trg_prevent_tombstoned_task_writes`, `trg_validate_task_data`, `trg_cascade_soft_delete_connections`, `trg_task_change_audit_update/delete`, `trg_data_safety_freeze_tasks`, `guard_retired_task_attachment_paths`, `set_task_completed_at`, `update_tasks_updated_at`, `widget_notify_task_change`. There is **no** soft-delete resurrection trigger on `tasks` (that trigger exists on `connections`/`black_box_entries`).
- Tests: `task-sync-operations-rpc-upsert.spec-helpers.ts`, `task-sync-push.service.spec.ts`, `sync-upsert-task-*.contract.spec.ts`, `task-sync-operations-delete-rpc*` for delete interplay.
- Gap (P1): the live preimage matches the reviewed body **before** `20261205060000_task_delete_boundary.sql`; that migration is absent from production ledger (`has_task_delete_boundary=false`). Two consequences: (a) purged/tombstoned tasks are not returned as a durable `remote-newer` receipt by task id — only `trg_prevent_tombstoned_task_writes` blocks those rows; (b) **soft-deleted** tasks have no tombstone and no resurrection trigger, so a `task_full_upsert` with `deletedAt` NULL that is not older than the soft delete by more than the 1s grace (concurrent or clock-skewed write, e.g. another device) passes the stale check and resets `deleted_at` to NULL via `batch_upsert_tasks`. The reviewed boundary exists specifically to allow only `task_soft_delete` + `deletedAt` NULL to restore. Do not claim the task upsert/delete chain closed.

### 2. sync_upsert_project — CLOSED
- Source: `upsertProject` (allowlist 111/126; call 342) from project push and offline envelope replay.
- Live: wrapper `466d7ce9…` replay-resolve + delegate to `sync_upsert_project__unguarded_20260628` (`5764a6bc…`, reviewed stale-noop postimage; has `v_is_stale`, base_updated_at, owner/active-project gate, advisory lock).
- Entry validation: missing operation/project => unauthorized; project row locked `FOR UPDATE`; owner mismatch => `project_not_owned`; missing baseline => `missing_base_updated_at`; CAS mismatch => `cas_mismatch`; stale => `remote-newer` + persisted result; applied returns `updated_at`.
- RLS: `projects` owner-only SELECT/INSERT/UPDATE, no DELETE; confirmed live. No `project_tombstones` table exists (`project_tombstones` regclass null; 0 matching tables), so project deletion is soft-delete + owner-scoped visibility, not tombstone-exported. That matches `sync_delete_project` design.
- Tests: `sync-upsert-stale-write-protection.contract.spec.ts`, `sync-delete-project-missing-baseline-guard.contract.spec.ts`, project spec helpers.

### 3. sync_upsert_connection — CLOSED
- Source: `upsertConnection` (allowlist 109/124; call 310); REST fallback lives in `ConnectionRestPersistenceService` but only reachable through `ConnectionRestConflictRecoveryService` for CAS recovery.
- Live: wrapper `cb9c4fc4…`; private `fdcb737166…` reviewed postimage. Entry validation: active project+owner gate (`p.deleted_at IS NULL`), source/target task active checks, same-project FK constraints, same-id and endpoint tombstones => `remote-newer` receipts, stale `v_is_stale` preserve existing endpoints/deleted_at, advisory lock.
- RLS: `connections` RLS on with `*_optimized` policies using `user_is_project_owner`; auth SELECT/INSERT/UPDATE/DELETE. Live catalogue recorded that these older helper-based policies remain (the statement-initplan migrations are not assumed applied). FK `connections_source_project_fkey`/`connections_target_project_fkey` exist.
- Tests: `connection-sync-rpc-result-handler.service.spec.ts`, `connection-sync-rpc-upsert.spec-helpers.ts`, `connection-sync-operations.service.spec.ts`.
- Note: REST recovery is live-reachable and constrained to UPDATE ... eq(updated_at) CAS / INSERT; it is not a general legacy fallback for normal connection writes.

### 4. sync_delete_tasks — DEFECT (offline-command replay, feature-gated) / CLOSED (direct batch path)

Reachability caveat: the envelope/domain-apply path is installed only when FEATURE_FLAGS.OFFLINE_COMMAND_CAPTURE_V1 is on. It is readRuntimeBooleanFlag(OFFLINE_COMMAND_CAPTURE_V1, false) at src/config/feature-flags.config.ts:109, and no environment or .env override was found in this tree. The defect is therefore latent by default and becomes live when the flag is enabled: P1-if-enabled, not a confirmed active production loss.
- Direct path: `TaskSyncDeleteService` → `deleteTasks({ baseUpdatedAtMap: buildTaskDeleteBaseUpdatedAtMap(...) })`; wrapper `003542d1…` bounds <=100 ids and delegates to `a4709f…`; per-id baseline finite/parse check, skipped_ids, soft UPDATE or `purge_tasks_v3`, attachment_paths, protocol/owner gates, replay wrapper persisted result. Tests cover skip/stale/queue behavior.
- **Confirmed defect**: `sync_apply_command_domain_tables` (live md5 `154324450286d264ddce4a52c4d2c97b`) calls `sync_delete_tasks` with `'base_updated_at', NEW.base_updated_at` but **not** `'base_updated_at_map'`. The delete helper treats a missing/non-object map as “skip every task”: it returns `applied` with `deleted_count=0`, `skipped_ids=[entity_id]`. It does not error, so domain apply records `applied`, `appliedToDomainTables=true`, and the offline command is acked (client `createOfflineSyncCommandEnvelopeDispatcher` requires only `appliedToDomainTables===true` and `domainApplyStatus in (applied,idempotent-replay)`).
  Net effect: an offline `task.delete`/`task.permanently_delete` that goes through the envelope+domain-apply path is acknowledged as applied while the row is not deleted. The client-side command is no longer pending; the direct `retryQueueItemToOfflineCommand` path (legacy) is unaffected because `TaskSyncDeleteService` adds the per-task map, but the command-envelope path loses the delete.
  Evidence: `pg_proc` body of `sync_apply_command_domain_tables` (lines around `sync_delete_tasks(jsonb_build_object(... 'base_updated_at', NEW.base_updated_at ...))`); `pg_proc` body of `sync_delete_tasks__unguarded_20260628` (base_map null => `v_skipped := v_task_ids`; `IF array_length(v_task_ids,1) IS NULL` returns `applied`/`deleted_count 0`/`skipped_ids`); client ack condition in `offline-sync-command-replay-adapter.ts:139-147`; wiring at `offline-sync-owner-capture-coordinator.service.ts:80`.
  `sync_get_offline_command_status` does return the full nested `domainApplyResult` (which contains `skipped_ids`/`deleted_count`), but the client gate only reads `appliedToDomainTables` and `domainApplyStatus`, so the ack still cannot be distinguished in practice; `SyncRpcClientService.parseRpcResult` also only lifts top-level `skipped_ids`.
  Recommended fix (next worker, not done here): in `sync_apply_command_domain_tables`, build a one-entry `base_updated_at_map` from `NEW.base_updated_at` (or from the entity patch’s task updated_at if present), and treat `status=applied AND deleted_count=0 AND skipped_ids contains entity_id` as a non-success domain result (e.g. `stale-payload`/`reconciliation-pending`) so the command is not acked. Add a contract test binding the live function body/preimage and the JSON keys passed for task delete.
- Empty/missing project_id: `sync_apply_command_domain_tables` falls back to `NULLIF(..., '')`; if both envelope and patch lack project id, `sync_delete_tasks` hits the required-fields guard (unauthorized) and is not acked. That path is safe.
- Helper receipt drift: live `a4709f…` matches `init-supabase.sql` only; the reviewed `20261201031000` CAS postimage expects the same MD5, so this is a receipt/source-chain gap, not a distinct live body mismatch. Flag for migration-ledger reconciliation.

### 5. sync_delete_project — CLOSED
- Source: `ProjectDeleteCoordinatorService` → `deleteProject`; legacy `soft_delete_project` is deliberately not called when sync RPC unavailable (client keeps local delete pending).
- Live: wrapper `973e5b36…`; private `68a78511…` (reviewed CAS postimage). Entry: missing fields => unauthorized; project locked `FOR UPDATE`; missing row => applied/deleted_count 0; owner mismatch => project_not_owned; missing/invalid base => `remote-newer`; CAS mismatch => `cas_mismatch`; otherwise `soft_delete_project` (soft-deletes tasks/connections, writes task/connection tombstones and a refreshed project `updated_at`), result persisted.
- RLS: `projects` owner-only; task/connection tombstones auth SELECT/INSERT, no UPDATE/DELETE; `soft_delete_project` is not authenticated-executable (live auth_exec=false).
- Tests: `sync-delete-project-missing-baseline-guard.contract.spec.ts`, project delete spec helpers.

### 6. sync_apply_offline_command — CLOSED (ingest) except delete consequence above
- Source: `SyncRpcClientService.applyOfflineCommand` (call 503); wired via envelope dispatchers with `command-envelope-v1` + `domain-apply-v1` capability gate (live capabilities present).
- Live body `d82b8c21…` exactly matches reviewed `20261201012000`; SECURITY DEFINER, auth-only. Validates envelope shape, operation id, ownerUserId equality, fieldVersions/logicalClock, capability, stored command identity/digest; persists `sync_command_log`; domain apply is an AFTER trigger (`zzz_sync_command_domain_apply`) calling `sync_apply_command_domain_tables` (service_role only, auth cannot execute directly).
- Retry/fencing: `sync_retry_offline_command_domain` uses digest/identity, attempt cap 8, `domain_retry_generation`; live matches reviewed body hash `f3b5762d…`.
- Tests: `offline-command-ingest-pull.contract.spec.ts`, `offline-command-domain-apply.contract.spec.ts`, `offline-sync-command-replay-adapter.spec.ts`, `offline-sync-command-replay-processor.spec.ts`.
- Gap: the contract test only asserts the migration contains the nested RPC names; it does not assert the task-delete payload includes `base_updated_at_map`, which is exactly why the defect above was not caught.

### 7. Focus / routine / preferences
- `sync_upsert_focus_session` — CLOSED semantics, SOURCE-DB-DRIFT receipt. Live `e4d3b628…` matches init only; it is the reviewed business-guard body (owner match, atomic conflict `WHERE sessions.user_id = v_user`, RETURNING zero-row => unauthorized, replay/digest, protocol fence, advisory locks, `sync_operation_log`). Live has `focus_owner_predicate` and no `remote-newer` branch → no LWW stale receipt for focus sessions (insert/update only; replays whole record). Tests: `sync-upsert-focus-console.contract.spec.ts`, focus-console sync specs. `sync_replay_identity_convergence` preimage allows `8aa84012…`, not the live `e4d3b6…`; re-running its gate would reject the live body, and the live body is neither the preimage nor the slim wrapper postimage. The identity checks still run through `sync_resolve_operation_replay`, but body/receipt parity is unproven and must be reconciled.
- `sync_upsert_routine_task` — same shape: live `98f34e7a…` matches init only; atomic owner predicate present; tests `sync-upsert-focus-console.contract.spec.ts`. Preimage allowlist `c0907bd7…`, so same post-convergence drift.
- `sync_upsert_user_preferences` — live `e5c76546…` matches init only; has `base_updated_at`, owner check, `remote-newer` (LWW), replay/digest, advisory lock, `sync_operation_log`. Preimage allowlist `3c402311…` does not contain live body; same drift pattern. Reads via `user_preferences` SELECT own-row; writes only RPC.
- `sync_increment_routine_completion` — CLOSED. Wrapper `82ab96df…` matches reviewed restore; private `sync_increment_routine_completion__unguarded_20260628` live = reviewed `20261205032000` body (event identity conflict, immutable event id, daily count ON CONFLICT, per-user advisory lock). ACL: authenticated yes, service_role **no** (reviewed/expected). Tests: `sync-upsert-focus-console.contract.spec.ts` (payload digest), routine completion specs.
- `sync_upsert_blackbox_entry` — CLOSED bystander in this audit: wrapper + reviewed `__unguarded` 28b76f9c…; auth+svc exec; not part of the core 8 but shares the pattern.

## RLS / grants evidence (selected)

- All 42 public tables RLS enabled; live catalogue reports `authenticatedTruncate=0`, `invalidIndexes=0`, `unvalidatedConstraints=0`.
- `authenticated` DML: tasks SELECT/INSERT/UPDATE (no DELETE); projects SELECT/INSERT/UPDATE (no DELETE); connections SELECT/INSERT/UPDATE/DELETE; task/connection tombstones SELECT/INSERT only (no UPDATE/DELETE); focus_sessions SELECT/INSERT/UPDATE/DELETE; routine_tasks SELECT/INSERT/UPDATE/DELETE; routine_completions SELECT only; user_preferences SELECT/INSERT/UPDATE/DELETE; black_box_entries SELECT/INSERT/UPDATE/DELETE; sync_operation_log SELECT only; sync_command_log/sync_command_domain_apply_log SELECT only.
- `anon` has no SELECT/INSERT/UPDATE/DELETE on any surveyed core table; no function in the core 10 grants `anon` EXECUTE.
- Helpers: `soft_delete_project` authenticated_exec=false; `purge_tasks*` authenticated_exec=false; `retire_attachment_objects` authenticated+service; `claim/complete/fail_attachment_cleanup_job` service_role only, attachment tables have no authenticated DML.
- Policies: tasks/connections still use `*_optimized` + `user_is_project_owner`; `task_tombstones`/`connection_tombstones` use `user_is_project_owner`; focus/routine/preferences are `auth.uid() = user_id`; projects owner-only. This matches the 2026-12-05 catalogue `currentFunctionFindings`; do not treat the newer statement-initplan policies as applied.

## Attachment / tombstone reachability

- Attachment cleanup: `retire_attachment_objects` (auth+svc) validates owner/prefix/object_path shape, refuses referenced objects, writes durable `attachment_object_retirements` receipt; cleanup job claim/complete/fail are service_role-only. Client attachment metadata rides inside task `attachments` JSONB; there is no separate attachment sync RPC in the closed sync allowlist. Offline `attachment.*` commands are intentionally quarantined per `OFFLINE_SYNC_INTENTIONALLY_QUARANTINED_COMMANDS`.
- Tombstones: `task_tombstones` written by `soft_delete_project`, `purge_tasks_v2/v3`, and triggers; read via REST `.from('task_tombstones')` (tombstone service / push pre-check) and `batch_get_tombstones` (SECURITY INVOKER, auth only, 100-project bound). `connection_tombstones` written by `record_connection_tombstone` trigger and project delete; read via REST + `batch_get_tombstones`. No `project_tombstones` table exists.
- `batch_get_tombstones` includes only project_id/task_id/deleted_at and project_id/connection_id — no deleted_by/payload; owner-scoped by project join.

## Test mapping and uncovered states

Covered: direct task upsert/delete/project/connection paths; offline ingest/status/retry; focus/routine/preferences contract shapes; tombstone/probe direct RPCs; replay digest/payload contracts; bounded input contracts.
Not covered / UNKNOWN:
- No test asserts `sync_apply_command_domain_tables` passes `base_updated_at_map` for `task.delete`/`task.permanently_delete` (the confirmed defect).
- No live-body contract test binds the current `sync_upsert_task`/focus/routine/preferences hashes to a forward-migration postimage (they only match fresh init), so schema drift is detectable only by this audit, not by CI.
- No production log/query attribution was read; no conclusion about real caller volume or recent delete losses. The defect is contract-level and does not require payload reads.
- `pg_stat_statements`/cron attribution not re-read here; prior audit's performance figures are stale by definition.
- RLS statement-initplan policies, `project_tombstones`, and any attachment storage object lifecycle beyond function contracts are not proven by this read-only pass.

## Priority fixes for next worker (design only, not applied)

1. P1-if-enabled data-loss: fix `sync_apply_command_domain_tables` task-delete payload to include a one-task `base_updated_at_map`, and treat `applied` + `deleted_count=0` + `skipped_ids` for the entity as non-success. Add a domain-apply contract test. Latent while `OFFLINE_COMMAND_CAPTURE_V1=false`; must be fixed before enabling it.
2. P1 drift: generate a forward migration whose preimage gate accepts the current live focus/routine/preferences/task/delete-tasks bodies (or prove them equivalent to the reviewed postimages) and records ledger evidence; do not replay historical migrations wholesale. Task upsert soft-delete resurrection (live boundary absent) is a normal-path P1 and should be addressed in the same forward design.
3. P2: reconcile `20261205060000_task_delete_boundary` absence — either apply a reviewed forward equivalent or explicitly accept trigger-only protection and adjust client expectations. Do not claim durable tombstone receipt until applied/readback.
4. P2: add CI assertion for the nested domain-apply task delete payload and for live-body hash parity; current contract tests are shape-only.
5. P3: keep `productionProof=false`; owner decision required before any production RPC write, deployment, or queue replay.

## Queries used (read-only)

- `pg_proc` signature/owner/`prosecdef`/`proconfig`/ACL/`md5(prosrc)` for the 14 sync/read functions.
- `pg_policy` for tasks/projects/connections/tombstones/focus/routine/preferences/attachments.
- `pg_class`+`pg_trigger` for RLS, DML grants, triggers on surveyed tables.
- `supabase_migrations.schema_migrations` head/selected versions.
- `sync_protocol_state` capability/min-version row; `data_safety_flags.sync_mode` (`normal`).
- Body-text pattern queries against `sync_apply_command_domain_tables`, `sync_delete_tasks__unguarded_20260628`, `sync_upsert_task__unguarded_20260628`, `sync_upsert_project__unguarded_20260628`, `sync_upsert_connection__unguarded_20260628`, `sync_delete_project__unguarded_20260628`.

## Remaining / holds

- UNKNOWN: production runtime configuration of `OFFLINE_COMMAND_CAPTURE_V1` (feature flag is client-side; this audit only read source/default, not deployed bundle or per-user runtime).

- `productionWrites=0`, `productionProof=false`, no release. Attachment object lifecycle and soft-delete-vs-restore concurrency remain unproven here.
- The dirty worktree has many unrelated modified/untracked files; this task added only this report and released its lease. No stage/commit/push.
