# Chain closure implementation plan — 2026-12-07 resumed goal

## Scope and acceptance

Objective remains every reachable logical chain, correct bounded algorithms, efficient non-redundant work, and preservation of data. This is not a promise that the whole product has already been proven. The existing C01–C17 inventory in 2026-12-07-full-chain-continuation.md remains authoritative scope; no row is dropped because it is hard to test.

Baseline: D:/Code/dde, codex/db-chain-completion-audit-20261207, HEAD 0fef9fd5334801333b45d0091bdcd5979d914c66. Preserve all existing tracked/untracked changes. No blanket staging/cleanup. All newly changed UI is still local, not deployed.

For each chain require an ingress, actual caller, authoritative owner/generation, durable success condition, explicit failure/non-applied result, retry/inspection route, export/restore/replay/explanation proof, cost bound, source hashes and positive/adversarial tests. Local, hosted catalog, authenticated runtime, physical phone and production deployment are separate proof levels.

## Parallel implementation ownership

| Worker | Contract | Write set / current action |
|---|---|---|
| structure_project_boundary_fix | C01/C03/C04/C07/C11: unknown legacy evidence, quarantine ACK, destructive cleanup and concurrent restore | Existing assigned owner-storage/legacy helper/session safety and adapter rollback paths only. Finish reproduced defects; freeze hashes before integration. |
| migration_090_controlled | C07/C04: export -> validation -> restore stage -> rollback -> restart | New legacy-review-roundtrip-boundary.spec.ts and its own helpers. Existing 19-file implementation frozen; request ownership before any additional production fix. Real helpers/services, synthetic data. |
| migration_110_controlled | C08/C09/C10: archive -> visible hierarchy, keep-children -> guarded inverse, preserved relation identity | New task-hierarchy-chain-boundary.spec.ts/helpers. Request exact clean production modules before editing. Iterative depth100 and no guessed legacy type/deletion. |
| root | Integration, source-bound gates, production read-only attribution, plan and safety acceptance | Does not race worker implementations. Verify exact current scope, combine tests, retain explicit RED/UNKNOWN. |

Workers are not alone in the checkout. Each follows direct CodeGraph, exact-root doctor, applicable rules, leases/preimages and narrow reversible edits. No worker may stage/commit/push, change Auth, replay unknown/foreign actions or delete production data.

## Current evidence from resumed goal turn

- Direct NanoFlow context pack: usable base and overlay, complete.
- Exact-root doctor: exit1, only host-mcp:current-context-wrapper mismatch; runtimeOk=false and pendingHostRestart=true. Tool still answers, but do not claim a fresh host or rewrite configuration to hide it.
- Fresh 22-file cross-chain run: 136 PASS, 0 FAIL, report tmp/root-cross-chain-resume-20261207.json. Covers owner generation, durable snapshots/lineage, replay identity/frontier, cursor, conflict capture and manifest/fresh-device restore. This is not comprehensive product acceptance.
- Actual-export differential: 482 assertions PASS, source delta03b3d97355d6060f7853b8b6e31e2a224f0d513fd27647ac61e35d38a2c68d7f and cursor d0a5ca0e1c842e39f36f787e886c9c2368c3b0c829775adf685ea03bf03b947b. Prior report preserved separately.
- Full contracts attempt: secret audit4849files/0violations PASS; encoding RED at data-safety-indexeddb-adapter.spec.ts CRLF. Owner notified; later contract stages NOT_RUN by this command, not implicitly PASS.
- Fresh project-scoped hosted issues: security/performance/health checks complete; anon definer1, authenticated definer24, leaked-password-protection warning1. These are findings requiring disposition, not a mandate to revoke all RPC grants. First bounded catalog read of enforce_connection_identity_request confirms void/pre-request-style gate, pinned pg_catalog search path and owner checks; source intentionally grants roles for pgrst.db_pre_request. Authentication hook roles must be verified before any permission change. No business/Auth writes.

## Integration design and exit gates

1. Workers provide real RED->GREEN reproduction, bounded algorithm rationale, exact write set, SHA256 and terminal test handles.
2. Verify four data guarantees across export/restore/restart including conflict archives and unknown original bytes. No success acknowledgment when preservation/readback fails.
3. Freeze candidate and run current contracts, cross-chain tests, complete relevant suites, encoding, scoped lint, typecheck and production build. Do not substitute focused tests for a full gate.
4. Source/runtime database contract parity and current hosted attribution remain required for any production claim. No fabricated migration provenance or broad exemptions for old mismatches.
5. UI default/result fixtures and actual browser checks stay separate from physical-device acceptance. User-approved More disclosure and drag resistance are retained.
6. Existing release authorization does not bypass CI, branch rules, data gates or exact SHA deployment readback. Until verified: productionProof=false, globalGoalComplete=false; goal ACTIVE.

Next: consume live worker results, rerun encoding/contracts after owner fixes LF, add cross-boundary regressions, then build/integration. Do not end at a status-only report or assert all C01–C17 rows green.

## Subsequent terminal evidence

- Full test:contracts retry completed exit0: all preceding guards plus152files1474tests PASS; initial encoding RED remains in its original log. Current LF fix was read back before retry. Logs tmp/root-chain-contracts-retry-20261207.log.
- Preliminary npm run build exit0, source witness4172files stable with no changed preexisting source hashes across build. Output356files; local metadata environment=development/deploymentTarget=local and dirty HEAD label do not qualify this artifact as a production release. Log tmp/root-chain-production-build-20261207.log; source witnesses root-chain-build-source-before/after-20261207.json.
- Full four-lane matrix (including quarantined tests, no CodeGraph exclusion) started with bounded2processes; session73843. It is RUNNING, not PASS. Newly added worker tests still require final integration after freeze.
- Hosted readback08:12Z confirms reviewed pgrst.db_pre_request hook bound. Function catalog fingerprint53c348a6314ff73fcf183f22844135c0 is this query's witness only, not directly comparable to earlier fingerprint algorithms. No ACL mutation.
- Hosted structure catalog08:14Z confirms parent/task and connection endpoint composite project foreign keys and enabled structure/identity guards. Catalog presence is not a business-write E2E test.
- Three assigned workers remained running in the last live agent listing; no new final scope has yet been accepted.

## New executable integration counterexamples

- Root independently reproduced legacy-review-roundtrip-boundary.spec.ts at exact test SHA256 db307b880f177447ba101427527cab0cf122204f93b2a60068cafc9a393f2a24:6tests,4PASS/2FAIL. Log tmp/root-legacy-roundtrip-red-20261207.log. These are current-source defects, not claimed production incidents.
- RED1: actual IndexedDB export omits localState.legacyActionReview although direct package builder accepts it. Design: owner-scoped stable capture in real exporter, pure row builder supports validated explicit envelope; fail rather than silently claim complete coverage.
- RED2: rollback restores review but drops preimage archive bytes when concurrent archive exists. Design must preserve both byte sequences, validate before destructive changes, verify writes, and be bounded/idempotent on repeated identical recovery (no nested archive self-capture growth).090 owns implementation after explicit file handoff.
- Ownership handoff baseline: data-safety-indexeddb-adapter.ts 7ff9df4ec422a01d74cb8e127c94c36c43bf5f518ca66deaabbb2f5ce7d84394; legacy-action-review-backup.helpers.ts d7bf3ebb245132139e1fc99256e13f6fad0053cb647ebdc3823eaf4a59f67b99. Preserve structure worker restore ownership fences.
- Root review of110 draft flagged millisecond tombstone equality, normalized UUID lookup consistency, depth convention, unrelated malformed topology refusal and deleted counterpart endpoint reachability. These are reviewer checks sent to worker, not all independently reproduced failures. Candidate must not freeze until exact contract and adversarial tests resolve them.
- A worker's67-path frozen table included other agents' files and abbreviated hashes. It is not accepted as an ownership/source-parity receipt; requested exact personally-owned file list and machine-readable complete hashes. Historical deploy matrix is not the live full4lane matrix.

## Integrated acceptance continuation (17:00 local)

- Consumed inherited session10935 terminal exit0: current full typecheckPASS and10suites207testsPASS. Logs root-chain-integrated-typecheck-20261207.log and root-integrated-roundtrip-tree-20261207.log. This accepts only the executed local boundaries, not global closure.
- Direct CodeGraph base+overlay answered. Fresh exact-root doctor root-resume-doctor-20261207.json remains exit1/runtimeOk=false/pendingHostRestart=true, current-context-wrapper versus disk mismatch. No configuration was changed; no fresh host is claimed.
- Two completed implementers were resumed for independent cross-review of each other's implementation; they have read-only source ownership this round. structure_project_boundary_fix retains only the assigned undo/data-integrity test repair plus its preexisting safety write set.
- Current test:contracts found a real documentation couplingRED: structural recovery implementation lacked its mapped Chinese Text handbook update. Retain root-integrated-contracts-20261207.log; document the guarded inverse, content retention and ambiguous legacy tombstone behavior rather than weakening the guard.
- Full four-lane matrix73843 remainsRUNNING; original9failures and5unhandled remain historicalRED until current-byte rerun. Intermediate source witness root-integrated-candidate-before-20261207.json is not a final freeze or deployment receipt.
- Preserve user-approved original style/More disclosure and rubber-band/resettle drawer behavior. No production writes/deployment this turn; productionProof=false, globalGoalComplete=false.

## Terminal discovery matrix and repaired gates (17:15 local)

- Consumed full matrix73843: shell exited0 only because it printed the internal status; actual FULL_MATRIX_EXIT=1. Retain the original log.60segments executed1504files:1501PASS/3FAIL;18163testsPASS/9FAIL/70SKIP;5unhandled rejections.1512discovered,8service files not executed after lane failure.705CodeGraph exclusive tests passed. No broad-green claim.
- Current-byte independent gap/failure/UI rerun:14files721testsPASS, exit0, no unhandled summary. Includes original failing3files, drawer controller/real detail previews, dock/task-sync paths. Complete service lane is running separately to reproduce the original shared-lane environment and cover all forced-isolate gaps, not just the standalone tests.
- Current test:contracts retry exit0:152files1474testsPASS. Preview guard exit0:259scenarios/2changed components. Original docs-couplingRED retained; Text handbook amended with actual guarded restore semantics.23owner-safety receipt hashes independently matched current source. Old adapter/helper drift is the explicitly authorized090handoff, not evidence of an unknown overwrite; original preimages remain historical.
- Ego TaskSpace20 reused, no user tabs changed/cleared. On fresh real-component memory preview:default common actions,More expanded parking/reminder/sibling/archive/delete,delete confirmation observed. Drag ready169.6875px;30/80/160/300px pointer displacements produced188.148/199.688/206.609/211.063px visual extents;release returned169.6875px. Motion witness tmp/root-drawer-browser-motion-20261207.json. Frame-by-frame second probe lost its window trace across document navigation:UNVERIFIED animation timing; do not claim physical-phone smoothness. Result preview kept open;4338server is root-owned session34368 and intentionally retained for review.
- Hosted C16read-only:09:06Z wrapper/body catalog plus09:07Z routine inner implementation. WrapperMD5 82ab96dfd0a643722b4f6716f887bf7c;innerMD5 31308878aad031c35ee7f127baec3027. Observed auth/owner check,event advisory lock,owned-routine row lock,immutable event identity collision quarantine,atomic increment and replay resolver. Replay resolverMD5 ee4da1c6c51f031cddc349d0b8fc6604 uses try-lock and requires proved logical identity. All5focus/routine/preferences tables have RLS enabled+forced;catalog indexes cover queried owner/date/update keys. This is catalog/source review only, no authenticated business request,performance measurement or SQL execution proof. Broad4function output was truncated and is not used as complete body evidence.
- Worker integration repair delivery corrected attribution:its undo6+integrity1=7original failures;remaining2were090roundtrip, now independently green. Worker resumed read-onlyC15counterexamples;090/110independent cross-reviews still running. No newSQL/deployment/business/Auth writes.

## Cross-review rejection and second repair design

- Root independently replayed110's exact tmp/legacy-review-090-red.spec.ts SHA256e525eab591cde3198560c145670041f600826de58c25ce729c64563792e9a010 with tmp/vitest-090.config.mts.1PASS/2FAIL, internal exit1;log tmp/root-cross-review-legacy-red-20261207.log. Archive triple delimiter collision loses a distinct raw entry;incoming retainedVersions are omitted when the base already exists. These are reproducible local-source defects, not asserted production incidents.
-090owns the narrowly handed-back helper/spec paths. Approved design:unambiguous JSON tuple signature reused everywhere;full canonical current+incoming evidence-set containment and iterative/deduped retained-version merge;all damaged exact-restore targets rejected before any storage mutation;Set membership replacing finalKeys.includes only, retaining both complete key scans and every value check. No raw truncation,owner filtering,ID rewrite or unsafe replay.
-110remains read-only cross-reviewer. Preserve its originalRED files and cost evidence unchanged.8,000key benchmark observes quadratic membership overhead;timings are diagnostic,not production latency proof.
- Root independently reran full typecheck exit0 and changed-source ESLint exit0 with53warnings retained. C16focused7files224testsPASS. The complete service lane including original shared context and all8forced-isolate files finishedexit0;details remain in root-service-lane-after-repair-20261207.log. These passes precede the newly identified helper repair and cannot prove that next revision.
-70historical skipped tests remain explicit; inspected legacy session safety examples include obsolete direct-upsert/safe_delete_tasks fallback expectations. Do not blindly enable unsafe retired behavior or remove skip counts to advertise global completion. A replacement-coverage map remains separate work.

## Further bounded checks and ownership recovery (17:45 local)

- Independent actual restore-function matrix added in tmp/root-task-restore-depth-matrix.spec.ts:150PASS.120depth cases validate1..100accept/101..120refuse;30cycle cases refuse;all preserve original project bytes and successful inverse preserves later content. Initial attempt used another worker's fixed-include config and ran no tests;that configuration mismatch is not behavioralRED. Dedicated configroot-restore-matrix.config.mts is the valid run.
- Root independently executed110crosscheck:6cases,4FAIL/2PASS.3FAIL are real nativeTypeError on malformed arrays/member shape rather than malformed-plan refusal;reachable production impactUNVERIFIED.4th is an assumed self-loop prohibition,not yet a valid domain assertion. Read-only hosted connections catalog has identity-versionCHECK and endpoint/projectFK,but no self-loopCHECK;do not erase or forbid historical relations based solely on that test expectation.110authorized precise apply/spec shape validation with optional separate validation module;no adapter/SQL change.
- C15worker exceeded its read-only write set on4attachment export/import-spec paths. Root paused it,retained patch/receipt and did not revert any concurrent work. Root then explicitly approved only those4paths after reviewing actualG2RED and narrow(id,generation)design. Root reconstructed exactHEAD bytes and verified all4against earlier08:19source witness:tmp/root-c15-verified-head-preimages-20261207/receipt.json. This is reconstructed evidence,not a claim of a newly captured pre-edit snapshot. Current owner must provide actual exportZIP->extractold/new-content roundtrip,legacy/no-generation compatibility and real storage-generation validator provenance. SQL/cleanup/blob mutations remain prohibited. LF/EOFRED was temporary and must be rechecked after freeze.
- G2confirmed defect:old attachment exporter deduped solely byattachmentID and omitted another incarnation. New candidate separates manifest identity and ZIP paths bysourcegeneration while preserving same-generation reference dedupe and attachmentID. Work remains candidate,not production proof.
- Raw-review audit tmp fixture changed after root'soriginalE525RED execution. Root original log/hash remains;currentAC43successor changesC1tozeroarchive-write expectation. A filename containingoriginal-e525has actual1325898hash and is not accepted as recovered original bytes. Receipt must state this provenance gap,not claim immutable originalfixture retention. ConfirmedC2/C3failure assertions and root original execution remain independently evidenced.


## Frozen-candidate final gates — 18:20 local (not a release)

- Final contracts: **152 files / 1,474 tests passed**. Full typecheck, build, changed-source ESLint and preview guard exited 0. ESLint retains 54 warnings; the preview registry covers 259 scenarios. The build is development/local from dirty HEAD 0fef9fd5, not a published candidate.
- Before/after witnesses matched all 4,444 files after validation. See tmp/root-final-candidate-source-before-20261207.json and tmp/root-final-candidate-source-after-20261207.json. Subsequent controlled documentation/test repairs require a new freeze.
- Full four-lane matrix ended **exit 1**: 1,512 discovered; 1,212 executed; 1,211 files passed / 1 failed; 13,829 tests passed / 1 failed / 67 skipped; 16 unhandled rejections. Node shared-33 stopped 292 remaining files; service shared stopped before its 8 forced-isolate files. Total **300 files NOT_RUN**. This is not a full-suite green result.
- The assertion RED concerns cross-device connection restoration in task-trash.service.spec.ts. Independent reproduction confirmed an outdated fixture omitted the new manifest connection preimage; the real SQL manifest includes pre_deleted_at and the adapter projects it. Only that fixture correction is authorized; production conservative handling of legacy plans remains unchanged.
- The 16 unhandled restore-writer ownership errors remain under diagnosis. Do not weaken ownership fences or catch-and-ignore failures. Preserve tmp/root-final-frozen-all-lanes-20261207.log and tmp/root-final-frozen-matrix-summary-20261207.json as historical RED evidence.
- C15 G2 has real ZIP export-to-extraction roundtrip and 84 focused passes. G1 thumbnail phantom-path is UNPROVEN_PHANTOM_PATH_NOT_DATA_LOSS. G4 has retirement-before-delete source gates, but live Storage/DB concurrency remains UNPROVEN. No live object writes/deletes were performed.
- Latest UI decision: original style plus More. Complete/undo, add child and More remain visible; parking, reminder, add sibling, archive and delete are inside More. Delete confirmation remains. Dragging has bounded rubber-band/rebound; physical-phone and frame-level smoothness acceptance remain unobserved. Previews remain on 127.0.0.1:4338.
- GitHub MCP confirms main still at 0fef9fd5334801333b45d0091bdcd5979d914c66. Cloudflare MCP confirms canonical production ffc5d530 from that SHA, not these uncommitted changes. The CLI used the existing environment credential for a read-only branch check; no token was printed and no credential/scope was changed. Main reports protected=false.
- releaseGate=HOLD_FINAL_MATRIX_RED; productionProof=false; productionBusinessWrites=0; AuthWrites=0; candidateDeployments=0. The 102 historical migration-source provenance findings remain RED. This TypeScript-only candidate has no SQL migration or batch db push. Goal remains ACTIVE.

## Skipped-test coverage disposition (independent read-only review)

- Declared inventory: 70 = 66 simple-sync legacy skips + 4 platform-conditional skips. This is not the executed matrix's 67 skipped tests; 300 files in that RED run were NOT_RUN.
- simple-sync service: 148 active passes / 66 skips / 214 total (30.84% skipped). Of 66: 23 retired/superseded, 23 covered by active paths, 19 partially covered and 1 unmatched behavior-test gap. Never restore retired direct-upsert/table-write or safe_delete_tasks fallback just to unskip.
- The unmatched old assertion is pushProject 401 → refresh → retry. The worker is checking the current public contract first: owner/auth fencing and durable retry may intentionally supersede an immediate refresh retry. No implementation conclusion is assumed from the missing test.
- Partial gaps include delete-specific diagnostic tags, repeated session-expiry toast idempotence, exact queue-warning cooldown/recovery/mixed-type accounting and old session-expiry reporting expectations. They remain explicit and are not counted as complete behavior coverage. Four platform-conditional tests require the appropriate OS/permission environment. No skips were removed.


## Post-freeze controlled test repairs (19:23 local)

All production-source hashes still match the 4,444-file freeze. Only three test files and root audit documents changed afterward. The cross-device manifest fixture now supplies its real connection preimage (44 independent passes). Floating-tree tests explicitly override unrelated RetryQueueService construction and assert no active local backup writer both before and after TestBed reset; focused17 and two-file41 pass, and complete service lane125files/2785tests passes without the original16unhandled errors. Original RED logs are retained. No writer-fence weakening, sleep or ignored promise rejection was used.

Public project-push 401 refresh coverage now has three active scenarios: successful refresh/same RPC executor retry; refresh failure/exactly one durable fallback; second401/one retry only then fallback. Six current spec tests pass; the skipped-test map now classifies23retired,24active replacements,19partial,0unmatched true gaps. The partial19remain open.

Root is still awaiting the complete node lane including exclusive CodeGraph infrastructure tests and a fresh full contract run. An intermediate contract invocation exited-4048 while launching the Context7-coupled guard; its standalone retry passed, but that does not make the aborted whole command green. HistoricalRED, failed followupglobalshard33 and originalNOT_RUN300counts remain separate. Publication staysHOLD until exact candidate gates are checked.
