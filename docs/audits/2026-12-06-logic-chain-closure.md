# Logic-chain closure register — 2026-12-06

## Objective and acceptance

Audit every application/database chain for reachability, correctness, bounded cost, nonredundant work and data preservation. The primary designs the contracts, assigns disjoint implementation to multiple child agents and independently integrates the result. A round is not whole-project completion. Local tests, historical live readbacks and current production proof remain separate.

No release or production writes in this round. Existing dirty work is preserved. Each chain needs a source entry, authoritative state, transition/owner boundary, success/failed outcome, recovery path and verified tests. For sync/storage: exportable, restorable, replayable, explainable remain mandatory. Projection must never persist altered canonical topology.

## Inventory and evidence matrix

| Chain | Required invariants / terminal result | Current evidence / remaining work | Owner |
|---|---|---|---|
| Local mutation -> pending capture -> push/retry | Immediate local edits, stable operation identity, owner/generation fence, failure retains original bytes | Earlier boundary receipts exist; rerun capture + owner + replay suites on current bytes | Integration child + primary |
| Retry -> dependency frontier -> RPC -> settlement | Dependency ordering, no ACK of skipped/unapplied work, archived/ambiguous payloads retained | Existing forward SQL patch already fixes effective domain-delete baseline map; stale delete is not ACKed. New-operation reconciliation reachability remains unproven | Primary; next implementation lane |
| Snapshot admission -> atomic commit -> mirror -> startup | One coherent candidate/receipt/current/snapshot, older writers cannot publish over newer, corrupt lineage fail-closed | Authority child currently fixing clear lineage; startup readback and concurrent clear/save required | Authority child |
| Export/import -> restore stage -> rollback/restart | Precommitted witness, authority CAS before side effects, deterministic restart, no silent success | Stage witness delivered earlier; current integrated suites and test contract updates pending | Integration child |
| Snapshot clear/logout/owner retirement | Clear cannot leave current pointing to a deleted row or delete a new owner's/current writer data | Confirmed raw-delete gap from earlier receipt; fresh RED and fix assigned | Authority child |
| Task archive/delete -> hierarchy projection -> restore | Canonical IDs/parents/stages/content retained, visible descendants reachable, depth <=100, unique deterministic labels | Earlier 701 related tests are historical; fresh independent algorithm review running | Hierarchy child |
| Text root/stage filter -> queued reconciliation | Old microtasks cannot erase newer user choice or act after A-B-A owner retirement | Fresh RED: 2 failures, 11 existing pass in tmp/logic-root-filter-red.log | Hierarchy child production; primary acceptance |
| Text/Flow selection/editor -> regroup -> mutation | Canonical edit/drop payload, drafts survive regroup, no wrong-project focus restoration | Prior real-component evidence; continuity/focus remains partially unverified | Primary; subsequent lane |
| Flow projection -> nodes/links/position/viewport | No dangling/duplicate edges, recoverable canonical coordinates, no unsolicited layout shifts | Prior evidence only; fresh combined projection suites pending | Primary |
| Conflict detect -> persist -> apply -> clear/retry | Click resolves actual conflict or gives actionable failure, no false success, owner fence | Need fresh chain audit and regression run; previous UI screenshots are not completion proof | Subsequent implementation lane |
| Auth submit -> session -> overlay dismissal -> sync label | One submission, current identity gates display, stale promises fenced | Existing audit and specs to rerun; production smoke not covered here | Subsequent lane |
| PWA version -> download -> activate -> reload -> preserved pending | Discover updates without clearing browser data; no unsafe reload/data loss | Existing audit and specs to rerun; deployed artifact parity unknown | Subsequent lane |
| RPC task upsert/delete -> tombstone/restore | LWW plus explicit restore boundary, deletion base timestamp supplied, skipped delete cannot ACK | Earlier suspected effective SQL defect was disproven: appended 20261206040000/050000 migrations are effective. Child synthetic receipt still needs raw output and actual managed sandbox identity; current live parity unknown | Next database lane |
| Focus/routine/preferences -> RPC/RLS -> readback | Owner constraints, replay identity, deployed body/ledger equivalence | Historical read-only audit reports drift; current production parity UNKNOWN | Subsequent database lane |
| Attachments -> object lifecycle -> metadata -> retention | No missing object ACK, retained recovery metadata, bounded cleanup and owner safety | Unproven; requires dedicated inventory and synthetic tests | Subsequent database lane |
| Mobile drawers/press feedback -> interaction | Intrinsic sizing, anchored controls, rounded feedback without nested double activation | Latest local touch feedback 51 tests + browser computed styles; physical Android acceptance unverified | Subsequent UI regression pass |

## This round assignments

- Authority child: only project-offline-snapshot.service.ts, offline-snapshot-durable-authority.ts and a new clear regression spec. No stage-helper rewrite without interface coordination.
- Integration child: capture-runtime.spec.ts, pending-snapshot.spec.ts, controlled-write-boundary.spec.ts and new integration specs. Must not weaken assertions to hide defects.
- Hierarchy child: visible hierarchy + layout algorithm/spec files and TextStages production source. Primary owns TextStages regression spec and mapped real preview test.
- Primary: register, cross-chain acceptance tests, independent integrated verification and dispatch of next lanes as slots free.

## Current gates and boundaries

- Root HEAD baseline: c60e1e07c2fbe16a9393185110f6040695323221; baseline dirty-path inventory: tmp/logic-closure-baseline-status-20261206.txt (345 paths at capture).
- Direct CodeGraph context and current-source exploration succeeded. Exact-root doctor reports ok=true, zero target/command mismatches, but generic live-process mismatch investigation text remains contradictory: AMBIGUOUS_RECORDED_NOT_FIXED. No MCP configuration changed.
- Previous goal turn classified PROGRESS: rounded-feedback implementation + current tests/browser evidence; it did not finish the broad objective.
- Active objective remains ACTIVE. productionWrites=0; productionProof=false; NO_RELEASE.

## Progress receipts (not final certification)

- Hierarchy/root filter: primary reproduced two initial failures plus two second-boundary failures. Child implemented generation/destroy fencing and shared scopedStages; primary current integration **5 files / 90 passed** at tmp/logic-primary-hierarchy-integration.log. Removed duplicated filtering and O(N²) display-label diagnostics. New mixed floating ancestry behavior is presentation-only; canonical entities retained.
- Full preview/Flow regression: primary **29 files / 386 passed / 0 failed**, tmp/logic-primary-ui-regression.log. Preview gate **218 scenarios / 40 changed components**, tmp/logic-primary-demo-guard.log. This proves local fixtures/tests, not Android production behavior.
- Conflict/replay/PWA subset: primary **14 files / 227 passed / 0 failed**, tmp/logic-closure-independent-chain-tests.log. A passing subset did not cover the newly discovered count/delete boundaries below.
- Historical 110-file matrix rerun: **109 files pass / 1 fails; 2049 passed, 66 skipped, 1 failed, 1 unhandled rejection** (tmp/logic-closure-full110-current.log). Project-data writer/quiescence test timed out; isolated current run **51/51** passes (tmp/logic-primary-project-data-repeat.log). Treat as unresolved scheduling boundary, not blanket green or production defect attribution.
- Type contract repair: original 11 errors fixed by integration child without weakening behavioral assertions. Its first receipt cited an absent tsc log and overstated doctor health; primary caught it and required correction. Current primary repo tsc is **exit 0** at tmp/logic-primary-current-tsc.log, but files are actively changing and need final frozen verification.
- Fresh conflict RED: **4/4 failed** at tmp/logic-conflict-boundaries-red-final.log, proving stale same-owner count publication, different-owner count publication, A-B-A identity publication, and request-success delete ACK before transaction commit. Boundary specs are primary-owned; production correction now assigned to hierarchy child (conflict-storage.service.ts only plus faithful existing mocks).
- Snapshot clear review rejected two incomplete approaches: unconditional clear-whatever-live and proof-then-raw-delete outside transaction; latest implementation adds mandatory expected lineage and atomic legacy deletion, but mirror removal after absence still needs cross-realm verification. No final acceptance yet.
- RPC correction: the old literal trigger is superseded by existing appended migrations. No new speculative migration retained. Matching-base delete / digest identity / skipped non-ACK are reported synthetic evidence, not production proof; complete raw SQL and sandbox receipt auditing remains open.
- Conflict count/delete primary acceptance: 7 files / 137 passed (tmp/logic-primary-conflict-integration.log). Conditional fingerprint compare/delete TOCTOU remains open. Public cleanup false/throw cases also pass in current 5-file/48-case primary subset (tmp/touch-primary-baseline-tests.log); broader caller verification still required.
- Latest broad matrix is RED: 116 files, 114 passed / 2 failed; 2091 passed / 4 failed / 66 skipped plus 1 unhandled error (tmp/logic-primary-expanded-integration.log). One writer/prepare scheduling timeout and three action-queue scheduler-call failures are under investigation. Historical subset greens do not supersede this gate.
- Editor regroup observable regression: 3 passed / 2 failed; editing intent/caret disappears and unfinished composition is prematurely committed. Production fix design not yet approved; native IME continuity unproven.
- New screenshot target: Flow mobile todo/unassigned header is square on press (computed border-radius 0px). Ego local 390px reproduction: tmp/touch-flow-before.png. Native tap highlight already transparent; custom hover/press contour is the observed defect. Dedicated child owns local rounded feedback, semantics and real-component preview.

## Remaining concrete next actions

1. Accept snapshot clear only after concurrent save/legacy absence/mirror publication/unavailable authority/owner isolation tests and truthful deferred outcomes; fix writer/quiescence test timing with deterministic coverage of both admission-before-pause and pause-before-admission.
2. Accept conflict storage only when all 4 primary RED cases turn green and existing owner-handoff/storage suites pass. Independently inspect conditional cleanup TOCTOU before designing a CAS API; do not conflate ordinary deletion with existing handoff CAS.
3. Audit the existing SQL patch synthetic receipt (actual sandbox identity, raw output and stop evidence); do not reintroduce a speculative delete status or migration. Prove new-operation reconciliation separately. Keep live target deployment UNKNOWN.
4. Repair and rerun the latest 116-file matrix plus new boundaries and full repo tsc on stable bytes; retain 66 skipped scenarios explicitly. Focused tests never replace the broad red gate.
5. Continue archive/regroup editor caret/IME design, delta paging/watermarks, attachment lifecycle, full conflict UI apply paths and current live parity. These remain in scope; do not claim every chain closed.

Local preview links for TextStages interaction: before http://127.0.0.1:4317/#/dev-preview/text-layout/default ; selected-stage result http://127.0.0.1:4317/#/dev-preview/text-layout/filter-selected . Choose an extension root then a valid stage; result URL is initialization only and performs no business mutation.

## Current integration update — screenshot follow-up

- Writer timing helper corrected with two independent admission orders; no production barrier weakened. Primary re-ran 117 existing files (expanded matrix plus public cleanup boundary): **2097 passed / 66 skipped / 117 files passed**, no unhandled error, `tmp/logic-primary-expanded-after-writer.log`. Frozen core-source before/after inventories: `tmp/logic-primary-expanded-current-before.json` and `tmp/logic-primary-expanded-current-after.json`. This run does not include the still-RED editor regroup spec and is not whole-project green.
- ActionQueue isolated current run: **124 passed**, `tmp/logic-primary-queue-current-isolated.log`. Prior three broad-only failures were not reproduced in the 117-file rerun; their root cause remains UNKNOWN, not claimed repaired.
- Conflict cleanup child reports false/throw + full ProjectOperation **90 passed**, caller **120 passed**, storage/owner **25 passed**. Primary public cleanup cases and 117-file matrix independently green. Fingerprint compare/delete TOCTOU remains open.
- RPC synthetic receipt corrected with real sandbox identity and exact raw SQL output paths/hashes, stopped with data retained. No production execution. Top-level reconciliation-pending parser handling and automatic new-operation reconciliation are separate OPEN chains; payload digest mismatch is an intentional identity fence and must not be loosened.

### Flow screenshot touch-contour local acceptance

- Child RED: 13 passed / 1 failed, then contour contract corrected. Final primary Flow drawer/preview/FlowView/drag-drop/task-operations regression: **5 files / 104 passed**, `tmp/touch-primary-final-focused.log`.
- Primary typecheck and scoped ESLint exit0; demo guard **219 scenarios / 40 changed components**. Primary whole-workspace diffcheck exit0 (CRLF notices only).
- Geometry now shares wrapper radius/border variables: 12px outer, 1px border, 11px header state layer; no layout inset invented. Native header button + instance-scoped panel IDs; reduced-motion and actual `[data-color-mode="dark"]` selector maintained. No added visible copy.
- Ego TaskSpace6: before observed radius0; final real dark fixture press radius11/opacity0.1 and keyboard focus verified (`tmp/touch-primary-local-dark-green.json`, `tmp/touch-flow-after-local-dark.png`). Touch end toggles once and clears background; **held touch :active not observed in CDP**, so physical Android/iOS press remains UNVERIFIED. Earlier `.dark`-only and hot-reload-interrupted probes are superseded, not dark/native-touch proof.
- Both isolated fresh direct fixtures verified: default http://127.0.0.1:4317/#/dev-preview/text-lists/mobile-todo ; collapsed result http://127.0.0.1:4317/#/dev-preview/text-lists/mobile-todo-collapsed . Click either header to toggle; direct result only initializes UI state, no action/production write. Reload restores fixture.
- Primary acceptance receipt: `tmp/touch-primary-acceptance-20261206.json`. productionWrites=0, productionProof=false, NO_RELEASE. Broad goal remains ACTIVE.
- Next design artifact `tmp/logic-conflict-cas-design.md` is **not implementation-approved**: cross-tab localStorage read-compare-remove is not atomic; undefined expected fingerprint cannot become read-whatever-live acceptance. Preserve digest fence and new-generation recovery while revising design.
