---
title: Production Recovery and CI Compatibility
status: canonical
audience: ai-agent, maintainer, operator
last_verified: 2026-11-26
source_paths:
  - .github/workflows/test-full-suite.yml
  - .github/workflows/perf-and-resume-gates.yml
  - scripts/contracts/codegraph-overlay-generation-v1.json
  - scripts/contracts/codegraph-nanoflow-overlay-v1.json
  - scripts/lib/codegraph-nanoflow-overlay-v1-schema-graph.cjs
  - src/app/features/flow/
  - src/app/features/parking/
  - src/services/
---

# Production Recovery and CI Compatibility

This page records the compatibility boundary used while recovering NanoFlow production paths. It is a companion to the architecture, sync, and operations pages; it does not authorize a production release.

## CodeGraph ordering contract

The overlay schema uses the `pinned-icu-collator-v1` ordering contract with locale `zh-CN` and ICU `77.1`. The validator compares the runtime collator options and ICU major version before accepting an artifact. CI jobs that execute CodeGraph or perf/resume checks therefore pin Node `24.11.1`, whose bundled ICU matches the contract. A floating `node-version: 24` is not equivalent: GitHub can advance it to a different ICU major and fail before the adapter query runs.

The generation contract's `overlaySchemaDigest` must equal the authoritative `schemaDigest` in `codegraph-nanoflow-overlay-v1.json`. A stable publisher must be used to rebuild and atomically select a generation; do not edit `CURRENT.json` or delete a prior generation by hand.

## Startup and client state boundaries

The launch path remains offline-first: local IndexedDB state and pending queues are available before cloud refresh. Flow remains deferred on mobile and must not hold a live GoJS diagram under `visibility:hidden`. Parking/Dock state is owner-scoped and must not populate authenticated users with development demo data. Changes to shell, Flow, Parking, or service state require a matching Context7 documentation update and focused tests.

## Release evidence

A green local or preview build is not production proof. Keep `NO_RELEASE`, `productionProof=false`, and `productionWrites=0` until the candidate has passed full CI, type/lint gates, migration replay and rollback, artifact checks, deployment SHA readback, bounded startup/login/sync smoke, and owner-isolation readback.

## Entry static-closure follow-up (candidate)

Service Worker provider code is loaded in the existing parallel startup-module batch rather than the main static import closure. The composed worker URL, production enablement, post-handoff registration delay and fallback remain unchanged. This reduces eager entry bytes without deleting caches, changing IndexedDB, modifying queues or removing offline registration. Static import-count and byte budgets remain unchanged and must pass against rebuilt production artifacts; source regression checks also retain the provider/strategy contract.

## Legacy RetryQueue inspection and restore identity

`src/services/legacy-retry-review-backup.helpers.ts` validates operation and queue identity
across both envelopes and flat `retainedVersions` before restore writes. An operation cannot
alias another queue, owner, entity, project or verb. A queue is an inspect-only evidence container:
later operations may retain changed entity/project evidence, matching the live quarantine writer.
Changed payloads with the same valid identity remain inspect-only historical evidence.
Merge deduplication uses a Set rather than repeated history scans.

`node --experimental-strip-types scripts/inspect-legacy-retry-review.mjs --input "<private-full-v2-export>" --owner "<expected-owner>"`
is a read-only offline entrypoint. It verifies the actual export checksum, explicit owner,
local row scope and all review identities, groups all evidence versions by original entity,
and reports local observed-field equality/difference/missing/unknown. Default output is
aggregate-only; `--details` adds identity-level observations, never business payloads.
The source is not modified. Missing intent/baseline is not synthesized; every report keeps
`remoteState=UNVERIFIED` and `replayAuthorized=false`. This is neither remote reconciliation
nor disposal/replay authorization. See [the scoped audit](../audits/2026-12-05-legacy-retry-review-inspection.md).

The inspector reports `retainedEvidenceVersions` as an observed count and always keeps
`historyCompleteness=UNVERIFIED`: absent, empty and populated history cannot prove complete
historical retention. No missing versions are synthesized and no evidence is discarded.

Two exports may first observe different operations in the same evidence container. Merge
retains both original operations idempotently; the full-version operation index, not a
top-level-operation equality shortcut, enforces identity safety.

## Non-destructive PWA version delivery (2026-12-05 candidate)

Angular's `SwUpdate.checkForUpdate()` resolves true only once a new version is
ready; that acknowledgement and `VERSION_READY` both offer the same deduplicated
reload action. A dismissed/evicted ready toast is reoffered on the next eligible
foreground check, but an existing visible action is not duplicated. Checks retain
startup/visible-only/cooldown/single-flight guards and are bounded at 30 seconds;
late check completion cannot republish state after timeout or teardown.

Manual deployment updates capture an owner-fenced durable checkpoint under the writer
barrier, release the barrier and recheck the exact witness immediately before normal
reload. The current coordinator does not separately activate the Service Worker. It
does not invoke force-clear, delete CacheStorage, unregister service workers, clear
localStorage or modify pending sync payloads. Automatic runtime repair is a distinct
path. This does not force reload during editing.

A manual attempt that is offline, lacks a durable witness, detects changed input,
fails the checkpoint/barrier release, or cannot navigate reports one short
“更新已暂缓” notification. Multiple failures within the same attempt do not stack
notifications. Manual diagnostic logs contain a fixed reason and `Error|non-error`
category, never the thrown payload, message, stack or arbitrary error name. These
notifications explain a refused update; they do not weaken the checkpoint fence. Automatic
reload diagnostics use the same fixed error category and omit raw error payloads.

Primary sources verified with Context7: [Angular communications](https://angular.dev/ecosystem/service-workers/communications)
and [SwUpdate API](https://angular.dev/api/service-worker/SwUpdate). Angular warns
against activation without an immediate reload because lazy chunks may change.
The current coordinator uses normal navigation after proof, preserving ready cached assets.

Current production readback and local RED/GREEN evidence are recorded in
[the scoped update-delivery audit](../audits/2026-12-05-pwa-update-delivery.md).
They do not prove an existing phone's old-to-new Service Worker upgrade; no browser
site-data reset or production data mutation is part of this fix.

For a ready event emitted before lazy subscription, `NO_NEW_VERSION_DETECTED`
only means the worker already knows the server manifest, not that this page uses
it. A bounded, bypassed/no-store `/ngsw.json` read must exactly SHA-1-match that
worker event hash and contain one different hashed main entry before prompting.
Unknown entry identity, mismatched/newer-but-not-installed server manifests,
offline reads and late completion after teardown stay fail-closed. This read-only
probe does not activate updates or access application/customer data.


## First-submit login completion (2026-12-05 candidate)

A provider SIGNED_IN notification can adopt the response user before the awaited
signIn result reaches AppAuthCoordinatorService. Both the credential predicate
and result acceptance allow the previous owner or that exact response owner while
retaining the submission generation/destroy/sign-out/different-owner fences. A
successful same-submission response now reaches post-login completion and modal
teardown on its first confirmation; no auto-close-on-any-auth-event was added.
Local regression evidence and preview limits are in the
[first-submit audit](../audits/2026-12-05-login-first-submit.md). No SDK behavior or
version/configuration changed; external documentation lookup is not needed for
this local ordering fix.

## Android widget callback continuity (2026-12-15 candidate)

A captured bootstrap keeps its startup query until the exact current owner has been attached,
stored and read back successfully. Ownerless captures remain memory-only; storage failure,
session-not-ready and stale-owner results must not consume the only reload-safe route source.
Once the owner-bound request is durable, query cleanup may run; cleanup failure remains
retryable. Completion still observes the current attempt and owner fences.

The manual callback overlay, including its lazy-load error fallback, is above Gate and its
completion surface. It does not acknowledge/complete Gate entries or dismiss the user workflow.
The isolated `startup-hint/gate-callback-layer-before` and result fixture mount both real components.

After the exact durable witness and post-release identity/input fences pass, both manual and automatic deployment reloads arm the existing one-shot BeforeUnloadManager suppression immediately before navigation. Synchronous navigation failure clears that suppression. Rejected checkpoints never arm it; the normal unload guard remains active. The suppression uses the existing short TTL and does not clear pending sync state or certify cloud settlement.

Raw queue inspect v2 preserves localStorage and sessionStorage unknown-outcome fence projections separately from both queue sources. Unresolved and unreadable fence failures keep the complete-package path closed but expose the existing inspect export through fixed error codes. Inspection never chooses a winner, restores data, replays an operation or removes a fence. Coverage distinguishes read failure, divergence and orphan evidence; account identity is checked before and after reading. Historical schema1 packages remain inspectable without claiming fence coverage.

## Owner-scoped unsupported queue shape inspection (2026-12-15)

The inspect-only schema2 reader can add `unsupportedShape` (field path, value type,
count, and explicit truncation) for rows whose `sourceUserId` proves the current
owner. It never writes back to IndexedDB/localStorage, chooses a source, or makes a
package restorable; `restorable` stays false and `selection` stays none.
`ownerItemCount` counts successfully projected rows; `unsupportedItemCount` now
counts only this owner's rows that could not be projected. Foreign and
unknown-owner rows are counted separately before payload traversal, with no
payload paths or identities emitted.

Known optional **object** fields may be own `undefined` values. At the queue-row
level the normal contract allows `projectId`, `taskIdsToDelete`,
`taskDeleteBaseUpdatedAtMap`, `writeIntent`, `lastFailure` and
`actionQueueSupersessions`. Project/task payloads additionally allow `deletedAt`,
`dueDate`, `parkingMeta` and `priority` (task data and project task items);
project data allows `deletedAt`. JSON download omits these object keys, so the raw
reader records their exact paths in `normalizedOptionalUndefinedPaths`; the
original IndexedDB/localStorage values are not rewritten. Undefined values at
unknown paths, arbitrary payload keys and **array elements** remain unsupported:
an undefined array element serializes to `null`, so it cannot be treated as an
omitted object key.

The owner-row validator and diagnostic collector share one iterative scan, capped
at 5000 visited nodes, depth 100, 50 reasons and 1024 characters per path. A budget
exhaustion keeps the row out of `items` and marks the reason/truncation. Shared
references are distinguished from ancestor cycles and refused as ordinary JSON
projections, preventing exponential JSON expansion. The raw IndexedDB records
remain untouched; this is partial inspection, not a lossless structured-clone
export or a queue repair. Limits apply per row; initial storage reads and total
package size are not claimed to be globally bounded by this change.

Fence coverage from a separate recovery tab describes that tab's sessionStorage.
It cannot certify the state of another business tab's session fence. Downloaded
inspection files can be pulled from Android Download with ADB; that does not grant
access to Chrome's private profile or establish that a complete recovery package
can already be restored. External library configuration is unchanged; Context7
is not needed for this local traversal and inspection contract.


### Malformed-item typed raw exit (2026-12-15)

When the complete-package reader encounters a malformed RetryQueue row, it throws
the typed `RETRY_QUEUE_ITEM_INVALID` (`retry-queue-item-invalid`) with only a field
name — one of `id`, `operationId`, `sourceUserId`, `type`, `operation`, `data`,
`retryCount`, `createdAt`, `item` — and no invalid value or payload in the message.
`full-recovery-download` recognizes the typed error and exposes the existing
raw-inspect exit instead of a generic failure. This is an inspection exit, not a
restore path: raw evidence remains `restorable:false`, `selection:'none'`, never
writes back, never replays, and never chooses a source.

### Current evidence and unresolved boundaries (2026-12-15)

- Device evidence (structure only, no payload):
  `D:/Tools/artemis-local/adb-direct-readback-20261215/formal-retry-raw-v3-shape-20261215.json`,
  11770 bytes, SHA-256
  `8D60E4E87EB9FD2D9BDF1804B529123FB163EEFCC63223FB5C54CC7298C76D93`.
  It reports IndexedDB item2/owner1/unsupported1, localStorage
  item1/owner1/unsupported0, `ownerScoped=true`, `bothSourcesRead=false`,
  `restorable=false`, `selection=none`, and 13 unsupported optional-undefined
  paths: `$.data.deletedAt` plus `$.data.tasks[0..2]` ×
  `deletedAt`/`dueDate`/`parkingMeta`/`priority`. The file is a v3 sequence; its
  internal schema is still 2. It proves those 13 optional-undefined paths, not the
  full type of the two original IndexedDB rows; Date/cycle/BigInt are not inferred
  from this file.
- D3 (cycle/BigInt) remains unresolved: the raw scanner classifies cycle/BigInt as
  unsupported, but the complete-package path can still produce an untyped
  `TypeError` for those values, so the typed raw-inspect exit is not proven
  reachable for them. Do not claim full closure.
- D4 (owner pre-check) remains unresolved: the full-package reader validates
  malformed/foreign rows before the owner filter, so a malformed foreign row can
  block the current owner's complete package; unknown-owner rows remain
  fail-closed. The raw reader's owner-first traversal does not prove the full
  package's owner pre-check is fixed.
- The 5000-node / 100-depth / 50-reason / 1024-path caps are per owner row;
  initial storage reads and total package size are not globally bounded. No
  credentials or business payload are included in this note.
