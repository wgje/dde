# Workspace chain review - 2026-12-05

## Objective and binding

Review every remaining workspace change, close logic/data-safety gaps, then merge and deploy the fully verified candidate. This is an in-progress audit, not release approval.

- Original checkout: D:\Code\dde; original HEAD c60e1e07c2fbe16a9393185110f6040695323221.
- Current GitHub main verified with GitHub MCP: 4110ea81f269de6850b9424f5643f9c6bf712fc0.
- Candidate: D:\Code\dde-review-20261205, branch codex/workspace-chain-review-20261205.
- Inventory: 202 changed/untracked files; 93 already byte-equivalent after CRLF normalization to main; 109 require classification. Initial three-way scratch: 40 automatic merges, 19 conflict paths, 22 new files, 28 add/add reviews. A clean textual merge is not semantic acceptance.
- No original worktree cleanup/rebase/reset; only two narrow test corrections. Current originals match initial hashes except those two owned edits.
- No commit, push, merge, deployment, business write or production SQL in this review.

## Evidence retained

Machine inventory, path SHA256s, original byte copies, three-way candidates, findings and logs: C:/Users/MI/AppData/Local/Temp/dde-review-integration-20261205/. The review-checkpoint.json and review-findings.json record unresolved work. Source manifest: C:/Users/MI/AppData/Local/Temp/dde-workspace-review-manifest-20261204.json.

## Confirmed integration hazards

1. Preserve main retained-account/sessionExpired projections. Old sidebar/sync-status hunks regress the login-vs-paused distinction.
2. Preserve SettingsModalQueueRestoreComponent and real queue/conflict preview coverage; old settings imports and add/add preview contracts omit them.
3. Preserve registered CodeGraph schema profiles and historical digests/caps. Old generic digest compatibility and global cap cannot replace the newer profile-specific contract. Diagnostics were ported without those changes.
4. Demo reset currently clears all origin storage/databases without proving each belongs to this Demo; origin separation alone is insufficient. HOLD pending provenance and restore safety.
5. Bootstrap prerequisite preflight was added without replacing main optional-cron convergence. Source assertions pass; actual SQL sandbox execution is unverified because Engine readiness timed out. No container was created or unrelated service stopped.
6. Three standalone pelican HTML demos are unrelated to NanoFlow release and remain preserved/excluded.

## Integrated data-safety work

- Focus dedup fingerprints all persisted fields except root savedAt, stable object keys, owner-scoped only after successful durable enqueue; identical in-flight writes share durability and failed writes remain retryable.
- Partial stale applied/idempotent RPC receipts no longer certify a full connection payload, restore success or new full-payload audit version. Exact local payloads and RPC receipts remain available for inspection/export.
- Corresponding focused tests: 4 files, 121 passed; candidate contracts before tooling/SQL expansion: 140 files, 1369 passed. Typecheck, lint (0 errors/1 existing length warning), documentation validators/coupling and local development-config build passed. These are candidate evidence, not production proof.
- Original full changed-spec runs remain historically RED: first 793 pass/2 fail/1 skip; after no-isolate fixture repair 794 pass/1 process timeout/1 skip; bounded concurrent run 793 pass/2 stability process timeouts/1 skip. Standalone stability 24 pass and migration 41 pass/1 skip. Do not report a single full green run.
- Tooling serial check after profile-preserving integration: 6 files, 67 passed. Prior parallel run had process/hook timeouts and a cascading missing fixture log; retain its RED output.

## Pending closure and release gates

- Complete all 109 path classifications; merge Demo/startup/UI add/add changes without dropping main fixes.
- Complete wrapper/query integration tests, fresh host/config evidence and full final-candidate matrix.
- SQL sandbox acceptance, including expected bare-platform refusal and prepared-platform initialization.
- Exact final head CI and branch rules, PR merge bound to expectedHeadSha, Cloudflare deployed SHA/byte parity and rollback point.
- Phone recovery, original conflict decision recovery and whole-database-chain acceptance remain separate UNVERIFIED gates.

Status: ACTIVE; RELEASE_HOLD.

## Corrected bootstrap integration checkpoint

Full contracts caught a real preservation failure from inserting preflight into frozen historical init bytes (9 failed/1362 passed). The init file was restored byte-for-byte; prerequisite checking now lives in init-supabase-preflight.sql and the psql entry init-supabase-checked.sql with ON_ERROR_STOP and relative includes. Frozen SQL and new-entry assertions: 4 files/41 passed. No expected historical hashes were rewritten.

The facade diagnostics source assertion was ported with its production diagnostic call; 73 facade tests passed. Tooling smoke/log/query combined history remains RED (210 passed/1 obsolete assertion), not described as a single green run. Final full contracts and typecheck logs are in the checkpoint evidence directory. No release performed.

## Demo chain closure candidate (not production proof)

The previous origin-wide reset has been replaced with a fresh UUID localhost origin. Ego Lite verified refresh-stable fixture IDs, new IDs after reset, and preserved old-origin manifest/sentinel; no existing browser state was cleared. The compact catalog has 204 registry links and no secondary per-example descriptions. A real-component memory fixture now covers Demo controls at `/#/dev-preview/demo-workspace/default` and `/reset-result`; dismissal storage is component-local, not browser persistence.

Seeding now excludes authenticated caches (RED 1/6 then GREEN), blocks async owner switching (RED 2 then GREEN 10), and grants the project receipt only after owner-scoped durable snapshot readback (8 tests). Dev auto-login is disabled for Demo; production, strict/nonlocal builds disable its HTML bootstrap. Full preview+Demo suite at its earlier checkpoint: 34 files/309 passed; further storage/fence regressions were added afterward. Route and recovered UI regression additions: 4 files/46 passed.

A deliberately combined no-isolate production-service run exposed 67 failed/376 passed and 9 async errors from cross-file writer-state interference; Dock alone with isolation passes 101/101. The real project matrix explicitly forces Dock isolation. The earlier no-isolate RED is retained, not relabeled. Latest contracts at this checkpoint: 141 files/1371 passed. Full current matrix is running; source edits are frozen while it executes.

All initial 109 remaining paths have dispositions: 69 integrated/reimplemented, 37 main-retained reviewed, and 3 unrelated standalone animations preserved/excluded. These counts classify paths, not completed logic chains or production acceptance. Detailed reasons are in path-dispositions.json.

## Shell startup lifecycle correction (2026-12-05T02:27:31.192Z)

The earlier full matrix reached terminal: 8 reports, 7,938 passed / 1 failed / 67 skipped. Its failure is preserved: Demo initialization reintroduced component DI contrary to the Shell delegation contract. A standalone reproduction was 6 passed / 1 failed.

Demo startup now runs through the controller graph and lifecycle, after initial route/editor setup. Initialization and teardown are idempotent; a destroyed Shell invalidates pending initialization, blocks later inbox work and completion marking, and persistence failures remain retryable and are logged. Four real controller/graph suites now pass 22 tests, including nine added lifecycle/failure/destruction regressions. Typecheck and scoped lint pass; preview guard accepts 204 scenarios; diff check passes.

The post-change full matrix and contract sequence are running (exec session 64465); no aggregate-green claim yet. SQL remains unexecuted: WSL distribution enumeration times out, Docker Engine pipe is absent, and the current host token lacks service start/stop access. Six exact stale Codex WSL clients were terminated after identity checks; no container/volume deletion, WSL restart or configuration change occurred. Diagnostic receipt is outside the repo under the task temp directory. No commit/push/merge/deployment/production business writes were performed.

## Current production structural readback (2026-12-05 02:31 UTC)

A project-bound DIRECT_MCP read-only transaction refreshed the older database ledger: 42 public tables, zero RLS-disabled tables, zero authenticated TRUNCATE grants. Three protected receipt/recovery tables have no anon/authenticated DML grants. Focus and routine upsert bodies contain their atomic owner guard; the newest migration is cas_soft_delete_convergence (20261201061013). The old 2026-11-28 unclosed-owner-guard entry is historical, not a present missing-migration conclusion.

Advisor completed security/performance/health checks and reports two warning groups: 16 authenticated SECURITY DEFINER API surfaces (each still requires owner/ACL/runtime isolation review), and disabled leaked-password protection. See [RPC API surface guidance](https://supabase.com/docs/guides/database/database-linter?lint=0029_authenticated_security_definer_function_executable) and [password protection guidance](https://supabase.com/docs/guides/auth/password-security#password-strength-and-leaked-password-protection). No policies, users, application rows or remote configuration were modified. Catalog evidence is not authenticated two-account isolation or whole-chain performance proof.

Read-only maintenance follow-up at 02:35 UTC: no invalid/unready indexes, unvalidated constraints, duplicate active trigger-function/type groups or exact duplicate-index groups were found in the queried public schema. All 11 configured cron jobs are active; the bounded 48-hour ledger contains 22 succeeded / 0 failed runs (two per job). This proves scheduler/database command completion only, not downstream Edge/Storage deletion completion or large-dataset performance.

At 02:45 UTC, six bounded integrity aggregates are zero: task project absence, missing/cross-project parent, missing/cross-project connection endpoints, routine event/aggregate owner mismatch, and completion count divergence. Current replay resolver binds owner/entity/logical digest and returns reconciliation-pending for unproven legacy receipts. A separate routine-completion collision branch still returns idempotent-replay after event-ID conflict without comparing the stored event owner/routine/date. This remains an open candidate requiring synthetic SQL regression; zero current mismatches is not proof that the collision is impossible.

## SQL and production import boundary checkpoint - 2026-12-05 04:12 UTC

Docker recovered after the user restored WslService. One managed, synthetic-only SQL sandbox executed the prerequisite guard and frozen bootstrap, then the checked psql relative-include entry on a reset prepared database. Original init SHA256 remains 7a0b1c0b4cc71fdde211470648135c2413f2d39fea6527cd12b1202ae476662e. Existing application tables are now refused before bootstrap DDL; missing Auth/Storage/Vault are refused in a bare database, which remains at zero public tables. The frozen bootstrap is a fresh-init artifact, not an idempotent upgrade command.

An actual SQL RED returned idempotent-replay/count0 after a completion event ID was reused for another routine. Forward migration 20261205032000_routine_completion_event_identity_guard checks owner/routine/date and quarantines mismatches with a receipt. The identical rollback-only regression is GREEN, including two synthetic authenticated roles, exact replay, date/owner collisions, original event/count preservation and three rejection receipts. Client RED->GREEN preserves the exact receipt and original operation with bounded reconciliation polling; four suites/90 tests pass. A separate two-process SQL run produced applied/quarantined and persisted assertion exit0; the host orchestration incorrectly reported a process exit-code failure, so no all-green orchestration claim. The task sandbox is stopped with data retained.

Production Angular compilation now replaces preview routes, bootstrap and panel with empty implementations. Emitted stats contain only their 277 replacement bytes (source names remain original in stats); no page/catalog/fixture implementation remains. Initial bundle 516.68kB; launch closure passes. This dirty build still labels local/development and is not releasable. Dev guard retains 204 scenarios, focused UI tests 28 pass, typecheck/scoped lint pass. Unrelated existing SCSS warnings remain.

Current contract command passes143 files/1376 tests. The subsequent full CI matrix is terminal RED: node/shared-08 exceeds900000ms and a byte-pinned current CodeGraph manifest predates diagnostic changes. Source review proved all six reachable owner sets unchanged; updated current pins and both current/frozen provenance suites pass21 tests with frozen fixture untouched. The tooling-heavy batch accumulated long subprocess tests under a file-only120 limit; new24-file tooling batches preserve all files/order and keep the15min timeout unchanged. Scheduler regressions36pass. Node matrix is rerunning in its own fresh report directory; browser/service/component lanes of the full run exited0. Historical RED reports remain separate.

No commit/push/merge/deployment or production writes occurred. Current GitHub wgje/dde main remains4110ea81f269de6850b9424f5643f9c6bf712fc0. Outstanding release gates include completed current Node matrix, exact-head CI/source binding, actual project/account-bound migration/deployment/readback/rollback, production artifact identity/fingerprint and original mobile conflict recovery. RELEASE_HOLD; productionProof=false.

## Terminal local matrix and readback - 2026-12-05 04:38 UTC

The bounded Node rerun is terminal exit0 across43 reports,10255pass/0fail/3skip. Combined with the three non-overlapping completed lanes of the previous full run:50 reports,17263pass/0fail/70skip,1400 unique files and no duplicate file reports. This is an explicitly mixed local lane receipt, not one exact-head remote CI run. The earlier full-run RED remains retained. Latest full typecheck exit0, full lint exit0 with141warnings/0errors; no-JIT and startup guards pass. Artifact integrity also passes with the expected Android fingerprint taken from the existing reviewed deploy workflow fallback, not inferred from the generated artifact. Local artifact identity remains development/local and is not production-ready.

Production read-only MCP refresh confirms the old routine completion body hashes and zero currently observable event-owner/success-receipt identity mismatches; absence of observed mismatch is not proof of absence. Cloudflare Pages production is wgje/dde main4110ea81, successful deployment from2026-12-04; the new candidate has not been deployed. Fresh-init41 versus production42 tables is explained at name level: production retains widget_devices_legacy_retired/widget_instances_legacy_retired, while fresh init includes project_members. No table is silently created/deleted for parity. The old function preimage transaction and rollback assertions pass, and the task SQL container is exited/restart=no with data retained. Original202 source paths remain preserved except the two previously owned test corrections; no unexpected drift.

Next gate: create a revision-bound review candidate, run its exact-head remote checks, and then perform the authorized target-bound release sequence. Production business writes and deployment remain0; mobile original-state recovery is still unverified.

## Authorized forward migration applied - 2026-12-05 04:58 UTC

Official project-scoped migration API applied routine_completion_event_identity_guard. Ledger version20261205045825 has one statement SHA256 bd38c8e98d78d2f66f5c966208f8c4c5c7ea3598fd6e5e36978a8ff6d41e9615, exactly matching committed source edbf33c6. Readback confirms guarded body MD5 31308878aad031c35ee7f127baec3027, postgres-only helper EXECUTE and zero RLS-disabled public tables. Production DDL operations1; business/Auth/Storage writes0. No queue/event cleanup. Receipt is 2026-12-05-routine-identity-production-receipt.json. The historical December1 full ledger remains historical; this individual verified migration does not authorize bulk push or fake complete ledger parity.

PR100 edbf33c6 exact head has3/3 successful remote checks. Pages preview version matches edbf33c6;239HTML/JS/CSS assets hash/size match its manifest. Ego task area startup, absent preview page/panel and390px dock open/close pass on isolated candidate preview. This is not an authenticated production smoke or original phone conflict recovery. Candidate browser space was finished; unrelated user tabs retained. Production client has not yet been merged/deployed at this checkpoint.
