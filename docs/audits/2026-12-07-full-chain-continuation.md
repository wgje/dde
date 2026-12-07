# Full logical-chain continuation — 2026-12-07

## Goal and evidence boundary

The original goal remains all-chain reachability, correct logic/algorithms, bounded efficient work, no avoidable redundancy and preservation of personal data. Prior publication/workspace cleanup is progress, not global completion. The preceding goal turn made actual progress (two merges, real deployments, exact served-byte/UI readback and lossless original-workspace archival). No broader goal status is changed here.

Current audit baseline: `0fef9fd5334801333b45d0091bdcd5979d914c66` at `D:/Code/dde`; isolated task branch `codex/db-chain-completion-audit-20261207`. Existing archive refs/backups, real-user state and other worktrees remain preserved. This audit has issued only production reads: no manual cron, business/Auth write, historical replay, floor rollout or deployment.

## Concrete completion requirements

For each row retain: actual ingress; authoritative entity/state; owner and generation/precondition boundary; committed success versus retryable/permanent/non-applied outcomes; export/restore/replay/inspection route; cost bound; source hash; executable positive/negative evidence; current production evidence when claimed. A function name, successful static test, historical receipt or absence of logs cannot establish all of those. UNKNOWN remains incomplete.

| ID | Chain | Required terminal contract | Current evidence/next check | Status |
|---|---|---|---|---|
| C01 | Owner/Auth → stores → hydration | Owner isolation, A-B-A generation retirement, no foreign drafts/queues | Current owner-generation boundary suite and136-test cross-chain run PASS; production login/write smoke not executed | SCOPED_LOCAL_VERIFIED |
| C02 | Local mutation → durable state → UI | Immediate edit, no false durable acknowledgement, retained failure evidence | Current boundary tests PASS; unrelated real RetryQueue fixture writer leak isolated; complete service lane125files2785PASS, final matrix pending | SCOPED_LOCAL_VERIFIED |
| C03 | Capture → envelope → queue | Original operation/entity/payload identity; bounded enqueue work | Quarantine immutable versions/raw evidence and explicit persistence outcomes verified in focused suites; no unknown-owner auto replay | SCOPED_LOCAL_VERIFIED |
| C04 | Replay → dependency frontier → RPC → settlement | No ACK of skipped/stale/unmatched/unapplied work; original evidence retained | Replay dependency/frontier/receipt identity boundary tests PASS; historical207unknown items not manually replayed | SCOPED_LOCAL_VERIFIED |
| C05 | Incremental pull → page cursor → hydration | No timestamp tie/page/partial failure skip; cursor commits after durable merge | Original microsecond defect fixed;2specs23PASS and482actual-source matrixPASS; current production still baseline | LOCAL_FIX_VERIFIED |
| C06 | Snapshot → authority/CAS → mirror → startup | One committed owner-scoped lineage; stale writer/clear cannot replace it | Current ACK/startup lineage/cross-chain suites PASS; physical restart and target write proof remain separate | SCOPED_LOCAL_VERIFIED |
| C07 | Export → restore → rollback → restart | IDs/content/queues/cursors unchanged; witness before side effects | Raw-review and generation-ZIP roundtrips PASS; source writer fence unchanged; fixture correction has service125files2785PASS | SCOPED_LOCAL_VERIFIED |
| C08 | Archive → hierarchy → editor/Flow projection | Canonical topology retained; iterative/depth100; visible descendants reachable | Previously released evidence remains historical until current scoped rerun | NOT_REPROVEN |
| C09 | Delete keep-children → restore | Conditional inverse; later content/structure preserved; exact operation receipt | Depth/cycle150PASS and malformed shape cases PASS; outdated new-manifest fixture corrected, root independent44PASS; old plans remain conservative | SCOPED_LOCAL_VERIFIED |
| C10 | Persisted relations → import/normalize → Flow | Parallel/legacy links preserved; endpoint equality not provenance | Ambiguous history kept; never guess types or tombstones | EXPLICIT_LEGACY_LIMIT |
| C11 | Conflict capture → storage → apply → clear | Only admitted generation clears after committed CAS | Current conflict capture and identity boundary suites PASS; unknown original review evidence retained and inspect-only | SCOPED_LOCAL_VERIFIED |
| C12 | Text actions → pending → durable result → UI | False/throw visible, duplicate clicks bounded, stale editor completion fenced | Prior local/real-component tests; current production settings smoke not a text-write proof | NOT_REPROVEN |
| C13 | Flow modal → write → settlement | Mobile/desktop confirmation reachable; owner/cancel/failure fenced | Prior tests; physical phone unverified | NOT_REPROVEN |
| C14 | PWA discovery → activation → reload | No data clearing, pending retained, one bounded prompt | Prior actual old-session one-click upgrade and final served bytes verified | SCOPED_PRODUCTION_OBSERVED |
| C15 | Attachments → blob outbox → object → metadata → cleanup | No missing object ACK, retirement before deletion, bounded retries/export | Natural03:50schedule + unique HTTP200/checkpoint empty-workload observation; physical delete untested | PARTIAL_LIVE_PROOF |
| C16 | Focus/routines/preferences → RPC/RLS → readback | Owner scope, replay identity, no lost snapshot/duplicate increment | Focused224testsPASS; live catalog wrappers/RLS/indexes observed; no authenticated business-write E2E | LOCAL_AND_CATALOG_ONLY |
| C17 | Build → CI → merge → served bytes → phone | Exact candidate/checks/served version; offline state survives upgrade | Current type/build/preview PASS; fullmatrixRED; current production remains0fef9fd5/ffc5d530; no batch PR/deploy | HOLD_FINAL_MATRIX_RED |

## Current source and hosted reachability census

- The actual TypeScript-aware RPC analyzer on this source found44runtime references/42distinct names, no unresolved dynamic callsites, no required fresh-init declaration or generated-type name gap. Exact reference records are retained in `tmp/root-current-rpc-source-census-20261207.json`. This analyzer explicitly proves declaration/name coverage, not complete SQL semantics, argument compatibility, RLS safety or physical Storage behavior.
- Direct project-scoped Supabase catalog read at04:46:38Z found all42names, no missing names and no overload ambiguity. A compact04:50:17Z witness fingerprints all public function names/signatures/prosrcMD5/definer/config/ACL as `2c548682458c5defa39f440d509628d6`. This is a snapshot witness, not proof of source-to-live body parity. The first long result was output-truncated; only actually observed aggregate/name-census conclusions are used, not reconstructed omitted function fields.
- Generic102historical source mismatches remain a real batch-migration RED. They are not automatically102missing deployed capabilities. The migration child is separating actual source execution, equivalent/superseding composition, intentional retirement and unverified behavior. No fake sourceApplied/alias or pending exemption is permitted.

## Confirmed C05 algorithm defect and implementation design

The exported `dedupeTasksByLatest` and `dedupeConnectionsByLatest` helpers use Date millisecond values. Actual source-function execution with newer `2026-12-07T04:00:00.123900+00:00` followed by older `...123100+00:00` returns the older payload in both helpers, contrary to their latest-value contract. The sourceSHA is `ebca813456a7bf702c9558d0ad235c7f4382c0d218fa21b887ea83e67b2ece79`; reproducer/result are retained under `tmp/root-sync-precision-repro-20261207.{cjs,json}`. An initial harness syntax error was corrected before the actual source-function result; it is not behavior RED evidence.

Design: reuse the already-imported precise cursor comparator with the same entity kind and ID so only timestamp order changes. Keep O(n), original object/ID/content identity, equal-instant later-wins and existing missing/malformed-time behavior. Do not change cursor commit, database/API, queue storage or broad LWW policy. Require real regression RED before fix, tasks+connections microsecond/timezone/fraction/tie tests and a buildProjectDeltaDrift fixture proving selected payload and nextCursor agree. Fetch paging usually supplies ascending rows; this reduces a possible current trigger and is not proof the helper contract is correct. No production loss is asserted.

## C15 natural schedule/HTTP evidence strengthened

Direct readback at04:53:53Z observed four enabled postgres-owned scheduled jobs with today's successful03:40/45/50/55runs. Attachment cleanup03:50:00.198612–.271042 was naturally scheduled, not invoked by this audit. Its live invoker prosrcMD5 `bfa228ab27915e4ab9e29bc039456e49` matches the reviewed0300postcondition and emits the diagnostic dispatch header.

One authenticated cleanup checkpoint at03:50:02.594 reports attributed dispatch, tasksProcessed0/outboxClaimed0/storageDeleted0 and no storage/DB errors. One pg_net response in03:49–03:52 matches its exact diagnostic-referenceMD5 `01e20d9a844092dee7c86641973ce751`, returnsHTTP200 and has no timeout/transport error. This is stronger than source-only NATURAL_DISPATCH_PENDING, but only one empty workload. It proves neither physical object deletion nor retry/dead-letter recovery. The invoker RAISE LOG was not observable in bounded query_logs, so no exact backendPID/transaction/requestId join is claimed. An exploratory cleanup_logs count after expanding JSON keys counted14keys, not14runs; actual checkpoint count is1.

Storage candidates G1(thumbnail jobs), G2(generation export collision) and G4(direct DELETE race) remain UNPROVEN until executable counterexamples exist. Missing thumbnails must not be assumed to return a failing Storage.remove; and purge enqueue cannot coexist with a blanket claim that historical thumbnails are never enqueued. Do not change SQL, delete objects or weaken retirement to address a conjecture.

## Context and delegation receipts

Direct NanoFlow context was available/complete; exact-root adapter context also succeeded. Doctor index/overlay/freshness/lease/config/env/target checks pass, but active host wrapper and context-wrapper do not match current disk after the main-checkout switch. Fresh adapter did not clear those two host identity failures. This is retained as a tooling evidence boundary, not silently marked allgreen; no config rewrite, index deletion or second server was used.

- migration_090_controlled: readonly historical source/effective current RPC audit.
- structure_project_boundary_fix: readonly recovery/ACK/legacy inspection audit.
- migration_110_controlled: completed readonly attachment chain inventory, then owns the disjoint C05 source/spec implementation.
- Primary: designs contracts, reproduces defects, captures live bounded non-sensitive metadata, independently verifies and integrates.

## Current gate

Global goal ACTIVE; completion unproven. `productionProof=false`. No release claimed for this new candidate. Physical phone and destructive production writes remain unverified; ambiguous history and207legacy review records remain preserved. A source fix must retain Exportable/Restorable/Replayable/Explainable guarantees and pass focused plus cross-chain checks before any publication.

## Fresh continuation verification and newly reproduced recovery defects

The primary independently ran 11 owner-generation, durable-snapshot, replay-identity/dependency, durable-write-plan and cursor specs: **61 PASS /0 FAIL /0 pending**. Nine structure/restore/manifest/queue specs: **52 PASS /0 FAIL /0 pending**. JSON results are `tmp/root-cross-chain-tests-20261207.json` and `tmp/root-tree-chain-tests-20261207.json`. These are current local tests, not physical-device or production business-write proof.

Recovery source review found two release-blocking ActionQueue quarantine defects: unconditional base-key removal even after quarantine failure; and same-action-ID review/dead-letter merge overwriting differing original evidence. Direct source inspection confirms those paths. The existing standalone quarantine reproducer requires a TS loader; plain Node failed at parameter-property syntax, and transform-types alone failed the new extensionless import once the worker began editing. Those invocation errors are not behavior RED. Formal actual-path Vitest RED/GREEN evidence is required from the implementation worker. The separate export-prefix reproducer did execute successfully: ActionQueue legacy-review exists but the RetryQueue-only export reader returns null. Production occurrence is unknown.

New design: explicit persistence outcome and exact-original-base guard before deletion; preserve every distinct immutable evidence variant without changing IDs, claiming unknown owners, or auto-replaying. If the bounded dead-letter sink cannot retain required evidence, keep original storage rather than truncating it. Separate ActionQueue evidence export/restore routing is required; it must not be cast into RetryQueue records. Full-wipe safety and visibility require separate review before declaring closure.

An independent actual-exported-function timestamp matrix (actual shared cursor comparator, no comparator mock) exercised 482 cases. The in-progress source SHA `b928097a9114915b03a4247f3de0b9863e2701d16f8edc27df03f0fbf72d84c4` passed the 384 precise/timezone cases but failed 12 legacy missing/empty-date comparisons. This regression is release-blocking until the worker restores the prior missing-time-as-zero fallback. Preserved result: `tmp/root-sync-precision-matrix-regression-red-20261207.json`; the checker is `tmp/root-sync-precision-matrix-20261207.cjs`. It is a different RED from the original baseline microsecond defect; neither is hidden by the other.

The migration read-only audit found no new reproducible production write bug in its five reviewed chains. Preferences policy role drift is fenced by existing table ACLs; service-role EXECUTE alone is not a privilege exploit; routine replay checks identity before ACK. The 102 unmatched historical sources remain a real provenance RED and are not relabeled as deployed/missing solely from a name census.

## Frozen candidate scopes independently verified

Precision source is frozen at SHA `03b3d97355d6060f7853b8b6e31e2a224f0d513fd27647ac61e35d38a2c68d7f`: two actual specs **23 PASS**, including selected-payload/nextCursor drift fixture and missing/empty/pre1970/epoch/post1970 cases. The independent actual-source matrix now passes **482/482**. Original-source RED (6 failed/17 passed) and the intermediate missing-time regression RED are retained separately; green does not erase them.

The quarantine implementation now deliberately **never automatically deletes unknown-owner original base keys**. This supersedes the earlier read-before-remove design: localStorage comparison followed by removal is not atomic cross-realm CAS. The current owner still receives no executable legacy queue. Evidence merge deep-snapshots payloads, preserves same-ID versions and original timestamps, validates owner/ID boundaries and fails closed rather than truncating a full dead-letter sink. Exact duplicates do not cause repeated persistence. The primary independently reran these three specs together with precision/drift: **5 files /180 PASS /0 FAIL /0 pending**. Combined with the earlier non-overlapping11/61 and9/52 batches, the retained scoped receipt covers **25 distinct files /293 passed tests**.

Source hashes, test-result hashes and scope flags are in `docs/audits/2026-12-07-chain-precision-quarantine-local-receipt.json`. It intentionally records no candidate commit or production deployment. The full contracts command stopped at five WIP export-file CRLF violations and did not execute its contract specs. One intermediate root typecheck passed; later concurrent model edits must be rechecked after freeze. Neither is silently promoted to final CI evidence.

Raw ActionQueue-review export/restore is a separate active worker task. It must preserve exact original storage strings plus key/owner provenance, distinguish invalid envelope from damaged-but-exportable raw evidence, refuse arbitrary-key/foreign-owner installation, retain concurrent versions and be inspect-only. Wipe safety will preflight before side effects and exclude protected raw/review/archive keys from automatic removal even when another realm writes them after the initial scan. New evidence during cleanup must not produce a false complete-cleanup acknowledgement. These scopes are not yet closed or published.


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


## Post-freeze controlled test repairs (19:23 local)

All production-source hashes still match the 4,444-file freeze. Only three test files and root audit documents changed afterward. The cross-device manifest fixture now supplies its real connection preimage (44 independent passes). Floating-tree tests explicitly override unrelated RetryQueueService construction and assert no active local backup writer both before and after TestBed reset; focused17 and two-file41 pass, and complete service lane125files/2785tests passes without the original16unhandled errors. Original RED logs are retained. No writer-fence weakening, sleep or ignored promise rejection was used.

Public project-push 401 refresh coverage now has three active scenarios: successful refresh/same RPC executor retry; refresh failure/exactly one durable fallback; second401/one retry only then fallback. Six current spec tests pass; the skipped-test map now classifies23retired,24active replacements,19partial,0unmatched true gaps. The partial19remain open.

Root is still awaiting the complete node lane including exclusive CodeGraph infrastructure tests and a fresh full contract run. An intermediate contract invocation exited-4048 while launching the Context7-coupled guard; its standalone retry passed, but that does not make the aborted whole command green. HistoricalRED, failed followupglobalshard33 and originalNOT_RUN300counts remain separate. Publication staysHOLD until exact candidate gates are checked.
