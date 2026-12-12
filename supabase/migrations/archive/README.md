# supabase/migrations/archive

此目录用于归档已整合进「统一初始化脚本」的历史迁移文件。

## 为什么归档

NanoFlow 早期通过大量增量迁移逐步完善数据库对象（RLS、索引、tombstone、防复活、purge、病毒扫描、审计日志等）。

为了降低新用户部署门槛，现在推荐通过以下方式初始化：

- 在 Supabase SQL Editor 一次性执行：`scripts/init-supabase.sql`（当前 v3.9.0）

因此，原 `supabase/migrations/` 中的历史迁移文件被移动到本目录保留，便于：

- 回溯历史变更
- 对比/排查线上数据库对象差异
- 参考单个迁移的设计意图

## 当前 migrations 根目录的文件

`supabase/migrations/` 根目录现包含 2026-01 至今的活跃迁移文件（如 `20260226_add_task_planning_fields.sql`）。
这些文件用于 Supabase CLI 迁移流程（`supabase db push`），与 `init-supabase.sql` 的全量初始化互补：

- **新项目**：直接执行 `scripts/init-supabase.sql`，一次性初始化全部对象
- **已有项目升级**：通过 `supabase db push` 应用增量迁移

## 2026-03-15 归档批次

以下 12 个 Focus Console 相关迁移已整合进 `20260315200000_consolidated_focus_console_and_security.sql`：

- `20260228000000_focus_console_v3_tables.sql`
- `20260228000001_focus_console_v33_constraints.sql`
- `20260303000000_focus_console_cutover_indexes.sql`
- `20260303010000_focus_console_uuid_phase1_additive.sql`
- `20260303010001_focus_console_uuid_phase2_backfill_dualread.sql`
- `20260303010002_focus_console_uuid_phase3_cleanup.sql`
- `20260304000000_focus_console_gap_fill.sql`
- `20260304010000_focus_console_inline_blackbox_meta.sql`
- `20260305000000_focus_console_rls_hardening.sql`
- `20260306000000_routine_tasks_uuid_migration.sql`
- `20260315000000_focus_console_critical_fixes.sql`
- `20260315100000_comprehensive_security_hardening.sql`

## 注意

- 改了表/RLS/RPC/触发器/索引/视图 → 必须同步更新 `scripts/init-supabase.sql` + `npm run db:types`
- 活跃迁移文件请在 `supabase/migrations/` 根目录管理，不要放进 archive
- Archive 内的文件已全部整合进 `init-supabase.sql`，**不要对新项目重新执行**

## 2026-12-13 退役索引证据归档批次

以下 8 个纯索引退役迁移已归档到 `20261213-retired-index-provenance/`，原始字节与 SHA-256 均保留：

- `20260728000400_sync_write_quarantine_user_reason_unused_index_retirement.sql`
- `20260728000500_widget_request_rate_limits_blocked_until_unused_index_retirement.sql`
- `20260728000600_widget_devices_expires_at_unused_index_retirement.sql`
- `20260728000700_sync_operation_log_payload_digest_unused_index_retirement.sql`
- `20260728000800_sync_operation_log_entity_created_unused_index_retirement.sql`
- `20260728000900_task_change_audit_archive_project_unused_index_retirement.sql`
- `20260728001000_task_change_audit_archive_task_unused_index_retirement.sql`
- `20260728001100_task_change_audit_archive_owner_unused_index_retirement.sql`

归档依据：每个源文件只包含索引形状校验与一条 `DROP INDEX IF EXISTS`，没有 ACL 或数据写入；`scripts/init-supabase.sql` 中对应索引均为先建后删的净退役；已应用迁移 `20261124030832_legacy_index_redundancy_retirement_apply.sql` 的文件 SHA-256 `9759081af013d19d57b8b307ed0d7927109a5c482db3cd241b32686883e86e6c` 与账本 `joined_lf_sha256` 一致，并包含全部 8 条同名 drop；当前生产目录只读核对这 8 个索引均为 0 行。

归档后这些文件不再作为待应用迁移扫描；不要对新项目重新执行。批次回执见 `docs/audits/2026-12-13-retired-index-archive-readback.json`。
## 2026-12-13 superseded source provenance batch

13 historical sources whose final object state is covered by applied successors are archived under
`20261213-superseded-source-provenance/` with original bytes and SHA-256 preserved. Documented
ACL/backfill/lock deltas apply. The batch includes seven concurrent-index sources superseded by the transactional `20261124030751`, the
operation-id/owner-policy sources superseded by `20261124034105`, the widget fanout source
superseded by `20261201060736`, the cron cleanup source superseded by `20261201060706`, and the
task created-at source covered by the baseline default plus `20261124035323`.

`20260716002300_bounded_project_head_keyset_rpc.sql` is intentionally not archived: it has no
ledger row and remains an unapplied local source (4006 bytes, MD5
`369748b6767a274a135c806aeac14ef9`) among the 77 unmatched sources. Separately,
`20261127081154_restore_project_head_keyset_rpc.sql` is applied, but its local 4230-byte file
(MD5 `701679237b5401fb6f1be563586dd562`) does not match the applied 3841-byte statement
(MD5 `c1a1adf0a699d87cae605c47670d726d`); that is a separate provenance mismatch, not an alias
of `20260716002300`. Do not use semantic similarity to bypass either record.

The migration gate moved from 90 to 77 unmatched sources and remains `PRODUCTION_GATE_HOLD`.
Receipt: `docs/audits/2026-12-13-superseded-source-archive-readback.json`.