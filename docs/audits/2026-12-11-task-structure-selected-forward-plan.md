# Task structure selected forward plan — 2026-12-11

Status: `CANDIDATE_ONLY`; `productionWrites=0`; `productionProof=false`;
`releaseGate=PRODUCTION_GATE_HOLD`.

This document records the reviewed forward plan for four deferred migrations. It
does not authorize a deploy, a database write, a ledger repair, an Auth change or
a production smoke.

## Frozen candidate

| Item | Value |
| --- | --- |
| Worktree | `C:\Users\MI\.codex\worktrees\task-tree-recovery-20261211\dde` |
| Branch | `codex/task-tree-recovery-20261211` |
| Candidate head | `11fe6a3336f9ab4a2be3b32cf527f4896ce53c6a` |
| Pull request | `wgje/dde#107` (draft, open, `mergeable_state=clean`) |
| Project | `fkhihclpghmmtbbywvoj` (`postgres`) |
| CI run | `48804676240` — 3/3 checks `success` on the exact head |
| CI checks | `Build, Validate, Deploy`; `Cloudflare Pages`; `Test Without Deploy Secrets` |
| Preview | `version.json` reports the candidate SHA; Cloudflare preview `38c0c9af.nanoflow.pages.dev` |

CI green is an exact-head build/test gate. It is not production proof and does
not prove that the candidate migrations were applied to the hosted project.

## Exact source set

The table records the final reviewed SQL bytes. Step 2 supersedes the bytes tested by the CI run above. The new revision needs its own CI result.

| Step | Version | File | Bytes | SHA-256 | Transaction |
| --- | --- | --- | --- | --- | --- |
| 1 | `20261211120000` | `supabase/migrations/20261211120000_sync_command_projection_tombstone_client_parity.sql` | 623 | `215c37873ab55b39984ab63007d7e43b191c7db00b62c5f99f98d69491bd2c6a` | implicit (generic rollback wrapper) |
| 2 | `20261211122000` | `supabase/migrations/20261211122000_sync_command_domain_tombstone_admission.sql` | 25555 | `5d3809a8a7d7e6879797bf9697868540a8846b484706d03ce49881bbdc4f67cb` | explicit `BEGIN/COMMIT` |
| 3 | `20261211123000` | `supabase/migrations/20261211123000_offline_projection_restore_version_readback.sql` | 889 | `b936aab709b1acfd2fa024bc76ed89cb496a2b293a4d0dafbcd0fc984c2b97d5` | implicit (generic rollback wrapper) |
| 4 | `20261211160000` | `supabase/migrations/20261211160000_task_structure_lifecycle_claims.sql` | 81328 | `d1004ffcee6189b26dbaa6e038d685fd4a3257e36adc8ffe2afdf75bda40ba5d` | explicit `BEGIN/COMMIT` |

The four source-hash markers in `scripts/init-supabase.sql` identify their fresh-init mirrors.

## Ledger baseline

| Item | Value | Source |
| --- | --- | --- |
| Ledger rows | `240` | `scripts/migration-ledger-snapshot.json` (`rowCount`) |
| Ledger head | `20261211051732` | same, last `rows` entry (`:966`) |
| Snapshot source SHA | `c5e3a6ff789e861635e7d3f0e352ad534268c507` | `:6` |
| Snapshot captured | `2026-12-11T10:20:09.219798+00:00` | `:4` |
| Versions MD5 | `8fd18d98f54483a8f30ffe221041e466` | re-derived: `md5(versions.join(','))` over the 240 ordered `rows` |
| Full ledger fingerprint | `18e7801c11f6f161a29a46ff2c664052` | recorded by the coordinator; formula not reproduced in this read-only pass |

The candidate versions are **absent** from the 240-row ledger. The latest
receipt (`docs/audits/2026-12-10-database-chain-production-ledger-r163.json:81-82`)
still records `releaseGate=PRODUCTION_GATE_HOLD` and
`productionProof=false`.

## Guard classification

`node scripts/validate-migration-dry-run-rollback.cjs --json` exits `1` with
`106` unapplied-source errors: the known `102` historical RED sources plus these
four candidates.

| Version | Guard path |
| --- | --- |
| `20261211120000` | transaction-safe; generic wrapper `BEGIN; SAVEPOINT; \i file; ROLLBACK TO SAVEPOINT; ROLLBACK` (`scripts/validate-migration-dry-run-rollback.cjs:611-621,645-648`); no manifest entry |
| `20261211122000` | explicit transaction; manifest entry `scripts/migration-dry-run-manifest.json:215`, `requiresDataSafetyExport=true` |
| `20261211123000` | transaction-safe; generic wrapper; no manifest entry |
| `20261211160000` | explicit transaction; manifest entry `scripts/migration-dry-run-manifest.json:222`, `requiresDataSafetyExport=true` |

The generic ledger check emits `migration-ledger-unapplied-local-version`
(`validate-migration-dry-run-rollback.cjs:601`). It is expected RED for pending
sources and must not be waived with a fake alias, `--include-all` or a ledger
repair.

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

## Production state and blocking items

- Production writes in this plan: **zero**. No migration was applied, no ledger
  row was created or repaired, no Auth/Storage change was made.
- Release: **NO_RELEASE**; `PRODUCTION_GATE_HOLD`; `productionProof=false`.
- Ledger: 240 rows, head `20261211051732`; candidates absent.
- Generic guard: 106 RED (102 historical + 4 candidates); no exemption.
- Blocking before any production apply:
  1. Capture the current browser safety package and refresh the attested server fingerprints immediately before applying.
  2. Refresh the live function, ACL, trigger and retention fingerprints immediately before each selected apply.
  3. Real old-client compatibility (legacy REST readers and clients without
     `restore_version`/claims).
  4. Target-bound per-step apply with the readback above.
  5. Authenticated smoke, bounded logs, rollback readiness and release-scope
     verification.
- Known limitations from the Dec-7 plan
  (`docs/audits/2026-12-07-selected-migration-forward-plan.json:89-92`): the
  paged export is not one whole-database snapshot; Auth/Storage whole-project
  backups and PITR are absent; no full-project restore is claimed.

## Non-authorization

Nothing in this document authorizes production reads of business rows, writes,
Auth changes, a deploy, a ledger repair or a release. No customer payload or
secret is included. The document is a candidate gate record only.
