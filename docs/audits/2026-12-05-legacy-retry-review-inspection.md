# Legacy RetryQueue evidence identity and read-only inspection

## Scope

This change closes a restore-validation gap. It does not acknowledge historical operations,
change business data, infer missing write intent, clear conflicts, or prove cloud convergence.

```text
full-v2 safety export -> checksum + explicit owner + local row identity
                     -> review envelope + every flat retained version
                     -> operation/queue/entity identity indexes
                     -> read-only local observations (never replay)
```

The production export inspected locally contains 207 review envelopes, 242 evidence versions
(including retained versions), and 35 original entities. All 242 evidence versions lack
write intent and an update baseline. All have differences from the current local export.
These differences are observations, not a determination of which version should win.
An earlier envelope-only count of 207 did not count the 35 retained versions.
No business payloads or account IDs are committed to this repository.

## Root causes and fix

- The old validator checked retained versions individually; the merge indexes only covered
  top-level operations. A retained operation could alias another queue/entity unnoticed.
- Live quarantine deliberately keeps later evidence under its original queue container.
  Rejecting a changed entity under a different operation would make that evidence unexportable.
- Validation now indexes every flat evidence version by operation identity. Operation identity
  binds queue, owner, source owner, entity type, entity ID, project and verb, so the same
  operation cannot alias another record. Later evidence may keep the original queue ID while
  its business entity/project changes, matching the live quarantine writer; the evidence is
  never treated as replayable. A retained version whose queue ID differs from its envelope is
  rejected. Ambiguous operation bindings fail before restore writes.
- Legitimate changed payloads remain as evidence. Historical operation IDs are not remapped.
- Evidence deduplication uses a Set instead of repeated full-version scans. Identity indexing
  and evidence visits are linear in the number of versions, plus canonicalization costs.

## Offline entrypoint

Use the repository's supported Node version (>=22.14) with a full-v2 local safety export:

```powershell
node --experimental-strip-types scripts/inspect-legacy-retry-review.mjs --input "<private-export.json>" --owner "<expected-owner-id>"
```

The explicit strip-types flag supports Node 22.14 as well as newer Node versions.
Default output is an aggregate report with source checksum and file SHA256. `--details`
adds original entity/queue/operation IDs grouped by entity, but never emits business payloads,
failure text or account IDs. Keep detailed output private. The input file is never changed;
all evidence versions remain in that original export.

The inspector imports the application's actual identity validator. It does not access a
browser, database, network, queues, or storage and performs no restore or replay. The full-v2
checksum is SHA256 of JSON with an empty checksum field, matching the current export path.
A valid checksum detects changes relative to that checksum; it is not proof of trusted origin.
Schema-1 data-safety packages and incomplete/unsupported formats are rejected, not guessed.

Local observations are deliberately narrow:

- `local-equal-observed-fields`: every historical business field can be compared and matches;
  extra current fields are not evidence of historical equality or remote success.
- `local-different`: at least one observed field differs, including historical metadata.
- `local-missing`: known owner/project scope but no local row. This is not proof of deletion.
- `unknown`: missing scope or uncomparable fields. Missing review coverage rejects the file.
- `createdDate` maps to the export's `createdAt`; other keys are not silently normalized.
- Every report has `remoteState=UNVERIFIED` and `replayAuthorized=false`.

## Verification and remaining gates

The hidden-operation regression was RED (2 failed / 6 passed), then GREEN. A second
queue/entity regression was RED (1 failed / 15 passed), then initially GREEN under an
overly strict queue binding. Live-writer review corrected that rule: distinct operations may
retain changed entity/project evidence in the same inspect-only container; same-operation
aliases remain rejected. A real quarantine-writer -> export parse -> merge restore regression
proves original versions survive without adding active retries. Coverage includes
both merge orders, retained-to-retained operation aliases, owner isolation, changed-payload
retention, later evidence under the same queue, idempotent restore, immutable inputs and
2,000 flat evidence versions. Backup coverage must declare local-state and project-data inclusion; absent or
false local-state coverage is rejected rather than counted as an empty archive.

The safety matrix uses the standard DOM configuration for Angular-dependent restore tests.
An accidental run in the minimal Node lane produced 19 Angular initialization failures;
the same restore-stage file passed 21/21 under the correct configuration. The failed run
is not erased or counted as product evidence.

Final local verification: 10 standard-DOM safety files / 172 passed; two pure-logic/CLI
files / 23 passed (the 16 helper tests overlap those matrices); full typecheck passed;
scoped lint had zero errors and two existing base-validator warnings; diff check passed.
Production export compatibility/checksum and observation counts were checked read-only.
The original export remains outside Git. No automatic disposal or replay is authorized.

Remaining overall objective: target-bound complete migration ledger, authenticated
owner/cross-account database isolation, Storage races/performance, action-specific queue
receipts and actual phone acceptance. This scoped repair is not a claim that every database
chain or the entire application has passed. No UI is changed; no preview URL is required.

The inspector reports `retainedEvidenceVersions` as an observed count and always keeps
`historyCompleteness=UNVERIFIED`: absent, empty and populated history cannot prove complete
historical retention. No missing versions are synthesized and no evidence is discarded.


## Container-head merge follow-up (2026-12-05)

Two valid exports can first observe different operations within the same queue evidence
container. Merge no longer rejects that solely because the top-level operation differs;
the all-version operation identity index remains authoritative. Both original operations
and changed entity evidence survive, both merge orders work, repeated restores are
idempotent, and input bytes remain unchanged. The added regression was RED before the
change and GREEN afterwards. No active replay is created.

Latest focused restore matrix: 5 files / 140 passed (includes 17 helper, 10 CLI and 8
real-writer cases). Full typecheck passed. Full contracts: 143 files / 1,377 passed.
Counts overlap earlier matrices and must not be summed. A prior contracts invocation
failed at the secrets scanner's git-visible-file-race guard during concurrent writes;
its later stable rerun passed without disabling the scanner.

The separate database behavior runner audit records real 25/25 SQL results and remaining
database/CI/race gates; neither this merge fix nor those local results prove production
convergence or the full database objective.
