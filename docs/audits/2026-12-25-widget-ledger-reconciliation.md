# Production widget and task-metadata ledger reconciliation

Read-only project fkhihclpghmmtbbywvoj. Supabase MCP captured 263 ledger rows
at 2026-12-24 22:40:07.429029 UTC. The last server version was 20261222234440.
The audited repository revision was 2b4b4f88587cad1075d4c8d196e785a8adb81a32.

The nine registry entries in scripts/migration-version-alias-manifest.json
point to eight immutable SQL artifacts in
supabase/migrations/archive/remote-ledger-widget-focus-20261225.
Versions 20261217132257 and 20261218063350 share the same archived bytes
and remain separate ledger identities. The archive stays outside the canonical
migration sequence. Its Git attributes preserve the exact line endings.

For 20261217043912, the production SQL and
supabase/migrations/20261217040000_task_metadata_null_equivalence.sql differ
only in the leading comment and final newline. The executed program is
identical. Production public.sync_task_changed_fields(uuid,jsonb) had body
MD5 63c14d37ff753a31118e21e877aae880 and search path pg_catalog, pg_temp.
The checked-in source remains separate from the exact historical bytes.

The production Focus action RPC body MD5 was
2d5e61b15a75442b7a35517578fc9b15. This remains the historical production
state whose receipt-compatible correction is under separate verification.

## Release checks

The fresh ledger guard now attributes all 263 production rows. For archived
records it requires the archive to stay within the migration archive and its
bytes and the observed single-statement ledger digest to agree. A fresh ledger
snapshot used for this guard must include statementDigests with version, name,
statement_count and joined_lf_sha256. Historical captures remain unchanged.

The guard still reports 90 local versions without a declared production
identity. Comparing their checked-in SQL against the 220 available
single-statement production hashes, including LF and single terminal LF
variants, produced zero exact matches. Multi-statement and effect-level
equivalence still need review. The old widget active-index cleanup remains
among the unresolved local versions and must not be replayed against the
owner-history schema.

## Production cleanup and push lookup readback

The black-box action receipt table had 18 rows and zero expired rows. Its
private cleanup helper uses SKIP LOCKED and runs through
nanoflow-cleanup-widget-black-box-receipts. The most recent recorded run at
2026-12-24 03:55 UTC succeeded. The Focus receipt and operational retention
jobs also succeeded at 03:45 and 03:40 UTC. These jobs establish distinct
runtime cleanup paths. They do not establish execution of the older composite
migration 20260729000000.

The current list_widget_notify_devices function is callable by service_role
and uses device recency. Its observed body MD5 is
2756af6b475c6ff0147a80e6c80b7c03. That deployed function is separate evidence
from the older local fanout migration 20260716001000.

The comparison and archive work did not execute migrations, repair the
server ledger, change business rows or deploy. Production release remains
on hold.

## Retirement of the superseded widget sources

Versions 20260715018500 and 20260716001000 were absent from the production
ledger. Their exact local files are preserved under
supabase/migrations/archive/20261225-superseded-widget-sources.

The old index cleanup fails on the live owner-history uniqueness shape.
The replacement 20261225100000 checks the three-column owner-scoped index
and retires only the two unused legacy indexes. The active-by-device index
is retained while its scans are being attributed.

The old notification fanout body, ACL and comment are reproduced by
20261201021000, whose production ledger identity is 20261201060736. The
guarded version additionally checks source absence, table RLS/ACL and the
function postimage. Keeping the old file in active replay installed the
function before that source-absence check. Removing it from active replay
preserves the stronger guards.

An isolated PostgreSQL trial reproduced both legacy failures and applied the
selected replacement files. The selected fanout body matched production
MD5 2756af6b475c6ff0147a80e6c80b7c03. The service-role call enforced the
100-device cap, sorted by last seen, and excluded revoked, expired,
tokenless, wrong-generation, unbound and differently owned devices.
All 110 device rows and 109 instance rows remained. The sandbox
42a15eda-c4be-4d80-97a1-d2e71d5bf96c was stopped with synthetic data retained.

The guard now reports 88 outstanding active local migrations. It still has
zero unclassified production rows when supplied with the captured ledger
statement digests. The full production release gate remains closed.


## Independent Focus source provenance review

The production receipt atomicity, transaction boundary, task actionability
and expected-minutes sources were located on branch
codex/widget-focus-wait-sql-r45 at commit
6765d533ee42d035cdf28975cbe2c31a8f5d3d9f. The first three production ledger
statements equal those source bytes followed by a terminal CRLF. The last
statement is byte-identical. The independent review also found terminal-CRLF
matches for lifecycle selection, canonical acknowledgment and the session
identity fence in uncommitted source outside this integration worktree.
They remain archived as historical production provenance here. The same
ledger identity is never registered as both an archive-backed production-only
entry and an applied source alias.

## Fresh 265-row readback

The 2026-12-25 09:41:23.489 UTC readback captured 265 production ledger
identities and their statement digests. With the existing registry the
guard reported two unclassified production records and 89 unapplied
local versions. The exact production bytes of the Focus open-session
index and receipt-scope proof are now archived and registered by digest.
The same dated snapshot now reports zero unclassified production rows
and the same 89 unapplied local versions. No production migration was run.

The historical 254-row fixture still reports 90 unapplied versions.
Of these, 88 are the prior baseline and two are explicitly asserted
follow-up sources. The fresh ledger already contains the Focus session
lifecycle selection identity. The Black Box updated-at invariant source
remains unapplied. Production release remains on hold.

## Black Box sync timestamp invariant

The current production readback found 137 Black Box entries, zero NULL
timestamps, a nullable updated_at column, and the existing BEFORE UPDATE
clock trigger. The new BEFORE INSERT trigger was absent. The deployed
server clock helper assigns now() and returns NEW. Its CRLF body MD5 is
749d6e72e457701152e365704cde3807. The body matches the tested helper
after whitespace normalization.

A disposable PostgreSQL sandbox (6a2eb1b0-d2fb-46e5-a924-6246f9e2bf85)
exercised local migration 20261225130000, SHA-256
b6e52912779d58f9f749c6cc126630ed74b1d039247e9c8bc3e01be74073fe12.
Before migration the updated_at keyset could reach one of two seeded
rows. The migration rejected the historical NULL without changing schema
or losing the row. After the fixture was reconciled, the forward migration
made explicit NULL inserts reachable and preserved supplied timestamps.
The repeat application succeeded. Rollback restored the prior schema and
update trigger while retaining all five pre-rollback rows and timestamps.
The sandbox was stopped and its data retained. This was a SQL mechanism
test on synthetic data. Production export, apply, and readback are open.

## Push registration cleanup and delivery readback

The scoped production acceptance window contained 20 Focus, project and
task notify receipts. All were skipped because there was no eligible
device. A separate 24-hour aggregation of the four inspected statuses
found 139 no-device receipts (85 Focus, 17 project and 37 task), and no
throttled, delivered or fanout-failed receipt in those categories.
This does not test delivery or throttle behavior with an eligible token.
Production widget-notify was still version 25. The cleanup RPC below was
absent. The service role had UPDATE on widget_devices, and the authenticated
role did not.

Firebase registration on the installed debug acceptance APK reached the
Installations API and received HTTP 400 with API_KEY_INVALID followed by
FIS_AUTH_ERROR. Device-side generic HTTPS checks also reached both Google
registration hosts. Google Cloud credentials access redirected to Google
sign-in. The cause of the rejected key within the project configuration
remains unverified.

The candidate restricts FCM invalidation to structured token errors.
Generic provider 400 and 404 responses, payload validation errors, quota
errors and temporary failures retain the token. The migration
20261225140000 adds a service-only batch RPC protected by owner, active
Android device, binding generation and the SHA-256 of the rejected token.
The raw FCM token is not sent to the cleanup RPC. Migration SHA-256 is
21883aeb28968b7d880d07d7fbdac582e178f9b55ee458fbf458ec54071dabbb.

The disposable scope test cleared one exact match, protected five other
registrations, and replayed with zero writes. It verified the service-only
execute ACL, batch cap and rollback with seven rows retained. A second
disposable test observed the cleanup connection waiting on the rotation
transaction's row lock. After commit, the stale cleanup changed zero rows
and the replacement token remained. Both sandboxes were stopped.

The FCM response test passed eight steps, and the six targeted contract
suites passed 226 tests. Schema coverage passed with 57 references, 55
RPC names and no missing fresh-init functions. The one type gap is the
new candidate-only RPC awaiting deployment and generated-type refresh.
The forward change needs the existing data-safety export and targeted
SQL readback before Edge deployment. Production was not changed. The
10-second shared notification window remains a separate open issue.


## Focus notifications inside the shared window

The handler test simulates a committed task webhook followed by an active
Focus session update for the same owner, less than ten seconds later. It
executes the actual Edge entrypoint, request verification, eligibility,
receipt and quota code. The database and FCM transports are fixtures and
the test runs with network permission disabled.

Disabling only the new Focus revision condition reproduced
`deduped-within-window` for the second event. With the condition enabled,
the Focus update completed its receipt as `accepted-fanout` and reached the
FCM fixture with the exact microsecond revision and device binding
generation. Unchanged and regressing revisions remained subject to the
window. The same webhook ID did not resend, and a subsequent valid
revision was still blocked by a consumed owner quota. The 49 related
Vitest contracts, the handler regression, the eight FCM classification
steps and the schema coverage guard passed.

This result does not cover automatic replay of failed delivery. In the
current source, a full FCM failure records `fanout-failed`, while receipt
reclaim accepts `internal-error` or stale `processing`. A receipt status
alone does not guarantee that an upstream sender will retry. Cross-channel
deduplication between separately generated direct and database event IDs
also remains unverified. The candidate was not deployed.

Production readback still returned 265 migration entries, with latest
version `20261225084200`. The delivery RPC filters by owner, platform,
revocation, expiry and push-token presence. It uses a matching active
instance at the same binding generation and limits results to 100.
Two overlapping device/instance indexes had zero recorded scans in the
observed statistics. Their predicates and sort keys differ from the
other indexes, and the statistics reset time was unavailable. This is
insufficient evidence to drop either index.

Tablet instance 391 retained one active binding and last-seen timestamp
`2026-12-25T10:52:41.958907Z`. The launcher still reported 14 NanoFlow
widgets. Firebase console access remained at Google sign-in. Automatic
Focus refresh and the clean TWA installation rehearsal are outstanding.


### Semantic webhook candidate

After independent review, the candidate now distinguishes widget-visible
Focus changes from timestamp churn. Migration 20261225150000 compares a
database projection of main-task, status, ordering and wait fields for
the same active session and owner. Only a boolean is added to the signed
payload. The handler keeps transport event IDs, enforces the user quota,
and does not extend the general window for this case. A semantic change
with an equal or regressing timestamp can still request an authoritative
refresh without an optimistic revision hint. The custom pg_net webhook
branch continues to use the owner quota. The existing standard-webhook
IP quota does not apply to that branch.

The disposable PostgreSQL test reapplied the migration, exercised nine
trigger calls, verified three semantic flags and all nine signatures,
and confirmed payloads omitted snapshot contents. Rollback restored the
prior trigger, removed the helper and retained the nine captured events.
The sandbox was stopped. Tested migration SHA-256 is
aad9a7d23edbabe7072c01de941ac134065a7c325e75df03e41c4eb09980ce3e.
The updated Edge regression, 49 Vitest tests and schema coverage guard
passed. Provider retry, partial fanout and cross-channel reconciliation
remain open. Neither the migration nor the Edge changes was deployed.

An exact user-0 provider inventory supersedes the earlier launcher total.
It showed 12 app.nanoflow.twa widgets and one app.nanoflow.widgetbindlab
widget on com.miui.home. The launcher host total was 14 and includes
another provider. No instance was removed. GitHub MCP returned an empty
release list for wgje/dde, leaving the public signed TWA channel unverified.

### Focus snapshot write provenance

The 391 acceptance session has a completed wait-front receipt, operation
prefix a7db5b6d. The snapshot in that receipt suspends the task until
11:26:40.425 UTC. The same live task was focusing before that time.
Two applied PWA Focus writes are in the operation log at 11:23:04 and
11:23:33 UTC, from production revision prefix ea84f418c1d3.

The exact deployed sync_upsert_focus_session function was reproduced in
a disposable PostgreSQL sandbox with synthetic data and a replay-helper
stub. A PWA snapshot with the older task state and a later client save
time returned applied with stale_payload false. The assertion for the
existing wait then failed. The execution preserved the reproduction
source hashes 1fc9b21bef9f47d211fc882fb3f71a91fd63f65a97de158af7a05cc4b1db5d6a
and 9f4ffde71a152e6f7665eb2887660e9f7a0db364171dad5dc91a233b960633c5
in sandbox 3a95e85a-a1c7-4801-84a0-ed2fb3e51e53. The sandbox was stopped.

The PWA candidate fixes two observed client paths. The lifecycle captures
the restored persistence baseline synchronously for storage restores and
cloud pulls. The previous code gave restored state a new timestamp when
effects flushed after the restore. A later real edit still queues normally.
The cloud pull also compares against the live local snapshot immediately
before applying the remote data. The prior path overwrote a newer local
edit made during the network request and canceled its pending push.
Both focused tests failed before the fixes. The five related suites then
passed 256 tests.

The deployed database still accepts a stale snapshot with a later client
save time. Client-side mitigation does not protect older clients and
already-enqueued writes. A database guard must establish the server
revision that the write came from, preserve losing operations for
reconciliation, and avoid treating client timestamp or a blind reread
as proof of causality. No production migration or deployment was made.


### Conditional Focus database write candidate

Migration 20261225160000 checks the deployed Focus RPC preimage and
adds conditional writes inside the same row lock used by the widget.
The request base is the exact server timestamp. Explicit null expects a
new row, omission denotes a legacy caller, and malformed values are
quarantined. A changed base leaves the cloud row intact and records a
reconciliation result bound to the original operation and payload.
The Focus-only timestamp trigger advances on every update even inside
one transaction, preserving the microseconds used by Android.

Fresh initialization has the same definitions. The application flag
focus_session_require_base_revision defaults to off when absent. With it
on, legacy RPC writes require a base and authenticated direct writes
are fenced with restrictive RLS. Authenticated owner reads and the
privileged widget route remain available. Enabling the flag is deferred
until the writers and retained offline operations have been verified.

In disposable sandbox bcf04b43-3154-48f0-a049-bd71c1b6d26d, the exact
deployed RPC was installed, the migration was applied and reapplied,
and the stale PWA scenario preserved the wait. Tests covered explicit
create, a mismatched or malformed base, a valid successor, repeat and
modified replay, cross-owner access, authenticated direct table
permissions, read availability and transaction rollback when receipt
persistence fails. The replay helper was a fixture, so these tests
exercised the existing RPC's fallback duplicate check, not the
production replay helper internals. The sandbox was stopped.

The client RPC now transmits an explicit base without truncating
microseconds or turning an unknown base into null. The read-by-ID path
exposes the server revision and the queue error keeps bounded conflict
evidence. General Dock hydration, same-device dependent offline
operations, and SQL command-domain forwarding still need end-to-end
baseline propagation and replay coverage before retiring legacy writes.

Migration SHA-256:
15aa25cbcda575d42f54b35281ef6a589be731c8e93b226e2dff0803917e26c9.
Semantic fixture SHA-256:
76e3893cf9fa0f4478fc3ebb6b0565cf0ff84b487b81f7447c2d27ee2654c114.
Thirty-two database contracts and 141 client/queue tests passed.
Schema coverage passed with the existing candidate-only RPC type gap.
No remote writes, production activation or device cleanup were performed.


### Offline Focus command database replay

The command adapter carries the original Focus revision from durable queue
records. The server forwarder constructs the RPC wire payload separately
from the stored command. Missing and explicit-null revision values remain
distinct. The helper removes local revision metadata from the wire
snapshot and checks the nested session and owner against the envelope.

Against read-only production source preimages, an isolated PostgreSQL
fixture ran the actual command trigger and the Focus RPC with both
candidate migrations present. Its five recorded outcomes were two
applied, two reconciliation-pending and one unauthorized. The cases
covered a stale microsecond base preserving an active wait, a missing
base, a matching base, explicit creation and a mismatched session.
The apply/reapply cycle passed. Rollback restored the production
trigger body and left all five fixture receipts intact. The replay
identity resolver was stubbed in this focused fixture. The runnable
SQL and the input hashes remain in sandbox
0883815b-5b26-41a1-948e-fcd3b4eb3fca, which was stopped.

A separate empty sandbox ran the full fresh-init SQL and read back the
conditional Focus RPC, the wrapped command branch and the private
helper's execute grant. Sandbox 22b32644-6b78-48a8-9706-13f64367236d
was stopped. The migration SHA-256 is
9f3983e2a665eb639c58ace93f4ca1d31a2f696aa91f8e948a22ef9e978b0ac2.
The full init input SHA-256 is
5b58dafeac09eb46f5266d51ebeecdbf8fe8a32ad2976e0ecfeceaf83ee5b1bb.

Offline reconciliation binds the reported Focus revision conflict to the
exact command receipt and does not treat that conflict as an instruction
to send the original payload again. Production readback confirmed that
the new helper was absent, the strict revision flag was off, and the
test instance 391 still had an active binding. Live Android verification
and the complete dependent-write chain are outstanding.


### Dependent Focus writes and receipt identity

The conditional Focus RPC accepts a known server revision or one exact
predecessor operation. Under the session row lock it requires a committed
receipt for the same owner and session, and uses the receipt timestamp
as the base. Only writes made under a checked base set the committed
proof. A missing predecessor returns pending without consuming the
successor's operation ID. A stale or failed predecessor cannot prove a
base. Confirmed conflicts retain their original write and receipt.

On fresh initialization the real replay resolver and Focus RPC passed
out-of-order arrival, same-operation replay, changed predecessor
rejection, earlier failed receipt rejection, and owner isolation. A
synthetic native change between two writes advanced the same session row
and the older successor did not overwrite the wait. The conditional
migration reapplied. Sandbox ddb8e1ef-94c0-43c4-8205-9e0b79bbc6ab
was stopped. Conditional migration SHA-256 is
8aa396d4b6fe65fc5b489e4d616584d55610a36dde019f7ef80a698f8a98ddfc.

On a separate fresh database, the actual offline command trigger and
Focus RPC returned two applied receipts and one reconciliation-pending
receipt, with the intermediate wait and original command patch
preserved. The offline migration reapplied. Sandbox
5685dd82-baec-4d33-99ee-5912d68c838a was stopped. Offline migration
SHA-256 is d219dfe3038f4fcf225d3fe4e05ddcaf306918197d4518fa1205bfc7a324c68f.
The corresponding fresh-init SHA-256 is
258a96174101fc7aabb529bc2797d0f812cfb29ce7302870c66b56f39eabe273.

Client transport and offline capture now preserve the predecessor and
its dependency. Based queue records retain their separate identifiers
and payloads in both owner enqueue paths. Explicit user recovery replaces
the dependency with the checked remote version. Ordinary Dock editing
still needs to establish and persist this dependency at its source,
including fresh session creation, browser restart, and reset after a
remote restore. The live database has neither candidate migration,
and the connected host reported no ADB device. No release or cleanup
was performed.

## Bounded retry for a Focus command awaiting its predecessor

The offline ingest path now reports a retryable Focus dependency only
when the domain result names the same operation and session and marks
the write as unexecuted. The browser also checks the full stored command
identity, including the result of a repeated ingest. Eight domain
attempts end the automatic retry. The original command stays available.

Read-only production catalog inspection returned normalized function
body MD5 values a4d42dee11b42c5b013262fc0078af4b for status and
f3b5762fd31e8afc61eea5c0a3da584f for retry. The candidate checks those
preimages and the existing security modes. The production definitions
were left in place.

The checked initialization and migration reapply passed in sandbox
d35bc3be-f103-4921-92c7-c694c6ada507, subsequently stopped with data
retained. Both out-of-order scenarios passed using the actual ingest
RPC, status readback and domain trigger. The predecessor arrived once
through the direct Focus RPC and once through offline ingest. In both
cases the second attempt applied the original successor, duplicate
delivery left the count at two, and an unrelated missing predecessor
stopped after eight attempts without claiming a Focus operation.

- Migration SHA-256 `4a39d23beab5884dd1e89bea1f905bdcdb85c984e86300655859726e29b327b6`
- Fresh-init SHA-256 `ce74975fcb90d2d3f631bba67682973182177389ebf1e698c0fd772b95101364`

The tablet was reachable again in Android user 0. Launcher instance
391 still belongs to the production-package provider and the desktop
displayed the acceptance tasks and Wait. This observes the bound
summary on the installed candidate. The latest Focus candidate, push
delivery and the zero-instance installation rehearsal remain unverified
on the tablet. No widget was removed.

## Focus wait readback and in-flight pull protection

Instance 391 submitted one five-minute wait from the Android home
screen at 14:13 UTC. The widget moved A behind B and C. Production
readback found exactly one completed receipt, operation prefix
47b8a25e, for test session 4a539a62. The follow-up database revision
still matched the receipt, A was recorded as suspended_waiting, and
there were zero applied client Focus writes between the receipt revision
and its wait deadline. The existing hosted PWA acceptance tab still
showed A at the front when inspected after the wait expired. The
Android write and database readback passed. Automatic propagation
into the open hosted PWA remains unverified.

The candidate records the local Focus state when a cloud pull starts.
It skips restoring an otherwise newer remote snapshot if the local
content changes during the request, including edits that have yet to
advance the persistence clock. Cancelling the pull lifecycle invalidates
its in-flight result and error handling. Two regressions failed before
the fix. The unchanged-state control and both regressions passed after
it. The full Dock Cloud Sync suite passed 91 of 93 tests. Two tests
that demand cross-restart predecessor binding remain red. A pending
queue scan alone cannot establish that a snapshot was edited on top
of a given operation. No candidate deployment or device reset occurred.

## PWA reconnect and continuous foreground gap

The existing Focus pull entry points are local snapshot hydration,
visibility regain, explicit widget workspace entry and transient retry.
An already-visible PWA could regain connectivity without any of those
events. The candidate uses the native browser online event to request
one guarded Focus pull for the confirmed snapshot owner while visible
and outside local snapshot restoration. The listener shares existing
pull scheduling and is removed with the lifecycle. A regression
failed before the change and the two lifecycle/engine suites passed
138 tests after it.

An already-visible browser that stays online still requires a separate
automatic refresh path. The current Focus row read selects the complete
session snapshot, and the existing full pull also loads routine tasks.
The new foreground path needs an indexed revision check, an
owner-scoped editing/queue fence and protection against duplicate
in-flight requests before increasing the refresh cadence.

The production catalog already has idx_focus_sessions_user_updated_at
on (user_id, updated_at DESC). A read-only EXPLAIN for one test owner
and an exact revision confirmed that PostgreSQL uses this index for
the owner equality and updated_at lower bound. The plan used a
separate receipt lookup only to supply the test owner. An application
query uses the authenticated owner directly.

## Continuous foreground Focus refresh candidate

An active foreground Focus session checks for updates every 15 seconds.
With a known server revision, the owner-scoped query only returns a
row above that revision. The candidate keeps the exact timestamp and
does not fetch routine tasks in this path. It skips hidden and offline
tabs, unresolved local Focus writes, and owners whose queue is still
loading. It checks the current session and local snapshot again before
applying the result.

Five focused suites passed 299 tests, with two predecessor-binding
tests excluded from this run. Both still failed in the full Dock run.
The new regressions exercise the revision filter, foreground delivery,
hidden/offline states, queue loading, an in-flight local write, and
cancellation. The 15 second interval is a scheduling target. Production
delivery latency and behavior on the tablet remain unmeasured for this
candidate. This change has not been deployed.

## Cross-tab foreground Focus refresh protection

The foreground scan now uses the existing Focus tab election. A
follower skips the network read. Before a leader restores a returned
snapshot, it also reads the owner queue and dead letters from IndexedDB.
A pending or failed write for either affected Focus session blocks the
restore, even when the current tab's in-memory queue has missed the
write. Unverified storage and loss of leadership also block restoration.
The snapshot fingerprint is checked after the storage read.

The full Dock Cloud Sync and leader suites passed 108 of 110 tests.
Coverage includes the follower, a write visible only in durable storage,
unverified storage, and losing leadership during readback. The two red
tests still require durable predecessor binding after restart. These
tests exercise the guards with controlled queue reads. A physical or
multi-tab production acceptance run for this revision remains open.

## Restart-safe Focus predecessor receipt

The Focus queue now records a committed operation on the exact local
snapshot that produced it. The receipt contains only owner, session and
operation identity. It is attached with an IDB update only when the
stored snapshot has the same canonical bytes and has no prior receipt.
An independently edited snapshot is left unbound. On restoration the
receipt is validated against the owner, session and UUID, then seeds the
existing in-memory chain. This preserves a predecessor after an ACK has
removed the queue row without using a capture mirror ID.

The three focused suites passed 314 tests. The two former restart tests
now use the restored receipt path, and the negative case with an
unrelated pending row stays unbound. The candidate did not touch the
remote database and has not been deployed.

The complete related verification then passed 8 test files with 507
tests. TypeScript and diff checks passed. ESLint reported warnings only
for existing complexity/file length limits and no errors. The candidate
still has not been deployed or used to reset the tablet.


## Tablet 391 and release guard recheck

The main-space tablet accepted both binding callbacks for host 391. A later
read joined the exact completed wait receipt 47b8a25e to its device row.
It returned one active generation-7 binding and zero active push tokens.
The widget rendered the task summary and Wait. This device retained its
existing browser session and Android installation. The check did not
exercise first install.

HyperOS exposed the Resize action and four handles. After attempts to
reduce height, expand width and expand height, the widget content bounds
remained [1158,127][1890,859]. The system still reported host 391 and
14 total launcher instances. The H.264 capture is 9.855 seconds with
SHA-256 6b4243d550b89b9d483e2c8e611d520f6957637edd80cef3fa93f05371c84696.
Resize, phone adaptation and automatic bidirectional Focus delivery remain
open. No widget was removed.

The hosted migration ledger contained 265 ordered versions at
2026-12-25 15:28:02 UTC. Its last version was 20261225084200. An isolated
diagnostic snapshot matched all 265 version/name pairs and used remote
statement fingerprints for the 11 newer archived entries. The official
snapshot was left intact. After adding the four missing explicit-transaction
manifest entries, the guard still failed with 94 unapplied local versions
and no unexplained remote rows. The five widget candidates are among the
unapplied versions. This result is scoped to the integration worktree.

Migration 20261225150000 now checks both existing function bodies before
replacing them. The isolated PostgreSQL sandbox accepted the archived
webhook preimage and a repeat apply, rejected each unexpected body, and
verified the rejected definitions stayed intact. The sandbox was stopped.
Both webhook contract suites passed all 29 tests. The migration file
SHA-256 is b35ff46e7f542e7f7c934432a87c7ddd78f0b49f18a29e1a5938c938d522ac09.
Executable rollbacks and production release approval for the batch remain
open. No production DDL or release was performed in this round.

The repository build and earlier launcher installation used a candidate
APK. The public release-signed TWA channel has not been verified. The
original-device and clean-install acceptance gates remain open. The later
PWA distribution clarification supersedes the APK channel assumption here.

### Executable notification rollback

Production readback matched the archived webhook definition SHA-256
5cafd8c0995137cfd20d7c05947dfb5aca833edafb124e5029fd7620b3f9376d.
The owner was postgres, execute was granted to postgres and service_role,
and the projection helper was absent.

The [guarded rollback](../../scripts/release-manifests/20261225-widget-focus-notify-semantic-change.rollback.sql)
restores that exact webhook before removing only the candidate helper.
Its SHA-256 is 58fb3c8cf62b9b95fec0a348688e8ec6c256c89216ebf9e30f971c50b47c8dd8.
In the Supabase-profile PostgreSQL sandbox, forward, rollback, repeat
rollback and forward again all passed. The verified rollback preserved the
webhook identity, owner, grants, settings and trigger reference. A fixture
that replaced the helper caused the rollback to refuse without altering
either function. The sandbox was stopped with its evidence retained.
No production rollback or release was executed.



### Executable push cleanup and Focus revision rollback

The [push cleanup rollback](../../scripts/release-manifests/20261225-widget-push-token-cleanup-fence.rollback.sql)
was verified in an isolated Supabase-profile database. The forward RPC
retired one matching registration while leaving a newer generation and
another owner untouched. Rollback preserved all three device rows and the
surviving tokens. Repeat rollback and reapply passed. A changed function
was refused and kept intact.

The [Focus revision chain rollback](../../scripts/release-manifests/20261225-widget-focus-revision-chain.rollback.sql)
covers 20261225160000 through 20261225180000 as one transaction. It checks
the combined function, policy and trigger definitions before reversal.
Using production function definitions and synthetic tables, forward,
rollback, repeat rollback and forward again passed. The original function
identities, owners and grants were preserved. The original timestamp
trigger returned and the test Focus row and command row were unchanged.
An enabled revision flag and a changed policy each blocked rollback.
Both sandboxes were stopped with replay data retained. These are scoped
database rehearsals. No production migration or rollback was executed.

Before a live reversal, roll back dependent writers and reconcile in-flight
Focus operations. A partially applied chain requires a review of its
actual intermediate catalog before executing any rollback.


### Tablet 391 automatic retry and push registration diagnosis

A single native refresh on 2026-12-25 at 15:59:19 UTC was accepted by the
worker. The first summary attempt returned SocketTimeoutException about
10 seconds after starting. Without another click or a forced job, Android
started a new attempt at 16:00:02 UTC and rendered a bound summary for
instance 391 at 16:00:13.426 UTC. Supabase logged a v33 widget-summary
POST at 16:00:09.795 UTC with HTTP 200 and 7,339 ms execution time in
the same window. That account-scoped refresh and worker retry are
verified. A delivered remote Focus change or an offline action replay
was not part of this observation.

The SDK reported FirebaseInstallationsException and the worker reported
IOException during token retrieval. Both refresh attempts lacked an
ensured token. The binding readback was active at generation 7 with no
registered token. The installed APK matched the previous signed debug
candidate byte for byte. Its Firebase project, application ID, sender ID
and API key matched the build inputs without exposing the key. The APK
signer was Android Debug. The tablet shell completed DNS and TLS to
Firebase Installations, FCM Registrations and Supabase. This establishes
shell endpoint reachability during the observation. SDK registration
and access from the app UID remain separate checks. The Firebase control
plane still requires Google login in the existing Ego Lite workspace.

Sentry found no matching issues in seven days and no matching native
refresh or token log messages in the 30-minute query. This is a telemetry
coverage gap for the failure observed on the tablet. Aggregate PostgreSQL
statement statistics recorded mean/max of 29.21/936.26 ms for summary wave
one, 8.91/178.13 ms for binding finalize, and 6.80/721.58 ms for the
matching rate-limit statements. These are accumulated aggregates and do
not attribute the 7,339 ms request. The undeployed candidate already
records configuration, admission, hydration and finalization durations
to support that correlation. No production configuration, database
definitions or launcher instances were changed in this observation.


### Instance 391 offline Focus replay on the original tablet

The first trial at 16:07:02 UTC exercised a stale launcher
card. The launcher showed test task B while
the cloud snapshot had A focusing. Android accepted one five-minute wait
offline, rotated its display and retried the same queued operation
d97f1d87 after connectivity returned. The app journal rejected the action
on attempt two. Edge v22 returned 409 in the matching window, and the
exact operation had zero database receipts. The cloud revision and task
states were unchanged. The launcher subsequently showed A first.

A native summary refresh finished for 391 at 16:09:13.770 UTC. A periodic
pass started at 16:09:29.570 and reached 391 at 16:10:06.071 after visiting
older instances. Instance 391 finished that pass at 16:10:12.869. This
observed sequential traversal delayed the last widget's fetch by about
36.5 seconds. It is separate from targeted refresh.

The second trial checked that the fresh launcher showed A, matching the
cloud target. There was no Android default network at the single tap at
16:11:34 UTC. The first visible card changed to B and operation 1f1d9df1
was read back as pending on generation 7 before Wi-Fi was enabled.
Restoration was requested at 16:11:42 UTC and Android then reported an
active default network. Without a replacement action, refresh, or forced
job after that tap, the original operation received one completed receipt
at 16:11:51.117 UTC, and the native journal finished on attempt two at
16:11:54.032 UTC. The session revision matched the receipt. A was
suspended_waiting until 16:16:51.117 UTC.

B and C were already wait_finished. The backend's automatic successor
algorithm leaves those entries awaiting explicit resume. The Android
optimistic display rotates the remaining cards, which explains B appearing
first without entering focusing. The explicit main designation also
remained unchanged. This trial establishes one offline wait's exact-once
settlement, not automatic PWA visibility or a main-task switch.

The app-private archive readback was partial with an existing 629-byte
quarantined segment. The current trial records were available and the
segment was left intact. No widget was removed and no production schema
or release was changed.


### Prioritize currently selected Focus instances during periodic refresh

The periodic full sweep now takes one preferences snapshot and starts
with installed widgets that hold a valid Focus selection for the active
binding epoch and matching instance ID. It keeps relative order within
each group and still traverses every remaining instance. The owner-recovery
scope, targeted work and bootstrap exclusion rules are preserved. The
sweep remains sequential and uses the same rate limits.

The candidate reads the earlier colon-delimited Focus selection only
when the current field is absent and the old epoch, instance and session
are all valid. An explicit current deselection still wins. Binding cleanup
removes both formats. Tests cover ordering with a replaced instance, an
old epoch, an explicit deselection and a valid legacy record.

The Firebase-configured candidate passed all 501 Android unit tests
across 53 suites and built successfully. The same-signer update preserved
the user-0 launcher inventory of 14 widgets including instance 391.
The APK and exact on-device readback SHA-256 matched
4e096f670a9310a8f5d5462a00a1ce230abc674c8ef94eb4075d1658c885c9bb.
The previous APK was backed up and its digest matched the known rollback.
The post-upgrade refresh rendered 391 with its active generation-7
binding. The device still had no registered Firebase push token.


The candidate's package-replacement refresh reported INSTANCE_NOT_ACTIVE
for eight installed host IDs. The test-owner database read joined the same
device and host IDs. Six of the eight had an unretired instance at an older
binding generation and two had no corresponding instance. Four other host
IDs, including 391, each had one current active instance. Repository
inspection showed that an inactive response clears the local instance
context, and a later full sweep can try an unregistered replacement ID
again. Ordering protects the selected widget's place in this sweep. The
remaining repeated HTTP calls need an instance-scoped recovery decision.
No old instance, registration or launcher data was removed.


Physical periodic verification on the installed candidate separated the
early diagnostic trigger from the real cycle. The early forced
JobScheduler trigger started no WorkManager refresh and the job was
rescheduled for its ordinary due time. The exact app process then began
the periodic run naturally at 16:41:09.845 UTC. Instance 391 sent the
first summary request at 16:41:10.596, about 0.75 seconds after start,
and rendered a bound summary at 16:41:20.202. The active generation-7
instance also had a server update during that request. The full sweep
made 12 requests for 12 distinct production-host IDs. It reached all
remaining widgets in their prior order, for four successful summaries
and eight degraded summaries, with no additional worker retry in that
cycle. The separate lab app was excluded from the process log.
The measured prior order delayed 391's request by about 36.5 seconds.
These are single-run real-device observations. Firebase push, cross-view
automatic Focus sync, resize and public TWA first-install verification
remain open.


### Stop recurring summary requests for rejected widget instances

The Android refresh path reuses an auth-required setup summary when an
instance context was rejected by the server. That summary is already
scoped to the binding owner and local epoch. Launcher reconciliation can
allocate an instance ID during setup without reopening the summary path.
A completed registration advances the epoch and clears the old summary,
so the registered instance becomes eligible for refresh again.

The candidate passed 50 tests across three suites, including rejection,
repeated refresh, instance allocation during setup, and the registration
callback. The broader initial run passed 501 of 502 cases before the
new test was corrected to accept the instance returned by owner-context.
The final focused result covered the corrected assertion.

The same-signer candidate was installed with data preserved at 16:55:41
UTC. The on-device APK matched SHA-256
e875d5f45d34b5ca5c069fbeb18d34d8b67eb085d174fcc5ad07a587e666c133.
The package-replaced sweep settled all 12 NanoFlow host instances.
It requested and rendered four valid summaries, including host 391.
The eight old instances retained their local setup state and did not
send another summary request. This sweep recorded no summary failures.
Server readback found one active current binding for 391 and no push
token. All 14 Launcher instances remained. No production release or
fresh installation was performed.


The device's next natural periodic cycle ran from 16:57:02.649 to
16:57:31.992 UTC. Its network request order was 391, 343, 386, 387,
and all four settled successfully. The same eight remaining host IDs
reported the cached setup state, for 12 local outcomes and four remote
requests. No diagnostic job or second package install triggered the run.


The independent review found that an old Focus picker action could
request a page during setup, and that a crash between two DataStore
edits could lose the instance rejection state. The final candidate
checks the same owner/epoch summary while opening or committing a Focus
picker selection. It clears the rejected instance context and saves the
setup summary in one DataStore edit. The previous revision passed all
502 Android tests. The final candidate passed 76 focused tests covering
owner recovery, refresh orchestration, and the picker restriction.

The final APK was installed with data preserved at 17:04:41 UTC. Android
readback SHA-256 was
de98daece3af625836faddd68a7a22b15a340d21c518e25d276d2a8c7e635859.
The package replacement sweep settled 12 instances by 17:05:28.439 UTC,
with four successful requests, eight cached setup outcomes and no
summary failures. Instance 391 and the launcher inventory of 14 remained.
The final package has not undergone a real rebind of a retired instance.


### Keep launcher size changes local

The launcher size callback persists the reported bucket and renders the
one affected widget. The summary request has no size field. Removed the
extra all-instance network refresh from this callback. The periodic
registration and normal launcher-update refresh stay in place. All nine
lifecycle and refresh handoff tests passed.

On the installed device revision, landscape drag attempts left host 391
at [1158,127][1890,859], and no instance-resized event was observed in
the bounded probe. A separate portrait check confirmed rotation 0 and
showed host 391 at [1057,250][1789,982]. Both bounds represent a 732 px
square. The four card labels and Complete and Wait controls rendered in
portrait. The original automatic rotation setting was restored. This
checks portrait rendering on the tablet. Drag resizing did not pass.
The test recording did not finalize and was discarded. No new package
was installed for this scheduling change and no widgets were removed.

### Tablet workspace launch when Firebase has no replacement token

After the operator returned, host 391 rendered the existing generation-7
binding. The native summary returned HTTP 200 at 17:18:39 UTC. The ledger
showed the earlier accepted owner-context and register receipts for this
host and no newly consumed receipt in the observation window.

At 17:26:19 UTC, a tap on the widget's 5-minute wait action changed the
front task in the launcher. The database returned one completed
`wait-front` receipt for the test device with `wait_minutes = 5`.

Android passed 504 tests across 53 suites. The matching Firebase-enabled
resize candidate was installed with the existing data preserved. APK
readback matched SHA-256
`7569f96202c44a07df4fe2e58494b1708eec2eb8eff55134e4b5f88253490011`.
Host 391 remained in the Android launcher inventory.

Two taps on the working widget opened owner-context bootstrap at
17:27:25 and 17:29:35 UTC. Chrome displayed the no-session message. Both
launches reported no pending push token. The 17:29:34 summary succeeded
and its push-token repair was deferred pending Firebase token retrieval.
The new regression reproduces the unnecessary bootstrap with a valid
binding and a missing push token. A replacement token must exist before
its repair can justify bootstrap.

GitHub Releases for `wgje/dde` returned an empty list and the Google Play
URL for `app.nanoflow.twa` returned HTTP 404. The public Digital Asset Links
association matched the candidate signing certificate. That establishes
the website association. Public download verification is still open.

The push-token regression failed on the baseline. With the fix, 505 tests
passed and the same tap at 17:34:57 UTC opened the workspace in Chrome's
trusted web activity without a bootstrap ticket. The workspace showed the
sign-in entry. This validates opening the workspace with the existing
native binding. The signed-in PWA Focus flow still needs verification.

An independent DeepSeek 1214 review identified gaps in binding invalidation
and Focus picker eligibility. The store now invalidates previously issued
Focus render tickets before clearing the binding and writes the setup
summary with the invalidating mirror. Focus picker requests require a
usable summary for the same owner and epoch. The Android suite passed
508 tests across 53 suites, including a secure-storage clear failure. All
173 app source and test files matched the isolated build inputs. The APK
installed with the existing data preserved, and readback matched SHA-256
`b54769d992f06f677d20b844e6a5b35acda4c411062302557d5629e3b54684b3`.

The installed package fetched a cloud-confirmed summary for 391 at
17:43:41 UTC. At 17:44:33, Android reported no default network and the
operator selected a five-minute wait. Wi-Fi was restored at 17:44:38.
Supabase recorded exactly one completed `wait-front` receipt at
17:44:39.303. Wi-Fi and the default network were both present afterward.
This closes the native offline replay case on this APK. Push registration
still showed zero tokens, and PWA-to-widget Focus propagation remains open.

USB recording with scrcpy 5.0.1 produced a decodable 1280 × 852 MP4. On
the final APK, HyperOS displayed the resize handles, but dragging the
bottom handle did not change the 391 layout bounds of [1158,127][1890,859].
Phone testing and successful launcher resizing remain open. The original
widgets were kept in place pending full acceptance and a verifiable TWA
distribution source.

### Shared size options and a fresh production ledger comparison

Install, resize callbacks, and authoritative rendering use one size
classifier. Width and height are evaluated together. Android 12 and newer
can report several paired sizes. The current single RemoteViews tree uses
the smallest supported tier across those pairs. Legacy launchers use their
reported minimums, and missing bounds preserve the last recorded bucket.
Callbacks skip rewriting an unchanged bucket. The change retains the
existing compact and full templates and their existing breakpoints.

The Firebase-enabled candidate passed 511 Android tests across 54 suites.
The same-signer package was installed preserving data. Its APK readback
SHA-256 was
`2969ec15c576276f281083ac19ecacee045b0291a9015ef0d2126e2dfbb270d5`.
Host 391 rendered the task cards and both action labels in landscape
([1158,127][1890,859]) and portrait ([1057,250][1789,982]). Android's
automatic rotation setting was restored. This is tablet rotation evidence.
Independent physical phone coverage and launcher-driven resize remain open.

At 17:53:34.682 UTC, the target-bound read-only migration ledger returned
265 version/name pairs and their statement counts and normalized SHA-256
fingerprints. All 265 identities and fingerprints matched the earlier
capture. The guard on the fresh diagnostic snapshot still reported exactly
94 unapplied sources, including all five widget candidates. No production
ledger or schema writes were performed. The Black Box clock readback found
137 rows, no NULL timestamps, a nullable update clock, and only the existing
BEFORE UPDATE trigger, so the insert invariant is still unapplied.

Two pending historical Focus sources have different dispositions.
`20260728000200` removes the `focus_sessions.started_at` default. The
production column is already NOT NULL, has no default, and has no NULL
rows. This verifies its intended postcondition without establishing that
the local file ran. `20260615030000` would replace three RPC definitions.
All three production bodies differ from that file and use
`sync_resolve_operation_replay`, which the old source lacks. The existing
bodies must be protected from this older replacement. Neither source was
added to the ledger or applied.

The distribution review found no APK/AAB in the latest Pages or full-test
GitHub Actions artifacts. GitHub Releases was empty and Google Play
returned HTTP 404 for the package. The installed APK's signer was
`CN=Android Debug`. Its SHA-256 certificate fingerprint matched the
public Digital Asset Links entry. That association therefore validates
the installed test APK. The TWA host source and Gradle project already
live in `android/` and can build an APK for clean-install testing. The
user confirmed that NanoFlow is distributed as a PWA and that the TWA
host has no official APK release. The clean-install test uses a
repository-built host on the tablet via ADB. The PWA install path is
verified through the browser.

### Black Box timestamp preflight and recovery regression

A disposable database-bound fixture reproduced payload mutation on the
old migration when the existing clock helper also modified content. The
hardened migration rejected this helper before committing any schema
change. With the expected helper and update trigger, forward application,
repeat application and the guarded rollback all passed. Catalog readback
after rollback confirmed that the column was nullable and the existing row
and its timestamp survived. A separate Supabase-profile sandbox ran the
complete initialization and the authenticated Black Box SQL regression.
The test preserved an explicitly restored tombstone, made it reachable by
the owner increment, and rejected access from the second test owner. Both
sandboxes were stopped. Production schema and migration ledger were untouched.

### Black Box pull owner change during local persistence

The original page merge checked the owner before saving a fetched row in
IndexedDB. A save that completed after the owner changed could still
publish that row to the visible store. A regression reproduced the old
owner row in the new owner's view. The page merge now checks the captured
owner and subscription generation before publishing and before allowing
the page cursor to advance. Pending reconciliation and canonical push
readback use the same scoped check at publication time. A write already
committing to its original owner's local storage remains recoverable.

The owner-change and generation-change regressions verify that the local
save was reached, the visible store did not receive the stale row, and no
page cursor commit was attempted. All 152 targeted sync, pagination and
index-contract tests passed. No production deployment was performed.

### Black Box change visibility across concurrent commits and imports

Production catalog readback showed a `now()` column default, an update
clock trigger, authenticated access to supply an insert timestamp, and a
watermark based on `MAX(updated_at)`. A synthetic two-session PostgreSQL
probe reproduced two misses under that model. An earlier transaction
committed after a 31-second delay and a separate restore supplied a
historical timestamp. Both records were older than the existing
30-second read window and neither advanced the watermark.

A separate probe assigned revisions through a counter row for each
owner in the same transaction as the entity change. A concurrent write
for the same owner waited while a different owner committed. The
historical timestamp and content survived unchanged. A failed write
and a rolled-back transaction left no change entry. A hard delete left
a marker above the earlier page bound. One row per owner and entity
retained the latest change in this prototype. Both sandboxes were
stopped. No production schema or source-code path was changed here.

The current integration checkout already passes seven selected tests
covering timestamp pagination, interrupted windows, and cursor retries.
The current pull uses its captured watermark across the pages, and its
short-circuit requires a drained window. The independent review's
same-time tail and redundant watermark requests came from the main
checkout and should not be counted as reproduced integration failures.

The revision probe establishes database feasibility. Production rollout
still needs an authenticated owner-scoped delta API, atomic cursor
publication after durable application of rows and deletion markers,
initial seeding and compatibility with old timestamp cursors, and lock
ordering tests for bulk operations and project cascades. A deletion
marker can only be retired after there is a verified recovery path for
clients older than the retained window. The clock-skew mismatch between
client preflight and server LWW, backup sync status, and repeated Widget
actions remain separate review items.

## Widget 391 Focus synchronization on HyperOS

The first refresh candidate reached the same Focus revision as the server while the
launcher retained the prior slot order. The Android renderer now changes the collection
identity when the ordered slots, task role, wait-expiry state or session changes. This
forces the launcher to bind the new collection. TWA fallback pulls target the source
widget and continue after the first summary when Firebase has no registered token.

On the installed candidate with SHA-256
`66C73856D0C185968F8FCED62FE1533E843E2B271EC8EB6ECF37844AED1BCC70`,
the PWA put r77 task B into a 30-minute wait at 19:07:47 UTC. The server committed the
change at 19:07:53.029. The source widget used its eight-second probe and stored that
revision at 19:08:01.962. The review observed the full launcher publication at
19:08:04.325. This was pull fallback with no registered push token.

Tapping C in the widget put it first on the launcher. The server recorded one completed
promotion receipt at 19:08:58.646, making C the focusing task. The open production PWA
still showed C as waiting. At 19:15:03.678 the cloud snapshot also showed C waiting
again. The exact author of that later write was not verified. The website returned
version `2b83e38a0747e3bb1718d28dabde5c50055b13aa`, whose source lacks the continuous
foreground Focus pull. The integration candidate passed 100 Dock Cloud Sync tests.

The scrcpy recording is 49.35 seconds at 1280 by 852. It captures the desktop/TWA
transition during the targeted probe. Retain the existing widgets until the remaining
reverse sync and offline replay checks pass. PWA distribution is browser-based.
ADB APK builds are used to exercise the native TWA widget host from the repository.

### Wait menu and reconnect readback

On candidate `643FC8FE67815B195D567E8A11466F047E4D15F1DC611BF5A38D68E9AF21D214`
the tablet had no default network when the operator selected a five-minute wait for C
at 19:26:56.301 UTC. Native applied the optimistic change at 19:27:00.742. Wi-Fi
was enabled at 19:27:01.130. The server recorded one completed wait receipt,
created at 19:27:05.412 and committed at 19:27:05.572. No manual refresh was used.
Portrait and landscape both exposed the widget's Complete and Wait buttons.
Auto-rotation was restored. Launcher resize remained unverified.

An authoritative refresh previously cleared the open wait menu even when session and
front-task identity were stable. The new store check preserves the open menu for that
identity and clears it when the target changes. HyperOS still displayed the previous
buttons once after rotation while the persisted menu value was true. Android 12 and
later now receive the Focus buttons and their click targets in the same RemoteViews
publication. Older Android versions retain the service-backed collection path.

Candidate `2AACB8CC5FCA7BAF50E5335CA9043BB4CF2ABBFB8DEA7EB42BAEE0FD3212403B`
was installed without clearing data, and installed APK bytes matched. Widget 391
showed all four wait presets. The targeted manual refresh succeeded at 19:33:16.524,
with the presets still visible. A single offline tap on the 15-minute button
at 19:39:04.629 UTC produced one completed wait receipt. Wi-Fi was restored at
19:39:11.733 and the server committed the action at 19:39:23.887. No second tap
or manual refresh was used. The captured optimistic presentation for this trial
was after Wi-Fi was restored. A complete clean-install replay remains pending.

### Foreground reverse synchronization retest

The 515-test Android suite passed with no failures or skips. The tablet's
installed APK matched `3291FADBB442C1672C0A2324F108C701DEFF4AA41C855F69BCB8D39896855BC0`.

The local web candidate could fetch the committed Focus revision but rejected the
apply because each export generated a new `draggedInAt` on its task slots. The
snapshot projection now uses the stable session start where a per-slot admission time
is unavailable. The regression reproduced the false change before the fix. The Focus
engine, cloud sync and persistence suites passed 315 tests after the fix.

In the foreground local PWA, the tablet's promotion of A appeared automatically
at 20:11:52.787 UTC, with the same revision as the sole completed receipt at
20:11:45.826342. C remained the designated main task. The five-minute wait for A
also appeared automatically, by 20:13:00.224, at the committed revision
20:12:30.178367. The browser remained open across both actions.

A separate web promotion put B at the front at revision 20:13:30.654806. The
targeted refresh reached widget 391 at 20:13:41.692. The device cache showed B, C, A
in cloud order, while HyperOS still displayed C, B, A. The next Android candidate
publishes the four Focus tabs and their click targets together on Android 12 and later.

The inline-tab candidate passed 516 Android tests across 54 suites, with zero failed
or skipped. The tablet APK matched
 `6F42547502D953A3CB14F7B2B4668BB35BCA6922E2A7B9489602291AA467FCC2`.
From the local PWA, B was put into a 15-minute wait. The server committed revision
20:19:34.419542 UTC with C, B, A in that order. On the tablet, widget 391 stored that
revision at 20:20:51.007 and the launcher hierarchy subsequently showed C, B, A.

On the same installed APK, a single offline tap set C to a five-minute wait at
20:26:49.399. Local feedback was logged at 20:26:55.029 while there was no default network.
Wi-Fi was restored at 20:26:56.095, and one completed receipt advanced the server to
revision 20:27:02.429916. The already-open local PWA showed the matching countdown
and revision by 20:27:26.153 without a reload or a manual refresh.
The HyperOS long-press menu exposed Resize and showed the handle frame. Dragging the
right and bottom handles kept the measured widget bounds unchanged. The preserved main-space inventory
contains 14 NanoFlow and Lab instances. Clean-install replay and a separate physical-phone run remain open.

The installed APK's compiled provider metadata declares both resize axes
(`resizeMode=0x3`), with 180 × 110 dp default minima and a 4 × 2 target size.
On HyperOS launcher `RELEASE-4.50.0.1181-1118-04291922`, a subsequent inward drag from
the right-middle handle also left the resize frame unchanged. No matching
widget resize callback was observed in the device log. This probe did not
reach application layout selection for a new size.

The separate ARTEMIS Pro run `e9abee1a-3ffa-406e-9a46-7c0ca72b5109` was
stopped after more than six minutes with no verified checkpoint. It produced no
confirmed before/after bounds. Existing test widgets and their bindings were retained.

A later portrait attempt also showed the resize frame and did not change its bounds.
The launcher settings exposed `menu_lock` as unchecked. On rotation, the platform
sent resize callbacks to other instances (including 326 and 388), but no callback
for the tested gesture on 391 appeared in the inspected log. Auto-rotation was restored.

A host-simulated regression passed 190 × 108 and 290 × 220 dp options through
the lifecycle callback and verified the transition from compact to the Focus layout, preserving
the same instance identity and cached summary. The application reuses the resize store through
publication. The existing log includes launcher-reported min and max sizes and previous and
current tiers, with no additional event or summary network request.

The diagnostics candidate SHA-256 was
 `4A6FD0E6104124D9333D3F6F0447087AF8345BFF2BB9FA4B678EFF64C9DAD692`.
Android passed 517 tests across 54 suites with zero failed or skipped. The tablet installation
preserved package data, and the APK pulled back from user 0 had the same digest. A scoped cloud
readback showed active host 391 at binding generation 7, with consumed receipts for both owner
confirmation and registration and no registered push token. This verifies the existing binding only.

### USB clean-start rehearsal prerequisites

The live bootstrap-ticket and register endpoints accepted preflight from
`http://localhost:3020`. This origin is separate from the earlier localhost 4200
browser session. The tablet read the host development server through device port 3020
mapped to host port 4304. The HTML and four same-origin entry scripts matched byte for
byte on both ends of USB. No browser profile was cleared.

The local test APK uses package `app.nanoflow.twa`, version 0.1.2 (3), and launches
the 3020 origin. Its signing certificate matches the installed candidate. APK
SHA-256 is `DA418216061BD0AFD50B2A73A6062497C68111CA46D67B68A82534EFED1F8572`.
The APK was built and inspected without replacing the existing tablet APK. The next
binding run still needs to observe a signed-out page, allocate a fresh native identity
and widget instance, and verify both callbacks and the first authoritative summary.

### Firebase token registration diagnosis

The tablet could resolve and complete TLS to Firebase Installations and FCM
Registrations under both the shell and the installed NanoFlow application UID. A request
to the unauthenticated root returned HTTP 404, which confirms endpoint reachability only.
The Firebase SDK separately recorded three HTTP 400 responses with `INVALID_ARGUMENT` and
reason `API_KEY_INVALID`. The configured source and the staging copy match and include
the active Android package. No different configuration key was found in the examined candidate
inputs. The scoped database check showed host 391 active at generation 7 with no FCM token.

This explains the missing push registration in the tested installation. A current
Android configuration from the Firebase project is needed before testing token registration
and push-triggered publication. Periodic and launch fallback pulls remain available.

### Automatic fallback sweep contention

The 77-second observation included several overlapping launcher-wide probes and
repeated inactive old widget responses. Global launch probes now run serially, recheck
freshness after waiting, and visit current explicit Focus selections first. Probes tied to
one widget, periodic reconciliation, and bootstrap settlement retain their separate paths.

Android passed 517 tests across 54 suites with zero failed or skipped. The installed APK
matched SHA-256 `B2A71C0ED60BC105A72F983C3E229CF5D81018BE905AF52B6D14DB2A4383413B`.
On launcher-wide startup the Web promotion of A committed at 21:13:38.470426 UTC. The first
probe requested host 391 at 21:13:42.938 and the launcher application succeeded at 21:13:48.961
before old host 326 returned inactive. The visible launcher showed A, B, C. A subsequent widget-origin
probe delivered B at revision 21:14:42.941712 and applied at 21:14:51.190 while the launcher-wide
burst sequence was still active. C remained the designated main task in both readbacks.

These are bounded no-push observations. WorkManager may start delayed probes later than their
requested delay. The in-process serialization does not reserve WorkManager capacity for targeted work
or replace FCM registration. No production deployment was performed.

### Focus session picker refresh race

On widget 391 the waiting preset menu was visible for the r77 session. The operator
selected the other isolated Focus session beginning at 09:09:30 UTC. The old menu was
removed without writing either Focus session. No new action receipt appeared for either scope.
However, the first widget-selection refresh rendered the empty Gate view, while the cloud
cache kept the original session until the later retry at 21:19:42 UTC.

The regression holds the older request open across selection and starts a new request for the
new scope. Before the fix the old response produced a replacement render ticket, superseding
the request for the selected session. A superseded request now leaves publication to the newer
request. An unbound widget can still publish its own setup screen with its original ticket.

The regression failed before the change when the old request returned a replacement ticket.
After the fix, the old refresh returned no ticket, the selected request retained its ticket, and
the old action scope stayed invalid before and after the new cache commit. The focused recovery
suite passed after consolidating owner-recovery and unbound rendering under the original attempt.

On tablet 391 the picker applied r77 at 21:26:51.833 UTC after the tap at 21:26:45.690. It
applied the other test session at 21:28:28.370 after the tap at 21:28:21.349. The scoped database
readback showed both session revisions unchanged and zero new action receipts. The final APK
(`0E277EACFC9F6E560BC83E5FF7F16048383A1528FD48DE63CFA4886D38597B07`) passed 519 Android
tests across 54 suites and matched the installed tablet package bytes. With periodic and picker
work overlapping after the final install, host 391 published r77 at 21:33:02.987 and retained the
same cloud Focus revision and main-task identity.

### Offline replay interrupted by process exit

At 21:37:21 UTC a single offline wait tap on current widget 391 created operation
`737289d2` in its durable journal. The owning app process exited immediately after the
journal readback. The same operation was still present with a processing claim after the exit.
After reconnect, the app process was absent, only periodic widget refresh work was visible for
the main-space package, and the bound scope produced no receipt for more than one minute.

A normal launcher reopen at 21:38:55 caused the same operation to settle on attempt 2.
The server recorded one completed wait receipt at 21:39:08.538 and committed one change at
21:39:08.694808. No second click or manual refresh was used. The prior build therefore recovered
from its journal but did not promptly resume by network reconnection alone in this run.

The new candidate adds a separate 30-second network-constrained recovery wake per active
owner generation before the primary replay path. It checks for matching unresolved work before
opening the replay batch. The backup and primary use the same claim, operation ID and receipt
protocol. Android passed 519 tests across 54 suites; installed tablet bytes matched
 `848FDD1309BFECE9FD1FD98989E7E5673CF6B56E0ED6410B02190593CCC8642F`.

A repeat still failed while NanoFlow autostart was off. Both the network-ready primary and
the delayed recovery system jobs were registered, and MIUI AutoStartManager rejected starting
their SystemJobService. The app's visible HyperOS autostart switch was enabled and read back as
checked. Ordinary reopening then settled the already-blocked 15-minute wait `e7fd530b` once.

With autostart enabled, another single offline widget action produced operation `98047172`.
The old PID exited and Android launched a different PID to run SystemJobService. Wi-Fi was restored
at 21:53:01.430 UTC. At 21:53:16.827 the server recorded one completed promotion receipt for the same
operation. The device journal finished on attempt 2. No app reopen or manual refresh occurred. This
verifies one automatic post-exit recovery on this tablet, subject to Android background scheduling.

The follow-up candidate uses the same wake scheduling for direct actions and for pending
operations observed by periodic or manual refresh. The regression checks that reconciliation
arms a network-constrained wake for the current binding only and reuses it on repeated scans.
Android passed 519 tests on this candidate, with no failures or skips. The APK installed on
the tablet matched SHA-256 `30F45255A2D4CBBC01ADEA06463F6E4E06531717563C8DDB629C401FCB215C31`.
Widget 391 published a cloud-confirmed HTTP 200 Focus summary at 22:04:31 UTC with the
existing binding.

### USB browser session reuse probe

Installing the previously prepared 3020 APK over the valid binding brought the old Chrome
workspace to the foreground. On backing out, a signed-out instruction appeared, but the
foreground activity readback did not attribute that page to port 3020. The probe did not
establish a signed-out start on the intended origin. The tested candidate was restored,
its installed bytes were rechecked, and all 14 main-space widget instances were present.

The launcher now uses separate stable Chrome session IDs for each HTTP localhost port,
with disjoint workspace and bootstrap IDs. The 18 launcher contract tests passed. The rebuilt
USB APK (`C92A686529080B29C3FE06CD28F01D0EDB19F36ED4047986FE31D581FEE06840`)
launched on the tablet with native telemetry showing local port 3020. Chrome showed a dev-demo
host on 3020 with a sign-in button. This confirms that the localhost launch reached its own
browser session. The development demo redirect still needs to be excluded from the actual
binding rehearsal. The working candidate was reinstalled and byte-verified afterward, with
14 main-space widgets still present.

`buildLaunchUri()` now places the existing `workspace=real` opt-in in the top-level
URL query for HTTP localhost. Hosted URLs keep their existing route. The 19 launcher
contract tests and 27 bootstrap ticket tests passed with no failures or skips.

The 3020 update still brought its previous demo tab forward. A different loopback
origin, 5173, returned HTTP 200 over USB and opened the signed-out `真实工作区` on
the tablet. Native telemetry recorded port 5173 at 22:17:43 UTC. The hierarchy
showed `登录`. The probe used an in-place test APK update and left the native
binding identity intact. It verifies the entry and workspace selection through TWA.
A clean native identity, sign-in, the owner check, the register callback, and the
first cloud summary were not exercised in this probe.

The previous APK was restored and its SHA-256 matched
`30F45255A2D4CBBC01ADEA06463F6E4E06531717563C8DDB629C401FCB215C31`. The
temporary port-5173 reverse was removed. All 14 main-space NanoFlow widgets were
present, including 391.

The full Android suite for the updated source passed 521 tests across 54 suites,
with no failures, errors, or skips. All five recovery-render cases passed,
including launcher size changes and overlapping Focus selection refreshes.

### Same-port real workspace session isolation

Chrome session IDs for a USB localhost port now distinguish real workspace entry
from legacy demo entry. Workspace and bootstrap each have a stable ID in their
own range. The Android regression covers all four IDs on port 3020 and checks
that retries preserve the two real-workspace IDs. The full Android suite passed
522 tests across 54 suites with zero failures, errors, or skips.

The tablet emitted a trusted web activity launch for port 3020 at 06:32:11 local
device time. Artemis reported the real workspace banner and the signed-out
Login control. A repeat launcher request left the real workspace visible.
The pre-fix comparison also showed the real workspace in this run, so this
run confirms the repaired entry and does not independently reproduce the
earlier stale demo tab.

The installed package was restored and its bytes matched the pre-probe backup.
The same 12 main-space app.nanoflow.twa widget IDs were present before and
after, including 391. Two additional NanoFlow widgets belong to the lab packages
app.nanoflow.widgetlab and app.nanoflow.widgetbindlab. The probe exercised the
launcher entry, not clean widget creation, owner or register callbacks, or push
delivery. No browser storage was cleared and no production deployment was made.

### Operation-scoped Focus recovery and later tablet readback

Direct Focus submissions and reconciliation now schedule a delayed, network-constrained
recovery wake for each unsettled operation. Two operations in the same binding retain
independent wakes. Duplicate scheduling of one operation keeps one pending wake.
Each wake checks the current binding and its own journal entry before the ordered
batch runs. Previously persisted owner-level wakes can still drain the current queue.

Android passed 523 tests across 54 suites. The four Web receipt contracts and 29
steps in the isolated Edge origin-generation harness passed. The tablet's installed
APK matched the local debug artifact SHA-256
4BA725AF4493AD841033C97BA2085A3B1A84E06AA5171BBC3BD75047F629D451.

On widget 391, the isolated test account's Complete action was written to the
device journal at 23:23:29.297 UTC while Wi-Fi was disabled. Its first delivery
logged a transport failure. After Wi-Fi returned, the same operation was marked
finished at 23:24:14.324 UTC on attempt four. A read-only Supabase lookup scoped by
operation, device, and generation returned exactly one successful completed receipt
at 23:24:13.159 UTC. This verifies the observed action and receipt, with Wi-Fi restored.
It does not reproduce a process exit or two overlapping offline actions on this APK.

The tablet was available through the existing ADB server on port 5038. The
HyperOS resize frame appeared for 391. Using screenshot-derived handle centers,
an outward drag on each axis left the root bounds at [1158,127][1890,859].
The latest resize callback remained the 07:12:12 device-time callback reporting
303 by 303 dp and bucket 4x3. The injected gestures therefore did not exercise
a new launcher resize callback. No widget instance was removed.

### Worker takeover receipt integration

The Android integration tests seed a processing claim from a prior runtime and
run the real Focus recovery worker against synthetic transport responses.
An existing canonical receipt settles the journal on attempt two without
submitting a mutation. A matching receipt miss submits once with the same
operation, owner generation, Focus session and task, and then settles the same
journal row. A competing worker returns retry while the first receipt request is
in flight and issues no extra request. The default application transport is
unchanged. Android passed 526 tests in 54 suites, including the source-size gates.

A read-only Supabase catalog check confirmed the deployed exact RPC, execute access
for service_role, no execute access for authenticated, advisory locking before the
receipt read, and database uniqueness on operation_id. This is deployment evidence
for the safeguards, not a simultaneous multi-connection mutation test. No new
production rows, device mutations, or releases were part of this validation.

### Fresh-install Focus receipt parity and concurrent settlement

The checked psql entry now replays the seven archived receipt upgrades in order
without editing the frozen bootstrap or changing production ledger identities.
The frozen bootstrap alone produced function body SHA-256
993195b4549051e963bf4d7e1ffab162869164335cbfaf411e7f1d81fa9b2042.
Replaying the checked entry's complete include sequence produced
356376e835a4c938995e7cc33b6c1934c8b0f55ff1d8f2f71f50550b0cecda3b,
which matches the deployed RPC body read through Supabase. A second fresh sandbox,
dc0a66a8-61dc-4d7b-a090-9fccc32b39bf, executed the actual psql entry in one
session with all relative includes. The concurrency regression then passed.

Three independent PostgreSQL connections exercised the first apply, its
same-device retry and a cross-device reuse of the same operation ID.
Both contenders were observed waiting before the first commit. The retry
returned the original response, the cross-device request returned 409 without
receipt fields, and an explicit receipt lookup included the bound Focus
session proof. The receipt count remained one. The receipt, task and session
rows and their tuple transaction IDs matched the first committed state.

The concurrency fixture SHA-256 is
e7b71bba28530257f36e587549a4609b9eeec9f5a3d87dc5c2f1017ef986dfcd.
Both sandboxes were stopped with synthetic fixtures retained. All 15 related
source-contract tests passed. This run did not apply SQL or write test data
to production.

### New main-space widget 395

The HyperOS system picker added instance 395. Android enumerated the same 12
previous NanoFlow TWA instance IDs plus 395. The app logged the instance
installation and the launcher provided its initial size. Before registration,
the summary request returned HTTP 401 INSTANCE_NOT_ACTIVE. The existing
installation binding then issued the new instance's owner-context nonce and
opened the browser initialization card with Return to widget visible. This
test reused the installed host and browser session. Registration and the first
cloud-confirmed summary for 395 remain open. No existing widgets were removed.

### Registration pending on tablet instance 396

The 395 control recorded an unnecessary summary request before instance
registration and received HTTP 401 INSTANCE_NOT_ACTIVE. New native instance
allocation now records the pending instance ID in the same DataStore edit.
The local setup state prevents a summary request until registration confirms
that instance. Owner selection can replace the provisional instance ID without
letting an older refresh publish into the new identity. Existing server
registration errors remain available to the setup UI.

A matching debug APK with Firebase enabled was verified on the tablet, SHA-256
A71012FA262AEDAABA714969C66745458002BBEB602680BB52E73EE69CEEBB5F.
The HyperOS chooser added 396 and preserved all 13 previous NanoFlow host
instances. The new card showed the setup state. The install, resize, and
receiver-update events were present for 396. No summary request or HTTP 401
was recorded for 396 in that window. The tablet still returned Firebase
Installations API_KEY_INVALID and FIS_AUTH_ERROR with the existing project
configuration. Binding and the first server summary for 396 were not part of
that observation.

A later local change stages the validated owner-identity result before the
secure token write. Recovery consumes it only after matching the durable
secure commit, instance and nonce. A separate guard refuses an older generation
for the same device if another widget has already activated a newer one.

The final FCM-enabled build passed all 529 Android tests across 54 suites,
with no failures, errors or skips. The tablet package readback matched SHA-256
A5EF3DBFD4B7C39BF504A8589AF6649B376893EA83D5E35AA7F07456BEE66B61.
The same 14 host instances remained after the in-place update. Widget 396
issued its owner-context nonce at 08:27:20 local device time and launched the
browser initialization card, which displayed Return to widget. The device
logged no summary request for 396 before the callback. The surviving record
of interrupted activation and the rejection of a delayed older generation
were verified in Android tests. Real registration return and cloud-confirmed
summary for 396 remain open. No production release was made.

### Widget 396 browser handoff and registration diagnostics

At resume the tablet showed the generic initialization failure. A read-only
lookup for the test device and host found one owner-context receipt and no
register receipt or active instance. The diagnostic APK
2FBE50496522055CBD66D0D63A6184FDB0495947DEE6AACB933C97F05A669D0B
was then installed in place and verified on the tablet. It reported
registration-required for 396 while keeping the installation credentials.
The next launcher tap issued an owner-context nonce at 08:38:04 local time.
The backend recorded a second owner-context receipt at 00:38:20.03395 UTC,
and Chrome showed Return to widget. Register receipts still numbered zero.

The local Web controller now scopes the manual card to the request that
produced it and the current signed-in owner. Superseding a request or losing
its session clears only the obsolete card, including its leave-confirmation
suppression. Stale button events cannot dispatch a callback or dismiss the
new request. When the same owner session returns, the existing durable
request can retrieve its exact receipt. No extra automatic callback was
introduced. Web entry/controller and preview tests passed 51 cases. Android
telemetry and refresh contract tests passed 16 cases. The Web candidate
was not published, and the device observation did not cross the browser
gesture, native register acceptance or first authenticated summary.

### Browser distinguishes rejected tickets from unconfirmed redemption

The minimal bootstrap page now distinguishes a typed HTTP 400 invalid ticket
or ticket ID mismatch from an unconfirmed redemption result. An invalid ticket
clears its pending request and directs the user to reopen the widget. An
unconfirmed redemption retains the exact owner-bound request and directs the
user to reload for receipt lookup. The browser reads the allowed response code
without displaying remote error text. Both outcomes have isolated previews.

The read-only live check for tablet host 396 still showed two owner-context
receipts, zero register receipts and zero active instances. Chrome displayed
Return to widget. This confirms the current handoff stage. The new Web behavior
was tested locally and has not been deployed.

### Native return action deadline

The Android ticket launch carries the current owner attempt deadline. The Web
controller persists and validates that optional value, expires the current
return card at its deadline, and checks once more before either return action.
Expiry closes only the matching card and retains the durable receipt request. Old hosts without this field continue
through the existing nonce and ticket checks.

The focused regressions passed 74 Web and 63 Android tests, including a queued old timer firing after the next card opened. The FCM-enabled
debug APK was installed in place and the device hash matched
4BFF51F0BD6F682996428EF3C5F3DFE3101FE9EB77D117786A80BBCF322B48FF.
All 14 existing NanoFlow host widget IDs remained. Tablet instance 396
initiated owner-context again and launched the browser. Android activity
readback did not expose the launch deadline. URL serialization is proven by
the Android test. Timed browser expiry is proven by the local Web tests.
A paired Web deployment and real return gesture remain open.

Supabase recorded a third owner-context receipt at 00:54:38.495827 UTC on
the test device and host 396. No register receipt was present. The production
browser later displayed its generic initialization failure. This observation
used the updated Android host and the existing hosted Web application.

### Owner-context receipt readback and post-response session recovery

The production Edge logs for the tablet attempt contain a 200 POST, a 200
browser OPTIONS, and a 200 POST for widget-bootstrap-ticket version 6. The
two POST execution times were about 2.7 and 2.4 seconds. The newest 396
owner-context receipt at 00:54:38.495827 UTC recorded a success result.
There was no register receipt, and the native logs still reported
registration-required. The Sentry issue, log, and trace filters returned
no matching widget bootstrap entries in the scoped windows. Those
results do not attribute the page's generic failure to a specific check.

The Web candidate bounds the post-response session read by the remaining
ticket request budget. When that read fails or times out and the initiating
app login is current, the client retains the exact ticket as outcome unknown
and publishes no callback. A different SDK owner or changed login still
rejects the result. The same ticket can retrieve the prior receipt after the
session recovers. Focused Web regressions passed 46 cases, including a valid
reply followed by session read failure, a stalled read, and an SDK owner
change. Hosted Web has not been changed.

### USB Web and Android candidate paired for instance 396

The authorized backend returned CORS preflight HTTP 200 for the bootstrap
ticket, widget register, and password session endpoints from localhost port
5173. The local Web candidate uses the project browser credential path and
real workspace. Host and tablet HTML matched SHA-256
5CE00B6C932A485BCB53AB816D8FCDC6F040712679E62F332946CAD6FD92F3EB through the
test-owned USB reverse tcp:5173 to tcp:5173.

The paired Android debug APK is
16FFC51F766B6F568464BAF8C3481537898BD839D68F12426AD71F93BE2ED409.
The in-place install, signing certificate, device APK bytes and all 14
existing widget IDs were verified. The previous hosted APK is preserved at
.tmp/adb-native-candidate/binding-5173-paired/hosted-restore.apk with SHA-256
4BFF51F0BD6F682996428EF3C5F3DFE3101FE9EB77D117786A80BBCF322B48FF.

On the tablet, tapping 396 initiated owner-context and opened the matched
Web candidate. Android Chrome showed the clean-origin signed-out message
and the Go to login action. No browser state was cleared. No login or Web
return gesture was performed on this origin. Authentication, both return
callbacks and the first cloud-confirmed summary remain to be verified. The
test server and USB reverse were left available for that run.

### Paired-config regression and the remaining login boundary

The full USB Android profile first ran 530 tests with 5 failures. All five
were TWA contract fixtures that inherited the loopback origin while
asserting hosted session IDs, or that inherited the real-workspace query
parameter from the build when constructing a legacy demo URI. The test
fixtures now pin hosted policy checks to HTTPS, construct their loopback
comparison explicitly, and use the session IDs expected for the configured
origin in the activity lifecycle test. Application behavior was not changed.

The hosted and USB launcher contract runs passed 21 tests each. The final
USB Android run passed 530 tests in 54 suites. The combined Web bootstrap,
controller, Edge and contract run passed 287 tests in 25 files. The test
server and USB reverse remained ready. The tablet was still signed out on the
paired origin. Read-only backend verification for device host 396 found
three historical owner-context receipts, zero register receipts and zero
active instances. No paired authenticated receipt or first summary was
observed.


### Paired tablet binding and initial readback

On December 26, the operator used the supplied test account in the tablet
workspace and opened widget 396 from the launcher. The native callback
accepted owner-context at 10:45:18.179 and register at 10:45:58.083 tablet time.
The database readback found the latest owner-context receipt at
02:44:54.460771 UTC and the register receipt at 02:45:27.401026 UTC. There was
one register receipt and one active instance for the test device and host.

Native telemetry reported HTTP 200 and cloud-confirmed at 10:46:07.957
tablet time. The launcher card rendered an empty Gate with the workspace
action. Tapping the card opened the authenticated workspace in Chrome,
which displayed the Focus exit action. This run used the paired USB
candidate. It verifies sign-in, both return gestures, registration,
the first summary and opening the workspace from the widget.

### Widget 396 Focus and reconnect acceptance

The operator selected the December 24 17:33:28 Focus session on the tablet.
The launcher showed the acceptance task in the first slot. The hierarchy
used an ellipsis in the title. The PWA and the account-scoped database agreed
that this task was the designated main task with an elapsed wait.

- At 02:55:24.899 UTC, the widget's 15-minute preset produced one completed
  receipt. The PWA displayed the corresponding countdown.
- The PWA created a second fixture in the same session. Widget 396 showed it
  after manual refresh. Later PWA-created fixtures appeared on 396 without
  a manual refresh during the TWA refresh window.
- With Wi-Fi disabled, mobile data already disabled and no default network,
  396 applied a 5-minute wait at 02:59:33.271736 UTC. Wi-Fi was restored.
  The database recorded one completed receipt at 02:59:40.914 UTC for the
  exact fixture and session. Widget 396 received a cloud-confirmed summary
  and the PWA displayed both waits. This run did not kill the host process.
- The operator selected QA396D in the second widget slot. The optimistic
  render moved it to the first slot. The promote-secondary receipt completed
  at 03:03:02.696 UTC and the PWA then displayed QA396D as the current task.
  The designated main task and the current Focus task are distinct fields.
- The PWA set QA396D to wait. The database confirmed the 5-minute wait at
  03:03:49.523659 UTC. The 45-second refresh scheduled by the widget-opened
  TWA session fetched and rendered a cloud-confirmed update at
  03:04:09.718817 UTC. The next actionable task moved to the first slot.
  The observed delay from the database revision was about 20 seconds.
  This proves scheduled refresh on the same tablet. Push token registration
  still failed, and this run does not measure cross-device latency.

The 24-hour Sentry issue query for project nanoflow and widget matched no
issues. Native diagnostics reported one corrupt replay archive segment and
a partial evidence export. Preserve those bytes and diagnose before
resetting widget instances. The existing HyperOS resize panel presented
handles for 396, but a right-handle drag left its size unchanged. A portrait
and 130% font check rendered launcher widgets on a different page, with 396
not in the captured viewport. Original rotation and font settings were
restored. Physical phone, durable replay across process exit, the complete
resize matrix, clean-device setup, and hosted release acceptance remain open.


### Process-exit replay and concurrent Focus write hold

A second offline action verified the device had no default network. Widget
396 applied a 30-minute wait at 03:09:33.498293 UTC. The Android host process
was force-stopped and observed absent. Wi-Fi was restored and the host was
reopened. The new process replayed the same target and preset at
03:10:57.354384 UTC. The scoped database count went from zero to one
completed 30-minute receipt, with a committed revision at
03:10:58.225586 UTC. The launcher obtained a cloud-confirmed HTTP 200 at
03:11:07.111338 UTC. The action was not tapped a second time.

The same session still contained QA396C and QA396D at 03:03:49.523659 UTC.
Neither entry appeared in the 30-minute receipt preexisting work set as
reflected by its resulting snapshot, and neither appeared in the latest
session snapshot, including completed entries. No task row with either
fixture name appeared in the test owner's project tasks. A genuine earlier
promote receipt still contains both entries and is recovery evidence.

The scoped operation log recorded hosted Web applies at 03:06:12.158452
and 03:10:32.976143 UTC. A subsequent client operation at 03:10:56.255261
UTC reported the 03:10:32.976143 revision and stale_payload=true; it did
not advance the revision. The 30-minute widget action was first applied
locally after those hosted writes. The retained evidence does not identify
the exact write that removed the fixture entries. Production catalog
readback confirms sync_upsert_focus_session(jsonb) has no base_updated_at
check and the migration ledger has no 20261225160000 entry. The staged
revision-chain candidate addresses this class of overwrite when deployed
with compatible client writers and the legacy-write fence.

The diagnostics investigation verified the quarantined archive specimen
is still on the tablet. It is valid JSON, 629 bytes, SHA-256
6db95a499bcaf5154d35ac34cd4412450ff35e79b15fde45a77912b33a1f04eb.
JSON syntax validity alone does not establish archive integrity.
Leave the test instances and retained replay evidence in place while
attributing the concurrent write. No schema or application release
changes were made.


### Production conditional Focus write migration and authenticated smoke

After the previous hold observation, the guarded Focus snapshot migration
was applied to Supabase. Repository version 20261225160000 was recorded by
the remote migration service as 20261226031616
(widget_focus_session_base_revision). The source file SHA-256 at application
was 8AA396D4B6FE65FC5B489E4D616584D55610A36DDE019F7EF80A698F8A98DDFC.
The production RPC body read back as f06dcfb0cbd77fab18597d884b9b7dfe, matching
the migration guard. Both revision and predecessor checks, one enabled
revision trigger, and three restrictive policies were present. The global
legacy-write fence remains off. This schema application did not release a
Web or Android build or retire older clients' unconditional writes.

The test tablet showed one Focus session reconciliation entry. The full
recovery export was downloaded, parsed as JSON, and hashed. Both QA396C and
QA396D were present in the retained failed operation snapshots and the
Black Box records. Export SHA-256:
88EA096D13CBA753948D46E38EB1E420672C73CF43FB4D6D5BFC94C999F67BCB.
The recovery export includes test account data and remains local. The
operator selected the verified cloud version on the test account. The
interface reported that both original records were retained and the visible
pending reconciliation queue was empty. No historical operation was replayed
and no synthetic replacement was written for the original two fixture IDs.

The next test fixture QA396CAS was created through signed-in PWA Focus on
the paired origin. The scoped production RPC logged applied at
03:19:29.743886 UTC with focus_revision_committed=true and stale_payload=false.
The production session row contained QA396CAS at revision
03:19:29.795271 UTC. This is an authenticated forward-write smoke. A
separate live contention test and the full legacy-writer retirement gate
remain open. The three focused Web, reconciliation and queue suites passed
84 of 84 tests. The one-hour Sentry issue search for Focus reconciliation
had no match; actual recovery evidence was visible in the application.


Widget 396 initially kept its cached Focus summary when the 03:20:45 UTC
manual refresh hit a socket timeout. The automatic retry fetched HTTP 200
from the cloud at 03:21:35 UTC, and the launcher showed QA396CAS in slot
one. This demonstrates recovery after a transport timeout, with about
50 seconds from refresh action to confirmed render. The tablet was then
rotated to portrait with 130 percent font scaling. The Focus widget with
the same three task slots and both actions rendered on the last launcher
page. Rotation and font preferences were restored. The single-tablet
preview leaves physical-phone and cross-device push timing unverified.


### Staged Focus rollback and production ledger proof

Production still matches the base-only catalog. The conditional Focus RPC,
its two helpers, the revision trigger and the three restrictive policies
match the first migration. The offline dispatcher, status and retry
functions match their pre-migration definitions. The global legacy-write
fence remains off. In the bounded post-migration observation, the operation
log contained two applied revision-aware results for one owner. The sample
does not establish that all other writers have migrated.

The one ledger row for this migration is 20261226031616, with no duplicate
at repository version 20261225160000. PostgreSQL stores one SQL statement
of 14,442 bytes. Raw ledger SHA-256:
c67757b92828117e60e4e32bdba99982500fdecda87a3ef6310b8565eb3871d5.
With a single terminal LF, the ledger statement SHA-256 is
8aa396d4b6fe65fc5b489e4d616584d55610a36dde019f7ef80a698f8a98ddfc,
matching the repository file. The earlier 254-row release snapshot is
still the frozen historical baseline and lacks this new alias.

The [rollback script](../../scripts/release-manifests/20261225-widget-focus-revision-chain.rollback.sql)
now recognizes the exact base-only state and the exact full-chain state.
The base-only rollback preserves the existing dispatcher and retry
functions. Both paths verify the restored catalog inside the transaction.
The script still fails closed for an enabled enforcement flag, a
first-plus-second state, and unmatched catalog definitions. The dry-run
manifest points to both supported states.

Supabase-profile sandbox e087ef5e-da4d-4118-95cb-4a56de61e720 replayed the
production definitions with canonical offline command tables and synthetic
session and operation rows. The exact-base write applied. A newer client
timestamp on a stale base produced reconciliation pending and preserved
the accepted snapshot. Base-only rollback, repeat rollback, complete-chain
rollback, and refusal of the unsupported intermediate state all passed.
Both supported rollback paths retained the session and both operation
records. The fixture uses an inert replay helper so the stale scenario
tests the real Focus RPC and its operation-log fallback. A separate sandbox
verified enabled-fence refusal and was stopped after its minimal fixture was
found to lack command row types for the full-chain test. Both sandboxes were
stopped and retained. No production rollback or subsequent migration ran.

### Focus offline ordering and commit-proof gate

The production catalog still has only the base migration (ledger
20261226031616). The Focus command payload helper is absent, the dispatcher
does not forward the revision, the retry RPC does not recognize an exact
predecessor wait, and the legacy-write fence is disabled.

A sandbox initialized from the current worktree ran the real offline ingress,
projection, domain dispatcher, Focus RPC and retry/status functions. With
the current production dispatcher and retry/status definitions restored
inside a rollback-only transaction, the successor was held as
mutation_identity_unproven with retry disabled. It failed the expected
predecessor-wait assertion. This is a boundary reproduction in the sandbox,
with the surrounding schema supplied by the worktree initializer.

With the candidate chain, the successor received
focus-base-operation-pending with retry enabled and no domain receipt or
session change. The older logical predecessor still committed a revision.
The same successor then committed exactly once on retry, preserving one
receipt per operation and two attempts for the successor. A sibling command
rooted in the same older predecessor was held when the session had already
advanced. This is now included in
[supabase/tests/database/offline-command-retry.sql](../../supabase/tests/database/offline-command-retry.sql).
The complete SQL fixture passed in Supabase-profile sandbox
1d70f23c-e8f3-4532-abf4-72cd58ee7f08.

The client candidate requires a positive focus_revision_committed result
for a base-bearing write, on the direct RPC and offline receipt paths.
An applied response without proof leaves the local operation unresolved and
does not release a dependent command. The test run of Focus sync and
offline replay passed 148 tests in two files. This protects acknowledgments
during version skew. The database forwarding and retry migrations are
still required in production, where no application code was released in
this turn. The bounded Sentry reconciliation search did not attribute the
two returned issues to the Focus predecessor retry path.

### Atomic production rollout of Focus offline forwarding and retry

The exact base-only catalog was verified before release. There were zero
Focus rows in the production command log and domain-apply log. The server
advertised the existing offline capabilities. The legacy Focus write
fence was disabled and was left disabled.

[The release emitter](../../scripts/release-manifests/20261226-widget-focus-offline-pair.cjs)
binds both migration files and the reviewed inverse by SHA-256. Forward and
pair-only rollback each check the expected function definitions, policies,
trigger, and app-role privileges. The inverse returns to the base-only
catalog and preserves the already deployed conditional Focus RPC.

Sandbox 79069f42-4dd5-497e-a709-7203e7506f20 verified that an injected
second-stage failure rolls back the first-stage DDL. The clean transaction
then passed the complete offline retry SQL suite and an authenticated
legacy no-base write. The generated inverse returned the schema to the
base-only catalog again. The sandbox was stopped with data retained.

Supabase applied both stages in one migration named
widget_focus_offline_revision_and_retry. The project ledger assigned
20261226035127 and stores one SQL statement with exact SHA-256
f603727bd77df77148206abdc714165d804561588523dcfafbe8615bdddce1cf.
That matches the sandbox-verified forward bytes without line-ending
normalization. The staged inverse SHA-256 is
fd0d438ff015adbe9db3037baf31f43ae0b8917fbeda0e54e3c264ddd0e7c29f.
The dispatcher, status reader, retry RPC and payload helper all matched
their reviewed definitions. The helper remains private to the database
and the conditional Focus write definition is unchanged. The production
Web and Android candidates were not published by this migration. The
one-hour Sentry Focus issue filter had no match; it does not establish a
production client replay.

The client candidate now treats a predecessor retry as exhausted only
with a reported positive limit and a matching or greater valid attempt
count. When evidence is missing or below the limit, it holds the original
operation for reconciliation. Nested camelCase and snake_case revision
bases also require proof, and a direct stale no-op cannot acknowledge a
Focus replay even if its result claims a revision. Five newly added cases
failed before the fix and passed after it. The production client smoke,
safe retirement of old no-base writers, widget push and clean-install
binding remain open.

### Tablet Focus offline capture and writer ownership repro

The paired Web preview supplied the test-only boot flag over a loopback USB
proxy. The unpatched app had no production binding of its offline owner
capture coordinator. Its first offline fixture appeared locally while the
tablet had no default network, and the database had no matching command or
Focus row. That attempt did not exercise the deployed envelope route.

The candidate now lazily binds the coordinator after Web bootstrap when
capture is enabled. Late subscribers receive a committed owner only while
the generation and current identity still match. A provisional cached
owner, a pending different user, and an invalidated generation cannot
start the late capture. The feature remains off by default. Forty focused
tests and the Web type check passed.

The updated preview on the same physical tablet received the scoped
bootstrap. The next test fixture qa396env2 appeared locally without a
default network, while both the command log and focus_sessions initially
had no matching row. After reconnect and the visible sync action, the
recovery package contained the exact Focus command with a base in pending
state. Its production operation lookup returned zero envelope rows and
one quarantined legacy RPC result for the same operation ID at
04:23:36.477479 UTC, with focus-base-revision-changed. The current server
snapshot was protected. The original edit remains recoverable, but the two
local routes have not resolved command ownership or reconciled that result.
Repeating the pending write with the old base is not a valid success test.

The fixture and local command are retained in the verified QA recovery
export with SHA-256
AEEB74E15501A4770BBD5ED65CE8EF1CA154AF26DB3A6CB0AFDAF9546775F5F7.
The Wi-Fi setting and USB reverse tcp:5173 to tcp:5173 were restored.
The local QA proxy was stopped. No Web or Android production release or
additional database migration occurred in this stage.

### Focus single-writer handoff and exact legacy collision readback

In the candidate, the gated Focus path checks the owner-scoped offline
command by its operation key before the legacy processor can send. An
unconfirmed command leaves the ActionQueue item waiting and wakes the
offline replay coordinator. A matching durable acknowledgement settles
the legacy queue item without dispatching the legacy processor. A held
or conflicting record cannot fall back to the direct write. The production
default remains unchanged while the capture flag is disabled.

Before the offline writer runs under its lease, preserved legacy Focus
conflicts are read from the owner queue and archive. A pending command
whose ID has terminal legacy evidence moves to explicit review. A
different saved payload or base under the same ID is marked as an
operation identity conflict, retaining the command and the legacy item.
The lookup is scoped and uses the existing IndexedDB primary key.

The tested candidate passed 154 tests over the queue controller, owner
coordinator, command store, capture runtime and replay processor. The
TypeScript check passed. On the tablet, the scoped preview served the
current identity guard from its compiled bundle. The prior live test
command was read back as rejected with decision
legacy-focus-operation-identity-conflict and retained legacy evidence.
Before the fix it was pending. The exact production operation still had
one quarantined legacy receipt at 04:23:36.477479 UTC and no envelope row.
The two retained snapshots and base revisions differed. No production
migration or application release was needed for this readback. The local
recovery export verification hash is
0b8beee1ac417d1941b287d2f9a0ce0dac02fb1bd7e7342e3ca0165d6ffc3432.

A second preview confirmed its compiled identity-conflict guard before it
opened on the paired tablet. The original command moved from pending to
rejected with decision legacy-focus-operation-identity-conflict and retained
both local and legacy evidence. The production lookup still returned zero
envelope rows and exactly one old quarantined RPC receipt at 04:23:36 UTC.
The new export SHA-256 is
0b8beee1ac417d1941b287d2f9a0ce0dac02fb1bd7e7342e3ca0165d6ffc3432.
No credentials or personal payloads are included in this audit.

The final targeted suite passed 154 tests in five files plus typecheck.
A fresh test Focus view opened on the tablet with no default network. The
tester then set five minutes of waiting on the QA396CAS fixture while
offline, and its countdown was visible after reconnect. The scoped
production readbacks still had zero new Focus envelope rows and zero
legacy Focus RPC receipts. The new-command delivery case remains open
despite the verified hold and conflict behavior. The tablet USB mapping
returned to tcp:5173 to tcp:5173, Wi-Fi was enabled, and the scoped proxy
was stopped. The browser data and test evidence were retained.

### Focus enqueue recovery and wire-normalization mismatch

The test account had no Focus RPC result or offline envelope for the
previous fresh-session-and-wait attempt. Source review reproduced an
independent loss of scheduling progress: a transient local snapshot
persistence failure or failed durable enqueue left an uncommitted flag
with no retry, and retrying the same based enqueue allocated a new
operation ID. The candidate now retries the same frozen attempt with
bounded exponential backoff, retains the prepared payload and operation
ID across an ambiguous enqueue result, and retires stale owner/generation
work. Queue retry does not repeat a confirmed local snapshot write. Three
targeted regressions failed on the previous code and passed after the
fix. The focused scheduler and cloud sync suites passed 111 tests.

The later tablet test acquired Focus leadership in the scoped local
preview and saved qa396retry3 during verified network isolation. It
appeared in the local queue, but production received no matching envelope
after reconnect and the visible sync action. The recovery export SHA-256
is 93b00e626f3f4234610c0e7b70ca1569172b057f5c5d5ccea2864219de6b85af.
Owner-scoped readback from that export found six Focus ActionQueue entries
and false operation-identity collisions in the captured command chain.
Exact same-ID comparison showed the archived ActionQueue record omitted
absent fields while offline capture had turned them into the string
"undefined". Affected fields included baseUpdatedAt, focusSessionEndedAt
and optional rule-decision fields. The new pending command depended on
one of the rejected predecessors.

The candidate normalization now follows JSON transport: undefined object
properties are absent, array positions remain present as null for missing
values, and literal strings and explicit nulls are retained. Local
same-intent comparison also uses canonical key order. Two adapter tests
reproduced the mismatch in RED and passed after the fix. The related six
suites passed 245 tests. Older divergent payloads and their operation IDs
remain available for explicit recovery. Neither application publishing
nor a production database change was made during this diagnosis.

The two diagnostic loopback relays were stopped and tablet USB reverse
tcp:5173 to tcp:5173 and Wi-Fi were verified after the run. No browser
storage or pending command was cleared. This run has no verified
post-fix Focus domain receipt from the physical tablet.

### Tablet verification of Focus replay and widget round trip

Ordinary Focus cloud pulls now use the same local-write and durable queue
checks as foreground pulls. A post-read owner and snapshot check prevents
applying an older response while a local enqueue is pending. The two new
regressions reproduced previous overwrites. The subsequent combined run
passed 151 tests across five files and the TypeScript check.

The paired Web candidate recovered five retained test-account commands
after reopening the page at 05:49 UTC. Each domain receipt reported one
attempt and a committed Focus revision. The candidate now wakes its
replay coordinator after durable Focus capture, including when the browser
does not deliver an online event. It performs no network replay while the
browser reports offline. A focused regression covers recovery without
that event.

During the updated tablet run, creating a backup task without a default
network increased the visible dock count from eight to nine. Wi-Fi was
restored at 06:00:39.188 UTC. The same page remained open. The scoped
Focus command arrived at 06:00:47.347529 UTC, applied in one attempt and
returned focus_revision_committed=true. The session row matched the
receipt revision at readback. No page refresh or manual sync was used.

The native session picker listed that same session, started at 13:39:49
tablet time. Launcher telemetry attributed the following action to
instance 326, a previously bound test instance. QA396CAS was initially
the first task. Selecting the 15-minute wait produced immediate native
feedback and one completed receipt at 06:09:43.050 UTC. The cloud state
contained that exact task with its new wait under the selected session.
The desktop moved QA396CAS out of the first slot, and the PWA displayed
its active wait after opening the workspace from the card.

The device binding was active and its push token was absent at readback.
The picker, summary, and write observations were through the paired test
setup. They leave unattended FCM delivery, clean installation, physical
phone layout, and cross-device latency open. ARTEMIS addressed ADB port
5037 during this run. ADB port 5038 was used for the connected tablet.
No application release or schema change was made in this round.

Final scoped readback returned one matching PWA command and one completed
native wait receipt. The tablet returned to USB reverse 5173 to 5173,
with Wi-Fi on and mobile data off. The temporary relay on port 5188 was
stopped. One-hour Sentry issue, log, and span filters for NanoFlow widget
activity returned no matches. Native logcat independently recorded
repeated push-token IOException events.

### Android push acquisition backoff and missed-delivery fallback

The tablet's Firebase SDK logs again contained API_KEY_INVALID and
FIS_AUTH_ERROR. Supabase confirmed an active test device and two active
test cards, without a push token, both before and after this trial.
The earlier native logs still show periodic and wait-reminder fallback
requests yielding cloud-confirmed HTTP 200 and bound renders on 326 and
396.

The refreshed Android worker uses one process-local token acquisition
gate for all widget refresh work. An overlapping invocation skips the
SDK call, and a failure or timeout backs off for 60 seconds on the
monotonic clock. Cancellation releases the gate. Token maintenance in
the worker still runs after summary rendering. The dedicated push token
callback is independent of this refresh-worker gate.

The independent review found that a locally registered token previously
let the first cloud-confirmed summary suppress all remaining probes in
the five-minute TWA refresh burst. A later missed push could therefore
leave the card stale. Each probe now checks its own scheduled timestamp.
An already confirmed summary covering that probe can still skip the
pull. This retains the existing six scheduled checks and dirty-epoch
guard. A registered-token test with simulated summary transport verifies
the covered probe skips and a subsequent uncovered probe sends a pull.

The verified USB profile passed 59 Android tests across five suites and
built its debug APK. The candidate SHA-256 was
D72BFD116F9B76547206AB868944279410ED2D729FF1EA4E43A47F54CE2F0823.
The installed package was backed up, the candidate package identity and
signer matched, and the same-signature replacement preserved all 16
launcher instance IDs. A device readback matched the built APK.

With the candidate installed, instance 326 handled two manual refreshes
roughly nine seconds apart. Both returned cloud-confirmed HTTP 200 and
rendered successfully at 06:33:39 and 06:33:48 UTC. One failed token
attempt was logged at 06:33:39 UTC. The later refresh within cooldown
produced no second attempt. After cooldown the 06:34:55 UTC refresh
also rendered successfully and allowed a new token attempt. The
token still failed with the existing Firebase settings. Actual push
delivery and its latency with a valid token remain unverified.
No Web deployment, public APK release or database migration ran.


### 2026-12-26 — Focus wait receipt and binding entry readback

The tablet action recorded at 06:57:48.403 UTC produced exactly one
completed wait-front receipt for five minutes and one Focus session.
The receipt was created at 06:57:52.915 UTC and the Focus update was
recorded at 06:57:53.177221 UTC. The tap was not repeated. The retained
device log supplied no correlated expiry event, so this readback
establishes cloud settlement only.

Recovered Focus receipts now enqueue the same session-scoped refresh
as ordinary confirmed actions. The durable replay test verifies that
a previously settled action enqueues one work item for that session.
The USB profile passed 534 tests in 55 suites with zero failures,
errors or skips, including the launcher lifecycle test. The debug
build succeeded with SHA-256
4267E6508096919CFD8586A314D4107B32154BD50D816EB25A012B9665C0EBEB.
The build was then installed over the prior app with the same signer.
The tablet APK was pulled and its SHA-256 matched the candidate.
All 16 existing launcher instance IDs survived. After upgrade,
instance 327 still showed a bound summary with both Complete and
Wait controls and without the Gate card. The prior verified APK is
retained with the local test receipts. The two returns and session
selection above were performed on the previously installed build.

At 07:20:19 UTC a tap on unbound launcher instance 327 opened Web
account confirmation using the existing test session. The native host
accepted the two separate Web returns at 07:27:06.667 and 07:28:07.929
UTC. It enqueued the targeted bootstrap refresh at 07:28:07.939 UTC,
logged HTTP 200 with a cloud summary at 07:28:42.293 UTC, and confirmed
the bound widget render at 07:28:44.182 UTC. The launcher displayed
the Focus session selector and the fresh badge. The final return took
approximately 36 seconds to visibly settle, and two fetch starts were
logged. This flow used a previously installed host and an existing
login session. Fresh first-run setup still needs separate verification.

The local ARTEMIS launcher was changed from ADB 5037 to the tablet
server 5038. A fresh stdio process passed all five required diagnostics
and read the account confirmation hierarchy in the main space on the
tablet. This fresh process is independent of the existing MCP host's
earlier 5037 failure. The seven-day Sentry widget search returned
NANOFLOW-8 from WidgetTelemetryTest, without evidence of an error
from the current binding attempt.

The bound instance displayed four selectable Focus sessions. Selecting
one at 07:30:41.156 UTC enqueued refresh at 07:30:44.371 UTC, started
work at 07:31:14.441 UTC and rendered a bound cloud-confirmed HTTP 200
summary at 07:31:20.826 UTC. Unlike selection, bootstrap work initially
started within 104 ms of enqueue, then logged a second start about
30 seconds later. These timings do not establish a single common cause.


### 2026-12-26 — Focus refresh scheduling and absolute deadlines

WorkManager and JobScheduler logs identify the same request before and after
both 30-second gaps. The system stopped each first run as frozen (jobs 4919
and 4922). The simultaneous TWA burst and bootstrap follow-up were separate
requests. The fallback follow-up and target both started fetching 327.

The candidate expedites the targeted registration follow-up and the
latest Focus selection on Android 12+, with normal work when out of
quota. Only Focus selection can replace pending targeted manual work;
bootstrap keeps its separate APPEND_OR_REPLACE chain and settlement guards.

The candidate uses the committed cloud summary's waitEndAt to schedule
one refresh per Focus session and deadline. A stale deadline cannot
replace another deadline. A due pass reads only matching currently
installed summaries and can retry against a retained cache on transport
failure. All 535 Android tests passed in 55 suites. The installed APK
matched SHA-256 9729D1B86342674A05A01FBFFEF4C1C27CA87D76440D62CDF21970ABF0D3798D.

On the same build, a 326 Focus selection at 07:51:01.978 UTC enqueued
at 07:51:05.238, started at 07:51:05.344 and rendered its confirmed
summary at 07:51:09.641. This is one device observation. Registration
latency still needs a fresh measurement on this build.

Widget 327's five-minute action at 07:48:14.436 UTC produced one
completed receipt at 07:48:20.368. The session revision and task row
both matched the receipt's deadline, 07:53:20.368 UTC.



The deadline work started at 07:53:20.410 UTC, 42 ms after the cloud
deadline, and began fetching 327 at 07:53:20.648. Its first fetch
timed out after about 10 seconds and preserved a cache-only summary.
WorkManager retried at 07:54:01.456 and rendered the refreshed cloud
summary at 07:54:06.111 UTC. That deadline run did not report
successful renders for unrelated widgets.



The next test disconnected the tablet's Wi-Fi and verified the absence
of a Wi-Fi, cellular or Ethernet route. The five-minute action on 327 was
tapped at 07:55:31.574 UTC. Android applied it optimistically and then
logged a transport failure. Wi-Fi restoration was requested at
07:55:46.824 and connectivity was read back. With no manual refresh, the
local journal finished after three attempts and the database held one
completed receipt at 07:56:10.164. Its resulting session version and
task entry matched the canonical deadline of 08:01:10.164 UTC.



After offline replay, 327's deadline work started at 08:01:10.298 UTC,
134 ms after the authoritative deadline. Its first fetch failed with a
SocketTimeoutException. It retried automatically and rendered a fresh
HTTP 200 cloud summary at 08:02:02.492 UTC. These two cases verify
expiry scheduling and retry; both missed a prompt cloud-render target.

HyperOS exposed the resize menu and its blue handles. The vertical
drag on 327 and the horizontal drag on the wider lower-left widget
ended at the original 732x732 and 1546x732 pixel bounds respectively.
Scrcpy recordings were retained locally. The 327 path had no resize
callback in the retained log window. These attempts do not establish
responsive resizing on the launcher. The existing instances were
retained for continued on-device acceptance.



### 2026-12-26 — Wait presentation and launcher sizing follow-up

A fresh HyperOS resize gesture on the lower-left widget moved its
right edge from x=1890 to x=1076, changing the rendered 1546x732
bounds to 732x732 pixels. Android delivered widget 329's options
callback at 08:10:44 UTC with a 303x303 dp range. The renderer chose
4x3 both before and after. This establishes horizontal resize and
options delivery on the tablet. Focus content and action hit targets
still need checking in the resized widget, as does vertical resize.

The Edge completion at 08:02:00.334 UTC recorded 8,681 ms upstream.
The function's phased success log recorded configuration 1,235 ms,
admission 4,448 ms, hydration 1,827 ms and finalization 848 ms.
Postgres cumulative mean execution times were 8.47 ms for binding
finalization, 6.60 ms for rate limiting, and 27.32 ms for wave 1.
The phase evidence does not attribute the original device timeout
to an individual SQL statement or prove it reached Edge.



The Android candidate renders the known wait expiry before fetching a
summary, using the same owner- and attempt-fenced ticket for local
presentation and cloud settlement. The regression test binds a
Robolectric widget, observes the local render before the injected
transport times out, and rejects a superseded deadline value.
The full suite passed 535 tests in 55 suites. A same-signer upgrade
preserved all 16 launcher IDs, and tablet readback matched APK SHA-256
FFE363B326307BC2DAE8259C38A500C57323EE89F5B3C8B76CDD55CEE8000709.

Resized instance 329 completed the account and registration returns
at 08:19:10.238 and 08:19:27.162 UTC with an existing Web session.
A TWA burst published the first bound render at 08:19:37.101.
JobScheduler interrupted the registration-targeted worker just after
its first start. Its retry confirmed the target at 08:20:02.510 UTC.
The explicit Focus selection at 08:21:10.406 produced a bound render
at 08:21:19.053. The 732x732 card showed Complete and Wait; tapping
Wait displayed the 5, 15 and 30 minute choices with bounds inside the
card. No preset was submitted on 329.

Widget 327's candidate proof started at 08:18:16.485 UTC.
It produced one completed five-minute receipt at 08:18:21.229 with
cloud deadline 08:23:21.229 UTC.



The 08:23:21.229 UTC deadline job started at 08:23:21.336.
It refreshed the matching 329 widget locally at 08:23:21.776 UTC.
The HTTP request started at 08:23:21.786, returned 200 at 08:23:28.322
and rendered the updated summary at 08:23:28.685. The summary readback
contained the same deadline flagged expired.

This run exposed a same-account registration regression. Registering
329 raised the global binding epoch to 27, but 327's existing explicit
Focus selection still carried epoch 26 and the reader stopped using it.
The new candidate carries a selection into the new epoch only for the
same secure device and generation, with a committed owner proof and the
same existing widget instance. The pending mirror write and selection
carry occur in one DataStore edit. An unverified or different owner
does not inherit the old selection. The previously obsolete selection
records are preserved without inferring their current intent.



The same-owner candidate passed all 536 Android tests in 55 suites.
The installed APK matched SHA-256
706EE7CE891845DB2E52F0F1FD4EDFDF573771C802679C88E95667F0AEA25720.
All 16 launcher IDs survived the upgrade. The tablet registered
328 with the existing test session. The native owner and registration
callbacks were accepted at 08:33:43.334 and 08:33:51.294 UTC, and 328
rendered a bound cloud summary at 08:34:02.361. The binding epoch
advanced from 27 to 28. A read-only device comparison verified the
same 329 widget instance and selected session before and after the
advance. After refresh, 329 showed both Focus actions and a sync badge
at the same 732x732 launcher bounds.



### 2026-12-26 — Registration refresh before returning to Home

Widget 328 reproduced the original failure at 08:33 UTC. Its exact
targeted WorkManager request started at 08:33:51.404 and JobScheduler
stopped it at 08:33:51.545. A TWA fallback rendered first. The targeted
WorkManager request restarted at 08:34:21.318.

The candidate's translucent callback Activity observes the exact
durable WorkManager request for up to 7.5 seconds, returning home as
soon as the request finishes. Replaced or stopped Activities detach
without cancelling the work. The candidate passed all 539 Android
tests in 56 suites. The installed APK matched SHA-256
E19F7CDA0F28950143BDA3C0C43E93B32F5B0DAD039EC675204143013202DE44 and
all 16 launcher IDs were preserved.

On the tablet, 330 registered with the existing test session. Native
registration accepted the callback at 08:44:16.154 UTC. The targeted
request fetched HTTP 200 at 08:44:19.578, rendered at 08:44:20.205 and
the Activity launched Home at 08:44:20.383. The later TWA burst still
ran. The live database had one active instance for host 330 in the
current device generation, with a last-seen time after registration.
This run proves the registration request supplied the first summary
before returning to the launcher.

Read-only production catalog checks confirmed that
finalize_widget_summary_binding, widget_summary_wave1, consume_widget_rate_limit
and apply_widget_focus_action are callable by service_role and denied
to anon and authenticated. Sentry's nanoflow widget search returned
no matching issues over 24 hours. It supplies no proof that the
native scheduling error could not occur.



### 2026-12-26 — Epoch-fenced bootstrap settlement and a newly created widget

Targeted render settlement includes the local binding epoch as well
as the binding generation and exact WorkManager ID. A render with
an older ticket cannot write a receipt after a new bootstrap transition.
WorkManager retries with an exact current authoritative receipt may
consume the pending marker atomically and return without another
summary request. Degraded or old-format receipts cannot clear the
marker. Recovery compare-and-clear also checks the observed marker and
its active epoch. The test exercises the actual worker retry branch,
an old-format receipt, a same-generation epoch advance, and mismatched
work IDs. Independent TWA probes retain their existing behavior.

All 539 Android tests passed in 56 suites. The same-signer candidate
matched SHA-256 99A05A502285661D732E609809B0C8533EEF1535197B0A6598605139A72FD865
after device readback. All 16 existing launcher IDs survived the
upgrade. The system widget picker then created exactly one new NanoFlow
instance, 409, with all original IDs still present.

On the tablet, 409 completed owner-context and registration callbacks
at 09:04:38.409 and 09:04:48.546 UTC. Its bootstrap-targeted request
fetched HTTP 200 at 09:04:52.718, rendered at 09:04:53.338, and the
Activity returned Home at 09:04:53.498. The later TWA probe ran at
09:05 UTC. Local readback showed an AUTHORITATIVE receipt at the active
epoch 30, no pending marker for 409, a cloud-confirmed summary and an
active sibling selection for 329. The database held one active row
for host 409, created at 09:04:44.262679 UTC. The scenario used the
existing Android host and web login session.



The tablet was also switched to portrait orientation at 2032x3048
pixels. The launcher laid out six visible NanoFlow cards in two columns
and three rows. All six displayed sync badges, and the active Focus
card displayed both enabled Wait and Complete actions. The existing
free-rotation policy was restored after the check. This is an
orientation and control-visibility check. It does not verify vertical
handle resizing, actual phone rendering, FCM delivery, or the cleared
host and logged-out browser exercise.



### 2026-12-26 — Isolated cold host and browser origin

The main-space work retained the installed app.nanoflow.twa and its
USB reverse at 5173. The previous app.nanoflow.widgetbindlab has an
active local mirror and a cloud-confirmed summary and was left intact.

The fresh Android build copied current Kotlin and resources into
.tmp/adb-native-candidate/clean-host-4200-20261226, changed only the
test app label in the copy, and selected application ID
app.nanoflow.widgetbindfresh and http://localhost:4200. It excluded
the main application's Firebase inputs. The first installation
attempt returned INSTALL_FAILED_USER_RESTRICTED. A monitored retry
in Android user 0 displayed an exact NanoFlow Clean Install Lab
confirmation, which was accepted. Installed APK readback matched
0E53B260E0815042196DF08823AEA3380447E0E11BF8772A4C2C71CA3EB5501B.
Before launch its private widget datastore did not exist.

The test uses a localhost-only proxy at 4200 to the unchanged 5173
development host. It sets the existing local widget-lab flag and
routes the bootstrap callback explicitly to the new test package.
The live bootstrap-ticket and widget-register OPTIONS replies echoed
the exact 4200 origin. The password endpoint accepted preflight
with wildcard origin. Browser login and the subsequent domain
callbacks require separate runtime evidence. Existing Chrome
origin storage has not been cleared. Loopback also cannot prove
the hosted HTTPS TWA association.



### 2026-12-26 — Signed-out bootstrap and password login readback

The isolated APK was installed from a clean Android package state and
the system widget picker added host 410 under app.nanoflow.widgetbindfresh.
All 17 earlier launcher instances remained present. Port 4200 brought
Chrome to account confirmation using an existing browser session; no
return was submitted on that origin. The controlled 3020 origin was
then used instead. The separately built 3020 APK read back as
0E9D9545821C1581CD451295D46876FB67BDF82D1B9BB9F99B1C8F2DDF276D75.
The old 4200 test tab was backed out before retrying host 410 so Chrome
could display the intended 3020 page. No browser data was cleared.

On http://localhost:3020 the tablet displayed the signed-out widget
prompt and its Go to login action. The normal NanoFlow login dialog
opened from that route. One authorized test login was submitted.
The Edge readback recorded HTTP 200 for OPTIONS, HTTP 400 for the
password POST at 09:33:33.314 UTC, and Auth logged invalid credentials.
The tablet displayed the corresponding error. The password request
reached Auth through the isolated loopback path.

A local readback after the attempted login showed the fresh host in
EMPTY binding phase with zero authoritative summaries. The production
candidate app.nanoflow.twa and the prior widgetbindlab host remained
ACTIVE and retained their existing launcher widgets. No Android return
callback or fresh-host cloud binding was reported for this run.
A valid test login is required to continue that specific rehearsal.
The 3020 and 4200 lab previews, 5173 candidate preview, and existing
USB routes were left running.



### 2026-12-26 — Bootstrap receipt retention scheduling

The live catalog showed RLS on the widget relations and Focus sessions.
Widget receipt tables had no anon or authenticated table access.
Direct execution of widget bootstrap, register and mutation RPCs
remained restricted to the service role. The Focus session policies
retain separate owner and legacy compatibility checks.

The existing bounded bootstrap receipt cleanup was deployed with a
seven-day post-expiration cutoff and an expiry-order index. Neither
the operational retention function nor an active cron entry called
it. The live read observed 102 expired receipts, 21 more than seven
days past expiry. The other three widget cleanup jobs each had seven
successful runs and no failed runs in the seven-day query window.

The candidate migration 20261226094500_widget_bootstrap_receipt_retention_schedule.sql
and the exact same block in standalone fresh init schedule one
cleanup batch at minutes 20 and 50 each hour. The existing SQL
function bounds each invocation to 1,000 rows and leaves other
tables untouched. The candidate retains the seven-day cutoff.
The half-hour cadence keeps each lock set bounded and avoids making
liveness depend on fewer than 1,000 eligible receipts arriving per
day. It permits up to 48,000 rows per day assuming every invocation
succeeds and does not establish capacity under unlimited load.

The final migration SHA-256 is
E24FFC5368513A2C1352C9A8E1B2E51B7E6D08F9809234467221ACD083CF8E9D.
The final standalone init SHA-256 is
32684FA54743AC83519817FE769E12D13DFDA66A0F8ADC32D3B2FAA0D954CE81.

The managed synthetic Supabase sandbox ran the real pg_cron
extension. It verified that scheduler replay retained a paused
job ID, and that a competing active job failed closed. In the
sandbox only, an accelerated cron run initially failed to connect
as a client. After enabling pg_cron background workers in that
sandbox, the real run succeeded at 09:54 UTC, removed the sole
ten-day-old fixture and retained the expired-two-days and live
fixtures. The existing bootstrap lifecycle SQL suite passed.
Separate forward apply and standalone fresh-init reads each found
one active job at the final cadence with the exact reviewed command.
Both managed validation containers were stopped and retained.

The repository-wide schema coverage guard remains red with identical
pre-change and post-change diagnostics: Black Box generated-type
and FORCE RLS drift, and indeterminate RPC lifecycle declarations.
No production cron job was added and no production receipt was
deleted during this review. A production activation requires the
usual exact-migration release gate. After activation, an operator
can pause the exact named job to stop future runs; pausing cannot
recover already expired receipts removed by prior runs.



### 2026-12-26 — Black Box owner feed fresh-init contract

Production catalog readback does not yet contain black_box_sync_heads,
black_box_sync_changes, or get_black_box_sync_delta. The candidate
fresh-init manifest now records those two intentional table/type
differences until the linked production migration is applied and its
types are regenerated. Both internal relations enable and force RLS
with no direct authenticated table privileges. The capture and
owner-scoped read functions explicitly retain the postgres owner.
The production role catalog reported postgres BYPASSRLS and no
BYPASSRLS for authenticated.

A fresh managed Supabase sandbox replayed the initializer and ran
blackbox-owner-revision-delta.sql successfully. The fixture covered
historically dated restored content, owner-scoped pages, cursor
bounds, repeated entry updates, project cascade deletion, deletion
markers, and deletion of one owner without touching another user's
feed. The catalog confirmed ENABLE/FORCE for both relations and no
authenticated direct table access. Rollback left zero synthetic
Auth users. The sandbox was stopped with data retained.

Application callers still use get_black_box_sync_watermark and the
existing timestamp sync cursor. The SQL feed is candidate-capable;
this does not establish a deployed or client-adopted revision feed.
No production table, role, index, or data was modified.



#### Static trigger actions versus dynamic SQL

The remaining repository-wide schema coverage failure was traced to
the Black Box updated_at migration's procedural preflight. Its
CREATE TRIGGER declaration uses EXECUTE FUNCTION to attach the
existing trigger function. The analyzer incorrectly treated that
static action as dynamic PL/pgSQL and marked all earlier RPC
declarations indeterminate.

The analyzer now recognizes EXECUTE FUNCTION/PROCEDURE in the
same static CREATE TRIGGER statement when its public target and
argument-list opening are present. Separate dynamic EXECUTE remains
indeterminate, including after the trigger statement in the same
DO block. The focused RPC contract file passed 156 tests. The
repository-wide schema coverage guard passed, with the two declared
candidate-only table differences and the pre-existing candidate-only
RPC type difference still visible. Neither check establishes
deployed SQL parity or client adoption of the new Black Box feed.

The isolated widget 410 still showed the exact 3020 login form
and its previous invalid-credential response. No second credential
attempt, registration callback or account modification was made.



### 2026-12-26 — Black Box remote page write fence

The client still uses the deployed timestamp and ID cursor. Its
remote merge previously selected a visible entry in memory and
wrote a replacement after an independent IndexedDB read. The write
could replace an edit committed after the selection but before
that transaction. The existing transaction now compares the
persisted owner, timestamp, sync status and business state against
the observed snapshot before applying a remote result. The current
account, subscription and visible entry are rechecked for
publication. Blank-content hydration requires an equal owner.

The merge branch, monotonic reconciliation and equivalent pending
row reconciliation use this fence. A superseded merge reloads local
state and aborts that pull. Previously committed pages remain valid.
The failing page does not advance the checkpoint. Normal local
writes still use the same persistence and backup-writer entry point.

A regression uses an actual fake IndexedDB transaction to persist a
newer pending edit while the earlier synced snapshot remains
visible. It proves the remote merge and page fail closed, the
pending entry remains stored, and no page checkpoint is committed.
It also verifies that a remote update still applies when the
expected local snapshot is current. The focused Black Box tests
passed 148 cases in two files. No production deployment or remote
database write was performed. The owner revision feed is still a
separate adoption step, including its local checkpoint and
hard-deletion compatibility.

The isolated 410 widget still showed the rejected 3020 password login.
The device did not show an account confirmation or register return.



#### Owner revision checkpoint prerequisites

The independent storage audit confirmed that the existing timestamp
cursor uses a separate owner key in Focus IndexedDB, while legacy
backup and Black Box restore currently carry entries without that
cursor. Exporting cursor metadata in a later separate transaction
could pair older entry bytes with a newer checkpoint. Restoring that
pair could skip entries. Existing Black Box cursor commits also do not
join the backup restore writer fence.

The proposed revision checkpoint can use a separate owner-scoped
record in the existing metadata store. An owner-feed generation is
needed before a non-zero revision cursor can safely resume after
export/import or feed recreation. Both timestamp and revision
checkpoint bytes need to be captured and restored atomically with
entries, or a restore without a trusted checkpoint must deliberately
refetch from the beginning. The current revision RPC does not supply
a feed generation. No revision cursor or backup restore schema was
enabled by the remote-write-fence patch.



### Black Box restore and cross-tab timestamp checkpoint

The v2 restore marker captures Black Box entries and the raw owner timestamp
checkpoint in one IndexedDB transaction. A restore that changes entries writes
the new entries and deletes that owner's checkpoint in the same transaction.
Rollback checks the current entries and checkpoint before restoring the captured
state. Tests cover a legacy string checkpoint, v1 marker compatibility, account
isolation, and a successor checkpoint that blocks stale rollback.

Pulls and checkpoint writes join the restore writer barrier. A regression holds
a remote pull open and verifies that restore remains in the pausing state until
that pull settles. The existing timestamp protocol remains active.

The coordinator revalidates the durable checkpoint before skipping a pull for
an unchanged watermark. Manual freshness and resume cooldown also revalidate
before skipping when a durable checkpoint is cached. The two regression paths
opened two connections to the same fake IndexedDB database. They held the server
watermark constant, deleted the checkpoint from the second connection, and
verified that the first connection queried again from the safe initial cursor.
Both regressions first failed by skipping the query and passed after the guard
change. An unchanged checkpoint still skips duplicate detail reads.

The complete local run passed 498 tests in ten focused suites. TypeScript and
Git whitespace checks passed. The migration and release gates remain on hold.

### Widget 410 cold-login continuation

ADB confirmed Android user 0 and the isolated launcher widget 410. The main
host still had 15 launcher instances, with one prior lab instance and one
fresh lab instance alongside them. The test-owned loopback preview listeners
at 5173, 3020, and 4200 were restarted using the existing compiled preview and
proxy scripts. Host requests returned HTTP 200 on all three ports and the USB
reverse mappings were intact.

The tablet screen still showed the earlier password rejection on port 3020.
The project Auth readback confirmed that both previously supplied numeric test
addresses exist and the literal transcription with Chinese wording embedded in
the address does not exist. The address visible in the tablet form differed
from all three. This round did not submit a new login. The isolated host still
needs a successful session, both callbacks, an active registration, and its
first authoritative summary. The existing instances were retained pending
that evidence and the planned all-widget reset rehearsal.

Sentry issue NANOFLOW-8 was traced to the Robolectric android-test fixture.
Its two recorded events are separate from this device login result.


#### Independent review follow-up

Remote pull now acquires the account's restore writer lease before clearing a
push debounce, flushing pending changes, or entering the remote read. A pull
without a resolved owner stays on the local read path. A test holds the writer
barrier and verifies that a resume request leaves the pending queue untouched
and can proceed once the barrier is released.

The v1 recovery path does not validate a checkpoint for which its marker has
no preimage. When entries change, it clears the owner checkpoint and leaves
other accounts untouched. The v1 regression injects an unusable legacy
checkpoint and verifies apply and rollback. A v2 preparation with malformed
checkpoint bytes still fails closed. Preserving or quarantining those bytes
and coordinating with tabs running older code remain open audit items.

The updated focused run passed 499 tests across ten files. TypeScript and Git
whitespace checks passed.



### Black Box damaged checkpoint recovery

A version 3 restore preimage captures a damaged owner checkpoint when its
record can be represented losslessly within the journal size limit. The apply
transaction compares the original entries and checkpoint, stores the original
checkpoint in owner-scoped quarantine, and clears the active key. The same
quarantine record identifies an already-applied restore during a retry.
Rollback checks the applied rows, the absent active checkpoint, and the
quarantine record before reinstating the original checkpoint and removing
its duplicate. A newer active checkpoint blocks rollback. Normal v1 and v2
recovery markers remain readable.

Ordinary timestamp sync ignores malformed and unrecognized checkpoint values.
When it first commits a replacement, the same IndexedDB transaction archives
the original structured-clone record, including records the JSON journal
cannot represent. A restore that cannot carry the preimage through its journal
still stops before making changes. Export of quarantined evidence and older
tabs using previous code remain outside the verified scope.

The final local run passed 506 tests across ten suites. TypeScript and
Git whitespace checks passed. No candidate deployment was performed.

Tablet 410 remained on the isolated login form. Input verification failed
before a new login submission. The ARTEMIS Pro focus-only task was cancelled
after 342 seconds without a verified focus change. A subsequent hierarchy
read still showed the previous login error on the 3020 origin. No binding
callback or clean-device reset was observed. The seven-day Sentry query for
project:nanoflow blackbox returned no matching issue.



### Black Box checkpoint evidence in local backups

Local backup now reads Black Box entries and the account's active and quarantined
checkpoints in one readonly IndexedDB transaction. The archive query is bounded
by that account's key prefix. JSON round-trip checks preserve captured records
without coercion. Opaque records are listed by key with a device-inspection
status and remain on the originating device. The restore regression verifies
that importing the backup does not install its checkpoint as a live cursor.
The backup checks account identity again after computing its checksum.

Parked-task backup and restore now use a direct lookup for the account's
checkpoint, avoiding full scans of shared sync metadata as archives grow.
The combined backup, restore, and sync run passed 873 tests in 17 suites. TypeScript and Git whitespace
checks passed. Focused lint reported zero errors and 14 warnings.

Independent review identified two remaining recovery gaps. A checkpoint recreated and then deleted can hide an intervening write from the rollback
fence, and the restore marker still cannot represent every structured-clone
value. Export of an opaque record's contents remains open. The device hierarchy
still showed the 3020 login error and no initialization card.


### Black Box cursor generation and rollback lineage

New local restore preimages use Black Box schema version 4. Applying or rolling
back a restore writes an owner-scoped cursor generation in the same IndexedDB
transaction as its entry and cursor changes. Ordinary sync and future-cursor
rewind update the same generation record on changed writes. Repeating an
identical sync checkpoint avoids another write. Existing Black Box schemas
1 through 3 remain readable and retain their original recovery semantics.

The rollback regression applies a second restore and rolls it back, leaving
the original target rows and absent cursor visible again. The first restore
then detects the changed generation and leaves those rows and cursor intact.
A separate two-connection test changes the generation while preserving the
cursor and server watermark. The other connection invalidates its observed
pull coverage and queries details again.

The combined backup, restore, and sync run passed 876 tests across 17 suites. A third regression covers a future-cursor rewind after a generation change during the watermark request.
TypeScript and Git whitespace checks passed. Targeted ESLint reported 13
function length and complexity warnings and zero errors. Older open tabs and
historical markers have no end-to-end generation guarantee. Lossless backup
export of non-JSON records remains open. Tablet 410 still displayed the
3020 credential error before the widget initialization stage.


### 2026-12-26 resumed widget 410 and Focus picker verification

- On the authorized test account, the controlled same-origin 3020 login form
  authenticated successfully after confirming the exact email field before a
  single submit. No credentials were recorded in this ledger.
- Widget 410 then accepted both native bootstrap callbacks: `owner-context`
  and `register`. The register callback enqueued its targeted refresh; native
  telemetry recorded the first summary as HTTP 200 and cloud-confirmed. The
  UI still displayed the owner confirmation after its first callback until
  the old page was left and the widget opened again. The second-stage callback
  returned home after first refresh, following the same stale-page behavior.
- A narrowly scoped Supabase read for `host_instance_id=410` found one
  current, non-uninstalled `4x3` row at binding generation 1, last seen at
  `2026-12-26 18:09:41+00`; no token, user ID or raw widget UUID was read.
  The account-scoped aggregate contained 28 Focus sessions and four open
  sessions. This does not prove a main-task switch or wait mutation.
- On-device `选择专注会话` opened, but the native UI displayed
  `暂时无法读取专注会话`. The picker client currently collapses local scope,
  transport, HTTP and decode failures to null. The deployed `widget-summary`
  version 33 includes the paginated focus-list request/response contract; a
  bounded Edge-log aggregate for 18:00-18:12 UTC found 15 HTTP 200 requests,
  but does not identify this picker request or explain the local null result.
  The cause of this initial list failure was not captured.
- Root added low-cardinality native reason-code logging for picker failures
  and a regression proving an HTTP 503 is reported without logging response
  content. Targeted Android unit suites passed 54/54 (20 owner-recovery, 13
  bootstrap-activity contract and 21 TWA-launcher contract tests); `git diff
  --check` passed. Root also added `FLAG_ACTIVITY_MULTIPLE_TASK` for the
  owner continuation after observing stale task delivery. The isolated APK was
  built from a temporary copy without Firebase configuration, installed in place
  and pulled back with matching SHA-256
  `5C9D71EAC2FD681244CB5DF6ADEC9BABAAABCB4D79B1386BAA8A47DFBEEDBD94`.
  Instance 410 survived. The new continuation still needs a fresh binding run.
- The installed build read four Focus sessions twice with HTTP 200. Selecting
  the test session triggered `widget-focus-selection` and an HTTP 200 summary
  with `focusActive=true`. The widget showed the fixture main and reserve tasks.
  The five-minute wait changed the widget order and returned one completed
  `wait-front` receipt with the persisted Focus state equal to the receipt.
  A later PWA read initially appeared to confirm the wait by task title.
  Session readback found that the PWA had retained a different Focus session
  with the same task title, so this observation does not verify propagation.
- Tapping a secondary card produced a completed `promote-secondary` receipt.
  The tapped task moved to the first command-center slot in both the widget
  and the persisted Focus ordering. The designated main task retained its
  identity, consistent with its label on the PWA. A slot change and a main
  designation are distinct actions.
- In a separate five-minute wait trial on 410 with Wi-Fi disabled, the
  launcher reordered the task at 18:52:26 UTC. Native transport failed at
  18:52:32 UTC before Wi-Fi was restored. The retry confirmed at 18:52:41 UTC
  without a second tap. The database recorded one completed receipt for one
  operation and its Focus state matched the committed receipt.
- Switching the widget to the session already active in the PWA aligned the
  front task on both surfaces. The next five-minute PWA wait appeared in
  the PWA but no corresponding cloud update was observed in the bounded
  readback. The widget workspace link carries project and task context and
  currently carries no Focus session selection. Treat session handoff and
  PWA write settlement as open items.
- The wait found in a later database read had an earlier start time. It is
  not the new PWA wait shown in the live countdown. The new write still has
  no matching revision in the observed window.
- PWA foreground Focus pulls now query the current owner and session together,
  preserve the server revision filter, and reject a mismatched snapshot before
  restoring or replacing local state. The initial unscoped-call regression
  failed before the change. Both Focus sync suites then passed 168 tests.
  This read-side fix has not been installed on the tablet or deployed.
- The Focus picker read and reason-code logging were moved out of the
  repository to stay within the existing file-size contract. The full Android
  rerun passed 540 tests across 56 suites. The installed artifact above
  predates this extraction.
- Sentry search for matching widget/focus errors in the last 24 hours returned
  no matching issues/events; that is a telemetry coverage gap, not proof of no
  errors. Production deployment, bidirectional main-task switching, live PWA
  wait propagation, push delivery, phone layout and cross-device latency
  remain open.


### 2026-12-26 Focus wait RPC readback and revision refresh

- Tablet 410 retained its binding and the controlled 3020 page. A five-minute
  PWA wait at 19:48:03 UTC produced RPC receipt 19fb80c0 at 19:48:08 UTC for
  session 4a539a62. PostgreSQL quarantined the operation with
  focus-base-revision-changed. Direct Focus RPC receipts are in
  sync_operation_log. The offline-command ledger did not contain this receipt.
- The same session had three revision rejections from 19:45 to 19:54 UTC. They
  compared against the cloud revision committed at 19:31:15.498817 UTC,
  whose snapshot savedAt was 19:31:09.612 UTC. The physical page showed the
  local wait result and a sync error. No pending or failed entries were
  replayed. The PWA queue export was still unavailable from this screen.
- A focused regression reproduced the loss of a newer cloud revision when an
  unchanged local snapshot shared the same savedAt. The pull now updates that
  revision after validating matching owner, session, timestamp, content and
  clear durable queue evidence. An older revision or changed content stays
  blocked. The comparison retains PostgreSQL microsecond precision.
- Three related suites passed 183 tests. TypeScript and Git whitespace checks
  passed. ESLint reported two warnings and zero errors. A cloud-connected Web
  candidate with entry main-7JQYB23L.js returned HTTP 200 through a separate
  local relay. Device version attribution and same-session two-way settlement
  remain pending. No production deployment or cleanup was performed.
- The local preview relay had altered the served HTML without updating the
  service worker manifest. Wire bytes proved the mismatch. A separate copy
  of the tablet build now applies the isolated host substitution before
  computing asset hashes. The tablet fetched the corrected manifest, HTML
  and new entry with HTTP 200, then used the app's update button. The page
  fetched the local lab script and returned to Focus. Instance 410 and the
  existing sync error remained visible. A separate ADB Chrome navigation
  command was blocked by the tool approval policy.
- A subsequent applied RPC for the same session had no candidate-specific
  version attribution and did not correspond to a newly clicked wait or
  switch. It is excluded from business acceptance. The original failed
  operations and binding were retained. The clean-install trial remains open.
- The DeepSeek review also identified a separate command-shadow queue hold
  that requires its own regression and rollout proof. It does not account
  for the confirmed RPC rejection above.
- At 20:19:40 UTC a single five-minute wait on widget 410 moved the front
  card to the waiting position. Receipt 4932275f completed for the same
  session 4a539a62. Its revision and snapshot matched the database row.
  Opening from the widget returned to the linked PWA workspace. The PWA
  still displayed its previous wait state and sync error. Its Focus
  sidebar disables pointer interaction while the Focus chrome is active,
  so clicking the visible sync entry did not expose queue export.
  This run confirms the native write and workspace link. Two-way Focus
  propagation and the clean-install trial remain open.

### Tablet Focus recovery reached through the normal UI

- The Focus chrome intentionally locks the workspace sidebar, which left the
  earlier synchronization error inaccessible. The Focus header now opens the
  shared queue modal for failures on the current session. Both the production
  component test and the memory-only preview open it without ending Focus.
- Tablet 410 loaded the local candidate and opened the queue from that header.
  A complete recovery export contained eight independent failed operations for
  session 4a539a62, two wire-equivalent observations each, and zero pending
  actions. One archive succeeded while the displayed count rose from 15 to 20.
  Another export established that no new operation IDs were introduced by that
  recovery and the selected operation was removed from the failed queue.
- The archive projection now groups wire-equivalent Focus failure observations
  while retaining distinct payloads and failure times. The foreground pull can
  adopt a previously archived choice after finding an exact match for the last
  local operation and a clear durable queue, then reading the authenticated
  session row again. Foreground and owner fences reject later local edits and
  changes to the session or queue.
- The subsequent tablet recovery resolved the remaining seven entries through
  the UI. The final recovery package contained zero pending actions, zero
  failed rows and eight archived original operations. The IndexedDB snapshot
  and the authenticated cloud row both held session 4a539a62, revision
  2026-12-26 20:40:59.984819 UTC, and snapshot savedAt 20:40:56.689 UTC.
  The final package SHA-256 is
  D9ED4646CD879762223E5EAF263E4F5534A61972D3B3D320F7985F36487D5480.
- The three focused runs passed 87 UI/preview, 41 recovery, and 177 sync tests.
  TypeScript and the development-preview guard passed. The controlled candidate
  is local. Fresh two-way operations, phone and clean-install acceptance remain.

### Tablet 410 fresh Focus writes after recovery

- At 20:59:26 UTC, the 3020 PWA resumed NFQ-A-396-B from the waiting radar.
  The task became the working card. RPC ba8f3dfc committed a new revision
  for session 4a539a62. The designated main task remained 9f38b800.
- A single PWA five-minute wait at 21:00:08 UTC committed RPC a6c22102.
  The fresh row contained task 0b9cdf6c in suspended_waiting, waitMinutes 5,
  and waitStartedAt 21:00:08.420 UTC. The tablet launcher still retained
  its previous summary. The active 410 binding had no push token in this
  isolated APK. At 21:02:11 UTC the existing summary timestamp button
  initiated a manual refresh. Its last-seen advanced at 21:02:15.802843
  UTC and the widget moved NFQ-A-396-B to slot one.
- A single widget 15-minute wait at 21:02:49 UTC produced completed receipt
  655f80be. The receipt and current database snapshot matched session
  4a539a62 and task 0b9cdf6c at revision 21:02:51.268147 UTC. After foreground
  polling, the 3020 candidate changed the task countdown from the old
  five-minute wait (0:17 left) to the new wait (12:56 left). No PWA refresh
  button was pressed during that readback.
- This verifies the tested wait path in both directions with a manual native
  refresh. Automatic native push delivery, a new widget binding and wider
  device coverage remain pending.

### Tablet 411 new-instance binding and shared Focus ordering

- The HyperOS widget picker created instance 411 beside instance 410 in the
  main space. Android identified both as app.nanoflow.widgetbindfresh. The
  3020 Web candidate reused the signed-in test account.
- The first return advanced directly from account confirmation to registration.
  The second return brought the tablet home and the new widget rendered its
  first summary with a fresh timestamp. Supabase recorded owner-context and
  register receipts for 411. Both receipts matched the same device, the
  register receipt matched the new instance, and the 4x3 binding was active at
  generation 1. Instance 410 remained active. The isolated device had no FCM
  token.
- Instance 411 selected the open session 4a539a62. Promoting its second slot
  produced completed receipt a108f104. The receipt snapshot matched the
  database row. Task d04382a4 became the first task in the command-center order.
  The designated main task remained 9f38b800. After the summary timestamp on
  410 was tapped, Android logged a cloud-confirmed summary for 410 and both
  widgets displayed the same first slot.
- The test retained the installed host and signed-in browser session. A new
  installation, signed-out login, and automatic push require separate device
  evidence.

### Tablet 411 durable summary and workspace reopening

- Read-only Android DataStore inspection confirmed instance 411 had no pending
  first refresh. Work 0cd6108f settled with AUTHORITATIVE quality at binding
  generation 1 and local epoch 3, matching the active mirror.
- Two root taps from HyperOS brought the same older Chrome task to the foreground.
  The time-scoped second tap emitted only task-to-front and Chrome resume events,
  with no launcher activity creation or new intent. The returned page displayed
  the expired binding request. The new-instance binding remains active.
- A client test reproduced HTTP 500, 502 and 504 as terminal errors after a
  potential binding commit. The Web candidate now keeps the original request
  while the initiating login is confirmed. A minimal-entry test drives HTTP 502
  through the real controller and client, reloads the page and checks that the
  exact same ticket is redeemed to display the receipt. HTTP 400 invalid-ticket
  responses retain their terminal classification. The five focused suites passed
  all 66 tests. TypeScript and targeted Git whitespace checks passed.
- Android's initial dispatch experiment created a new launch for the 411 tap
  and displayed the workspace instead of the expired setup card. Two more
  taps produced two extra Chrome tasks in Recents. The per-launch flag and
  the document-routing alternative were both withdrawn. The document variant
  failed three launcher lifecycle contract tests. The original APK was restored
  with matching bytes and both installed widgets were preserved.
- The independent review traced a selection change through the live replay
  journal. The picker now checks the durable journal and pending mutation
  markers in the DataStore edit that changes the selection. A pending,
  processing or failed same-instance Focus event blocks the switch. An
  unreadable journal also blocks the switch and retains its original bytes.
  A terminal receipt still allows the existing selection flow to proceed.
- The isolated selection-guard APK was installed in user 0 without clearing
  data. The installed SHA-256 was BC11B7A65B8212FC588183455F01162CEEE8C220050EC140F845F5EC18A0FB43.
  Six Android suites passed 102 tests. The native picker changed widget 411
  from 4a539a62 to 5cba1dfe and widget 410 retained 4a539a62, as read back
  from DataStore. Blocking an outstanding operation was verified in a regression
  test. The physical test covered a clean selection.
- The same-instance warm workspace navigation and the exact-session handoff
  remain open. The latter must read the target by ID and retain the current
  local snapshot when durable queue evidence or a local edit prevents adoption.
  Automatic push, phone coverage, tablet resize, and a clean-start replay
  remain pending. The production release gate remains on hold.

### Focus session target transfer and repeated workspace launches

- The native picker distinguishes unconfirmed operations from an unavailable
  session list. Host 411 switched to 5cba1dfe while host 410 retained 4a539a62.
  The workspace link carried 5cba1dfe and the tablet loaded the local Web
  candidate main-VKDNZ4Z5.js. An existing Chrome tab held the Focus lease
  during one trial. The PWA did not confirm adoption of the selected session.
- The Web candidate reads the target by owner and exact ID and compares the
  outgoing snapshot with committed cloud state. Queue evidence and the local
  snapshot are checked again before adoption. Four suites passed 178 tests.
- With earlier test workspace tasks closed, a warm host 411 tap restored the
  old bootstrap task. A single-instance native entry opened the workspace on
  the first trial and failed repeat-tap verification. That experiment stayed
  in the isolated build directory. The tablet was returned to the handoff
  candidate, SHA-256 5ED4DB73A05CC31A4D4948F2B34C2B0D50BC36DC3202F6B14C3B5271FE11C59C.
  Both widgets survived. Device port 3020 is mapped to host port 13026.
- Warm navigation, physical Focus adoption, automatic push, resize coverage,
  clean-start replay and release remain open.

### Tablet widget workspace task replay

- Package-scoped hierarchy bounds identified hosts 410 and 411 before each
  tap. Fixed-coordinate trials that opened another installed NanoFlow package
  were excluded. A separate transition that finished on Chrome handoff did
  reach the selected URL three times but added one Chrome task per tap.
- The widget click now targets a private activity with its own single-task
  affinity. The pinned browser helper would normally finish on a warm restart.
  The widget entry tracks browser handoff itself and finishes when returning
  without a new widget intent. The desktop launcher keeps its existing entry.
- The test APK hash was 894C00877F8382967EFCA14A27B84CECD54BF49A383FDECB1B2B0408336C3BAF.
  On HyperOS, three taps of 411 reused task 2620 after its first launch. Three
  alternating taps of 410, 411 and 410 delivered new native intents into task
  2620. Chrome's link changed from 4a539a62 to 5cba1dfe and back, with no growth
  in the observed recent-task set after the first launch. Back returned to the
  launcher. A tap after Back opened a workspace with 5cba1dfe again.
- The final native-target regression and launcher/bootstrap suites passed
  43 tests. The updated source contracts passed 20 tests. The new entry is
  present in the candidate worktree and installed on the test tablet.
- The two database sessions were open and had different designated main
  tasks. After opening the 411 link, the Web UI still displayed the main task
  of 4a539a62 even though Android delivered 5cba1dfe. The native handoff passed
  the observed repeat-tap case. PWA adoption, fresh binding on this exact APK,
  automatic refresh, device adaptation and release remain open.

### Focus target adoption, wait sync, and offline replay physical acceptance

- The exact worktree `C:\Users\MI\.codex\worktrees\widget-bind-main-integration-2b4b4f88` remained at HEAD `2b4b4f88587cad1075d4c8d196e785a8adb81a32`. The adoption path now releases a document-owned Focus lease and stops its heartbeat on `pagehide`, revalidates a real lease and restarts the heartbeat on `pageshow`, waits through restoration/queue readiness and the bounded leadership window, and confirms the outgoing committed snapshot with an acknowledgement revision aligned before comparing business fingerprints. The normalization covers only legacy admission-time reconstruction and the `hasFirstBatchSelected` alias; ordering, alias, and older-revision changes remain rejections.
- On the physical tablet `a472af56` (user 0), local candidates served by the device reverse mapping delivered links for `5cba1dfe-bfd6-4324-a716-b1eb08519e8e` and `4a539a62-62f3-4e27-99bf-305048a28a49`. One native task (`2623`) alternated 411 -> 410 -> 411 without adding a task, and the PWA changed between the two sessions' distinct waiting/backup sets (5cba: wait 1 / backup 1; 4a53: wait 2 / backup 0). After the heartbeat-stop change, candidate `web-focus-heartbeat-1415/browser/main-R624CLBS.js` repeated the same 411 -> 410 -> 411 handoff and IndexedDB confirmed the active session and lease tab changed each time. This closes the prior exact-session handoff defect on the candidate Web build.
- A widget action for wait 5 minutes produced `widget_focus_wait_success`; the durable replay worker retried and then succeeded, the cloud row contained `suspended_waiting` with the matching start/deadline, the PWA displayed the live countdown, and after expiry the reopened PWA showed `wait_finished` for both waiting tasks. Restoring B from the PWA changed the cloud row to B `focusing` and the widget automatically refreshed B back to slot 1 while retaining C/A.
- With Wi-Fi and mobile data disabled, selecting C on widget 411 logged `widget_focus_promote_optimistic_applied`, failed submission with `transport-failed`, and left the WorkManager Focus replay worker in RETRY. After network restoration the same worker succeeded, the cloud row became C `focusing`/B `stalled`, and the widget refreshed to C slot 1. A subsequent PWA offline switch to B likewise replayed to the cloud and updated the widget; the PWA's local IndexedDB snapshot revision initially remained at the previous acknowledgement while the cloud revision advanced. The adoption acknowledgement alignment allowed the final 1415 round-trip to proceed, and the same session revision then advanced to `2026-12-27T05:49:22.071692+00:00` after the remote read.
- FCM is still blocked, not proven by these timers. For the isolated test package `app.nanoflow.widgetbindfresh`, the server binding had `supportsPush=false` and no push token. For the production package `app.nanoflow.twa`, Firebase initialization reached `firebaseinstallations.googleapis.com` but returned HTTP 400 `API_KEY_INVALID`; the worker recorded `widget_push_token_repair_skipped / token-fetch-deferred`, and recent `widget_notify_events` rows all settled as `skipped-no-devices`. No valid production `google-services.json` was found in the repository, local build outputs, or inspected cached APKs. Ego Lite opened the Firebase console for `nanoflow-prod` but stopped at the Google sign-in page because the browser profile has no authenticated session. Do not fabricate a key or treat manual/periodic refresh as push delivery.
- Verification for the four focused suites: 279 tests passed (leader 12, cloud sync 126, engine 113, entry intent 28). `npm run typecheck` and `git diff --check` exited 0 after the final heartbeat source change; `npm run build:dev` also exited 0 for the corrected public-client candidate. A full `npm test` attempt was blocked before those suites by the pre-existing secret scanner on the synthetic PEM literal in `supabase/functions/widget-notify/notify-window.contract.test.ts:50`.
- Sentry MCP scope `dde-tj/nanoflow` was queried for `widget` over 24 hours; no matching issues were returned. This is an observation gap, not proof that the release is error-free. Production release, valid Firebase client configuration, clean-device replay, phone/resize coverage, and a verified FCM delivery remain open.
### 2026-12-28 widget ledger readback

- Supabase returned 269 rows at 21:14:34 UTC. The six ordered digest pages matched `list_migrations` and the server aggregate `ddc7454a7d18d85ac74f714661e84b06`. The canonical identity SHA-256 is `28E59A1767CCEC5654D125D1EC299B2AB0EB0C53E1683632FD61706DB07C19DA`.
- The four previously unexplained server records are registered with SHA-256 checks and original statement bytes under `supabase/migrations/archive/remote-ledger-widget-20261228/`. The combined offline Focus revision and retry statement has its own server identity. The canonical migration files and the frozen 254-row snapshot retain their existing roles.
- With the fresh snapshot and the archive registry, the guard reports zero unexplained production rows and 103 unmatched local versions. Production still lacks the Focus notification projection, provider acceptance column and durable outbox. The live webhook matches the preimage for `20261225150000`. Production writes for this readback were zero.

### 小组件通知迁移的生产前置定义回放

- 生产只读查询确认 Focus 通知投影、回执列和推送队列尚待部署。生产 webhook 由 `postgres` 拥有，函数定义 SHA-256 为 `5cafd8c0995137cfd20d7c05947dfb5aca833edafb124e5029fd7620b3f9376d`。
- 在自有隔离数据库中恢复该哈希对应的 webhook 和缺少三个组件的前置状态。缺少回执列时尝试激活队列，迁移按预期拒绝。依序运行 `20261225150000`、`20261228050000`、`20261228055000` 后，投影和回执列就绪，队列和调度尚未启用。应用 `20261228060000` 后，队列就绪，活动调度恰好一条。
- 预估时长变化和推送队列 SQL 回归通过，覆盖限流、补传时机和单次直投。任务容器已停止，运行数据留存。
- 对生产组合迁移 `20261226035127` 的归档后置定义做了只读复核。七个函数、Focus 更新触发器和三条策略与归档哈希和定义一致。该组合记录覆盖两个本地阶段的发布历史，通用迁移门禁仍按原有映射判定。
- 以上回放使用合成数据库。生产写入为 0。正式部署还需按运维手册在回执列迁移与队列激活之间部署匹配的 Edge，并进行真机推送验收。
