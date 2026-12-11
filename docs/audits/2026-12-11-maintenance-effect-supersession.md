# Maintenance migration effect supersession audit — 2026-12-11

Scope: exact candidate `C:\Users\MI\.codex\worktrees\task-tree-recovery-20261211\dde`, HEAD `11fe6a3336f9ab4a2be3b32cf527f4896ce53c6a`.

This was a read-only provenance audit. Production evidence came from catalog-only Supabase SQL reads using `mcp__supabase.execute_sql`. No customer rows, secrets, raw discrepancy replays, ledger edits, migration repairs, DDL, or business writes were performed. This receipt records migration-effect provenance, not release acceptance or full database correctness.

## Conclusion

The four July maintenance sources are not whole-file execution identities. Their live effects are represented by later exact source versions and ledger rows:

| July source | Whole-source applied? | Current effect | Correct handling |
|---|---|---|---|
| `20260716001400_cron_job_run_details_batched_cleanup.sql` | No | `cleanup_cron_job_run_details(interval)` is current and matches the later `20261201019000` body | Treat as effect-superseded; do not mark the July version applied |
| `20260716001600_dr_maintenance_batched_cleanup.sql` | No | Both routine bodies match the later `20261201019000` source | Treat as effect-superseded; do not mark the July version applied |
| `20260716001700_scheduled_log_scan_cleanup_batched.sql` | No | `cleanup_old_logs()` matches `20261130161000`; `cleanup_expired_scan_records()` matches `20261110040000` | Treat as effect-superseded; do not mark the July version applied |
| `20260716001800_soft_delete_cleanup_batched.sql` | No | Task cleanup matches later `20261208110000`; connection cleanup matches later `20261130143735` | Treat as effect-superseded; do not mark the July version applied |

`20261211160000_task_structure_lifecycle_claims.sql` is different: it is a genuine forward runtime change and is not deployed. Its task-structure guard functions are absent from production, so it must remain pending until explicitly applied and verified.

## Current production object identity

Production `cleanup_old_deleted_tasks()`:

- `prosrc` bytes: `5186`
- `prosrc` MD5 (LF-normalized): `bdb26d78fe6b317eb13d5b82b712ec21`
- `prosrc` SHA256 (LF-normalized): `f69b3c4bb74fe7e940301169c8d73682ee483c0006e6cccb621c1722df5743cc`
- `pg_get_functiondef` MD5: `2d2edfb4a32fb3749c9676fae0d48e68`
- Exact source: `20261208110000_attachment_restore_durable_holds.sql`
- Ledger identity: `20261209180644:attachment_restore_durable_holds`
- Ledger statement SHA256: `f5d8d4d77abffec20fa6cb18d9f622816642764657f8a33646ccb31c48da3f50` (35,725 bytes, exact local file bytes)

Production `cleanup_old_deleted_connections()`:

- `prosrc` bytes: `1565`
- `prosrc` MD5 (LF-normalized): `c72bee6bc97d6e78a86e8a08fe29d978`
- `prosrc` SHA256 (LF-normalized): `25b120cfec001735697f41cc3721951e2958f7ec6d23d9c5a774d4464ee0ac5f`
- `pg_get_functiondef` MD5: `ac50128072114646450c42d9854175c7`
- Exact body appears in the July pilot and in the later applied source `20261130143735_bounded_soft_delete_connections_cleanup.sql`
- `20261130143735` ledger byte identity: local file `1914` bytes/SHA256 `59354a6c415d2863a28a3f5438db306054b0b4f1e47ed99cdb83600b2d291e295`; ledger statement `1913` bytes/SHA256 `fe126fe9890317722b7928437380f5067da3dac48dfded5ed97f0cbd84c3e42f`; adding the final LF to the ledger statement yields the exact local file hash.

Both functions are owned by `postgres`, are `SECURITY DEFINER`, use `search_path=""`, and deny execution to `anon`, `authenticated`, and `service_role`.

## Per-object equivalence

### `20260716001400`

Local file: `B84C47E8908D1269CC596B76DE7F2B3754883DD6B00A105A0CD4665170A48E38` (1,653 bytes).

- `cleanup_cron_job_run_details(interval)` source body: 931 bytes, MD5 `f07470769da7d138e33bb5852a1bd6a3`.
- Production body contains the same hash.
- `20261201019000_bounded_maintenance_convergence.sql` contains the same 931-byte body.
- That newer source is exact-aliased to ledger `20261201060706:bounded_maintenance_convergence` (8,402 bytes, SHA256 `88216ec988aa2ab9802139af6438a84dbdfe244540a9a6fe9f9345527a03547a`).
- No ledger row exists for `20260716001400:20260716001400` itself.

Decision: `EFFECT_SUPERSEDED`, not `SOURCE_APPLIED`.

### `20260716001600`

Local file: `3471E555E4020DDBF539B6E88670F84ACAE79EADD5FB94BF632909C495B4D2BA` (2,758 bytes).

Local source bodies differ from production, but the newer convergence source matches both:

| Function | July source MD5 | Production MD5 | Exact later source |
|---|---:|---:|---|
| `purge_expired_sync_write_quarantine()` | `474772c67e8c8b953560c37aaf3efdc5` | `989e8cbe9d47d9f76c6df2e0e4c763ce` | `20261201019000` |
| `archive_old_task_change_audit(interval)` | `b07134e0b0345042c5aa1d18a053c1cb` | `c9e582e5b8242ba52a566095a5e23d13` | `20261201019000` |

`20261201019000` is exact-aliased to ledger `20261201060706:bounded_maintenance_convergence`. No ledger row exists for `20260716001600:20260716001600` itself.

Decision: `EFFECT_SUPERSEDED`, not `SOURCE_APPLIED`.

### `20260716001700`

Local file: `DA44E3FE9DFE99097F5DE095F52AEED3BF9B140C5F238F26BF712B0408A6F384` (3,584 bytes).

| Function | Production MD5 | Exact later source | Ledger evidence |
|---|---:|---|---|
| `cleanup_old_logs()` | `5d650ea133fc5c8f7df7d444b38f763b` | `20261130161000` | Same version/name row; see byte reconciliation below |
| `cleanup_expired_scan_records()` | `3e81cfe244fa629eaee0c1810cc4e0dc` | `20261110040000_restore_attachment_scan_prerequisites.sql` | Exact local/ledger SHA256 `7814842a26bbe855da58e2a2384a9d62f6aad2915088a07cb0d4a92095ad036e` (9,364 bytes) |

The July file's `cleanup_old_logs()` body matches production, but its `cleanup_expired_scan_records()` body does not (`6c2fe6143fdb84b3664a0c122564ae28` versus production `3e81cfe244fa629eaee0c1810cc4e0dc`). The later sources cover both live bodies.

No ledger row exists for `20260716001700:20260716001700` itself.

Decision: `EFFECT_SUPERSEDED`, not `SOURCE_APPLIED`.

#### `20261130161000` byte drift — reconciled

- Local file: 1,220 bytes, LF line endings, SHA256 `73753f8eeed13a7f3fcfcb8f8248b958a8d7f7a50a0d090d99932f7a85ec56c2`.
- Ledger statement: 1,261 bytes, CRLF line endings, SHA256 `96c6fb325a0890d26a4ff6b6ed13832ca00b90de8901d246144ce5a22b6d04c2`.
- Read-only normalization of the ledger statement from CRLF to LF produced exactly 1,220 bytes and SHA256 `73753f8eeed13a7f3fcfcb8f8248b958a8d7f7a50a0d090d99932f7a85ec56c2`.
- The 41-byte discrepancy is line-ending only; there is no content drift.

Decision: `20261130161000` is exact after line-ending normalization. It covers the live `cleanup_old_logs()` body, but it is not an execution identity for the July `017` source as a whole.

### `20260716001800` — pilot

Local file: `9D63E43D72F7AFBB2B3E3D0874242ABB4BF0338AC6156A503B23842A8B97F4C4` (5,161 bytes).

| Function | July pilot body | Production body | Verdict |
|---|---|---|---|
| `cleanup_old_deleted_tasks()` | 2,444 bytes; MD5 `1200c4df291df682fb736638846ef282` | 5,186 bytes; MD5 `bdb26d78fe6b317eb13d5b82b712ec21` | Superseded by `20261208110000` |
| `cleanup_old_deleted_connections()` | 1,565 bytes; MD5 `c72bee6bc97d6e78a86e8a08fe29d978` | 1,565 bytes; MD5 `c72bee6bc97d6e78a86e8a08fe29d978` | Still current; duplicated exactly by applied `20261130143735` |

The pilot's task cleanup effect is not current. Its connection cleanup effect is current, but the later `20261130143735` source provides the same body and has an exact ledger identity. Therefore the pilot is effectively superseded in two parts, but it is not a whole-source execution alias.

Decision: `EFFECT_SUPERSEDED_SPLIT`, not `SOURCE_APPLIED`.

## Current trigger chain

Catalog reads showed these exact live trigger functions:

| Trigger function | Production `prosrc` MD5 | Exact source / ledger identity |
|---|---:|---|
| `prevent_soft_deleted_row_resurrection()` | `9dd156243dc3fb13d1f23839e5a52748` | `20261207110000` / ledger `20261207014340` |
| `record_connection_tombstone()` | `db47ff893b78dbbfebe47238e293f4df` | `20261201018000` / ledger `20261201060649` |
| `retire_attachment_cleanup_job_path()` | `da4f53d9bfddc43981a146cf52e18100` | `20261208110000` / ledger `20261209180644` |

Observed enabled triggers include:

- `trg_prevent_connection_resurrection` on `public.connections`, `BEFORE UPDATE`, calling `prevent_soft_deleted_row_resurrection()`.
- `trg_record_connection_tombstone` on `public.connections`, `AFTER DELETE`, calling `record_connection_tombstone()`.
- `retire_attachment_cleanup_job_path` on `public.attachment_cleanup_jobs`, `BEFORE INSERT`, calling `retire_attachment_cleanup_job_path()`.

The latest `20261211160000_task_structure_lifecycle_claims.sql` source defines `guard_task_structure_lifecycle_write()`, `guard_task_structure_connection_claim_write()`, and `guard_task_structure_owner_transfer()`. Those functions are absent from production `pg_proc`; the new task-structure trigger chain is not deployed.

## `20261211160000` is a forward change, not harmless history

Local file: `D1004FFCEE6189B26DBAA6E038D685FD4A3257E36ADC8FFE2AFDF75BDA40BA5D` (81,328 bytes).

| Function | Local `20261211160000` body | Production body |
|---|---:|---:|
| `cleanup_old_deleted_tasks()` | 5,486 bytes; MD5 `53d77e9205e41e61390ff661e9d693ae` | 5,186 bytes; MD5 `bdb26d78fe6b317eb13d5b82b712ec21` |
| `cleanup_old_deleted_connections()` | 2,178 bytes; MD5 `e13425aa2be4b0e5695cc811ae43ba67` | 1,565 bytes; MD5 `c72bee6bc97d6e78a86e8a08fe29d978` |

It also adds task-structure lifecycle claims and write guards. None of those guard functions are present in production. It must remain pending and cannot be credited or marked applied from historical identities.

## Credit and ledger decision

Safe to retain as exact source/alias evidence:

- `20261208110000` -> ledger `20261209180644:attachment_restore_durable_holds`
- `20261201019000` -> ledger `20261201060706:bounded_maintenance_convergence`
- `20261201018000` -> ledger `20261201060649:connection_tombstone_insert_guard`
- `20261207110000` -> ledger `20261207014340:task_structure_keep_children_manifest`
- `20261110040000:restore_attachment_scan_prerequisites`
- `20261130143735:bounded_soft_delete_connections_cleanup`, exact modulo final LF
- `20261130161000:bounded_cleanup_old_logs_convergence`, exact after CRLF-to-LF normalization

Do not mark these July versions applied:

- `20260716001400:cron_job_run_details_batched_cleanup`
- `20260716001600:dr_maintenance_batched_cleanup`
- `20260716001700:scheduled_log_scan_cleanup_batched`
- `20260716001800:soft_delete_cleanup_batched`

Their live effects are covered, but their own version/name identities are not ledger rows. A separate effect-supersession census is the correct representation; `pendingLocalMigrations` or `migration repair` would erase the distinction between effect equivalence and execution identity.

Do not credit or mark applied:

- `20261211160000:task_structure_lifecycle_claims` until it is explicitly applied and its guard functions/triggers are read back.

## Verification boundary

- Candidate worktree was clean at HEAD `11fe6a3336f9ab4a2be3b32cf527f4896ce53c6a` before this report.
- No database objects, migration-ledger rows, source files, fixtures, or unrelated audit files were changed.
- No raw discrepancy SQL was replayed. The only byte reconciliation used catalog/ledger hashes and line-ending normalization.
- `20261211160000` remains an unverified forward migration, not a historical alias.