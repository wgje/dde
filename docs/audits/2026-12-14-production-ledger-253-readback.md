# Production ledger 253-row readback and 90-source classification — 2026-12-14

Read-only evidence. No SQL writes, migration repair, alias fabrication, secret capture, or business-payload capture occurred.

## Target and source binding

- Project: `fkhihclpghmmtbbywvoj`
- Database/user: `postgres` / `postgres`
- Capture: `2026-12-14 11:44:10.958084+00`
- Source commit: `8ac4f33cde794d522b07b630779ac3366c983284`
- Current ledger: **253 rows**, max `20261213105529`
- Preserved historical snapshot: 248 rows, max `20261212093854`, source `e294de14efe7243a94bc432c18a6c8ba536e4393`
- Current canonical rows SHA-256: `B0D738A5EA8D45611CC502958EA318A8BFCE2121E0500BDCEA0CE908F9506870`

The 253-row artifact contains only version, name, statement count, statement byte length, and statement MD5. It contains no statement bodies, secrets, customer data, or business payload.

## New rows since the historical snapshot

1. `20261213105334 attachment_restore_hold_release`
2. `20261213105403 widget_register_owner_history_generation`
3. `20261213105436 widget_rotate_receipts`
4. `20261213105504 widget_summary_dock_completion_filter`
5. `20261213105529 widget_bootstrap_tickets`

## Historical-time guard

With `--now 2026-12-12T11:05:30Z`, the guard remains red with **90 unapplied-local-version errors** and no alias hash/name errors. The standard current-time guard separately fails only because the shared snapshot is stale. The old snapshot was not changed.

## Six same-name comparisons

| Local source | Target | Result |
|---|---|---|
| `20260511021000` sync_rpc_server_timestamps_for_non_task_entities | `20260512035145` | negative control |
| `20260512050000` batch_upsert_tasks_stale_write_protection | `20260518153447` | negative control |
| `20260514011500` sync_protocol_probe_authenticated_select | `20260513171252` | normalized SQL equal — alias identity candidate |
| `20260515100000` sync_rpc_stale_write_protection | `20260518153620` | negative control |
| `20260531120000` database_hardening_dr_controls | `20260531082249` | normalized SQL differs — unproven revision |
| `20260531123000` advisor_followup_rls_and_function_exposure | `20260531082523` | normalized SQL differs — unproven revision |

Raw bytes/MD5 differ for all six because statement pumping/transcription differs. Normalized comparison proves only the `20260514011500 -> 20260513171252` pair; this is statement identity, not current catalog or effect equivalence. No alias manifest row was added in this audit.

## 90-source classification

- `same_name_negative_control`: 3
- `same_name_alias_proven`: 1
- `same_name_alias_candidate_unproven`: 2
- `no_same_name_target`: 84

The 84 no-same-name sources are not assumed unapplied or unimportant. They require effect-level review against the new snapshot and historical evidence; bulk apply and guessed aliases remain forbidden.

## Artifacts

- [253-row readback](./2026-12-14-production-ledger-253-readback.json)
- [90-source classification](./2026-12-14-migration-ledger-drift-classification.json)
