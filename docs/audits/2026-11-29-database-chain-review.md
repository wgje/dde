# NanoFlow database chain review — 2026-11-29

## Evidence boundary

The production audit was read-only; local candidate changes are recorded below. No production DDL, business RPC, Auth row update, index deletion, cron change, deploy, commit, push, or release was performed during this review. Production evidence came from direct Supabase catalog/aggregate reads and is current only at its observation time. Local source evidence belongs to `D:\Code\dde-main-20261128` (`main`, `0d6aeafaec7f869a6a4506b4bfd88253af91d605`). The user's `D:\Code\dde` checkout is a different dirty branch and is not interchangeable with this candidate.

## Recovery snapshots

- Dirty working checkout snapshot: `D:\Code\dde-snapshots\20261129-181100`.
  - Bundle verified; 193 changed/untracked file copies hash-verified.
  - `worktree.diff` SHA-256: `96039BEB78DA45D87B7C12E02A1EEF02A60835BBA677A5C5E489C835CED85A4C`.
- Main candidate snapshot: `D:\Code\dde-snapshots\main-20261129-182133`.
  - Bundle verified; 79 changed/untracked file copies hash-verified.
  - `worktree.diff` SHA-256: `EE14778D1A1CB4B7374D9018A675FA4575FD1298F60C9F717523A63D09B910E7`.

Do not reset, clean, or overwrite either checkout. Existing uncommitted and untracked files are part of the recovery set.

## Chain findings

### P1 — replay and production-patch RPC entry points diverge

The historical replay path creates public replay wrappers, while later owner/stale migrations require the older public implementation body hashes. A complete migration replay can therefore reach a fail-closed preimage check even though a production database at the older body can pass it. The Black Box harness explicitly installs a historical preimage before applying its patch; that is not proof of complete replay. Keep drift checks. Make the patch contract explicitly cover the reviewed public and private layouts, including wrapper delegation, ACL, owner, and `search_path` preservation.

### P1 — stale writes can be acknowledged as applied

The current Project stale path can update only the timestamp, return `applied + stale_payload=true`, and be treated as success by the client result handler. The offline command envelope path has an analogous nested-result gap for Black Box/Focus/Routine/Project; only the connection path currently normalizes this result. The safe sequence is: client compatibility guard first, durable conflict/quarantine preservation second, forward database stale no-op third, and historical status read interpretation last. Do not rewrite old receipts or generate new operation IDs.

### P1/P2 — ActionQueue conflict persistence is not awaited

Project conflict handlers can return `void`, while the underlying conflict capture is asynchronous. A queue item may be acknowledged before the local project, owner, deletion map, and conflict evidence are durable. Convert the seam to an awaitable result and retain the queue item when persistence returns false, throws, or is interrupted by an owner change.

### P1 — production privilege and graph write drift

A direct catalog snapshot observed 40 public tables, all RLS-enabled, with two not forced; seven core tables still grant authenticated `TRUNCATE`, `REFERENCES`, and `TRIGGER`. Tasks/connections still use the older owner helper/policies, and production lacks same-project composite reference enforcement. Current aggregate checks found no cross-project or deleted-project violations, but that is data-state evidence, not write-path closure. Prepare narrow forward migrations and two-owner/two-project synthetic tests; do not replay history wholesale.

### P1/P2 — cleanup and attachment chains are not converged

Production task/connection physical cleanup functions remain unbounded (no `LIMIT`/`SKIP LOCKED`) and are cron-reachable; restore-vs-delete ordering needs a two-session synthetic race. `attachment_object_retirements` is not present in production, and no attachment cleanup cron is active. Do not enable physical cleanup until retirement receipts, old-worker path protection, backup export/restore, and replay evidence are complete.

### P2 — duplicate timestamp triggers and stale no-op coupling

Production has two timestamp triggers on tasks, connections, projects, and Black Box entries. A stale RPC that still executes `UPDATE` can advance `updated_at` and fire Black Box notifications even when business columns remain unchanged. The final stale path must prove no row update (`xmin`/`ctid`/timestamp), no notification, deterministic receipt replay, and fresh writes unchanged.

### P2 — performance candidates need bounded proof

Cumulative `pg_stat_statements` is not a recent incident window. `widget_summary_wave1`, `sync_upsert_project`, and unbounded cleanup are optimization candidates, not proven regressions. Use representative synthetic scale and `EXPLAIN (ANALYZE, BUFFERS)` before changing aggregate shape or dropping indexes. No exact duplicate production index group was proven; widget active lookup indexes are an overlap candidate, not an automatic deletion target.

## Validator repair in this candidate

The schema-coverage analyzer now retains index predicates for lifecycle-parsed indexes and refuses to count a partial index as full FK/RLS identity coverage unless the predicate proves every referenced column is non-null. A RED regression fixture covers `WHERE active = true`, while `WHERE parent_id IS NOT NULL` and an unqualified index remain valid. The corrected guard exposes missing full FK coverage for `widget_devices.user_id` and `widget_instances.user_id` in fresh-init. The active lookup predicates are retained: live production has full FK coverage for instances but not devices. Select a forward index change only after comparing the representative cascade and active-widget query plans; no index DDL was applied.

Focused regression: `supabase-fresh-init-table-coverage.contract.spec.ts -t "requires partial FK indexes"` — 1 passed.

The full fresh-init contract remains RED for pre-existing reviewed-RPC lifecycle/hash drift (the current report still marks the RPC set indeterminate). Do not update review hashes merely to make that gate green.

## Current production readback

At the direct read observation, the project reported PostgreSQL 17.6, 40 public tables, zero invalid/unready public indexes, zero unvalidated public FKs, 21 Auth users with zero NULL confirmation tokens, no active `cleanup-attachments-daily` cron, and no `attachment_object_retirements` table. These reads do not prove login/refresh/recovery health, deployment health, or production write authorization.

## Release state

Keep `NO_RELEASE`, `productionProof=false`, and `productionWrites=0` until the replay/patch split, stale acknowledgement, ActionQueue persistence, RLS/privilege/reference convergence, cleanup/retirement race, current full test gates, production SHA readback, cold/hot startup, authenticated sync replay, and two-account isolation evidence all close.

## Follow-up implementation checkpoint

- Project client rejects legacy applied/stale receipts. Project ActionQueue awaits durable conflict persistence and retains the original operation on failure, delay or owner change. Offline dispatch and reconciliation require matching identity and valid inner apply evidence; stale receipts enter existing rejection/quarantine without losing their original payload or operation ID.
- The new Project SQL migration passed synthetic public, historical private and fresh-init private preimage tests under LF and CRLF, with receipt replay, no row/update-hook mutation on stale, and exact rollback. It is not yet appended to fresh-init and is not deployed.
- Parent combined client run: 156 tests passed; typecheck and diff check passed. Targeted Project SQL and FK contracts: 4 passed. Static migration classification: 246 files, 228 transaction-safe and 18 export-required; not an executed full replay.
- Release blockers: reviewed-RPC SHA/EOL mismatch, widget FK coverage above, missing aliases for three applied source migrations, full replay/bootstrap parity, backend offline receipt convergence and serializer compatibility, cleanup races, and production authenticated smoke.

## Fresh-init and Widget FK verification

Fresh-init includes the Project stale no-op block and adds full `user_id` indexes on Widget devices and instances. The active-row partial indexes remain available. The managed synthetic database completed initial and repeated index migration, catalog readback, owner cascade and notification SET NULL, then rolled back. EXPLAIN on the small fixture selected the full index for the owner lookup and the partial index for the active lookup. Representative-scale plans and additional lock/drift cases are pending.

The strictly byte-bound RPC declaration guard recognizes 36 runtime RPCs in the LF fresh-init. The audited Widget action deferral has been removed. Historical SQL applied under other versions still requires a deployment plan that consumes exact aliases. Complete bootstrap and full historical replay are separate acceptance checks.


## Retention and retirement follow-up (2026-11-29 23:20 Asia/Shanghai)

### Findings closed in the candidate (not production)

1. **Widget owner-index redundancy:** `scripts/init-supabase.sql` had two adjacent declarations for each of `idx_widget_devices_user_id` and `idx_widget_instances_user_id`. The duplicate `IF NOT EXISTS` statements could not create a second physical index, but they made fresh-init non-minimal and obscured byte/parity review. Exactly one declaration now remains for each index; the forward migration already had one each. The schema guard and focused fresh-init/FK contracts pass.
2. **Attachment retirement receipt identity:** `20261129130000_attachment_object_retirement_protocol.sql` now reads the persisted `operation_id` after `ON CONFLICT DO NOTHING`. A replay for an already-retired path returns `status=already-retired` and the original durable operation ID rather than echoing the new request. The TypeScript deletion gate accepts this only when the path is requested and the returned path/operation pair is structurally complete; unknown or mismatched receipts still retain the cleanup intent.
3. **Soft-delete retention:** the candidate retirement protocol redefines `cleanup_old_deleted_tasks()` with the same bounded batch and `SKIP LOCKED` selection, derives legacy/current-generation paths, acquires deterministic path locks, clears metadata under the task lock, inserts durable cleanup jobs (whose trigger writes permanent retirement proof), then tombstones and deletes the task. A malformed path or failed retirement aborts the transaction; no attachment-bearing task is silently removed without a retirement row and queued cleanup path. A later production read contradicted the earlier stale snapshot: the existing retention cron is active and calls the old function; no candidate change is deployed.

### Synthetic evidence

- Managed Supabase PostgreSQL sandbox: `2d2583ea-9840-4615-8ca5-6dbd8fe4a63a` (synthetic-only; existing task-owned sandbox, reset before the final run). Full `scripts/init-supabase.sql` executed successfully, then the retirement migration executed successfully twice in transactions. Fresh-init source SHA-256: `97757E83F2C43F57F338D91305D7E4DA987480DABE164DA373DFF5F5ED270F16`; retirement migration SHA-256: `E6E77F8B72C65D008E0F106E1A9F094E6B84F7566D6BA687DED98D79DC311E4B`.
- In the synthetic replay, the first path retirement returned `op-old`; a second request with `op-new` returned `status=already-retired` with persisted `op-old`, and the catalog retained only `op-old` for that path.
- An expired task with one attachment returned `cleanup_old_deleted_tasks() = 1`; the task row count became `0`, one `attachment_cleanup_jobs` row remained, and one permanent retirement row was present with `reason=cloud-cleanup`. The job is intentionally retained for the Storage worker; the retirement proof is not disposable.
- Focused contracts after these changes: attachment retirement contract 9/9, client retirement gate 11/11, external-source preimage contract 3/3, Vault fresh-init parity 6/6, reviewed-RPC contract 39/39, schema coverage guard passed (36 generated tables, 40 fresh-init tables, 0 unindexed FKs, 0 fresh-init redundant index groups). Full fresh-init contract was also run earlier with the candidate index correction: 32/32 tests passed in the targeted invocation.

### Remaining red gates

- No production DDL, cron enablement, Storage deletion, Auth row modification, deploy, commit, or push occurred. `NO_RELEASE`, `productionProof=false`, and `productionWrites=0` remain in force.
- The synthetic run did not prove a live production restore-vs-cleanup race, production cron state, or production Storage object parity. A two-session race and bounded `EXPLAIN (ANALYZE, BUFFERS)` at representative scale remain required before any production cleanup scheduling.
- The candidate's CodeGraph exact-root overlay remains unavailable (`CURRENT_MISSING`/`appliesToRoot=false`); the direct CodeGraph source call was usable for the reviewed symbols, but no candidate overlay result is claimed.


## Production retention hazard and bounded receipt (2026-11-29 23:48 UTC)

A direct, read-only Supabase catalog check supersedes the earlier statement that the task-retention cron was inactive:

- `cron.job` reports `nanoflow-cleanup-deleted-tasks` active on `10 3 * * *`, command `SELECT public.cleanup_old_deleted_tasks();`, owner/user `postgres`.
- `pg_get_functiondef('public.cleanup_old_deleted_tasks()')` reads the legacy function body: it selects all expired rows without `LIMIT`/`SKIP LOCKED`, directly deletes related connections/tasks after tombstones, and has no attachment-path derivation, retirement RPC, or durable cleanup-job insertion. Current body MD5: `14ea17f3559a4472334bf46506e08be5`. The function is `SECURITY DEFINER`, owned by `postgres`, and its ACL explicitly grants EXECUTE to `service_role` (`has_function_privilege('service_role', ..., 'EXECUTE')=true`), so the stale/unbounded path is not limited to the cron caller.
- `public.attachment_object_retirements` is absent in production; `public.attachment_cleanup_jobs` exists. The current cron's last 8 reported runs (2026-11-22 through 2026-11-29) were `succeeded`; pg_cron `return_message='1 row'` is a statement result, not the deleted-task count. A separate aggregate found one `deleted_tasks_cleanup` log row in the last 30 days with deleted_count 1 (on 2026-11-04); this does not establish whether that task had attachments. At the observation, no expired deleted tasks remained and none with attachment arrays were currently waiting.
- This is a **confirmed live production path defect**, but current reads do **not** prove that any deleted task had attachments or that a specific Storage object was orphaned. Production DDL, job changes, and data writes remain 0. Do not treat the candidate fix as live. Before the next safe cleanup execution, the destructive schedule/function needs an explicitly authorized operational hold or a reviewed deployment of the durable retirement fix; no such production mutation was made in this audit.

### Exact synthetic protocol receipt

`test-results/attachment-retirement-safety-20261129.json` is the authoritative detailed synthetic report. The managed sandbox database `attachment_retirement_20261129` used source migration SHA-256 `E6E77F8B72C65D008E0F106E1A9F094E6B84F7566D6BA687DED98D79DC311E4B` and reports `GREEN`, 15/15 checks: exact rollback restored its pre-image; 60 attachment-path sanitizer cases; 5 isolation cases; retirement/metadata ordering in both directions; rollback path reuse; four concurrency cases including cleanup claim; and existing-job conflict. Candidate full fresh-init + retirement migration were separately applied successfully in a managed synthetic DB; a 31-day deleted task with a legacy attachment produced one retained cleanup job and one permanent retirement row before task deletion. All managed test containers were stopped by this task and retain their synthetic volumes/data.

### Migration alias execution boundary

Three manifest aliases are integrity-validated against source hashes and the project-bound ledger, but `scripts/supabase-cli.cjs` invokes the original CLI arguments unchanged. It does not replace/skip source migrations or execute `migration repair`; therefore the manifest proves ledger identity only, not safe `db push` behavior. Keep production migration execution blocked until exact target-bound alias consumption is explicitly implemented/reviewed and ledger readback is verified.


## Final synthetic replay and regression closure (2026-11-30 00:21 Asia/Shanghai)

- After correcting the retention routine to `SET search_path = ''`, using the standard `$$` function delimiter, and removing the later `service_role` grant so it remains cron-owner-only, the exact current candidate fresh-init was replayed from a clean managed Supabase template in sandbox `7072f2df-c786-4ffe-b1d6-ae09533a4833` (`sandbox` database). It exited 0 with source SHA-256 `FDBAA7A067B3A937119BA1D2239FF12D9CD19C6563C661BF13B632608FE1B8DF`. The exact attachment-retirement migration SHA-256 `24DD57A402CF332544669AB90FD70CD4512065172C68B4EC7F09B4ECD35D3ACE` applied twice transactionally without error.
- Synthetic catalog readback confirms the candidate cleanup routine owner is `postgres`, the body is attachment-aware and bounded (`SKIP LOCKED`), `attachment_object_retirements` exists, each Widget owner index appears once, and `service_role` cannot EXECUTE the cron-only cleanup function. The managed sandbox was stopped afterward with its volume/data retained.
- Final two-session restore-vs-cleanup race receipt: `test-results/attachment-retention-restore-race-20261130.json`, SHA-256 `4BA823489D139A9DE06A11C18C43BA40AEEC0615C1D0858FB8AD794D21FB2C8F`. `GREEN 2/2`: when restore locks first, cleanup skips it and leaves attachment metadata with zero cleanup/retirement records; when cleanup locks first, restore blocks until commit and the result has task row 0 plus exactly one durable job and permanent retirement proof.
- After regression tests were updated to distinguish legacy pre-migration cleanup SQL from the final attachment-aware routine, full `npm run test:contracts` passed: **124 files / 1,199 tests**. `npm run typecheck`, `npm run quality:guard:supabase-schema-coverage`, `npm run quality:guard:migration-dry-run` (247 migrations: 229 transaction-safe, 18 export-required), focused contract suites, and `git diff --check` all passed in their recorded runs.
- Production remains unchanged. The active cron currently invokes an unbounded, attachment-unaware function with a service-role EXECUTE grant. This is an urgent production gate; no pause, migration, or ACL mutation was made because this audit turn did not carry explicit approval for that production write. Candidate repairs are not production proof.


### Production EXECUTE ACL follow-up (2026-11-30 00:17 Asia/Shanghai)

A fresh direct Supabase catalog read observed `cleanup_old_deleted_tasks()` owner `postgres`, `prosecdef=true`, ACL `{postgres=X/postgres,service_role=X/postgres}`, and `has_function_privilege('service_role', ..., 'EXECUTE')=true`. This is independent of the cron being active: the stale destructive routine can also be invoked through the service-role database privilege. Candidate fresh-init + retirement migration readback shows the intended postcondition `{postgres=X/postgres}` and `service_role` execution false, but this postcondition has not been deployed to production.


## Migration alias ledger cross-check (2026-11-29 16:46 UTC)

A fresh direct Supabase ledger query compared every source/alias pair in the 29-entry candidate alias manifest (59 total identity pairs) with `supabase_migrations.schema_migrations`:

- 31 exact version/name pairs are present; all have names matching the manifest.
- 28 original source-version pairs are absent; these are all declared `sourceApplied=false`, while their corresponding alias rows are present. The three latest source versions are `20261128090000`, `20261128100000`, and `20261128170000`; their alias rows are present as expected.
- Fresh readback also re-confirmed the three latest alias outcomes: focus/routine owner guards (body MD5s `8aa84012131ac841c57f6f1af308b5c7` and `c0907bd763a35c1d04827baf26c2a0f8`), offline receipt identity (apply/status/identity helper body MD5s recorded in the preceding production ledger section), and connection stale rejection (`d900a39d071de0e2f454dab0b2fe09e3`). The `command_digest` column is nullable text, preserving pre-existing NULL rows by design.
- This proves current migration-ledger identity and selected target postconditions only. It does not prove all 28 source migrations have equivalent effects in the current catalog, does not repair history, and does not prove the CLI's default `db push` behavior. `supabase migration repair --status applied` changes migration history without applying SQL; it must only be used after the corresponding target-bound schema/data postconditions are proven. `--include-all` is especially hazardous while legacy source versions remain unrecorded.


## Cross-chain production/source findings (2026-11-30 02:15 UTC)

Evidence was gathered through direct, read-only Supabase catalog, advisor, aggregate, and `pg_stat_statements` queries. No production write, Auth-row change, cron mutation, deploy, or data mutation occurred. Candidate evidence belongs to the dirty `D:\Code\dde-main-20261128` `main` worktree; it is not live proof.

### Confirmed production P1: task/project hard DELETE bypasses attachment retirement

A direct catalog read at 2026-11-30 02:07:44 UTC observed authenticated DELETE grants and public DELETE policies on both `public.tasks` and `public.projects`; the project/task owner policies make those paths owner-reachable. `tasks.project_id` cascades on project deletion, as do connection/task references. Production has no `attachment_object_retirements` table or retirement RPC, and no task-delete trigger that creates attachment cleanup intent. Consequently, authenticated hard-deleting a task or deleting a project can remove task metadata (and attachment metadata) without durable object-retirement evidence; Storage objects may be orphaned, although no specific orphan was established by these reads. The candidate fresh-init preserves the same DELETE policy/grant surface (`scripts/init-supabase.sql:1366-1369, 7758-7768, 11019-11021, 11049-11054`), while the retirement migration only guards task INSERT/UPDATE paths. Existing tests do not prove direct DELETE or project-CASCADE preserves cleanup intent. Required gate: route hard deletes through an atomic attachment-aware path or deny direct DELETE, cover task and project cascade, and prove failure rolls the transaction back in a synthetic DB before any production release.

### Confirmed production P1: stale project RPC acknowledges an UPDATE

The live `public.sync_upsert_project(jsonb)` definition still returns `status='applied'` with `stale_payload=true` for stale payloads and executes the UPDATE path with `updated_at=now()`. That can advance timestamps and run UPDATE-trigger side effects despite preserving the prior business values. The candidate has a later stale-no-op migration, but that candidate change is not production proof. Production schema/function body and trigger behavior must be revalidated after any deployment; stale replay must keep its original operation identity and return an explicit conflict without UPDATE/notification side effects.

### Attachment recovery gaps in the candidate

- Disaster backup/restore includes pending attachment **upload** outbox but not the independent pending **cleanup** outbox. A local cleanup intent not yet mirrored to a durable server job is therefore not covered by the inspected export/restore path; this is an unproven recovery gap and can strand cleanup, not evidence of attachment-content loss.
- Cleanup batches can contain multiple distinct operation IDs for the same path. The retirement table has one row per `(bucket,path)`, while the client rejects duplicate receipt identities; no test covers two same-path operations in one flush. Required contract: group one retirement/storage action per path while preserving each local operation until storage success and owner-fence validation.
- Old service-role workers bypass Storage RLS. Deployment order must establish DB retirement protocol, upgrade all object-deleting workers to the retirement gate, then enable dependent cleanup; stale worker safety is not established by candidate SQL alone.

### Offline projection freshness gap (candidate, latent in production)

Candidate SQL and live production `sync_pull_offline_projections()` return no server `version`, while the candidate client persists a synthetic local version and later compares absent incoming version as `0` before comparing `updated_at`. Thus a second versionless pull after the first can be skipped even when the remote timestamp advanced. Live production currently reports zero projection rows and cumulative `sync_pull_offline_projections` calls of 0 (statistics reset 2026-01-10); the offline command log/projection tables exist but current row count is 0. Treat as an unexercised latent defect, not an observed production data loss. Align freshness semantics and add a real-RPC-shaped two-pull regression before enabling/populating this path. The SQL tombstone rule also differs from the client reconcile policy for newer non-restore updates; test delete → newer update → restore and align semantics.

### Live security/performance census and limitations

- 40/40 public tables had RLS enabled, but `sync_operation_log` and `sync_protocol_state` were not FORCE RLS. Authenticated has table-level TRUNCATE/REFERENCES/TRIGGER on seven core tables: `black_box_entries`, `connection_tombstones`, `connections`, `projects`, `task_tombstones`, `tasks`, `user_preferences`. Review least privilege and exact writers before narrowing grants.
- Duplicate `updated_at` triggers remain on `tasks`, `connections`, `projects`, and `user_preferences`; they invoke two timestamp functions per UPDATE and can compound stale-write side effects.
- Direct FK/index review found 32 public foreign keys and no invalid/unready indexes, but `widget_devices_user_id_fkey` lacks a full non-partial leading index; active partial indexes do not satisfy that FK coverage. Candidate migration adds a full index; production still needs an authorized forward migration and readback. Table estimate was small at observation, so impact is currently limited but the integrity/performance contract remains incomplete.
- Advisor read at 01:57 UTC: 13 authenticated SECURITY DEFINER warnings and 2 RLS-enabled/no-policy INFOs for service-only Widget receipt tables; 25 unused-index INFOs are candidates only. Do not mass-revoke intended RPCs, add receipt policies, or drop indexes from linter counts alone.
- `pg_stat_statements` extension version 1.11 exists in schema `extensions`. Its counters reset 2026-01-10, so the following are cumulative historical indicators, not current SLOs: project upsert mean 73.71 ms/1,812 calls, task upsert 9.42 ms/43,058, connection upsert 5.28 ms/29,451, task retention function 130.87 ms/293. Offline command apply/status had 22/5 observed calls and projection pull 0. Use bounded recent windows, source attribution, representative `EXPLAIN (ANALYZE, BUFFERS)`, and equivalent-result checks before performance changes.

### Release/evidence boundary

Production still has an active daily 03:10 retention cron pointing to the old unbounded, attachment-unaware `cleanup_old_deleted_tasks()` (body MD5 `14ea17f3559a4472334bf46506e08be5`), and `service_role` EXECUTE. The candidate fresh-init/race receipts do not change this. Keep `NO_RELEASE`, `productionProof=false`, and `productionWrites=0` until the destructive production path is safely held or corrected through the authorized release process, then verify deployed SHA, function/ACL/catalog readback, worker parity, and bounded authenticated replay/restore smoke. No business-data conclusions should be inferred from missing logs, zero rows, or cumulative counters.


## Offline projection freshness repair (2026-11-30 02:26 UTC)

The candidate client now treats SQL-shaped projection rows without a server `version` as timestamp-ordered (`updated_at`) instead of assigning them an incoming version of zero. This prevents a locally synthesized version from permanently suppressing a later server row. A regression test performs two consecutive RPC-shaped pulls with no `version`, advances `updated_at`, and verifies the second payload is applied. Focused result: 2 files / 5 tests passed (`offline-sync-projection-pull.spec.ts`, `offline-sync-projection-rpc-adapter.spec.ts`). This is a candidate local repair only; the production RPC currently still returns no version and has had zero observed calls since the 2026-01-10 statistics reset, so live behavior remains unproven.


## Database chain convergence addendum (2026-11-30)

### Candidate changes and receipts

- **Per-task delete baseline fence:** `supabase/migrations/20261130120000_sync_delete_tasks_require_baseline.sql` now binds the public RPC/helper layout, exact reviewed body hashes, owner/search_path/SECURITY DEFINER metadata, and role EXECUTE ACLs before patching. Missing, malformed, empty, `infinity`/`-infinity`, or stale per-task baselines are returned in `skipped_ids`; the patch never silently casts an invalid timestamp or falls through to purge.
- **Fresh-init parity:** `scripts/init-supabase.sql` preserves its historical task-delete implementation and carries its original missing-map guard. The forward migration remains the authoritative finite-timestamp patch; it is not production proof.
- **Synthetic forward replay:** receipt `D:\Code\dde-snapshots\db-chain-takeover-20261130-161500-synthetic-delete-migration-replay\sync-delete-tasks-forward-replay.sql`, SHA-256 `529C3163B4ECB4DD12C4505F6F78B203749A0301EC123582CFFA26E2C5ADC0E6`. Managed PostgreSQL sandbox clone `dde_task_delete_guard_20261130_a1` produced `GREEN`: missing map, malformed timestamp, and infinite timestamp were skipped; mixed batch deleted only the valid task; skipped task had no delete side effect; same operation replay returned the identical stored result. Fixture rows were wrapped in `ROLLBACK` and read back at zero afterward.
- **Candidate client chain:** skipped task IDs are captured only after conflict intent persistence, partial soft-delete reports the successfully applied count, and the caller restores only skipped tasks from the optimistic snapshot. Attachment Storage deletion now runs only when at least one requested task was actually applied; an all-skipped receipt cannot trigger Storage deletion.

### Focused verification

- Candidate focused suite: 11 files / 549 tests passed, including offline receipt replay/export, task-delete partial/all-skipped handling, operation persistence, RPC client parsing, migration contract, fresh-init coverage, reviewed-RPC coverage, attachment retirement, and Widget Vault parity.
- Additional focused suite after Storage-side-effect fence: `task-sync-operations.service.spec.ts` 107/107 passed.
- `npm run typecheck`: passed.
- `npm run quality:guard:encoding`: passed; `git diff --check`: passed for the changed database/sync paths.
- `npm run quality:guard:migration-dry-run`: still fails closed with `migration-ledger-snapshot-stale`; no ledger refresh, migration repair, `db push`, or production write was attempted.

### New unresolved database-chain findings

- **Production retention is still the old live path:** cron remains active against the old unbounded, attachment-unaware `cleanup_old_deleted_tasks()`; candidate retirement SQL has not been deployed. `service_role` worker bypass risk remains unresolved.
- **Migration provenance remains split:** alias/ledger target SHA mismatch and 35 remote migration rows without local or alias provenance remain open. Dirty candidate worktree is not a release artifact.
- **ACL/trigger closure is candidate-only:** service-role direct-delete boundary, cron identity, full trigger definition postconditions, and target catalog readback remain unverified in production.
- **Stale result protocol remains mixed:** ordinary RPC callers still have legacy `applied + stale_payload` handling in some paths; offline envelope verification is stricter but not a substitute for uniform server/caller semantics.

Production state remains fail-closed: `NO_RELEASE`, `productionProof=false`, `productionWrites=0`.

## Database chain audit addendum — 2026-11-30 19:40 CST

### Fresh production read-only evidence

- Migration ledger was refreshed from production through `mcp__supabase.execute_sql` at `2026-11-30T10:49:38.833241Z`. Rows remained the same 178 version/name pairs as the previous preimage; `canonicalRowsSha256` stayed `45CA742E5951533A3B5133D73E9065624954476C7674091CD6BE36B544B48543`. Only capture evidence was advanced. `npm run quality:guard:migration-dry-run` is now green locally: 250 migrations checked, 232 transaction-safe, 18 require data-safety export. This is a local evidence gate, not deployment proof.
- Current production cleanup functions are still unsafe: `cleanup_old_deleted_tasks` body MD5 `14ea17f3559a4472334bf46506e08be5`, `cleanup_old_deleted_connections` body MD5 `c370cc9ed4a2d1173b8325b006c49a4a`, and `cleanup_old_logs` body MD5 `c76148157984b9e408f313116dbe604d`; all three read back with no `LIMIT`, no `SKIP LOCKED`, no attachment awareness, and no advisory locking. `nanoflow-cleanup-deleted-tasks` is still active at `10 3 * * *`; `nanoflow-cleanup-deleted-connections` is active at `20 3 * * *`.
- Current production attachment retirement protocol is absent: `attachment_object_retirements` table, `retire_attachment_objects` RPC, `retire_attachment_cleanup_job_path` trigger, and `guard_retired_task_attachment_paths` trigger all read back as false/missing.
- Current production `sync_delete_tasks(jsonb)` body SHA-256 is `afdb03db83636d69f0b74521959ec8ce8bd1dc635c58a00045411259b5ab3d4e`, which is the direct preimage explicitly bound by the candidate migration. This validates the production preimage identity but does not validate the transformed patched hash until deployment/readback.

### Candidate repair receipts since the prior addendum

- `20261130120000_sync_delete_tasks_require_baseline.sql` had a real fail-open defect: two `NOT (helper_config = ... OR helper_config = ...)` search-path checks evaluated to NULL when `pg_proc.proconfig` was NULL. The candidate now uses `IS DISTINCT FROM` against both allowed layouts, so a missing `SET search_path` fails closed. Preimage backup: `D:\Code\dde-snapshots\db-chain-takeover-20261130-pre-searchpath-failclosed` (`C2173F806F2779BE5533EE0F92328155DB06E4025EA1500FCC01ECBB40EEE441`); post-fix migration SHA-256 `8B72147B79869E9DE25B22F9141CE153B2638AD33CB28698287274B7B0037664`.
- Synthetic PostgreSQL RED/GREEN evidence for that repair:
  - GREEN fixture `D:\Code\dde-snapshots\db-chain-takeover-20261130-searchpath-redgreen.sql`, SHA-256 `7597B69C83F58A3F84EB4C26CBB8432876AE0E63EF75160B2BA8E2BE6A72AB51`, patched the correct helper to expected SHA-256 `d47dce64a92924472032d996fcdd7f9ca6a6328b04730770325a62890601b502` and preserved `{"search_path=pg_catalog, pg_temp"}` before rollback.
  - RED fixture `D:\Code\dde-snapshots\db-chain-takeover-20261130-searchpath-red-only.sql`, SHA-256 `66128BBD27213D5BD726B039019DAEC434BE7903F790859876820FD2F77EE29A`, removed helper search_path with `RESET ALL`; the migration failed closed with `sync_delete_tasks wrapper/helper delegation, owner, search_path, or ACL drift; review required` before any patch.
- Client attachment cleanup was additionally hardened defensively: `applySuccessfulTaskDeleteRpc` now filters receipt `attachmentPaths` to the exact four-segment owner/project/task/object shape and keeps only paths whose task segment is in the applied `deletedTaskIds`; malformed or skipped-task paths are not sent to Storage cleanup. Regression evidence: `task-sync-operations.service.spec.ts` now passes 108/108, including `partial applied receipt filters attachment paths to deleted task scope`.
- Precise re-review of the server chain did **not** confirm the broader claim that normal `sync_delete_tasks` passes skipped IDs into `purge_tasks_v3`: the helper assigns `v_task_ids := v_kept` before calling `purge_tasks_v3`, and `purge_tasks_v3` iterates only the filtered input array. The client filter is therefore defense-in-depth for malformed/drifted receipts, not evidence that the reviewed happy path was broken.

### Updated chain matrix

| Chain | Current candidate status | Production status | Gate |
|---|---|---|---|
| Migration ledger/dry-run evidence | GREEN locally after fresh read-only ledger capture | Ledger still ends at `20261128210231`; candidate 20261129/30 migrations absent | Not deployment proof |
| sync_delete_tasks baseline fence | Candidate improved; RED/GREEN synthetic evidence green | Production still preimage `afdb03db...` | Must deploy and read back patched hash/behavior |
| cleanup cron/tasks/connections | Candidate designs exist but not deployed | **FAIL active**: unbounded non-attachment-aware cron path | Hold physical cleanup until safe sequence |
| attachment retirement | Candidate design exists; client defensive filter green | **FAIL absent**: table/RPC/triggers missing | Deploy + readback + race proof required |
| service_role storage deletion | Unresolved structural bypass | **FAIL/UNKNOWN** | Need DB-level DELETE trigger or exhaustive worker proof |
| ACL/RLS privilege convergence | Candidate migrations exist | **FAIL**: authenticated TRUNCATE/REFERENCES/TRIGGER on seven core tables; two sync tables not FORCE RLS | Deploy convergence + catalog readback |
| updated_at/stale-write triggers | Candidate migrations exist | **FAIL**: duplicate timestamp triggers observed on core tables | Deploy dedupe/stale-noop + verify no-update semantics |
| batch delete/conflict persistence | Focused client chains green; residual per-chunk throw and idempotent-replay coverage gaps | Not production proof | Add remaining regression coverage before release |

Production state remains fail-closed: `NO_RELEASE`, `productionProof=false`, `productionWrites=0`.

### Focused chain repair addendum — 2026-11-30 19:45 CST

- `attachment-cleanup-outbox` same-path replay now has deterministic operation ordering. New records carry a monotonic `sequence`; `retireAttachmentObjectsBeforeDelete` groups one retirement per path and selects the earliest durable intent by `sequence`, then `createdAt`, before operation ID. This closes the duplicate-path receipt mismatch exposed by `attachment-cleanup-outbox.service.spec.ts` while preserving every local operation until Storage success. Backup: `D:\Code\dde-snapshots\db-chain-takeover-20261130-pre-retirement-oldest-operation`.
- Combined focused verification is green: 19 files / 401 tests passed, covering task delete batching and partial skipped receipts, ActionQueue processors, attachment cleanup outbox/owner fence/retirement, offline command replay, migration contracts, ACL/trigger/index contract tests, and sync conflict persistence. `npm run typecheck` and `npm run quality:guard:encoding` are also green after these edits.
- These are candidate-local repairs only. They do not change the active production red gates: old unbounded cleanup cron remains live, attachment retirement protocol is absent, ACL/RLS/trigger convergence is undeployed, and service-role storage deletion still lacks a database-enforced retirement guard.

### Provenance/release-gate audit addendum — 2026-11-30 19:55 CST

- The current green `quality:guard:migration-dry-run` result is narrow: it proves declared alias-chain consistency and migration transaction classification only. It does **not** prove production provenance closure or deployability.
- Read-only cross-check classification: 250 local migration versions versus 178 production ledger rows. 115 local versions match production rows; 28 are declared alias sources whose own versions are absent and would block `db push`; 107 additional local versions are neither in the ledger nor declared alias sources. Of those 107, 16 share a name with a production row at a different version, while 91 have no same-name production row. Conversely, 35 production rows have no local file and no declared alias provenance.
- Therefore `db push` is not a safe release path in the current state: it can treat 135 local versions as new migrations, including convergence/repair SQL whose effects may already exist. Required before release: reverse ledger coverage validation, exact alias/provenance classification for the 91+16 local rows and 35 production-only rows, hard freshness bound independent of snapshot self-declared `maxAgeSeconds`, then fresh target/project-bound readback.

### Production performance/catalog addendum — 2026-11-30 20:05 CST

- `pg_stat_statements_info` reset at `2026-01-10 10:50:49.17952+00`; counters are cumulative and cannot prove current incidence by themselves.
- Current top normalized database workloads by total time include `widget_summary_wave1` (14,380 calls, 1,028,008 ms total, mean 71.489 ms), `consume_widget_rate_limit` (52,570 calls, 781,849 ms total, mean 14.873 ms), `sync_upsert_task` (43,058 calls, 405,692 ms total, mean 9.422 ms), direct task inserts, `sync_upsert_connection`, and `sync_upsert_project`. These are efficiency gates, not proof of incorrectness.
- Live function bodies show `widget_summary_wave1` scans owner projects and black-box pending/unread/preview slices. Black Box currently has user/project/updated key indexes, but no conclusion is made about adding a compound partial index until controlled `EXPLAIN` evidence exists. Unused-index hints remain candidates only.
- Local build evidence: normal `npm run build` succeeded and `quality:guard:build-deterministic` passed; `quality:guard:deploy-artifacts` remains red for the non-strict local artifact because `dist/stats.json` and TWA fingerprint environment are absent. This is an environment/artifact-gate failure, not production deployability.
- `quality:guard:artifact-trends` reports totalBytes growth from 8,399,899 to 13,099,991 (+56.0%) and file count growth from 259 to 371. This is a release-review warning requiring artifact classification before production release.

### Active destructive cron evidence — 2026-11-30 20:10 CST

- Current production `cron.job` readback shows `nanoflow-cleanup-deleted-tasks` active at `10 3 * * *` with command `SELECT public.cleanup_old_deleted_tasks();`, and `nanoflow-cleanup-deleted-connections` active at `20 3 * * *`.
- Current `cron.job_run_details` readback shows both jobs succeeded once per day for the last seven days. Latest task cleanup start was `2026-11-30 03:10:00 UTC`; latest connection cleanup start was `2026-11-30 03:20:00 UTC`.
- `cleanup_logs` has only one `deleted_tasks_cleanup` entry at `2026-11-04 03:10 UTC` and one `deleted_connections_cleanup` entry at `2026-11-19 03:20 UTC`; empty recent log windows are absence of observation, not proof that no rows were or will be affected.
- Therefore the destructive unbounded attachment-unaware cleanup path is not theoretical; it is live. The only safe sequence remains: hold/suspend the cron before deploying retirement-aware bounded replacements, then validate readback, worker parity, synthetic restore race, and bounded smoke before reactivation.

Pending authorized production-write proposal (not executed):
```sql
-- Reversible safety hold only; requires explicit user authorization.
SELECT cron.unschedule('nanoflow-cleanup-deleted-tasks');
SELECT cron.unschedule('nanoflow-cleanup-deleted-connections');
```
Readback required afterward:
```sql
SELECT jobid, jobname, schedule, active, command FROM cron.job
WHERE jobname IN ('nanoflow-cleanup-deleted-tasks','nanoflow-cleanup-deleted-connections');
```
If `unschedule` removes rather than deactivates the rows, the original schedules/commands above must be restored only after the safe sequence is complete. No production write has been performed in this turn.

### Production startup / Service Worker observation — 2026-11-30 20:12 CST

- Ego Lite read-only observation did **not** reproduce the historical cached-worker timeout in the current window. Normal entry completed in about 474 ms; bypass-query entry completed in about 708 ms. Both reached the NanoFlow UI, `readyState=complete`, and `/version.json` git SHA `0d6aeafaec7f869a6a4506b4bfd88253af91d605`.
- The active Service Worker controller was `https://nanoflow.pages.dev/sw-composed.js`, state `activated`, no waiting/installing worker, `updateViaCache=imports`. Normal navigation transfer size was 0 while the bypass-query navigation transferred 14,254 bytes, consistent with cache-vs-network differences but not proof of root cause.
- The rendered page still showed a backup reminder and `本地同步队列尚未确认，请保留站点数据`; this explicitly prohibits cache/data clearing and confirms queue-preservation requirements remain active.
- This is a current negative observation only. It does not close the historical startup incident, does not prove old-chunk/update-race behavior impossible, and does not satisfy cold/warm start or two-account production smoke requirements.

### Cross-chain gap and contract-suite evidence — 2026-11-30 20:20 CST

- Broad local contract verification is green: `npm run test:contract-specs` passed 127 files / 1,209 tests. This covers migration contracts, offline command identity, attachment scan/rescan, widget receipts, stale-write contracts, RLS/ACL privilege shape, fresh-init coverage, sync delete baseline, and startup service-worker static contracts. It is candidate-local evidence, not production proof.
- Cross-chain gap audit corroborates the same structural breakpoint: most chains have migrations and focused contracts, but production deployment/readback is missing. Newly explicit P1 gaps: (1) restore-vs-delete two-session synthetic race has never been proven; (2) stale-no-op paths lack proof of no row update/no timestamp advance/no notification across project/blackbox/focus/routine; (3) full disaster-backup roundtrip remains unclosed.
- Newly explicit P2 gaps: user_preferences production function readback absent; widget notify/action Edge/Vault/cron evidence absent; attachment scan/rescan live evidence absent; data-safety-freeze server semantics undefined after `personal_backup_snapshot` RPC retirement.

### Synthetic attachment race rerun — 2026-11-30 20:30 CST

- `scripts/tests/attachment-retirement-safety.py` was rerun in a managed synthetic Supabase PostgreSQL sandbox against the current candidate migration. Verdict: GREEN, 15/15 checks (`test-results/attachment-retirement-safety-rerun-20261130.json`). The migration hash in that receipt is the current `20261129130000` SHA-256 (`24dd57a402cf332544669ab90fd70cd4512065172c68b4ec7f09b4ecd35d3ace`). Sandbox `97eaa1e8-b97f-4f54-bb03-f32abc7ef8ff` was stopped afterward; container/data retained for audit.
- `attachment-retention-live-race.py` was rerun far enough to validate the restore-wins direction under the **current** `scripts/init-supabase.sql` SHA-256 `79ac0b15be17f06f5674421421543f8bcd9376a1614438d8797c77f6cf39e36b`: cleanup count 0, restored task retained one active attachment, and no cleanup job/retirement row was created (`test-results/attachment-retention-restore-race-rerun-20261130.json`).
- The cleanup-wins direction did **not** complete in the rerun: the interactive psql harness failed while writing `COMMIT` to the cleanup-first session (`[Errno 22] Invalid argument`). The output file records this harness error. Therefore the older GREEN two-direction receipt remains historical evidence only; it is not proof of the current fresh-init hash combination. This P1 remains open for a corrected harness rerun.

### Restore-vs-delete race closure — 2026-11-30 20:40 CST

- The synthetic two-direction race is now GREEN under the current candidate bytes. Receipt: `test-results/attachment-retention-restore-race-rerun-20261130.json`, SHA-256 `5F6A79F197EE5A18580620BF79EB49288288C7F68084B307CEA1B71BB5F28C28`.
- Bound inputs: current `scripts/init-supabase.sql` SHA-256 `79ac0b15be17f06f5674421421543f8bcd9376a1614438d8797c77f6cf39e36b`; current `20261129130000_attachment_object_retirement_protocol.sql` SHA-256 `24dd57a402cf332544669ab90fd70cd4512065172c68b4ec7f09b4ecd35d3ace`.
- Restore-wins direction: cleanup count 0; restored task retained one active attachment; zero cleanup jobs and zero retirement rows.
- Cleanup-wins direction: cleanup count 1; concurrent restore was observed waiting on the task lock and completed only after cleanup commit; durable state was task row absent, one cleanup job, one retirement row, and operation id `cloud-cleanup:260c1136542720d702895e05fdc2278c`.
- The earlier harness failure was explained: the minimal fixture schema lacked `public.task_tombstones`, so `cleanup_old_deleted_tasks()` errored inside the cleanup-first session and psql exited before `COMMIT`. After adding the missing synthetic tombstone/connection/cleanup-log tables, both directions passed.
- This closes the candidate-level restore/delete ordering proof only. It is not production proof and does not make the live cleanup cron safe.

### Project stale-noop synthetic proof — 2026-11-30 20:50 CST

- `scripts/tests/project-stale-noop.py` was run in managed synthetic PostgreSQL databases for all three reviewed layouts. All verdicts are GREEN:
  - public production-shaped layout: `test-results/project-stale-noop-public-20261130.json`, SHA-256 `97E8BDAB7A998562785CD0A4D408CFFA224DBA9A692BE3420972AC4789BD6C21`, 15/15 checks.
  - historical private-wrapper layout: `test-results/project-stale-noop-history-20261130.json`, SHA-256 `3A56822972E8E08D69A3AA46006E331241AA910FA6AEA450EFC6B2327EFD3470`, 17/17 checks.
  - fresh-init private-wrapper layout: `test-results/project-stale-noop-init-20261130.json`, SHA-256 `6AD5B90766623E24883D46C233A21B574658DD24A35F3CCD43E940BB4DC16E58`, 17/17 checks.
- The proofs cover the exact P1 semantics required by the chain review: stale payloads return `remote-newer`/`stale_project_payload`; row content, `xmin`, `ctid`, timestamp, and the update-hook counter remain unchanged; deterministic replay returns the same receipt without another entity write; fresh writes still increment the hook exactly once; wrong-owner writes are rejected; malformed/unknown function bodies and already-patched reapplication are rejected fail-closed; rollback restores the exact source.
- This closes the Project branch of the stale-noop proof at candidate level only. Equivalent blackbox/focus/routine proofs are still not established, and production remains on the old deployed behavior until an authorized migration is deployed and read back.

### Black Box owner fence and stale-noop probe — 2026-11-30 20:55 CST

- `blackbox-owner-conflict-race.py` was rerun against the current candidate owner-fence migration in a managed synthetic database. Verdict GREEN: late different-owner collision is rejected, other-owner content remains unchanged, RLS owner isolation holds, replay matches the rejection, function metadata is preserved, and rollback restores the exact source. Receipt: `test-results/blackbox-owner-conflict-current-20261130.json`.
- The stale-noop migration `20261129150000` was then applied to that synthetic database. It patched the owner-fenced body MD5 `1fe6a884b4b35db8ae54c226a1451399` to `28b76f9c1c521c0ab35801f0ccc1ac21`.
- Probe receipt: `test-results/blackbox-stale-noop-probe-20261130.json`, SHA-256 `EA6DBF1910AC93D348DE3353F3A0DE0A7BEBCD5E5A7F15A00E95B8F78B369DD8`. Entity-level stale behavior is GREEN: stale input produced no row update; row bytes, `xmin`, `ctid`, `updated_at`, and the update-hook count remained unchanged; exact replay returned the same receipt; a fresh write updated normally and incremented the hook exactly once.
- Protocol-level status remains unresolved/red: the stale receipt still returns `status=applied` with `stale_payload=true` rather than an explicit `remote-newer` conflict. Therefore the migration proves “no entity-write side effect” but does not satisfy the stricter uniform stale-result protocol required for release. Do not treat this as full closure.

### Black Box stale protocol clarification — 2026-11-30 21:00 CST

- Client review shows `applied + stale_payload=true` is not treated as a blind success. `BlackBoxSyncPushLayer` detects `result.stalePayload` and invokes authoritative remote reconciliation; if remote state cannot be reconciled, the local entry remains pending. Focused black-box sync suites pass 155/155, including the stale-applied reconcile scenario.
- Therefore the Black Box chain has evidence for data safety under its current compatibility protocol: the server does not write the entity row for stale input, and the client reconciles authoritative remote state instead of trusting the stale payload.
- The remaining concern is cross-entity protocol consistency and explainability, not an immediate proven data-loss path. Project now returns `remote-newer`; Black Box returns `applied+stale_payload` and relies on client reconciliation. Release review must either accept and document this compatibility contract with tests, or converge it before deployment. It must not be described as fully uniform.

### Migration provenance reverse-coverage guard — 2026-11-30 21:05 CST

- The false-green dry-run gate has been corrected at candidate level. `scripts/validate-migration-dry-run-rollback.cjs` now performs reverse provenance coverage: every production ledger row must be explained by an exact local migration pair, a declared alias row, or an explicit `productionOnly` entry with a non-empty reason; every local migration must be deployed under its exact pair, declared as an alias source, or explicitly listed in `pendingLocalMigrations` with a non-empty reason.
- Current real-worktree result is now correctly red, not green: the guard emits exact `migration-ledger-unexplained-production-row:<version>:<name>` entries for production-only rows and `migration-ledger-unapplied-local-version:<version>:<name>:<path>` entries for undeployed/unclassified local migrations. This is safer than the prior narrow green because it prevents `db push` or release planning from treating an unclassified migration set as deployable.
- Regression coverage: `src/tests/scripts/validate-migration-dry-run-rollback.spec.ts` passes 42/42 with 1 pre-existing skip. It includes a negative fixture proving unexplained production rows and undeclared local pending migrations fail closed, plus a positive fixture proving exact `productionOnly` provenance is required for newer production rows.
- A machine-readable classification snapshot was generated at `test-results/migration-provenance-reverse-coverage-20261130.json`, SHA-256 `0C4344B4AFC3087F601ECA74669B54DF86951C5FA9456C921721BA118AC103ED`: 250 local migrations, 178 ledger rows, 115 local versions in ledger, 135 absent (28 declared alias sources, 107 unclassified), 21 same-name/different-version candidates, and 33 production rows without exact local/alias explanation at report time. Counts are time-specific and must be regenerated after provenance classification.
- `npm run typecheck` and `npm run quality:guard:encoding` remain green after the validator change. The real dry-run gate must stay red until the provenance rows are classified with evidence, not merely whitelisted.

### Auth/GoTrue current-window evidence — 2026-11-30 21:10 CST

- Bounded auth log query for the current 24-hour window found no rows matching HTTP 5xx, error/fatal/panic levels, or `confirmation_token` text. This is absence of observation in that window only, not proof that the historical GoTrue defect is resolved.
- Current `auth.users` aggregate readback: 21 users; `confirmation_token`, `recovery_token`, and `email_change_token_new` NULL counts are all 0; rows with sent confirmation/recovery but missing corresponding token are also 0. No Auth rows were modified.
- `auth.schema_migrations` latest visible versions include `20261116120000`, `20261030120000`, and `20260911120000`. This is schema-version evidence, not a complete GoTrue binary/platform version readback. Exact GoTrue service version remains `UNVERIFIED` through the available read-only surfaces.

### Early provenance effect evidence — 2026-11-30 21:20 CST

- Read-only production function MD5/catalog checks were executed to upgrade the early provenance map beyond static suspicion. Machine-readable local/prod comparison: `test-results/production-function-md5-local-candidates-20261130.json`, SHA-256 `BC0B6C1CC383C1EB89CB39ACD957F38598E3733C8DA82173BF21BB7625311A9B`.
- Production catalog confirms many early repair effects exist: `data_safety_flags`, `data_safety_flag_audit`, `sync_trusted_client_deployments`, `sync_write_quarantine`, `task_change_audit`, `task_change_audit_archive`, `black_box_entries.completed_at`, resurrection/stale/audit triggers, and key indexes. `task_change_audit_archive_owner_id_changed_at_idx1` is absent, consistent with the intended DROP-side effect.
- 12 of 18 compared production function bodies have exact local candidate matches. Important matches include `sync_extract_local_updated`, `sync_upsert_blackbox_entry`, `batch_upsert_tasks`, resurrection/data-safety/quarantine/audit helpers, and `rls_auto_enable`.
- Six production functions have no exact local candidate by simple prosrc MD5 comparison: `sync_upsert_task`, `sync_upsert_connection`, `sync_upsert_project`, `sync_delete_tasks`, `prevent_external_source_links_stale_write`, and `set_black_box_completed_at`. These are not automatically hotfix-only rows: wrapper/private replay transformations, exact comment-byte drift, or later convergence can explain some. They remain provenance-review items and must not be silently aliased.
- In particular, production `sync_upsert_project` prosrc MD5 is `0deb49ab6bc849ed4a83db07ed53823c`, while local historical `20260515100000` body MD5 is `10fd372c190c5e3ce0be00791d4c482c`. The candidate stale-noop migration explicitly treats the production form as a distinct reviewed preimage. This corroborates the early-map warning that `20260518153726 fix_sync_upsert_project_stale_guard_variables` cannot yet be collapsed into a local alias.

### 20261124 production-only readback matrix — 2026-11-30 21:30 CST

Read-only production checks were executed for the 20261124 provenance batch. Results change several static candidates into evidence-backed non-equivalents:

- **Legacy helper ACLs are mixed, not fully converged:** `batch_upsert_tasks(jsonb[],uuid)` has no authenticated/service_role EXECUTE, supporting a strict retirement effect for that function. However `purge_tasks_v3`, `safe_delete_tasks`, `purge_tasks_v2`, `append_task_attachment`, `remove_task_attachment`, and the admin/tombstone helpers still show `service_role EXECUTE=true` (anon/authenticated false). Therefore the static A1/A2/A3 alias candidates cannot be treated as fully net-applied; they remain **related but not proven equivalent**.
- **`get_full_project_data(uuid)` is SECURITY INVOKER** (`prosecdef=false`) but still has `service_role EXECUTE=true`. This proves the invoker portion of the retirement effect while contradicting the full ACL retirement shape in the local candidate.
- **`sync_upsert_task(jsonb)` ACL matches the repaired target shape:** authenticated EXECUTE true, service_role false, anon false. Its body is a production-specific write-intent wrapper and does not exactly match the local 20260727 body hash, so ACL repair effect is supported but byte-level source provenance remains distinct.
- **Index readback:** keyset/widget/retention replacement indexes exist, valid and ready. However `idx_task_tombstones_task_id` also still exists even though it is one of the redundant-index retirement targets. Redundant-index retirement therefore cannot be considered fully applied.
- **Read RPC invoker convergence is confirmed** for `get_dashboard_stats`, `get_all_projects_data`, `get_projects_list`, and `list_project_heads_since`: all have `prosecdef=false`.
- **Canary rollback terminal state is confirmed:** `sync_rpc_canary_devices` table absent, canary helper functions absent, and all 11 checked mutation RPC bodies lack `sync_assert_rpc_canary_authorized`. This supports the effect of the production-only rollback row, not a forward deployable migration.
- Focus/routine/user-preferences upsert bodies do not expose the exact `sync_resolve_operation_replay` string in this readback, so the `restore_focus_sync_*` rows remain `UNKNOWN` and cannot be classified from this surface alone.

These readbacks are evidence for current state only. They do not justify writing alias manifest entries yet, and they do not reopen a path to `db push`.

### Deployed cleanup-attachments worker readback — 2026-11-30 21:40 CST

- Supabase Edge Function readback shows `cleanup-attachments` is ACTIVE at version 3, `verify_jwt=false`, `ezbr_sha256=97af90d475c38f8b533ebaf462ce59d21eb25dd0dc6a9c0906458229f14cd8c8`, with entrypoint metadata rooted at `/Code/dde-main-20261128/supabase/functions/cleanup-attachments/index.ts`.
- The deployed `cleanup-outbox.ts` content read back from the function is **not** the current candidate-safe implementation: its `deleteStorageObject` directly calls `client.storage.from(job.bucket).remove([job.objectPath])` without first calling `retireAttachmentObjectsBeforeDelete` / `retire_attachment_objects`.
- The candidate local implementation does include a retirement gate (`supabase/functions/cleanup-attachments/cleanup-outbox.ts` lines 139–148). Therefore the deployed worker is stale relative to the required safety protocol. If invoked, it would bypass the retirement chain even if the database protocol were later deployed.
- Bounded function logs for the current 24h window returned no observed `cleanup-attachments` invocation rows. This is absence of observation, not proof that no invocation happened outside the window and not proof the worker is safe.
- This raises the release-blocking severity of the cleanup chain: before enabling any cron/secret invocation, the retirement-aware worker must be deployed and its deployed source read back. Until then the live database cron and the stale worker are both unsafe paths.

### ActionQueue conflict persistence seam correction — 2026-11-30 21:45 CST

- The first full local `npm run test:run` exposed five real failures in `action-queue-processors-project-update.spec.ts`: conflict handlers are now an awaitable persistence seam returning `Promise<boolean>`, but older fixtures still behaved as fire-and-forget callbacks. This is exactly the P1/P2 seam the database review required to close: a queue item must not be acknowledged before conflict evidence is durable.
- Root-cause correction made in tests/harness, not by weakening implementation: the default harness handler now resolves `true`, exact call assertions include the `isCurrent` fence callback, and stale queue-view conflict capture is expected to fail closed with `SYNC_PROJECT_CONFLICT_PERSISTENCE_PENDING` instead of being acknowledged.
- Focused verification after correction: 4 files / 172 tests passed (`action-queue-processors-project-update`, `action-queue-processors.service`, `action-queue-project-processors.service`, registration). `npm run typecheck` and encoding remain green. A second full `npm run test:run` has been started to replace the earlier lane-level red result with authoritative current evidence.

### Full local test closure — 2026-11-30 21:55 CST

- Third full `npm run test:run` completed with exit code 0 after the ActionQueue test-contract correction. All selected lanes finished green: node-minimal shared segments, browser-minimal shared/forced-isolate segments, node-minimal forced-isolate, and node-minimal exclusive.
- The previous full run's only residual failure was the Context7 key-pool 40-worker reservation test under matrix contention; focused rerun passed 26/26 and the third full run passed the same test. It is treated as a resource-contention flake observation, not silently ignored.
- Full-run evidence now includes the long exclusive CodeGraph suite (4 files / 698 tests), 454-test overlay suite, 1,715-test node shared segment, 1,523-test browser shared segment, and 1,105-test final node shared segment. The full test command, not just focused tests, is green in the current candidate worktree.
- Local gates now stand at: full `test:run` GREEN, `typecheck` GREEN, `lint` 0 errors / existing warnings, normal build GREEN, build determinism GREEN, encoding/secrets GREEN. `quality:guard:migration-dry-run` is intentionally RED after reverse provenance coverage exposed 33 unexplained production rows and 107 unclassified local versions. `quality:guard:deploy-artifacts` remains RED for non-strict local artifacts (`dist/stats.json`, TWA fingerprint environment); artifact trends remain a review warning.
- This does not change production state. The live unbounded cleanup cron and the deployed non-retirement-aware cleanup worker remain release blockers, and no production write/deploy was performed.

### Final full-suite rerun — 2026-11-30 21:55 CST

- The third full `npm run test:run` completed with exit code 0 after the ActionQueue conflict-seam test correction. All node-minimal and browser-minimal shared/forced-isolate/exclusive segments passed, including the long exclusive CodeGraph suite (4 files / 698 tests), the 454-test overlay suite, and the previously flaky Context7 40-worker reservation test.
- The earlier full-run failure is retained as a flake observation: focused Context7 state-store rerun passed 26/26 and the third full run passed all 80 files / 1,105 tests in that final node segment. No source weakening or test skip was used.
- Local candidate verification is now: full test matrix GREEN; typecheck GREEN; lint 0 errors (existing warnings); normal build GREEN; build deterministic GREEN; encoding and secrets GREEN. Migration dry-run remains intentionally RED for unresolved provenance; deploy-artifacts remains RED for non-strict local artifact inputs.
- Production state is unchanged: `NO_RELEASE`, `productionProof=false`, `productionWrites=0`.

### Final local verification and production safety gate — 2026-11-30 22:05 CST

- Full-suite receipt written to `test-results/full-test-run-receipt-20261130.json`, SHA-256 `F09F2BD374B9A550EC80F73F01A39C9ED820825FD30D7217A068E7FD134A87F3`. The third `npm run test:run` exited 0 across 13 lane reports: 3,036 test suites, 12,791 tests, 0 failed, 73 pending/skipped.
- `npm run build:stats` completed and produced `dist/stats.json` (2,350,213 bytes, SHA-256 `EC21CBCD1A82899E72465D249312200A2DBF9AC30DFBDE993223967B34DDC8C9`). `quality:guard:deploy-artifacts` then passed with the repository's committed TWA fingerprint (`app.nanoflow.twa`, fingerprint from `public/.well-known/assetlinks.json`) and 372 artifacts.
- `quality:guard:artifact-trends` remains red against the live production baseline `61e79ea4…`: totalBytes 8,399,899 → 13,099,991 (+56.0%), fileCount 259 → 371, ngsw assets 249 → 361. This baseline is production-identity evidence and must not be refreshed before a verified production deployment. The growth requires artifact classification and is a release-review gate, not silently waived.
- The reverse-provenance migration dry-run gate remains intentionally red until the 33 unexplained production rows and 107 unclassified local versions are classified with evidence.
- `pg_cron` readback confirms `cron.alter_job(job_id bigint, schedule text, command text, database text, username text, active boolean)` is available to postgres. A reversible safety hold can therefore be `cron.alter_job(4, active => false)` and `cron.alter_job(5, active => false)`, followed by `cron.job` readback; no business data or Auth rows are touched.
- Production state remains fail-closed and no production write/deploy has been performed. Explicit authorization is still required for the cron hold.

## Database chain takeover addendum — 2026-11-30 23:59 CST

- Production migration ledger was re-read through the project-scoped Supabase MCP and now reports **188** rows ending at `20261130143735_bounded_soft_delete_connections_cleanup`, not the earlier 178. The 15 newest rows cover the 20261128–20261130 candidate batch; six of them were applied under different production versions than their repository filenames.
- Attachment retirement protocol is now **live**: `attachment_object_retirements`, `retire_attachment_objects`, `retire_attachment_objects_internal`, `retire_attachment_cleanup_job_path`, and `guard_retired_task_attachment_paths` all read back with the reviewed bodies; `cleanup_old_deleted_tasks` and `cleanup_old_deleted_connections` are bounded (`LIMIT 5000`, `SKIP LOCKED`, path advisory locks, attachment outbox writes). The earlier "retirement protocol absent / unbounded cron" statements in this document are superseded.
- The deployed `cleanup-attachments` Edge Function is version 4 (`ezbr_sha256=30cf7d1c…`), and its three source files match the local retirement-aware implementation, including `retireAttachmentObjectsBeforeDelete` before every Storage removal.
- New production P0 found in the replay chain: `sync_upsert_project`, `sync_upsert_connection`, `sync_upsert_blackbox_entry`, `sync_delete_tasks`, and `sync_delete_project` still run their pre-20260628 bodies. They never call `sync_resolve_operation_replay`, and recent `sync_operation_log` rows confirm it: 14-day `project` 64/64 and `connection` 36/36 rows have NULL `payload_digest`, while `task` 130/130 and `focus-session` 67/67 have digests. The same `operation_id` replayed with a different payload can therefore return the cached old result and silently drop the new write.
- Candidate forward migration `supabase/migrations/20261130160000_sync_rpc_replay_digest_convergence.sql` preserves the current production bodies by renaming them to `*__unguarded_20260628`, then installs replay-digest wrappers plus the bounded `sync_delete_tasks` input checks for all five RPCs. It does not touch the task/focus/routine wrappers that already use the helper. Synthetic PostgreSQL evidence: the migration applied cleanly and a DO-block probe verified body delegation, same-payload cached replay, different-payload rejection (`operation_id_payload_mismatch`), bounded task-id rejection at SQLSTATE 22023, and the intended ACL shape (authenticated wrapper execute, no anon, no helper execute).
- Candidate forward migration `supabase/migrations/20261130161000_bounded_cleanup_old_logs_convergence.sql` replaces the still-live unbounded `cleanup_old_logs()` with the already-reviewed 5000-row `SKIP LOCKED` implementation. Synthetic probe: 6,000 expired rows drained 5000 → 1000 → 0 across three calls with the recent row preserved; service_role-only EXECUTE.
- Contract tests were extended in `src/tests/contracts/sync-rpc-payload-digest-replay.contract.spec.ts` to cover the production convergence migration (all five RPCs, delegation targets, replay-before-bound ordering). `npx vitest run` on that file is green (15/15); `scheduled-log-scan-cleanup-batching` is green (2/2); `npm run typecheck` is green.
- Still open and unchanged: provenance/dry-run guard remains RED (188-row baseline reclassification in progress), no attachment cleanup cron is scheduled, no post-migration production execution proof for job 4 / the worker exists, legacy `purge_tasks*`/`cleanup_deleted_attachments` service-role bypasses remain, and the explicit-purge local-enqueue window and worker partial-failure HTTP 200 semantics remain P1. No production write or deployment was performed in this step; `productionProof=false`, `NO_RELEASE`.

- Candidate forward migration `supabase/migrations/20261130162000_schedule_cleanup_attachments.sql` closes the unreachable worker tail: it adds `public.invoke_cleanup_attachments_worker()` (reads `widget_notify_base_url` and `cleanup_attachments_bearer` from Vault at runtime, posts to `/functions/v1/cleanup-attachments` with the maintenance bearer) and schedules `nanoflow-cleanup-attachments` at `50 3 * * *`. The cron command stores only the function name, never the bearer. Synthetic PostgreSQL probe verified the exact URL/header, the cron command, no secret in `cron.job`, and postgres-only EXECUTE.

- Candidate forward migration `supabase/migrations/20261130163000_retire_legacy_attachment_mutation_service_role.sql` retires direct service-role EXECUTE on `purge_tasks`, `purge_tasks_v2`, `purge_tasks_v3`, `cleanup_deleted_attachments`, `append_task_attachment`, `remove_task_attachment`, and `safe_delete_tasks`. The owner `postgres` keeps EXECUTE, so `sync_delete_tasks` continues through its SECURITY DEFINER path. Synthetic probe verified all seven API-role grants are gone, owner EXECUTE remains, and an authenticated caller can still invoke a postgres-owned SECURITY DEFINER wrapper that calls `purge_tasks_v3`.

- Candidate forward migration `supabase/migrations/20261130164000_durable_explicit_purge_outbox.sql` rewrites `purge_tasks_v3` to lock the target task rows, collect `attachment_object_paths`, delete the tasks, and insert `attachment_cleanup_jobs` in the same transaction. The cleanup-job trigger writes the retirement proof before commit, so a client crash after the RPC cannot orphan Storage objects. Fresh-init Supabase sandbox probe passed with a normal task and an already-tombstoned task: 2 tasks purged, 4 paths returned, 2 tombstones, 4 cleanup jobs, 4 retirement rows, no identity drift, and a second purge was idempotent (0 purged, 4 jobs unchanged).

- Candidate forward migration `supabase/migrations/20261130165000_attachment_cleanup_dead_letter.sql` caps `fail_attachment_cleanup_job` at 10 attempts; the 10th failure sets `next_attempt_at=infinity`, clears the claim, and prefixes `last_error` with `dead-letter:`. The worker's partial-failure response now returns HTTP 500 instead of 200 when `success=false`, and the no-op 200 branch requires zero `dbErrors`. Synthetic probe verified attempt 9 -> 10, infinity, claim release, dead-letter text, service_role-only EXECUTE.

- Candidate forward migration `supabase/migrations/20261130166000_project_owner_rls_deleted_at_convergence.sql` makes `user_is_project_owner` require `deleted_at IS NULL`, so tasks/connections/task_tombstones RLS policies no longer treat a soft-deleted project as writable. Candidate forward migration `supabase/migrations/20261130167000_project_scoped_graph_fk_convergence.sql` adds a unique `(id, project_id)` target and replaces the single-column parent/source/target FKs with composite same-project FKs (`ON DELETE SET NULL (parent_id)` for parent, `ON DELETE CASCADE` for endpoints). Fresh-init Supabase sandbox probe verified active-vs-soft-deleted ownership, rejected cross-project parent/connection writes, accepted same-project graph writes, and confirmed all three composite FKs are validated.

- Candidate forward migration `supabase/migrations/20261130168000_widget_black_box_receipt_retention.sql` adds `cleanup_widget_black_box_action_receipts(integer)` (5000 default, `SKIP LOCKED`, expired `expires_at`) and schedules `nanoflow-cleanup-widget-black-box-receipts` at `55 3 * * *`. Synthetic probe: 6000 expired rows drained 5000 -> 1000 -> 0, future row preserved, API roles cannot execute, cron command present.

- Reconstructed `supabase/migrations/20261130143735_bounded_soft_delete_connections_cleanup.sql` from the production ledger `statements` field, so the recent bounded connections cleanup row now has a local exact source instead of only an init-supabase semantic equivalent.
- Added `src/tests/contracts/database-chain-convergence.contract.spec.ts` (8 tests) covering bounded log cleanup, scheduler/Vault separation, legacy ACL retirement, durable purge outbox, dead-lettering, deleted-project RLS, composite graph FKs, and black-box receipt retention. Focused run: 8/8 green.
