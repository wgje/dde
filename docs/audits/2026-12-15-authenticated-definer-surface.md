# 2026-12-15 Authenticated SECURITY DEFINER Surface Audit

## Scope and evidence

- Production project: `fkhihclpghmmtbbywvoj`.
- Advisor check: `authenticated_security_definer_function_executable` (lint `0029`), **28 findings**, `observed_at = 2026-12-14T20:58:08.971Z`.
- Fresh production read-only confirmation (provided by root): all 28 functions have `anon_execute = false`, `public_execute = false`, and a fixed `search_path`.
- Reviewer did **not** execute production SQL. Local migrations/contracts were used only to corroborate ACL intent, call dependencies and security-definer controls.
- This document records the authenticated surface and its boundaries. It does not claim production authenticated smoke, per-function production body verification, or live RLS behavior verification.

## Complete 28-function list, grouped

### A. Client sync RPCs (18)

These are the authenticated sync API surface. The web client calls them directly through Supabase RPC; revoking `authenticated` would break sync or recovery.

| Function | Dependency / caller evidence |
|---|---|
| `sync_apply_offline_command` | Offline command replay; `20261201012000_offline_command_retryable_domain_apply.sql:546-547` revokes PUBLIC/anon and grants authenticated. |
| `sync_apply_task_structure_keep_children_v1` | Task-structure keep-children recovery; `20261211160000_task_structure_lifecycle_claims.sql:520-523` and `20261207110000_task_structure_keep_children_manifest.sql:884-887`. |
| `sync_delete_project` | Project delete sync; `20261201010000_graph_integrity_and_delete_baseline.sql:295-296` (authenticated + service_role). |
| `sync_delete_tasks` | Task delete sync; `20261211160000_task_structure_lifecycle_claims.sql:1079-1082`. |
| `sync_get_task_structure_operation_for_task_v1` | Task-structure recovery read; `20261207110000_task_structure_keep_children_manifest.sql:1392-1395`. |
| `sync_get_task_structure_operation_v1` | Task-structure recovery read; `20261207110000_task_structure_keep_children_manifest.sql:1304-1307`. |
| `sync_get_task_structure_task_only_restore_v1` | Standalone task restore read; `20261211002339_task_structure_standalone_restore.sql:413-415`. |
| `sync_increment_routine_completion` | Focus/routine completion sync; `20260615030000_sync_upsert_focus_console_rpcs.sql:503,507`; contract `sync-upsert-focus-console.contract.spec.ts`. |
| `sync_read_task_structure_members_v1` | Task-structure recovery read; `20261207110000_task_structure_keep_children_manifest.sql:1227-1230`. |
| `sync_restore_task_only_v1` | Standalone task restore; `20261211160000_task_structure_lifecycle_claims.sql:930-933`. |
| `sync_restore_task_structure_operation_v1` | Task-structure restore; `20261211160000_task_structure_lifecycle_claims.sql:737-740`. |
| `sync_upsert_blackbox_entry` | Black Box sync; `20260429080000_sync_write_protection_rpcs.sql:528` and later LWW migrations grant authenticated. |
| `sync_upsert_connection` | Connection sync; `20261211160000_task_structure_lifecycle_claims.sql:1108-1111`. |
| `sync_upsert_focus_session` | Focus session sync; `20260615030000_sync_upsert_focus_console_rpcs.sql:501,505`. |
| `sync_upsert_project` | Project sync; `20260430100000_sync_rpc_project_and_delete_coverage.sql:164`; later security reconciliation keeps authenticated. |
| `sync_upsert_routine_task` | Routine task sync; `20260615030000_sync_upsert_focus_console_rpcs.sql:502,506`. |
| `sync_upsert_task` | Task sync; `20260429080000_sync_write_protection_rpcs.sql:127-131,245`; `20261211160000_task_structure_lifecycle_claims.sql:1015-1018`. |
| `sync_upsert_user_preferences` | User preferences sync; `20260615020000_sync_upsert_user_preferences_rpc.sql:202-203`; contract `sync-upsert-user-preferences.contract.spec.ts:54-55`. |

### B. Attachment restore/retirement RPCs (4)

These are authenticated client RPCs with owner checks; they preserve attachment restore/cleanup workflows.

| Function | Dependency / caller evidence |
|---|---|
| `acquire_attachment_restore_hold` | Client pinned hold RPC (`src/services/sync-rpc-client.service.ts`); owner check `auth.role() = service_role OR auth.uid() = p_owner_id` in `20261208110000_attachment_restore_durable_holds.sql:155-159`; grant at `:344`. |
| `read_attachment_restore_hold` | Client pinned hold read; owner check in `20261213010000_attachment_restore_hold_release.sql:281-284`; grant at `:366-369`. |
| `release_attachment_restore_hold` | Client pinned hold release; owner check at `20261213010000_attachment_restore_hold_release.sql:68-72`; grant at `:249-252`. |
| `retire_attachment_objects` | Client attachment cleanup/outbox and tombstone cleanup, plus Edge shared helper; wrapper owner check at `20261129130000_attachment_object_retirement_protocol.sql:258-260`; grant at `:264-265`. Client callers include `src/services/attachment-cleanup-outbox.service.ts:367`, `src/services/attachment.service.ts:745`, `src/app/core/services/sync/tombstone-remote-cleanup.helpers.ts:42`. |

### C. RLS / Storage policy helpers (6)

These helpers are referenced by RLS or Storage policies. The authenticated grant is required for policy evaluation; moving them to `SECURITY INVOKER` or revoking `authenticated` would break the dependent policies.

| Function | Dependency / caller evidence |
|---|---|
| `attachment_object_delete_allowed` | `storage.objects` DELETE restrictive policy; `20261129130000_attachment_object_retirement_protocol.sql:347-353,367-369`; owner/path check uses `auth.uid()` and retirement table. |
| `attachment_object_upload_allowed` | `storage.objects` INSERT/UPDATE restrictive policies; `20261129130000_attachment_object_retirement_protocol.sql:335-345,360-366`; checks `auth.uid()` path prefix. |
| `connection_identity_row_visible` | Connection RLS policies; `20261207090000_connection_identity_version.sql:278-287,548-571`; explicit authenticated grant at `:298-299`. |
| `get_connection_identity_capability` | Client feature gate / connection identity capability; `20261207090000_connection_identity_version.sql:220-237`; grant at `:300`. |
| `user_has_project_access` | Many project/task/connection RLS policies; definition `20260404062520_20260404103000_projects_soft_delete_alignment.sql:42-56`; explicit authenticated grant `20260531082523_advisor_followup_rls_and_function_exposure.sql:59-62`. |
| `user_is_project_owner` | Many RLS policies; definition `20261130166000_project_owner_rls_deleted_at_convergence.sql:5-19`; explicit authenticated grant `20260531082523_advisor_followup_rls_and_function_exposure.sql:64-67`. |

## Why the authenticated grants are intentional

- `sync_*` functions are the web client's sync/recovery RPC surface. The client calls them through Supabase RPC; contracts assert `REVOKE ... FROM PUBLIC, anon` followed by `GRANT ... TO authenticated` (for example `sync-upsert-user-preferences.contract.spec.ts:54-55`).
- `acquire/read/release_attachment_restore_hold` and `retire_attachment_objects` are called by client attachment restore/cleanup paths and enforce `auth.uid()` against the supplied owner unless the caller is `service_role`.
- `attachment_object_*`, `connection_identity_row_visible`, `user_has_project_access`, and `user_is_project_owner` are referenced by RLS/Storage policies. Their authenticated execute privilege is part of policy evaluation, not an accidental direct API grant.
- The production read-only confirmation (root) shows `anon_execute = false`, `public_execute = false`, and fixed `search_path` for all 28. The remaining advisor warning is the intentional `authenticated` grant on a `SECURITY DEFINER` function, not a `PUBLIC`/`anon` exposure.

## Security-definer controls observed in local source

- Fixed `search_path` is set on the reviewed functions (for example `sync_upsert_task` at `20260429080000_sync_write_protection_rpcs.sql:127-131`; `retire_attachment_objects` at `20261129130000_attachment_object_retirement_protocol.sql:255-256`; `attachment_object_*` at `:335-348`; `connection_identity_*` at `20261207090000_connection_identity_version.sql:220-283`; `user_*` at `20260404062520...:44-47` and `20261130166000...:9-10`).
- Owner checks are present in the reviewed paths: sync RPCs use `auth.uid()` (contracts assert this for focus/preferences); attachment hold/retirement wrappers use `auth.role() = service_role OR auth.uid() = p_owner_id`; RLS helpers derive from `auth.uid()`/request headers.
- This is local-source evidence. It does not prove production bodies are drift-free.

## Explicit unverified boundaries

- No production SQL was executed by the reviewer. `pg_proc.proacl`, `proconfig`, and exact production bodies were not independently read; the ACL/search_path statement above is root-provided read-only evidence.
- Not every function body's owner check was verified in production. Local migration source is evidence of intent, not proof of deployed equality.
- No authenticated smoke test was run for any of the 28 functions.
- No complete `service_role` caller inventory was performed. Some functions also grant `service_role` for Edge/cron/cleanup paths; this audit did not verify every such caller.
- No live RLS/Storage policy behavior under production data was verified.
- No PostgREST schema-cache/role-grant readback beyond the advisor result and root confirmation was performed.
- The separate `auth_leaked_password_protection` warning remains unresolved; Auth settings were not changed.

## Minimal safe remediation

1. Do **not** revoke `EXECUTE` from `authenticated` for these 28 functions based on the advisor warning alone. Revoking would break sync, attachment restore/cleanup, or RLS/Storage policy evaluation.
2. Keep `SECURITY DEFINER` for the RLS/Storage helpers. Do not switch them to `SECURITY INVOKER` without redesigning the policies and the service-owned tables they read.
3. Keep `REVOKE ALL ... FROM PUBLIC, anon` and the explicit `GRANT EXECUTE ... TO authenticated` (plus `service_role` only where a caller requires it). The production read-only confirmation already shows `anon_execute = false` and `public_execute = false`.
4. Keep fixed `search_path` and owner checks in the security-definer bodies.
5. Treat the 28 findings as a reviewed allowlist: document the authenticated client RPC / RLS-helper rationale and accept the advisor warning. Do not use blanket revocation to clear the lint.
6. If a zero-warning advisor state is mandatory, the only safe long-term direction is to move policy-only helpers to a non-exposed schema and update policy references; client RPCs must remain authenticated, so their warning cannot be removed without changing the API architecture. This is not a minimal change.
7. If production ACL drift is later detected, use a convergence migration that only re-asserts `REVOKE PUBLIC, anon` and the intended grants; do not alter function bodies or business logic in the same change.

## Separate auth warning

`auth_leaked_password_protection` is a separate Auth configuration warning. It is unresolved in this audit. No Auth settings were changed, and it is not part of the 28 function grants.