# Retired index provenance archive - 2026-12-13

This batch archives eight historical migrations that only retire unused legacy indexes. Each file keeps its original bytes and SHA-256.

The eight indexes are created and later dropped in `scripts/init-supabase.sql` (net effect: absent), and the applied migration `20261124030832_legacy_index_redundancy_retirement_apply.sql` contains the same eight `DROP INDEX IF EXISTS` statements. The successor file SHA-256 is `9759081af013d19d57b8b307ed0d7927109a5c482db3cd241b32686883e86e6c`, exactly matching the ledger `joined_lf_sha256`.

A current-catalog readback returned zero rows for all eight index names. This is catalog-absence evidence, not data or ACL equivalence, and not production proof.

Do not re-run archived files on a new project. The batch receipt is `docs/audits/2026-12-13-retired-index-archive-readback.json`.

| Original file | Target index | SHA-256 |
| --- | --- | --- |
| `20260728000400_sync_write_quarantine_user_reason_unused_index_retirement.sql` | `sync_write_quarantine_user_reason_idx` | `df3f20a89969a612c1aa160ab009edaed700e63c731cfc4f009e6806f97eaaff` |
| `20260728000500_widget_request_rate_limits_blocked_until_unused_index_retirement.sql` | `idx_widget_request_rate_limits_blocked_until` | `8a51ae63dfb043f0d47105ebd2c457b24f548fc82b764dc6fc794c7b2d74d4b9` |
| `20260728000600_widget_devices_expires_at_unused_index_retirement.sql` | `idx_widget_devices_expires_at` | `2e41906fd7fc885765ae3464915f88d364d8c0d24255faf01446933b86994eca` |
| `20260728000700_sync_operation_log_payload_digest_unused_index_retirement.sql` | `idx_sync_operation_log_payload_digest` | `d5b282465205d7cf1725e52648fc2150914a2de6e621d299a4a3d571c2ba15a7` |
| `20260728000800_sync_operation_log_entity_created_unused_index_retirement.sql` | `idx_sync_operation_log_entity_created` | `5f34817ced589e4964952df43be9a2008c3c4e282328663ffc47e99c914a78b0` |
| `20260728000900_task_change_audit_archive_project_unused_index_retirement.sql` | `task_change_audit_archive_project_id_changed_at_idx` | `5d05fed73075408ea59a6b752afa5c3acb13f653a3ca12ab08329d8f879fb674` |
| `20260728001000_task_change_audit_archive_task_unused_index_retirement.sql` | `task_change_audit_archive_task_id_changed_at_idx` | `fc22ac9e5de00389f3006906c4766a7a100f830deaf2374c3979d7a36f160228` |
| `20260728001100_task_change_audit_archive_owner_unused_index_retirement.sql` | `task_change_audit_archive_owner_id_changed_at_idx` | `2f56b71243ba2679f27b8d17452571a8449cdba496800cae0bbf38168f4b33f4` |
