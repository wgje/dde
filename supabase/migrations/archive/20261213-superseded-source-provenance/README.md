# 2026-12-13 superseded source provenance

This directory preserves 13 historical migration sources whose final object state is covered by applied successor migrations; documented ACL/backfill/lock deltas apply. The files are byte-identical to the versions removed from the active migration root.

| Source | Applied successor evidence |
| --- | --- |
| `20260504152000_external_source_links_lowercase_block_ids.sql` | `20261210014438` / local `20261210100000_external_source_links_lowercase_constraint_repair.sql`: stronger preflight and the same final lowercase target/uri constraints |
| `20260629031500_external_source_links_operation_id.sql` | `20261124034105_external_source_link_operation_identity_convergence.sql`: same column, unique index and comment |
| `20260715018800_external_source_links_id_cursor_index.sql` | `20261124030751_concurrent_index_additions_transactional_backfill.sql`: same final index definition |
| `20260715019100_cleanup_logs_attachment_cursor_index.sql` | `20261124030751`: same final partial index |
| `20260715019300_tasks_nonempty_attachments_scan_index.sql` | `20261124030751`: same final partial index |
| `20260716000000_tasks_attachments_containment_gin_index.sql` | `20261124030751`: same final GIN index |
| `20260716000400_tasks_project_created_id_index.sql` | `20261124030751`: same final btree index |
| `20260716000600_connection_tombstone_legacy_lookup_index.sql` | `20261124030751`: same final partial index |
| `20260716000700_projects_owner_id_active_index.sql` | `20261124030751`: same final partial index |
| `20260716001000_widget_notify_bounded_fanout_rpc.sql` | `20261201060736` / local `20261201021000_widget_notify_bounded_devices_rpc.sql`: successor names this exact source and its SHA-256 |
| `20260716001400_cron_job_run_details_batched_cleanup.sql` | `20261201060706` / local `20261201019000_bounded_maintenance_convergence.sql`: same function body; successor intentionally revokes `service_role` EXECUTE and does not carry the source comment |
| `20260718003200_tasks_created_at_keyset_convergence.sql` | `20260126074130` already supplied the `tasks.created_at` default; `20261124035323` applies fail-closed `SET NOT NULL`. The source's bounded backfill/check is not replayed |
| `20260803000000_external_source_links_update_owner_guard.sql` | `20261124034105` contains the same owner UPDATE policy. The retired no-op `20261124034417` is not execution proof |

The seven concurrent-index sources are superseded by a transactional index batch. Final index definitions are identical; the lock/build behavior differs and is not claimed as byte-identical execution.

`20260716002300_bounded_project_head_keyset_rpc.sql` is deliberately not in this batch: it has no ledger row and remains an unapplied local source (4006 bytes, MD5 `369748b6767a274a135c806aeac14ef9`) among the 77 unmatched sources. Separately, `20261127081154_restore_project_head_keyset_rpc.sql` is applied, but its local 4230-byte file (MD5 `701679237b5401fb6f1be563586dd562`) does not match the applied 3841-byte statement (MD5 `c1a1adf0a699d87cae605c47670d726d`); that is a separate provenance mismatch, not an alias of `20260716002300`. Semantic equivalence was not used to bypass either record.

Do not re-run archived files on a new project. The archive preserves provenance only; it is not permission to replay history or a production-proof claim. Receipt: `docs/audits/2026-12-13-superseded-source-archive-readback.json`.