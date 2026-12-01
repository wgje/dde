# Production conflict loop: 2026-12-01

Scope: the mobile report at 18:00–18:04 Asia/Shanghai, after main
`0c106d8b61f24a36057066357008b3fb165fd311` was deployed. This is the
pre-release source freeze record for this incident. Release results are retained
in revision-bound external receipts. This review does not reopen the full
database acceptance claim from PR #84.

## Observed symptom and cause

The report contains one project conflict with five historical task-operation
records, ordinary sync-failure notifications, and an exhausted project action:
`SYNC_PROJECT_WRITE_FAILED | project batch sync finished with terminal conflicts`.
The displayed local/remote `34` values are task counts, not version numbers.

The exact phone operations could not be bound in remote logs. The following
causality is established with source and real-service regressions, rather than
a replay of that phone's stored queue.

1. An explicit local resolution incremented the project version but retained old
   task timestamps. The task RPC prioritizes an entity timestamp over the supplied
   remote baseline, so the chosen local content could be rejected again.
2. A newly fetched remote project was separate from the stored conflict record.
   Durable fallback retained the old record but lost that independent baseline.
3. Batch classification knew a conflict was terminal; its result lost that flag
   before ActionQueue consumed it. The parent action then exhausted ordinary
   retries and escalated the same conflict into warning and critical failures.
4. Historical operation summaries could override a freshly fetched task during
   diagnosis. Missing per-operation content was displayed as unavailable even
   when the current project snapshot contained the task. Task RPC errors also
   flattened their operation identity, timestamp, and reason into a string.
5. Completing a decision did not prove that all historical failed-project
   sources had been settled. Retrying an old action could reproduce the original
   conflict even after the displayed project choice had completed.

## Candidate changes

- Prepare each explicit local/merged decision once, using estimated server time
  and the observed remote timestamp. Persist this new operation payload and
  replay it unchanged. Preserve remote selections, original entity IDs, and both
  source snapshots. A conflict decision does not implicitly restore tombstones.
- Persist the independent remote baseline in `conflictHandoff.remoteProject`.
  Explicit `null` means no baseline for this handoff; absent fields retain old
  payload compatibility. Include it in the digest and keep the original conflict
  fingerprint for compare-and-delete.
- Carry `hasTerminalConflicts` from the real batch through flight and executor to
  ActionQueue. End ordinary parent retry only after durable conflict capture.
  Storage failure or unfinished mixed-batch handoff defers the original action
  without spending failure attempts. A newer successor retains its own intent.
- Keep structured task-operation evidence, stable operation IDs, source time and
  RPC reason. Use the fresh project snapshot for current diagnosis. Show its
  provenance when an old operation did not capture remote content.
- Label task counts explicitly and distinguish object count from retained
  historical record count; do not erase old attempts to make the UI look clean.

## Notification closure

After durable conflict capture, project, task and connection paths use one
notification lifecycle per storage instance, owner and project. Pending repeated
captures share a notice; a resolved/absent conflict re-arms it. A page reload may
notify once when it observes an existing durable conflict. The project name gives
user-visible origin. Four lower RPC/direct-push layers no longer publish a
second version-conflict toast; their structured errors, logs and audit remain.

Independent ActionQueue and RetryQueue entries also reach this boundary.
RetryQueue retains the original operation and quarantine evidence after capture;
failed capture preserves the queued item without spending its retry budget.
Coordinator and capture paths consume save/publication booleans and retain active
conflicts when storage fails. Notification remains owner/replay fenced.

The notification freeze covers 36 files. An independent reviewer matched all
source hashes before and after review, ran 4 files / 24 tests successfully, and
reported no additional verifiable P0/P1/P2 finding for that write set.

## Historical-failure and cloud-choice settlement

Merge IndexedDB, runtime and localStorage sources before settlement. Archive an
old failed-project operation only when owner/project, original complete snapshot,
field/write-plan intent, decision cutoff and deletion baselines prove that the
completed choice covers it. Real project-save ingress can carry an empty
`writePlan`; metadata, task-text updates and strictly captured task deletions are
supported. Unknown shapes, unsupported intent, connection deletion and newer
aliases remain available for inspection or retry.

The archive preserves original payloads, operation IDs, source copies and failure
evidence. JSON export/restore round-trips explicit undefined values, including
nested fields. Digest/clone/storage failure retains the action and returns a
retryable outcome. Archival records supersession, not remote write success.

Cloud choice first persists the selected project and original evidence, then
reserves its durable handoff. It waits for the local snapshot commit and verifies
owner/session, current authoritative projection and pending intent before
archiving strictly covered failures. It atomically advances the handoff, publishes
through the original writer continuation, and removes only the matching completed
conflict. Recovery reuses the original selection, action ID and operation ID;
it does not fetch a broader cutoff or generate a new remote RPC. Atomic stored
fingerprint checks prevent an older handoff from deleting a newly captured
conflict while archival is pending.

The compatibility/cloud-choice freeze covers 20 files. Independent before/after
hash checks found no differences. Independent 3-file / 37-test execution and
three actual-source probes passed, with no new verifiable P0/P1/P2 finding.
The retained RED-to-GREEN evidence covers premature snapshot success, broadened
archival cutoff and removal of a replacement conflict.

## Archived-retry transaction boundary

A targeted final probe found that a second storage instance could retain an old
failed operation after another instance had committed its resolution archive.
Its manual retry could restore the original action into durable pending, and the
existing strict syncing transition accepted it. This was reproduced with two
actual Chromium pages sharing native IndexedDB and localStorage on an isolated
localhost origin. It proves a retry-boundary gap; no remote RPC, overwrite or
production-data loss was exercised.

Project deadletter retry now uses an owner-scoped durable transaction. Archive
digests are verified before the readwrite transaction; that transaction re-reads
and compares the archive seal before committing the pending mutation. Archive
change causes re-preparation, while unverifiable storage evidence retains the
original failure without a localStorage fallback. A proven archived operation is
refused and the stale failure view is refreshed. Different or newer intent remains
pending; original archive evidence remains exportable.

The native-browser RED-to-GREEN probe confirms the original stale action is
refused with no durable pending entry, while a subsequent edit with new client
operation/action IDs is accepted. It does not exercise the remote processor or
a user's existing phone storage. Source hashes are bound to the browser receipt.

## Inspect-only alias export

The real unattempted-project-update coalescer can replace a pending payload while
retaining its action ID, operation ID and original timestamps. A strict archive
identity mismatch must prevent automatic replay, but it must not make a safety
export impossible. The final targeted review reproduced an escape-export error
through that actual mutation and export path; the source action remained present.

Inspect-only export retains both original payloads, the archive and explicit
diagnostic evidence. The export is marked `metadata.restorePolicy: inspect-only`; parser and public
restore reject it before writes. Retry also distinguishes identity-conflict
from unmatched intent: a changed payload under the same operation cannot be
re-enqueued as that original operation. Replay/restore retain their strict
identity checks. This is
a data-export correction, not a claim that the two different payloads are equal
or that either has reached the server.

## Frozen verification

Artifacts are retained outside the repository under
`D:\Code\dde-snapshots\conflict-investigation-20261201`.

| Boundary | Evidence |
| --- | --- |
| Explicit decision → direct sync → CAS model | 7 initial regressions; real resolution/direct-sync services; production timestamp precedence and one-second grace modeled; old local choices fail before fix |
| Durable remote-baseline fallback | Direct/activated paths, explicit-null compatibility and cross-project rejection; original conflict identity retained |
| Real batch → flight → ActionQueue | Terminal and mixed-batch handling, successor intent, durable capture failure and stable operation evidence |
| Historical settlement and cloud choice | Real ingress, all three storage sources, undefined JSON round-trip, newer aliases, snapshot failure, original cutoff and atomic replacement-conflict protection |
| Final combined adjacent chains | 42 files / 1,652 passed / 66 existing skipped, including real ProjectOperationService, remote settlement, conflict storage, owner fencing, backup/restore, durable replay, task push and preview mounting |
| Repository contracts | Full `test:contracts` exit 0; 140 files / 1,369 passed; the final run limits file concurrency and leaves the original 2,000 ms timeout unchanged. The first parallel run retained one Windows path-test timeout; the isolated 29-test file and full serial rerun pass. Coupled documentation, persistence and encoding guards pass |
| Compilation and lint | Full TypeScript and Angular compilation exit 0; scoped ESLint over 76 TypeScript files: 0 errors / 40 warnings; 81 task files are LF and UTF-8 without BOM; scoped diff check passes |
| Independent review | Initial notification and compatibility/cloud-choice freezes retained 36 and 20 file hashes. Final atomic-retry/export review matched 22/22 hashes, with 4 files / 15 tests passed and no remaining verified P0/P1/P2 in that scope. The 24-file supplemental freeze adds the Focus export boundary helper and unchanged entry spec; its 60 tests and full typecheck pass |
| Current production rule readback | Direct Supabase MCP confirmed `sync_extract_local_updated` precedence (entity `updated_at`, entity `updatedAt`, then `base_updated_at`) and the one-second task conflict grace; definition hashes retained in `production-cas-rule-resume.json`; no business writes |
| External API contract | Context7 `/supabase/supabase-js` checked RPC data/error and transport-error handling; `/jakearchibald/idb` checked transaction lifetime and the commit signal; no dependency change |
| Native browser persistence | Two real Chromium pages with native IndexedDB: archived old retry refused, ambiguous alias retry refused with failure retained, inspect-only export preserves both payloads, independent new IDs accepted. All 111 bundle-source input hashes match; external RPC calls 0 |
| Mobile preview | 390 × 844 CSS viewport, document width 390; actual cloud-choice button changes conflict → no conflict; result route shows result without executing the action |

Preview routes use a fresh in-memory fixture and real components, without
production credentials or persisted user data:

- `http://localhost:4307/#/dev-preview/dashboard/conflicts`
- `http://localhost:4307/#/dev-preview/dashboard/resolved`

The preview proves component behavior with synthetic data. It does not prove that
a phone's old IndexedDB records have been repaired.

The first post-supplement aggregate retained a RED because an older escape-export
test still required export failure. Its new assertions verify both source
payloads, inspect-only diagnostics, rejection by the real parser/public restore
before writes, and unchanged runtime, mirror and durable bytes. Disaster/durable
export remains strict. The full adjacent regression rerun above includes this
updated boundary; prior RED receipts are retained.

## Data and release boundaries

No production business rows, Auth users, Storage objects, or phone browser
storage were changed during investigation. No CAS/LWW checks were relaxed.
Historical evidence remains exportable; an old failed action is not relabeled
as a remote success or discarded without a proven link to a completed decision.

The screenshot time-window log query could not bind a phone operation ID:
`CURRENT_LOG_ATTRIBUTION_UNAVAILABLE`. Empty bounded matches are not proof of
no conflict or no callers. The native-browser probe verifies
synthetic records in two real pages; it does not read that phone's storage.

At this pre-release source freeze the candidate is not yet published. Release
receipts must bind the reviewed source SHA, actual CI, production workflow, Pages
canonical deployment and all public JavaScript artifact readbacks. Public new
bytes do not prove activation of an existing phone's Service Worker or settlement
of its stored queue. Exact-root CodeGraph doctor passes; base context was
available, while the missing NanoFlow overlay remains `overlay-current-invalid`
and is not reported as green. CI bootstrap must be verified on the release revision.
