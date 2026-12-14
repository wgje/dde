---
title: Schema Migrations
status: canonical
audience: ai-agent, maintainer, operator
last_verified: 2026-12-14
source_paths:
  - supabase/migrations/
  - src/models/
  - src/config/sync.config.ts
---

# Schema Migrations

Use [../migration-playbook.md](../migration-playbook.md) as the full checklist.

## Required Updates

- migration SQL
- model fields
- Supabase row types
- field selectors
- row mappers
- import/export
- tests
- Context7 reference docs

## Verification

```bash
npm run docs:context7:validate
npm run test:run:services
```

## Production drift repair: bounded project-head page

The client-side project probe calls the bounded owner-scoped
`list_project_heads_page(timestamptz, timestamptz, timestamptz, uuid, integer)`
RPC. If a target project has the legacy `list_project_heads_since` function but
not the bounded page function, apply the forward repair migration
`20261127081154_restore_project_head_keyset_rpc.sql`. It changes no business
rows: it restores the stable invoker function, limits pages to 100 rows, keeps
the composite `(updated_at, project_id)` cursor deterministic, grants execute
only to `authenticated`, and revokes the retired unbounded function grant.

## 2026-11-28 sync safety migrations

- `20261128090000_atomic_focus_routine_owner_upsert.sql`: drift-gated forward patch for Focus Session and routine-task RPC conflict updates. The live body MD5 must match the reviewed preimage; otherwise the migration fails closed. The conflict `UPDATE` is filtered by `user_id = auth.uid()` and a zero-row `RETURNING` result is logged as `unauthorized`. No business rows or Auth rows are rewritten.
- `20261128100000_offline_command_receipt_identity.sql`: adds nullable `sync_command_log.command_digest`, installs a stable identity helper, and binds normal/unique-violation replay to the identity and digest. Historical NULL-digest receipts remain reconciliation-pending. The fresh-init script contains the same final convergence block.
- `20261128185509_attachment_storage_generation_paths_20261129.sql` (production ledger name `attachment_storage_generation_paths_20261129`): historical generation-path migration; legacy attachments without `storageGeneration` keep the legacy path while restored/re-uploaded attachments use a new generation. Replay it before `20261128210231_attachment_purge_extension_regex_fix_20261129.sql`, which corrects the extension regex. The final fresh-init convergence block contains the corrected regex; test full version order rather than relying on filenames in an older checkout.

## 2026-11-29 bootstrap and updated_at convergence

- `scripts/init-supabase.sql` now includes the service-role-only `widget_focus_action_receipts` table, `apply_widget_focus_action` RPC, and bounded receipt cleanup function; the RPC definition remains identical to migration `20261121060000_widget_focus_action_durable_receipt.sql`. The table is FORCE RLS with no Data API table grants. Fresh-init no longer treats this live runtime chain as an intentional omission.
- `20261129140000_updated_at_trigger_deduplication.sql` removes only the verified duplicate `BEFORE UPDATE` triggers from projects, tasks, connections, preferences, and Black Box entries after proving the canonical trigger set and timestamp-only function body. It changes no rows. The legacy helper functions remain so rollback can recreate the previous trigger bindings; see the migration's preflight and the trigger-dedup contract.
- Validation uses a disposable, synthetic Supabase database cloned from the managed test profile; it is not production evidence. Before production, verify the migration ledger, exact trigger/function catalog, and update behavior on the target project.

Before production application, capture target-bound migration and function evidence, run the migration in a disposable clone or approved branch, verify readback and owner-isolation behavior, and retain a rollback/export path. A generated Supabase type snapshot reflects the linked schema at generation time and does not prove either migration has been deployed.

## Database chain remediation (2026-12-01)

The ordered exact-target plan is `docs/audits/2026-12-01-migration-forward-plan.md`. Graph/CAS owns its transaction; replay identity, offline retry, cleanup recovery and graph lookup migrations need a transaction wrapper. Full initialization contains static tested terminal definitions and the missing Nov 30 purge outbox, dead letter, active-owner helper, composite FKs, cleanup invoker and receipt retention.

`sync_operation_log.replay_identity_digest` is additive; do not guess legacy NULL identities. Command retry generation and bounded attempt history preserve explainable same-ID replay without repeating projection. `attachment_cleanup_recovery_events` retains immutable service-only receipts after job completion, without cascading Auth/business foreign keys.

Explicit recovery requires a client-generated UUID, exact path, finite baseline and reason. Changed intent under the same UUID fails. Inspection is bounded/keyset-paged; requeue uses row lock and CAS; normal claim tokens fence stale workers. It does not revive retired paths or change Storage. Full same-project child lookup indexes replace superseded parent/target single-key indexes.

The refreshed 197-row ledger retains unresolved historical source/effect differences. Broad `db push`, including dry-run, stays blocked by the no-spawn guard. Never repair metadata, invent aliases or weaken guards to convert unknown history into success. Review only a concrete exact migration set and keep source/catalog preimages for forward recovery.

## 2026-12-07 selected source-bound safety corrections

The five-file 040/050/070/090/110 batch is a candidate until official target-bound
applications and ledger/catalog readback exist. It does not authorize broad
`db push`: the 107 unmatched local versions remain a genuine RED gate, not a list
to replay or exempt. The established selected-MCP procedure is documented in
`docs/audits/2026-12-01-migration-forward-plan.md`.

- 040 now upgrades the formatted fresh-init `a6e7` body to the exact `771ff983`
  postimage instead of misclassifying it as complete. Compact `154324` / `6b48`
  preimages converge to `d308f517` / `a302d3c4`. The metadata gate runs before
  accepting any final body; unknown body/owner/ACL/search-path drift is rejected.
- 090 accepts an already-patched connection helper only when its complete body
  MD5 is `ff79a3724c4e11a28b387837b8c82413` and its private postgres-owned
  SECURITY DEFINER metadata matches. Mere marker presence is not convergence.
  Default rollout remains legacy; no owner is implicitly promoted to hard mode.
- 110 revalidates current project ownership and active state before apply/replay,
  restore, member reads and manifest lookups. Historical manifest ownership does
  not grant access after project transfer or soft deletion. The entire install
  is transaction-bound with 5-second lock and 60-second statement limits;
  pre-existing helper signatures require reviewed complete bodies and metadata,
  and helper OIDs are retained instead of unconditionally dropped.
- These corrections preserve existing row columns and RPC argument/return types;
  the reviewed `src/types/supabase.ts` contract has no new structural fields.
  Fresh-init embeddings are synchronized from exact source sections while
  preserving unrelated trailing routine-completion convergence.

Recovery evidence must include real local snapshots, original IDs, cursors,
queues and unknown/review items, plus protected server graph/tombstone/log/ledger
exports. A hash/count alone is not a restorable export. Private data and keys
must stay out of the repository and chat. Local synthetic SQL rehearsals, encrypted
export readback, production application and authenticated runtime smoke are
separate proof categories; none implies the others.

### 2026-12-07 selected hosted readback and policy-only follow-up

The five selected migrations have actual hosted versions and per-statement PG
SHA256 witnesses in `docs/audits/2026-12-07-selected-production-receipt.json`.
Four statements match exact source bytes. The connection identity statement
was transmitted by its caller without exactly the final LF; actual host tool
arguments and PG bytes match. Keep the original source hash and raw remote
hash separate; only an explicitly enumerated one-byte terminal-LF proof is
accepted, never a general trim/normalization rule. No SQL token differs and no
retry is justified merely to add that LF. Baseline219 statement fingerprints
remain unchanged; the102 unmatched historical sources remain RED.

Supabase's official RLS guidance recommends an uncorrelated
`(SELECT auth.uid())` InitPlan for request-constant owner checks. The policy-only
follow-up preserves postgres-only policy roles, all owner/correlation filters,
RLS/FORCE RLS and table grants, and changes no columns or RPC signatures. These
policies are defense-in-depth for private manifest tables, not a claim of
measured user-visible speedup on the SECURITY DEFINER RPC path.


The policy follow-up is now separately recorded in
`docs/audits/2026-12-07-policy-initplan-production-receipt.json`. Its original
6040-byte source ends in a semicolon, not LF. The successful caller payload
adds exactly one terminal LF (6041 bytes); raw host and PG SHA256 match.
This is a separate exact addition proof, not the earlier090 omission exception.
The prior failed caller transcription rolled back and its unchanged224-row
ledger/policies were read back before correction. Preserve failed-call evidence;
never label it a source defect or platform normalization. Current225 rows
still leave102 historical sources unmatched; neither aliases nor receipts
authorize broad history replay or prove authenticated application behavior.

## 2026-12-12 task-structure parking null semantics

`20261212093854_task_structure_parking_null_semantics.sql` narrows a comparison
boundary in the task-structure parking/recovery RPCs. PostgreSQL distinguishes
SQL `NULL` from the JSONB literal `null`; the migration intentionally treats
those two representations as equivalent for the parking metadata preimage
check, while keeping JSON objects and SQL `NULL` distinct. This prevents a
valid legacy JSONB-null preimage from being rejected without broadening object
matching.

The production readback is recorded in
[`docs/audits/2026-12-12-production-ledger-task-parking-null-readback.json`](../../audits/2026-12-12-production-ledger-task-parking-null-readback.json).
It includes the target ledger transition, statement/source digests, function
owner and ACL readback, and the explicit `productionProof=false` gate. A local
source hash or hosted readback is not by itself a release approval; retain the
migration ledger, rollback/export evidence, and authenticated smoke evidence
separately.

Supabase's JSON guidance recommends `jsonb` for queryable structured payloads,
and the current documentation also records that SQL `NULL` and JSON `null`
remain distinct values in JSON/JSONB data. The migration's narrow equivalence
is therefore a compatibility rule at this RPC boundary, not a general JSON
comparison rule.

## 2026-12-13 four historical alias identities

Four historical local sources are now declared as aliases of already-applied ledger
rows: `20260511024000` -> `20260512035436`, `20260511030000` -> `20260512035416`,
`20260531063500` -> `20260531064621`, and `20260531070000` -> `20260531065823`.

Each source SHA-256 is pinned in the alias manifest. Each target local file's byte
length and MD5 equal the hosted `schema_migrations.statements` capture, and normalized
SQL equality was checked with string/dollar-quote/comment-aware normalization. Three
same-name later revisions are negative controls and are not aliases.

This is an identity declaration only. It executes no SQL, does not prove current
catalog, data or ACL equivalence, and does not close the remaining 98 unmatched
historical sources. The migration gate moved from 102 to 98 unmatched and remains
`PRODUCTION_GATE_HOLD`.

Evidence: [four-migration alias receipt](../../audits/2026-12-13-four-migration-alias-identity.json).

## 2026-12-13 eight proven retired-index archives

Eight historical migrations (`20260728000400` through `20260728001100`) only validate and
drop unused legacy indexes. Their original bytes now live in
`supabase/migrations/archive/20261213-retired-index-provenance/` with SHA-256 preserved.

Each index is created and later dropped in `scripts/init-supabase.sql` (net absent), and the
applied `20261124030832_legacy_index_redundancy_retirement_apply.sql` contains all eight
`DROP INDEX IF EXISTS` statements. The successor file SHA-256
`9759081af013d19d57b8b307ed0d7927109a5c482db3cd241b32686883e86e6c` equals the ledger
`joined_lf_sha256`. A fresh read-only catalog check returned zero rows for all eight index names.

The migration gate moved from 98 to 90 unmatched sources and remains
`PRODUCTION_GATE_HOLD`. This is fresh-init and catalog-absence evidence, not current
data/ACL equivalence or production proof. Do not re-run archived files on a new project.

Evidence: [retired-index archive receipt](../../audits/2026-12-13-retired-index-archive-readback.json).
## 2026-12-14 widget receipt retention

`20261214090000_widget_receipt_retention.sql` installs the missing bootstrap receipt cron schedule and adds a bounded rotate receipt cleanup. Rotate receipts become eligible only after `binding_expires_at` plus a 30-day post-binding grace period; each invocation deletes at most the requested batch with `FOR UPDATE SKIP LOCKED`. The rotate cleanup function is postgres-owned, uses an empty search path, and has no `EXECUTE` grant for `anon`, `authenticated`, or `service_role`; the pre-existing bootstrap cleanup keeps its historical `service_role` grant, which is separately pinned by the behavior fixture.

The migration adds the exact `(binding_expires_at, device_id, operation_id)` retention index. The prior rotate migration accepts either its original two indexes or those two plus this exact third index during replay; any other extra index still fails closed. Both named cron rows must be active, owned by `postgres`, and bound to `current_database()`.

The migration fails closed with `WIDGET_RECEIPT_RETENTION_CRON_UNAVAILABLE` when `cron.job` is absent; it never reports a silent successful skip. Unschedule is scoped to the current database. Synthetic Supabase behavior covers the inclusive 30-day boundary, multi-batch deletion, invalid arguments, wrong cron owner/database, bootstrap historical ACL preservation, a `dblink`-held row proving `SKIP LOCKED`, repeated migration application, and exact index replay. This is synthetic and repository-source evidence only. The migration and cron jobs have not been applied to production by this change.

### Retention prestate and rollback boundary

Both `public.widget_bootstrap_receipts` and `public.widget_rotate_receipts` must be postgres-owned relational tables with RLS and FORCE RLS enabled, no policies, and no `anon`, `authenticated`, or `service_role` table privileges; the migration aborts with `WIDGET_RECEIPT_RETENTION_TABLE_AUTHORITY_DRIFT` otherwise. The bootstrap job is scheduled at `03:35` to avoid the existing `03:20` maintenance task; rotate remains at `03:25`.

Before apply, capture the two named cron rows, both receipt-table RLS/ACL snapshots, rotate row counts and `binding_expires_at` bounds, the exact retention index definition, both cleanup function definitions/owners/ACLs, and ledger presence. The supported post-commit rollback only unschedules the two exact job names in `current_database()`; it retains the rotate function, index, table data, and unexpired receipts. It does not restore rows already removed by cleanup. A same-named pre-existing job and any exact schema prestate restoration require a separately approved forward repair based on the captured snapshot. See the operator handbook for the capture and unschedule SQL.