# Flow delete/action closure — 2026-12-06

## Scope and safety

User screenshot: mobile Flow task detail delete produces no visible response. Trace click -> confirmation -> local durable mutation -> descendants/connections -> retry/recovery -> selection/modal retirement. Audit adjacent buttons. Preserve 355 baseline dirty paths (`tmp/flow-delete-baseline-20261206.txt`), source HEAD c60e1e07c2fbe16a9393185110f6040695323221. No release, staging, production writes or real-user browser mutations.

## Confirmed root cause

`flow-view.component.html` mounted task detail in both mobile and desktop branches but placed the only deletion confirmation in the desktop `@else`. On mobile the event set internal state without a modal to confirm. Batch-delete and cascade-assignment confirmation had the same reachability gap. Fix: move single instances to the shared root, not duplicate state/UI.

## Other confirmed boundaries

- Successful deletion can remove the canonical task before its promise settles. Original strict task-owner settlement rejects this legitimate retirement, leaving selectedTaskId stale. Owner fix must admit only same project/incarnation and same-task or its one-step disappearance, never clearing newly selected task/confirmation.
- Primary caught an unsafe initial child patch: taskGeneration+1 alone accepted task A -> B and rejected same-task tombstone success. Independent boundary spec reproduced 2 failures; production correction now under review. Historical GREEN is not acceptance of that patch.
- Repeated confirmation issued multiple mutators; a pending/operation fence plus visible disabled destructive buttons is required. Cancel/reopen and late promise settlements must not clear new UI or emit stale failure.
- Strict object reference admission can reject a legitimate same-id rendered task after blur persistence replaces its object. Delete must resolve the current canonical task inside the same owner/session boundary. Other structure-changing buttons must not consume stale stage/parent/status payloads.
- Bottom-layer audit reproduced foreign-project delete false ACK and ancestor deletion overwriting already-deleted descendants' original metadata. Implementation lane owns the minimal repair; no new metadata schema authorized.
- Keep-children restoration topology and stale parent-child/cross-tree connection distinction remain a separate high-risk protocol problem. Do not discard original connection bytes or infer type solely from current parentId; no new restore metadata without export/validation/roundtrip evidence.

## Delegation/write sets

- rootfix: FlowView template/component + owner controller + regression specs.
- modal: Flow single/batch confirmation semantics, safe focus, pending input and specs.
- trash: task-trash service/helpers and standalone algorithm regressions; retain original IDs and recovery evidence.
- primary: isolated real detail+confirmation / controls previews, fixture specs, registry/contract/docs, independent boundary tests and integration/browser acceptance.

## Preview baseline and correction

Old `DemoFlowDetailPreviewComponent` deleted by direct memory.patch and left the deleted task visible; no confirmation leaf mounted. Ego observation `tmp/flow-delete-preview-baseline-observation.log` is **preview evidence only**, not production root proof. Primary new tests: 3 RED/21 pass -> 24 pass (`tmp/flow-delete-preview-red.log`, `tmp/flow-delete-preview-green.log`). New batch result test: 1 RED/18 pass -> 19 pass. These leaf fixtures do not mount full FlowView; orchestrator proof must come from real-view integration.

Direct fixtures (fresh memory; direct results initialize only):
- http://127.0.0.1:4317/#/dev-preview/flow/detail-delete-mobile
- http://127.0.0.1:4317/#/dev-preview/flow/detail-delete-confirm-mobile
- http://127.0.0.1:4317/#/dev-preview/flow/detail-deleted-mobile
- http://127.0.0.1:4317/#/dev-preview/flow-controls/batch-delete
- http://127.0.0.1:4317/#/dev-preview/flow-controls/batch-delete-result

## Current verification boundary

Work in progress; final frozen logs/hashes pending. Baseline 4 files/33 pass did not cover missing mobile modal. Modal current 4 files/61 cases had 1 focus-recapture failure then child reports 61 pass; independently rerun after freeze. TSC last progressive run found an owned test mock missing addSiblingTask; do not claim final typecheck until rerun. Full objective remains ACTIVE; productionWrites=0, productionProof=false, NO_RELEASE.

CodeGraph direct context/exploration succeeded. Doctor target/root/config failures=0 but generic live-host mismatch investigation text contradicts ok=true/mismatch counts0; record AMBIGUOUS_RECORDED_NOT_FIXED, no config mutation. Context7 not needed for local chain facts.

## Final local acceptance

- Main mobile reachability defect repaired: single/batch/cascade confirmations are single-instance shared siblings outside the mobile/desktop branch. Actual FlowView regression mounts the real FlowDeleteConfirm leaf, including mobile child choices and visible pending.
- Final delete settlement covers canonical tombstone and disappearance, same-project incarnation changes, A-B-A selection/project transitions, duplicate pending confirmations, false/rejected persistence, cancel/reopen independent state and safe owner-fenced canonical lookup. Non-delete structural actions keep strict object admission (no stale parent/stage/status mutation).
- Primary independently found two late async UI bugs (stale failure after cancellation/reopen; failure after view destruction): 2 RED/10 pass then corrected with confirmation sequence and destroyed fences. Removed unused pending sequence bookkeeping. Prior child snapshots are historical, not final acceptance.
- Modal semantics/focus and truthful recoverable-copy accepted; canceled controls remain usable while destructive actions are pending. Escape/Tab/ShiftTab and focus return observed through Ego.
- Bottom service accepts only active-project task membership; preserves already-deleted descendant records and excludes already-deleted children from keepChildren promotion. Helpers returned to original bytes; no unsafe edge-type inference or new schema.
- Final combined matrix: **135 files / 2366 passed / 66 skipped**, `tmp/flow-delete-final-integration.log`; no unhandled errors. Core sources unchanged before/after matrix (`tmp/flow-delete-integration-source-before.json`, `tmp/flow-delete-integration-source-after.json`). This matrix excludes the pre-existing still-red editor regroup suite; not whole-project certification.
- TypeScript exit0, Angular `ngc -p tsconfig.app.json --noEmit` exit0, related ESLint exit0, whole-workspace diffcheck exit0. Demo guard **223 scenarios / 42 changed components**.
- Browser TaskSpace8 real-leaf click/cancel/confirm/keyboard and fresh direct result fixtures passed. Preview graph model is separately isolated: browser evidence is not real production FlowView/GoJS/IndexedDB end-to-end proof. Physical phone acceptance and deployed source parity remain UNKNOWN.
- Final hashes/evidence: `tmp/flow-delete-primary-acceptance-20261206.json`.

### Still OPEN, not hidden by green tests

1. Legacy connection relation classification: Connection has no persistent relation type, so original bytes retained instead of guessed/discarded; potential stale shadow restoration remains.
2. keepChildren promotion is retained on later restoration of the parent. Original topology recovery needs its own metadata/export/restore contract; no schema invented this round.
3. Text confirmation silent failure and structural action feedback are audited similar gaps, not claimed fixed here; broader logic-chain objective remains ACTIVE.
4. Production release/smoke not performed: productionWrites=0, productionProof=false, NO_RELEASE.
