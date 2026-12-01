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

## Exact-head CI follow-up

The first complete CI run on PR #85, head
`55c73af20fc1c26b3eaef26200ffda15e8794bcb`, exposed additional tooling
and test-fixture failures. SQL/sync contracts, the deployment build, preview
coverage and dedicated Windows read identity passed; the full suite, CodeGraph
bootstrap, resume tests and deployment dry-run did not all pass. Their complete
failure logs are retained. The original focused green results above do not
replace these red checks or a new-head rerun.

Confirmed follow-up causes include late module mocks under Vitest's shared
module cache, a hard-coded checkout path, a protocol fixture whose declared
hash did not match its payload, an unregistered column-specific foreign-key
metadata shape, and the dry-run workflow's empty expected public signing
fingerprint. Repairs preserve behavioral assertions and strict validation.
Each supplementary repair is bound to its own source hashes and RED/GREEN
receipt; publication still requires checks on the resulting head.

Further full-suite analysis found a real wrapper path defect: lower-cased search
keys were passed to filesystem existence checks. On case-sensitive filesystems
this rejected existing `AGENTS.md` and Android source paths. The repair retains
actual path case for file admission while keeping normalized comparison keys.
The producer also emits nested generic type-parameter references, including the
valid `stamp<T extends TimestampedEntity>` helper added by this incident repair.
Its missing canonical descriptors caused fresh bootstrap to reject publication;
the schema repair must retain unknown-field rejection and complete runtime
closure. Original RED logs and independent regression fixtures are retained.

The log analyzer's synchronous stdout write could fail with `EAGAIN` on a
nonblocking Linux pipe. Its repair waits for stream completion before preserving
the original guard exit status; permanent output failure still exits with an
error. Additional fixture repairs use the actual npm entrypoint and await stdin
shutdown before removing a synthetic child's error handler. The historical EPIPE
log lacks a caller stack, so attribution of that original event remains
`UNVERIFIED`; the fixture cleanup race has its own reproducible regression.

`ci-initial-failures-summary.json` preserves all seven failed-job logs and their
hashes; `ci-supplement-coverage-r3.json` assigns all 45 failed assertions to a
specific repair. Assignment is not a green verdict. The supplemental source
freeze and complete new-head CI results must establish the final validation
boundary. The four workflows temporarily enabled for this verification must
return to their previous `disabled_manually` state after all final checks reach
a terminal result; the deployment workflow's pre-existing active state is kept.

## Backup and release hold

The scheduled logical-backup run `46552212988` stopped at its first non-empty
environment check, before dump, encryption, OIDC or upload. Authenticated GitHub
Actions settings inspection found none of its five required secret names in the
visible repository or environment scopes: `SUPABASE_DB_URL`,
`BACKUP_AGE_PUBLIC_KEY`, `BACKUP_S3_BUCKET`, `BACKUP_AWS_ROLE_TO_ASSUME`, and
`BACKUP_AWS_REGION`. Only names and scopes were read; no secret values were
retrieved or changed. This is not a claim that no older S3 backup exists.

`backup-secret-scope-metadata.json` and the redacted backup-log review retain
the observations. Neither a successful scheduled logical backup nor a restore
from that backup has been demonstrated. The backup/restore gate remains red;
local synthetic restore tests do not change that assessment. No production
business writes or deployment were performed to bypass it.
## Supplemental frozen-source validation

The final wrapper path repair passes the complete overlay spec: 456 passed,
zero failed, exit 0. The original Linux case failures reproduce under an
independent case-sensitive filesystem probe; the same probe passes after repair.
All eight source-admission call sites retain actual filename case, while 54
comparison-rule cases remain equivalent. The wrapper and test hashes match
before and after the complete run. No new filter bypass is introduced.

A separate read-only stdout review passes 15 probes, including a real paused
Windows pipe with more than 200 KB of complete JSON output, delayed completion,
permanent `EPIPE`, and unchanged guard/JSON/text results. It reports no additional
verifiable P0/P1/P2. These probes supplement the 104 analyzer unit tests;
post-fix native Linux execution still requires the final-head CI result.

Independent bootstrap review found and retained evidence of three baseline P2
limits: missing immediately loaded metadata-v1 dependencies, unregistered valid
foreign-key field combinations, and a stability reader pinned to legacy profile
digests. Their repairs preserve explicit registered-profile selection, unknown
or mismatched digest rejection, historical descriptor bytes, canonical ordering,
source policy and publication checks. Focused and complete fresh-bootstrap
receipts determine acceptance; publication alone does not make bootstrap green.

The full producer output is larger than the legacy aggregate generation limit.
The registered current profile has an explicit finite 640 MiB aggregate budget;
legacy profiles retain their 512 MiB contract. Per-record, per-shard, field and
canonical metadata validation are retained, and writer/reader consumers select
the same registered profile. The earlier 557,719,457-byte RED and the subsequent
stability-profile RED remain available; neither is discarded or called green.


Final fresh-directory bootstrap r4 completed with exit 0 and READY, including
strict publication readback. The final related public guards pass 12 files /
292 tests with no source drift. Independent review matches 22 of 22 source
hashes and reports zero remaining verifiable P0/P1/P2 source findings; all three
confirmed baseline P2 findings are closed. Candidate-root runtime readiness is
tracked separately and is not inferred from this fresh-directory result.

The supplemental freeze covers exactly 109 total changed paths and 29 follow-up
paths; the other 80 original product paths match the initial incident freeze.
Unrelated Python cache files remain untracked and excluded. Commit preparation
also verifies the index and committed Git blobs, exact commit tree, parent and
path set against the frozen manifest. Normal commit hooks remain enabled.
Final commit and remote CI results are retained in revision-bound external
receipts. These local results neither establish phone queue settlement nor
replace the backup/restore release gate above.

## Second exact-head CI follow-up

All 17 checks on `90d35e604978071833300d7734d3b382c186b326` reached a terminal
result: 11 succeeded, three failed and three were skipped. SQL/sync contracts,
full-suite shards 1/2/3, deployment tests/build, preview coverage, Windows read
identity and resume/performance jobs passed. Skipped guards are not counted as
executed successes. The three remaining RED logs are retained with their head:

- Wrangler 3.112.0 rejects the array form of `assets.run_worker_first`. The dry-run
  configuration now uses boolean `true`, preserving its every-request worker-first
  behavior. The actual pinned CLI reproduces exit 1 before this one-line change
  and completes `deploy --dry-run` with exit 0 after it. No Worker was deployed.
- The real-manifest callback test reads current execution files but called their
  hashes "released" and retained the prior CURRENT reader hash. Its current-source
  identity now pins the independently reviewed reader from `90d35e60`. All nine
  immutable 8362 release fixtures, their historical owner contract, the other eight
  current source hashes and callback ordering digests remain unchanged. Five
  related specs /23 tests pass, including unknown and hash/selector mismatch
  rejection; TypeScript, scoped lint and diff checks pass.
- The Angular producer already emits `route-target` nodes, but the documentation
  validator omitted that relation from its registry. Registering this one relation
  fixes a regression that first reproduced the CI error; unknown node relations
  are still rejected. Three complete related specs /242 tests pass. Standalone
  validation of the candidate's unsynced documentation remains RED for documented
  counter drift, with no unregistered `route-target` error. CI explicitly runs
  overlay/documentation sync before validation. The final-head CI gate, rather
  than this standalone result, must verify the complete generated overlay.

These are CI verification repairs; the original product repair bytes are
unchanged except for this audit's added evidence. A new source freeze preserves
all prior manifests and binds the final follow-up revision and complete path set.
Independent review and new-head CI remain separate acceptance steps. Production
is still on the previously observed main revision, phone queue settlement remains
unproved, and the backup/restore release gate remains HOLD / NO_RELEASE.

At `2026-12-01T15:05:02Z`, fresh Cloudflare/GitHub readback observed an external
concurrent publication: PR #86's minimap fix moved production main to
`f5b22db96db1378ea73a8746a3dbd42658d9387a`, canonical deployment
`587ab4c9-c441-4223-8ecd-89c066c9671d`. It supersedes the earlier production
observation at `0c106d8b`. Incident PR #85 was still open and unmerged; this
publication did not contain the conflict repair. The candidate's source freeze
retains its own original base binding and does not claim parity with that new
production revision. The external change is preserved, and no production write
or deployment was initiated by this task.

## r7: align the existing fallback contract with the pinned CLI

The pushed r6 head `53af3a7162e96104e6225c8873fb56fd7ffbb1a4` exposed one
missed coupled assertion: the existing Cloudflare migration artifact contract
still required `run_worker_first = ["/*"]` after the dry-run configuration had
been corrected to the boolean accepted by pinned Wrangler 3.112.0. Raw logs from
all four full-suite shards, Test Without Deploy Secrets and Local Pages Smoke
show exactly this same one failed contract (1 failed /1,368 passed). These six
jobs stopped at their shared contract preflight; this does not establish that
the subsequent full unit shards or deployment steps ran. The adapter gate was
still running at the readback, so this is not a terminal all-check acceptance.
All six original logs are preserved as `ci-53af3a71-*.raw.log`.

The contract change is one expected string, now `run_worker_first = true`.
All adjacent non-production constraints remain: dry-run worker name, fixed
entrypoint and assets directory, `workers_dev = false`, no routes/account ID,
SPA fallback, ASSETS binding and worker cache/header behavior. No product or
runtime source changed in this correction. The focused contract first reproduced
1 failed /41 passed, then passed all 42 tests. The complete contract command
passed all 140 files /1,369 tests, including its secret, encoding, queue durability,
owner, coupled-change and documentation preflights. Scoped lint and diff checks
also exit 0. These are local results; the following exact-head CI must pass anew.

The failed shard's checkout log binds its execution to synthetic merge commit
`10ecfde3ac76059cc818d5c0f2d0216f7cd838fd`, merging the r6 head into current
main `f5b22db96db1378ea73a8746a3dbd42658d9387a`. This preserves the independent
minimap publication and distinguishes CI merge execution from the candidate
branch's unchanged original base binding. It does not merge PR #85 or deploy
the conflict repair. Original operation evidence, production business data and
phone/browser storage remain untouched; backup/restore remains HOLD / NO_RELEASE.
## r8: isolate the project-config fixture from the CI override

All 17 checks on `53af3a7162e96104e6225c8873fb56fd7ffbb1a4` are now terminal:
6 success, 7 failure and 4 skipped. Six failures share the r7 contract expectation;
the remaining adapter failure is independent. Its full raw log is preserved in
`ci-53af3a71-adapter.raw.log` (SHA256
`84ea824048891a34baeec2ae8ab45d509473f6fa58676c2297b7ca221c22d1c5`).
The infrastructure phase reported 1 failed /661 passed /15 skipped in nine files.

The project-config analyzer fixture inherited CI's explicit
`NANOFLOW_CODEGRAPH_CODEX_CONFIG`. Runtime correctly honored that override, while
the fixture expected its synthetic project config. Only this analyzer subprocess
now receives the variable as undefined. The real scope assertion, global process
environment, production configuration precedence and explicit-override tests
remain unchanged. This is a test-input isolation correction, not a runtime fix.

Original bytes plus a synthetic CI override reproduced 1 failed /103 passed in
the complete analyzer suite. Removing only the override made the focused case
pass. Corrected bytes with the same override pass all 104 analyzer tests; an
independent configuration probe still selects an explicit override ahead of a
project config. Scoped lint and diff checks exit 0. These executions were on
Windows; the following Linux exact-head CI remains required. Source, logs and
the final repair receipt are retained under
`adapter-active-wrapper-env-isolation-20261201-234547-a0ef102bf01d43b5af18329a7df7524f`.

The r7 contract and its time-bound audit were committed locally as
`552c23eaeeacd50ca4aa45bf99b8db45cae68799`, parent `53af3a71...`, tree
`22e85b59ea2ab71d8e7bd4d79590925273f75281`. Its new immutable manifest SHA256 is
`20ecb32ec1002d48ec76767f2bb1737bfa2a671c5778cfe163946322d92379e9`.
All 114 real Git blobs, index/commit tree, sole parent, branch and exact two-path
commit scope matched. Normal secret, 4,465-file encoding and coupled-change hooks
passed. The owned commit barrier was read back RELEASED. The original 80 product
paths and both untracked pyc files remain intact. The next push will include the
separate r8 test correction; local GREEN is not remote CI acceptance.

Cloudflare readback at `2026-12-01T15:49:30Z` still identifies production canonical
deployment `587ab4c9-c441-4223-8ecd-89c066c9671d`, commit
`f5b22db96db1378ea73a8746a3dbd42658d9387a`. PR #85 is unmerged and its conflict
repair is unpublished. No production business rows or phone/browser storage have
been changed. Scheduled-backup and restore proof remain HOLD / NO_RELEASE.

## r9-r11: preserve main and close CI fixture assumptions

Main `1779a6e914aa919b41a56134549377004ccfe209` was integrated in
`f03c4a1ae8431364ec6df9177f6227a87d689464`, tree
`5d6467b11f917c17ed23c00cb5049dc1233087df`. Both conflicted configuration
files use main's exact bytes; both dashboard preview states and main's expanded
mobile preview remain. The post-integration validation started with HEAD
`6ae3f4ae4cc0dc21575095499428282972d15c9e` before the merge commit was made;
its input and final index trees both equal the committed tree above. It passed
140 contract files /1,369 tests, seven related files /60 tests, TypeScript,
Angular compile, diff checks and the demo guard with 156 scenarios. These are
tree-bound local results, not tests started on the later merge commit or proof
of production recovery.

The first post-main candidate completed 17 remote checks: 14 success, two
skipped and one failure. Its CodeGraph overlay step reported four failed /
458 passed in 580.70 seconds. The complete logs remain
`r96-codegraph-terminal-job.raw.log` and `r100-complete-overlay-test.log`.
The root then preserved concurrent commit
`bc69289bca6bc0f132c338134c65e5be05503fab`, tree
`2c758cfc9063cfaf10c2f752bac57817f8791859`, by a verified fast-forward.
Its two test files and both existing untracked pyc files were preserved.
That head's 13 checks are also terminal: 11 success, one skipped and the same
CodeGraph gate failure (four failed /458 passed in 567.34 seconds). Neither
result is a 15-minute step timeout; the 95-minute job budget is unchanged.

Three independent causes were distinguished:

- The stdin backpressure test assumed the first concurrent response must have
  request ID43. Original bytes failed all three forced-64KiB runs; an isolated
  wrapper probe observed response46 followed by response43, both correctly
  classified `base-codegraph-timeout`. The test now registers a line reader
  before sending, matches the response to the backpressure event's original
  request ID, verifies that accepted client request and checks the canonical
  timeout error. The original payload, named reason, 2,000-request bound,
  two-second response deadline and eight-second test budget remain.
- The topology test required the npm CLI fallback even when the launcher legally
  discovered the pinned1.6.2 shim in cache. Two controlled RED runs reproduced
  the mismatch. Separate fixtures now assert both legal launch modes, complete
  argv and shared-daemon topology. A preload records the actual spawn request
  before executing a local fake child; the fixture does not install packages
  or start a real CodeGraph daemon.
- Windows child environments could retain uppercase `NPM_CONFIG_CACHE`, while
  the launcher's plain environment lookup read only the lowercase spelling.
  The uppercase regression first failed, then passed after adding that one
  lookup fallback. All three supported cache keys check exact mode/path/argv
  and retain mismatched-version rejection.

The two stale-session tests additionally queried the full real repository while
workers were disabled. Old Windows executions passed but took about38seconds;
the exact Linux slow point was not observed. They now use the existing generated
fixture with real overlay-query dependencies. All canonical outcome, stale
hash, transport survival, opt-in recycle, shutdown and exit assertions remain.
This removes unrelated repository-query cost without claiming an independent
native Linux reproduction. Docker readiness failed before a test container
was created; no WSL restart, reset, prune, volume deletion or context change
was performed.

Independent reader review found one additional test failure-path issue: the
response Promise could reject before its later await, or after an earlier await
had already failed. An immediate rejection handler now prevents an unhandled
rejection; the original Promise is still awaited and retains its timeout or
early-close error. The in-memory probe observed one unhandled rejection before
and zero after the guard for each failure path, with identical later-await
errors. Final source review confirms this guard was the sole follow-up line;
ID correlation, semantic assertions, cleanup and budgets are unchanged.

Validation is deliberately separated by bytes:

- `r119-full-overlay-hwm65536-ci-env.log`: complete overlay, source-boundary and
  launcher suites passed all three files /468 tests in769.89seconds, using the
  explicit CI config and forced64KiB high-water mark. This run binds the four
  paths in `r125-final-fixtures-source-manifest.json`, before the final guard.
- Final guard bytes: `r135-final-guard-focused-default.log` and
  `r136-final-guard-focused-hwm65536.log` each passed all three selected tests.
  Each reports454 filtered tests, not newly disabled tests. The final resilience
  SHA256 is `e1f08adca75718be05e3a91feebc1193787f8fd2c36e642703413c7d79aefd31`.
  The independent failure-path probe and final source review are retained as
  `backpressure-readline-independent-review-promise-proof.json` and
  `backpressure-readline-final-source-review.json`.
- Final TypeScript (`--noEmit --pretty false --incremental false`), four-path
  ESLint and diff checks exit0. The earlier launcher/topology CI-environment
  run passed seven tests, including the uppercase-cache RED-to-GREEN regression.
- The next commit and its exact-head Linux CI remain separate acceptance steps.
  No previous head, Windows run or source-only review is substituted for them.

This continuation changes four tooling/test paths plus this audit. It adds no
production application logic, database migration or operation-payload change.
The original42-file product run (1,652 passed /66 existing skipped), two-page
native IndexedDB probes and111-input source binding remain historical candidate
evidence. Those probes made zero external RPC calls; they are not an
actual-user production smoke test.

The exact-root doctor remains fresh/ok with `runtimeOk=null`; an explicit
main-root configuration override does not establish a fully accepted candidate
MCP host. A resumed adapter context returned usable complete context but failed
its log guard. No wrapper/config rewrite or second MCP server was started to
hide that boundary.

The conflict repair remains unpublished and PR85 unmerged. Production business
writes remain0, phone storage is untouched, and phone-operation attribution
remains `CURRENT_LOG_ATTRIBUTION_UNAVAILABLE`. A branch or preview does not
settle the phone's historical queue, prove service-worker activation or establish
full-database-chain acceptance. Backup/restore and release remain HOLD /
NO_RELEASE. The earlier skipped checks have distinct reasons: authenticated
performance E2E lacked credentials in that run; duration-baseline updates only
run on main/master refs. Workflows temporarily enabled for verification must
be restored to their original disabled state after final terminal readback.

## Post-merge verification checkpoint (2026-12-01T19:43Z)

The preceding PENDING / unmerged / unpublished statements describe their earlier
checkpoints. Candidate `c80ace9ccc8ee905fc81a13556f8ddb5a625e72c` completed all
17 remote checks: 15 success, two skipped, no failure. CodeGraph job
`142874813537` succeeded at `2026-12-01T19:05:21Z`. The candidate skips retain
separate causes: absent authenticated performance credentials and PR-only ref
conditions for the duration baseline.

GitHub reports PR85 merged externally by `wgje` at `2026-12-01T19:09:10Z`,
producing main `b12fff48700699ef39c2ef7185e26eeded2cb52b`. This incident task did
not perform the merge or deploy. A fetched immutable Git-object comparison
confirms candidate and main both have root tree
`4100cf36c9270b2e10c02851ac9871eb6e67e063`; see
`r210-followup-base-binding.json`. Cloudflare DIRECT_MCP readback at
`2026-12-01T19:43:19.909Z` confirms canonical production deployment
`e3c09596-a329-48c6-9d16-920f36afad33`, the same main SHA, and successful deploy
completion at `2026-12-01T19:10:44.726633Z` (`r213` receipt).

The post-merge main full-suite run `46723024786` is separately RED: shard4
job `142914123075` reports one failed /456 passed and one unhandled error.
The failed backpressure test throws `Unexpected end of JSON input` at
`parseJsonLines:514 -> waitForLogEvent:534`; the unhandled rejection has the
same stack. Full captured evidence is `r204-main-shard4-failure-log.txt`.
Dependent shard-balance and duration-baseline jobs were skipped following
matrix failure. Main CodeGraph job `142913302438` remained in progress at
`r211`. A deterministic partial-append reproduction is being prepared on
`codex/fix-backpressure-log-read-20261201`; this log does not establish
production business-data corruption. Original assertion and timeout budgets
must remain, and complete malformed JSON must still fail.

At `2026-12-01T19:25:15.613Z` through `19:25:30.042Z`, GET-only verification
matched all 247 manifest-covered JavaScript assets (7,520,990 bytes) to their
SHA-1 entries. Canonical ngsw SHA-256 matched `version.json.ngswHash`.
Receipt `asset-proof-20261201T192515505Z-a64b99d3.json` has SHA-256
`8083a668cf36204ee474d063f298a7ee9d27aa7b13d72242943df40bf8d28b97`.
Two further GETs at `19:43:20.088Z` through `19:43:21.181Z` found unchanged raw
version/manifest hashes and the same production SHA; this checks manifest
continuity rather than rechecking asset bytes. The 114 non-JS entries,
resources outside the table, reproducible source-build equality and actual
phone SW activation are outside this evidence.

All four candidate-only workflows were restored to disabled after candidate
completion. Only `test-full-suite.yml` has since been temporarily re-enabled
for the follow-up (`r208` / `r209`), and must be restored after terminal
verification. Normal production deploy remains active. Existing runs were
preserved. Production business writes remain zero; phone state and queue have
not been read or altered. Phone-operation attribution remains
`CURRENT_LOG_ATTRIBUTION_UNAVAILABLE`; historical queue settlement, actual
phone recovery, backup/restore and full-database-chain acceptance remain
UNKNOWN / HOLD with `productionProof=false`, despite confirmed publication.

### Follow-up JSONL regression repair, before commit

The new regression loop reproduced the helper failure deterministically:
old helpers plus new regressions produced seven failed /four passed in
2.64seconds. This proves the partial-append and asynchronous failure mechanisms;
the original CI capture did not retain the transient log-tail bytes, so it does
not prove which exact write fragment was observed remotely.

Only `src/tests/scripts/codegraph-nanoflow-overlay.spec.ts` is changed in this
follow-up's code. Live polling parses newline-complete records, while static
parsing and permanently truncated evidence at the unchanged deadline stay
strict. Event, writer and derived stop-signal promises are observed promptly
without changing the original error returned to a later await. Exiting a drain
wait removes its listener. Eleven regression cases cover these boundaries;
resilience/transport callers, original payloads, ID correlation, accepted-request
evidence and timeout budgets have no diff.

Final spec SHA-256:
`736a3e7299a15c2afd30c2f7311a4fa1dce437c6fb08e504ccf4d816ce70c545`.
Default Node24.11.1 /16KiB focused run: 12 passed (11 new plus the failed
backpressure test). Forced64KiB focused run: 13 passed, additionally covering
the named-reason /ID-correlation case. The controlled RED and both GREEN runs
are bound in `backpressure-jsonl-final-receipt.json`, SHA-256
`15bb7a996a496934eecee02a33a8be58144f520459018f4c6855114c7fa95c64`.
Independent final source review passed at the same spec hash. Root's full
TypeScript check (`r215-followup-tsc.log`), scoped ESLint (`r216`) and diff check
exit0. No complete-suite result for this new follow-up is claimed here; remote
checks must bind its new immutable commit. Existing pyc hashes remain unchanged.
