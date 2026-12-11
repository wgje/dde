# Task structure selected forward plan — 2026-12-11

Status: `HOSTED_STRUCTURE_SMOKE_VERIFIED`; `productionWrites=5` (schema applies;
widget writes separate); `productionProof=false`;
`releaseGate=PRODUCTION_GATE_HOLD` (pending authenticated mutation smoke and
publication).

This document records the reviewed forward plan for four deferred migrations and
the project-bound receipts for steps 1–4, which are applied and verified. It
does not authorize a deploy, a ledger repair, an Auth change or a production
smoke.

## Frozen candidate

| Item | Value |
| --- | --- |
| Worktree | `C:\Users\MI\.codex\worktrees\task-tree-recovery-20261211\dde` |
| Branch | `codex/task-tree-recovery-20261211` |
| Candidate head | `b0b7e29440acdbf09d8c5384f4d13d65ec28726e` |
| Frozen candidate (2026-12-11) | `11fe6a3336f9ab4a2be3b32cf527f4896ce53c6a` (superseded) |
| Pull request | `wgje/dde#107` (draft, open, `mergeable_state=clean`) |
| Project | `fkhihclpghmmtbbywvoj` (`postgres`) |
| CI run | `48827420001` — 3/3 checks `success` on `b0b7e294` |
| CI checks | `Build, Validate, Deploy`; `Cloudflare Pages`; `Test Without Deploy Secrets` |
| Preview (2026-12-11) | `38c0c9af.nanoflow.pages.dev`; `version.json` matched the then-candidate SHA |

CI green is an exact-head build/test gate. It is not production proof and does
not prove that the candidate migrations were applied to the hosted project.

## Exact source set

The table records the final reviewed SQL bytes and the live ledger version each file was applied under. CI run `48827420001` is 3/3 green on the current head `b0b7e294`; the earlier run `48804676240` tested `11fe6a33`.

| Step | Version | Live ledger version | File | Bytes | SHA-256 | Transaction |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `20261211120000` | `20261211164332` | `supabase/migrations/20261211120000_sync_command_projection_tombstone_client_parity.sql` | 623 | `215c37873ab55b39984ab63007d7e43b191c7db00b62c5f99f98d69491bd2c6a` | implicit (generic rollback wrapper) |
| 2 | `20261211122000` | `20261211170050` | `supabase/migrations/20261211122000_sync_command_domain_tombstone_admission.sql` | 25555 | `5d3809a8a7d7e6879797bf9697868540a8846b484706d03ce49881bbdc4f67cb` | explicit `BEGIN/COMMIT` |
| 3 | `20261211123000` | `20261211170454` | `supabase/migrations/20261211123000_offline_projection_restore_version_readback.sql` | 889 | `b936aab709b1acfd2fa024bc76ed89cb496a2b293a4d0dafbcd0fc984c2b97d5` | implicit (generic rollback wrapper) |
| 4 | `20261211160000` | `20261211171412` | `supabase/migrations/20261211160000_task_structure_lifecycle_claims.sql` | 81328 | `d1004ffcee6189b26dbaa6e038d685fd4a3257e36adc8ffe2afdf75bda40ba5d` | explicit `BEGIN/COMMIT` |

The four source-hash markers in `scripts/init-supabase.sql` identify their fresh-init mirrors.

Steps 1–4 were applied from the reviewed files in the table; each live ledger
version is listed in the table. Step 1's stored statement digest matches the file
SHA-256; the step 2–4 catalog postimages are in the receipts below.

## Ledger baseline

| Item | Value | Source |
| --- | --- | --- |
| Ledger rows | `240` | `scripts/migration-ledger-snapshot.json` (`rowCount`) |
| Ledger head | `20261211051732` | same, last `rows` entry (`:966`) |
| Snapshot source SHA | `c5e3a6ff789e861635e7d3f0e352ad534268c507` | `:6` |
| Snapshot captured | `2026-12-11T10:20:09.219798+00:00` | `:4` |
| Versions MD5 | `8fd18d98f54483a8f30ffe221041e466` | re-derived: `md5(versions.join(','))` over the 240 ordered `rows` |
| Full ledger fingerprint | `18e7801c11f6f161a29a46ff2c664052` | recorded by the coordinator; formula not reproduced in this read-only pass |

The local snapshot still records the pre-apply 240-row baseline; the candidate
versions are absent from it. The live project ledger now has 244 rows and
carries steps 1–4 (below). The latest receipt
(`docs/audits/2026-12-10-database-chain-production-ledger-r163.json:81-82`)
still records `releaseGate=PRODUCTION_GATE_HOLD` and `productionProof=false`.

### Live ledger readback

| Item | Value |
| --- | --- |
| Ledger rows | `244` |
| Ledger head (max version) | `20261211171412` |
| Ordered-version MD5 | `94a54e73f4aa7999d85d6258cbc27b68` |

After step 1 the ledger read 241 rows with head `20261211164332`, ordered
fingerprint `478d209edd99f8704fe0cf2b25468eb0` and full fingerprint
`9fb3a6140206558fa83c25515d3f28f8`; steps 2–4 brought it to the state above.

The local `scripts/migration-ledger-snapshot.json` still records the pre-apply
240-row baseline, so the local snapshot guard remains RED (historical 106); no
alias or ledger repair was executed.

## Step 1 project-bound receipt (applied and verified)

Read back from project `fkhihclpghmmtbbywvoj` (`postgres`):

| Item | Observed value |
| --- | --- |
| Live ledger version | `20261211164332` |
| Migration name | `sync_command_projection_tombstone_client_parity` |
| Stored statement | statement 1 plus terminal LF; SHA-256 `215c37873ab55b39984ab63007d7e43b191c7db00b62c5f99f98d69491bd2c6a` |
| `public.sync_command_projection.restore_version` | exists, `jsonb` |
| Projection/domain definitions | unchanged from the preimage |
| Existing command-log triggers | all 3 unchanged |
| Scoped restore/export attestation | SHA-256 `ea34f88218585fef232823b8a54664287dd079e4070fc1afe0daee64eaa8a0d4b`; 20/20 scopes; 75,018 operation rows; 75,675 total scoped records; no managed PITR |

The live ledger version `20261211164332` differs from the local file version
`20261211120000`; the migration name and stored-statement digest bind the row to
the reviewed file.

## Steps 2–4 project-bound receipts (applied and verified)

All four steps are applied on `fkhihclpghmmtbbywvoj`; the live ledger versions
are `20261211164332`, `20261211170050`, `20261211170454` and `20261211171412`.

### Step 2 — `20261211170050` (domain tombstone admission)

- Source: `20261211122000_sync_command_domain_tombstone_admission.sql`, 25,555
  bytes, SHA-256 `5d3809a8a7d7e6879797bf9697868540a8846b484706d03ce49881bbdc4f67cb`.
- `public.sync_command_log.tombstone_rejection` is `jsonb`.
- Catalog bodies: ingress `1f78cdfe971bfc5ba0309c044c81c0b4`; projection
  `52547c56d2925873ce0b5ab6fb7c6a1e`; domain unchanged
  `afa82b345cb6f8331c5af6c17840db9e`.
- Six command triggers present: original structure guard, tombstone guard,
  tombstone rejection, normal projection, domain, lifecycle projection.

### Step 3 — `20261211170454` (restore-version readback)

- Source: `20261211123000_offline_projection_restore_version_readback.sql`, 889
  bytes, SHA-256 `b936aab709b1acfd2fa024bc76ed89cb496a2b293a4d0dafbcd0fc984c2b97d5`.
- `sync_pull_offline_projections_v2()` returns `restore_version`; execute is
  `authenticated` only; body `f039faa1558e65737f5b4376adec6a5b`. v1 body
  `26842856b12197e144e6dde5328cce68` unchanged.
- Hosted signed-in legacy and v2 HTTP 200 (each empty array); anonymous v2
  HTTP 401, SQLSTATE `42501`. Bounded edge/postgres logs contain one expected
  anonymous-probe record each.

### Step 4 — `20261211171412` (lifecycle claims)

- Source: `20261211160000_task_structure_lifecycle_claims.sql`, 81,328 bytes,
  SHA-256 `d1004ffcee6189b26dbaa6e038d685fd4a3257e36adc8ffe2afdf75bda40ba5d`.
- Catalog: `task_structure_lifecycle_claims` has forced RLS and owner-only ACL;
  three secondary indexes plus primary key; all three application guards
  enabled.
- Validator: `{claims:0,pending_manifests:0,status:ok}`.
- Cleanup bodies: tasks `53d77e9205e41e61390ff661e9d693ae`; connections
  `e13425aa2be4b0e5695cc811ae43ba67`.

## Guard classification

`node scripts/validate-migration-dry-run-rollback.cjs --json` exits `1` with
`106` unapplied-source errors against the local 240-row snapshot: the known `102`
historical RED sources plus these four candidates.

| Version | Guard path |
| --- | --- |
| `20261211120000` | transaction-safe; generic wrapper `BEGIN; SAVEPOINT; \i file; ROLLBACK TO SAVEPOINT; ROLLBACK` (`scripts/validate-migration-dry-run-rollback.cjs:611-621,645-648`); no manifest entry |
| `20261211122000` | explicit transaction; manifest entry `scripts/migration-dry-run-manifest.json:215`, `requiresDataSafetyExport=true` |
| `20261211123000` | transaction-safe; generic wrapper; no manifest entry |
| `20261211160000` | explicit transaction; manifest entry `scripts/migration-dry-run-manifest.json:222`, `requiresDataSafetyExport=true` |

The generic ledger check emits `migration-ledger-unapplied-local-version`
(`validate-migration-dry-run-rollback.cjs:601`). It is expected RED against the
pre-apply local snapshot and must not be waived with a fake alias, `--include-all`
or a ledger repair. The live ledger now carries all four rows; no waiver, alias
or repair was executed.

## Preimages available in history

### Domain

`supabase/migrations/20261211002532_offline_connection_domain_payload.sql:76-81`
records the reviewed `sync_apply_command_domain_tables()` pairs:

- `d308f517497e753e3240d203a7d27ce3` -> `8cab17cca4e94a7ce18d8d185025e3a9`
- `d35c14e7dbc1befe97ffdc5d5dac8f8d` -> `afa82b345cb6f8331c5af6c17840db9e`

Metadata/ACL assertions are at `:94-103`: helper has no
anon/authenticated/service_role execute; the domain function has `service_role`
execute only. Step 2 must prove this body and ACL remain unchanged while the
projection trigger ordering switches.

### Projection

No pre-recorded MD5 exists for `sync_apply_command_projection()`. The exact
predecessor body is the function installed by
`supabase/migrations/20261211023506_sync_command_projection_tombstone_order_and_first_write_lock.sql:2`
(the whole function is the preimage for step 2). Capture its
`md5(replace(prosrc, E'\\r\\n', E'\\n'))`, owner, `search_path`, ACL and trigger
set before apply. The Dec-7 map value
`sync_apply_command_domain_tables()=154324450286d264ddce4a52c4d2c97b` is
historical and was superseded by `20261211002532`; do not reuse it as the
current preimage.

### Retention

`supabase/migrations/20261211160000_task_structure_lifecycle_claims.sql:1748-1771`
records the exact cleanup preimages:

- `cleanup_old_deleted_tasks()`: `bdb26d78fe6b317eb13d5b82b712ec21` or
  `b0342323d488b48a5124db83d6a6eef7`
- `cleanup_old_deleted_connections()`: `c72bee6bc97d6e78a86e8a08fe29d978`,
  `16928885f3affec0d66af6609f102e3f` or `24c44ef04dfb4e1a788f1ebcb8cb2444`

Metadata expectation (`:1754-1764`): owner `postgres`, `SECURITY DEFINER`,
`search_path='""'`, no execute for `anon`, `authenticated` or `service_role`.

### Not recorded

No pre-recorded postimage MD5 exists in source for the step 2/3/4 function
replacements. Each apply must capture the live preimage and record the
server-generated postimage in the receipt.

## Per-step gates and readback

All four steps are applied; the receipts above record the observed values.

Apply one exact UTF-8 source per step through the project-scoped Supabase MCP
`apply_migration` route; never synthesize SQL. After every step, read the actual
server version/name, statement UTF-8 digest, and the postconditions below. A
lost or ambiguous response is reconciled against ledger and catalog before any
retry. Bound `lock_timeout=5s` and `statement_timeout=60s` where the source sets
them.

### Step 1 — `20261211120000` (projection column)

- Precondition: candidate head and source hash match; `restore_version` absent
  from `public.sync_command_projection`.
- Readback: `restore_version` exists as `jsonb`; `sync_apply_command_projection`
  body MD5, owner, `search_path`, ACL and trigger set are unchanged from the
  live preimage; ledger row exact.
- Rollback: additive column; pre-commit failure rolls back. After commit,
  correct forward; do not drop the column while clients may read it.

### Step 2 — `20261211122000` (domain tombstone admission)

- Precondition: step 1 readback green; preimages captured for
  `sync_apply_command_projection()`, `sync_guard_command_domain_tombstone()`,
  `sync_record_command_tombstone_rejection()` and all affected triggers.
- Readback: `sync_command_log.tombstone_rejection` is `jsonb`; function bodies
  and ACL match the reviewed postimages (`service_role` only); triggers are
  `trg_sync_command_projection` (AFTER INSERT, non-tombstoned non-delete/restore),
  `zzzz_sync_command_lifecycle_projection` (AFTER INSERT OR UPDATE OF
  `domain_retry_generation`, delete/restore only) and
  `zzz_sync_command_domain_apply` (AFTER INSERT OR UPDATE OF
  `domain_retry_generation`, `tombstone_rejection IS NULL`); ledger row exact.
- Rollback: explicit transaction; any pre-commit error rolls back the switch.
  After commit, correct forward while preserving command, projection and domain
  receipt history.

### Step 3 — `20261211123000` (restore-version readback)

- Precondition: step 2 readback green; preimage captured for
  `sync_pull_offline_projections_v2()` body, owner and ACL.
- Readback: function returns `restore_version`; `REVOKE`/`GRANT` leaves
  `authenticated` execute only; the PostgREST schema reload is observed; ledger
  row exact.
- Rollback: function replacement; keep the predecessor definition for a
  reviewed forward correction. Old clients that do not understand
  `restore_version` remain a compatibility gate.

### Step 4 — `20261211160000` (lifecycle claims)

- Precondition: step 3 readback green; retention preimages above verified;
  `task_structure_lifecycle_claims` absent; trigger/function preimages captured
  for tasks, connections, projects, claim/validate, reconcile, keep-children,
  restore-operation/task-only and cleanup functions.
- Readback: table plus three indexes, RLS/FORCE RLS and ACL; all listed function
  bodies/owners/`search_path`/ACL match the reviewed postimages; triggers
  `zy_task_structure_lifecycle_write` (tasks),
  `zzz_connection_structure_claim_write` (connections) and
  `zzz_project_structure_owner_transfer` (projects) are enabled; cleanup
  functions are updated; ledger row exact.
- Rollback: explicit transaction; any pre-commit error rolls back all
  activation. After commit, correct forward and retain claim/receipt identities;
  do not replay the structural inverse.

## Local rehearsal (recorded, not re-executed here)

Recorded in PR 107 and the task-owned synthetic sandbox:

- Final fresh init and each of the four exact files in upgrade order passed.
- Eight SQL fixtures passed after upgrade.
- A controlled two-session test reproduced stale candidate visibility and
  confirmed the new lock-time recheck detects the committed claim.
- A historical 101-ID deletion returned its original receipt; a changed payload
  was rejected; a new request retained the 100-ID limit.
- Local contract run: 152 files / 1,500 tests; focused transaction-retry,
  cleanup and snapshot run: 162 tests across eight files; typecheck and schema
  coverage passed with zero missing RPCs among 44 referenced functions.

These are synthetic/recorded rehearsals. They are not production smoke and are
not a substitute for the fresh protected export or the linked live-preimage
rehearsal below.

## Rehearsal and protected export for the revised Step 2

Step 2 switches tombstone admission and its synchronous command receipt in the same transaction. The ingress preflight checks the production function body (`d82b8c21348a4b2a9d63e58c657a6afa`), owner, `search_path` and execution permissions. The revised body rejects a command blocked by the tombstone, with both applied flags false. It retains the operation ID, digest and terminal rejection for status reads and retries.

The regression reproduced `accepted-shadow` and `projectionApplied:true` with the previous ingress body. It passed with the atomic change. The final four SQL files replayed against the pre-candidate synthetic schema. All five SQL fixtures passed both after upgrade and after final fresh initialization (`27f8451272818a6cddf1b579987bdc0c8605639c808a7cf0a2f52d888d12edb5`). Six focused Vitest files passed 150 tests.

The protected server export was decrypted into an in-memory row store and independently compared with a current read-only live digest. All 20 scopes matched, including 75,018 original operation rows. The local attestation SHA-256 is `ea34f88218585fef232823b8a54664287dd079e4070fc1afe0daee64eaa8a0d4b`. The private copies remain outside the repository. The browser safety package and compatibility through an authenticated hosted client still require evidence.

### Rehearsal with production function definitions

The PostgreSQL sandbox loaded 12 current function definitions from the protected export and verified each function body against the captured production digest. The four selected migrations and five rollback-only SQL fixtures passed against that baseline using synthetic rows. Catalog readback confirmed both authenticated pull signatures, private claims, the new ingress body, and the preserved production domain trigger function body. The sandbox was stopped and retained. This rehearsal covers function definitions and synthetic behavior. The actual hosted PostgREST and browser tests remain part of release acceptance.

## Claimed-child upsert correction and hosted smoke

The authenticated test account reproduced `P0001 task_structure_restore_pending` when editing a child promoted by keep-children deletion. `batch_upsert_tasks` fires `BEFORE INSERT` before its existing-row conflict update. The guard originally rejected the insert candidate before it could validate the update. The forward correction admits only the authenticated claim owner in the trusted definer path and checks an existing live non-root task under a lock. The conflict update still enforces the structure fence.

Source `20261212180000_claimed_task_upsert_update_path.sql` was applied as `20261211175911`. The 12,480-byte stored statement is byte-identical to the reviewed source, SHA-256 `594d2ce17ea0c0d271436e3630f45e8b8ae78f94afe8bd32ba9ea15f63ae928c`. The live trigger body changed from `2a6a8bc38106edf0cf6a8f1cfc64e105` to `4d53e224a4ff1bf6668d4cf292c30c00`. It remains invoker, owned by `postgres`, with owner-only execution. The captured definition of the predecessor has SHA-256 `862d4461bb01fe301b8327d205120f8304f1bbed12ab042767e779b50a0a6720`.

An isolated Supabase sandbox reproduced the failure and passed the same RPC after the correction. The authenticated structural RPC still rejects a move below the pending deleted parent. Fresh initialization, the dedicated structure restore, and claim retention fixtures also passed. The sandbox was stopped with data retained.

The same hosted test project passed keep-children, exact replay and changed-payload rejection. After the correction, the ordinary text RPC returned `applied` and changed only `content`. Full restore returned `applied` for both members, restored the same reference connection and preserved the later text. Restore replay returned `idempotent-replay`. The synthetic project was archived with a receipt. Production validation returned zero pending manifests and zero claims, with four applied smoke receipts. Link identity v2 remains owner-gated. The smoke used the legacy-compatible identity path with an explicit `reference` relation kind.

## Production state and blocking items

- Historical freeze (2026-12-11): zero production writes had occurred at that
  time.
- Applied since the freeze: steps 1–4 on `fkhihclpghmmtbbywvoj` (live ledger
  versions `20261211164332`, `20261211170050`, `20261211170454`,
  `20261211171412`); receipts above, plus correction `20261211175911`. `productionWrites=5` schema applies; widget
  writes are separate. No ledger repair, no Auth/Storage change, no deploy.
- Release: **NO_RELEASE**; `PRODUCTION_GATE_HOLD`; `productionProof=false`.
  Hold pending publication and production bundle smoke.
- Ledger: local snapshot 240 rows, head `20261211051732` (historical); live 245
  rows, max `20261211175911`, ordered-version MD5 `9e293f826be446356d5d8047e0d6758c`.
- Snapshot guard: historical 106 errors; no generic ledger aliases or repair
  executed.
- CI: run `48827420001` — 3/3 `success` on `b0b7e294`.
- Pages at observation: production still serves `5c28cfb`; rollback deployment
  `68e5e66a-93d8-4065-a707-3fd988ba83b5`.
- Remaining release gates:
  1. Authenticate and verify the published application bundle.
  2. Publication: deploy Pages and verify the served candidate.
  3. Bounded smoke logs, rollback readiness and release-scope verification.
- Known limitations from the Dec-7 plan
  (`docs/audits/2026-12-07-selected-migration-forward-plan.json:89-92`): the
  paged export is not one whole-database snapshot; Auth/Storage whole-project
  backups and PITR are absent; no full-project restore is claimed.

## Non-authorization

Nothing in this document authorizes production reads of business rows, writes,
Auth changes, a deploy, a ledger repair or a release. No customer payload or
secret is included. The document is a gate record for applied steps 1–4 and the upsert correction;
release remains held.
