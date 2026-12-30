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

Cloudflare Pages may serve the application shell for a missing bundle URL. Main, polyfills, chunk and stylesheet responses use HTTP no-store, including this fallback. Angular Service Worker handles offline assets in versioned Cache Storage. Release checks exercise missing bundle paths explicitly.

Normal manifest updates use the service worker lifecycle. The early origin gate keeps existing workers and offline caches on version changes and redirects. Offline lazy chunk failures keep the active workspace available.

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

The standalone bootstrap entry uses the callback protocol phase to show
「确认绑定账号」 with 「确认账号」 for owner-context and 「完成小组件绑定」
with 「返回桌面」 for register. After Android commits registration, the widget
renders the local preparation state before desktop return. The first cloud summary
continues in the background. The login revision stays stable across an
accepted same-login token refresh and a repeated sign-in event for the same token.
Sign-out, a new login or an account change invalidates an in-flight result.
An issued registration receipt establishes server settlement. The native callback,
persisted instance and first successful summary provide the remaining binding evidence.
The `widget-bootstrap/callback-pending`, `callback-register` and `callback-finished`
fixtures exercise this sequence in memory.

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

### Historical diagnostic evidence before PR138 (2026-12-15)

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

### Bounded complete-reader inspection candidate (2026-12-15)

The complete reader and raw evidence now share an owner/foreign/unknown classifier.
Whitespace-only owner values remain unknown and fail closed; trimming only tests
emptiness and never rewrites an owner. Foreign payloads are not traversed. Owner
rows use the existing iterative scanner before identity/canonical comparison.
Non-JSON-lossless values (including nonfinite numbers, Map/Set, typed arrays,
sparse arrays and non-whitelisted undefined), cycle, BigInt and node/depth/path
budget failures produce `RETRY_QUEUE_ROW_FATAL`
with a fixed fatal enum; a separate accumulator records fatal status before the
50-reason diagnostic cap, including a fatal diagnostic dropped or evicted by the
cap. The established Date and optional-undefined JSON contract is unchanged.
The candidate canonical comparison is now iterative and counts repeated shared
reference expansion against the same row budget. Date values use native prototype
methods for ISO/null comparison without invoking instance overrides; regression
fixtures distinguish Date/ISO equality from Date/object divergence and reject an
oversized shared DAG with a typed fatal result. Every owner row, including a single-source row, receives the canonical budget
precheck before merge; sparse canonical slots are null and count against the node
budget, while the complete reader rejects sparse source rows as non-restorable.
The focused reader/raw/download suite reports 140 passing tests; independent
review is still in progress and the
candidate is not released. Initial `getAll`/JSON parse volume, total rows and fences
remain separate unbounded boundaries.

PR138 is deployed as main `084274288a33acb743c8a90fde3f9301bb763c56` in
production deployment `d6e3cde3-4675-412b-9862-ec35e4a385d7` (five successful
stages). ADB v4 readback (17197 bytes, SHA256
`A2A2FE638FBDCD6F6CDE6D28808D76AB6B772F2960918487D9ABECE5223CC59A`)
confirmed both sources with two owner rows, no unsupported rows, and equal full
projections; the 13 device optional paths are explicitly normalized. A later
in-app Gate export v5 (10697 bytes, SHA256
`3C40F6E49F821E1D567327A81CF63225794690ED40E647823BC93BCA8A627F32`)
returned `retry-queue-export-divergence`: IDB still contained two unchanged rows,
while localStorage contained one and omitted its nonempty
`actionQueueSupersessions`. The exact writer has not been attributed. Preserve
both sources; missing/empty supersession evidence must not be normalized into
equality with a nonempty reservation list. Complete-package success and Native
ACTIVE remain unverified.

### Sidebar relogin reachability candidate (2026-12-15)

The expired-session sidebar action opens the existing login modal rather than
only setting an unconsumed relogin mode. Development-only real-component
`sidebar/expired` and `sidebar/relogin-result` fixtures isolate authentication
outputs in memory; direct result links render state without signing in. This
change does not close the sediment Gate or alter authentication validity checks.
The same candidate adds an expired/missing-session Gate login request through the
existing lightweight ModalService, raises both authentication-modal entry points
to UI_CONFIG.AUTH_MODAL_Z_INDEX (10050), and suppresses Gate mutation hotkeys while
requested or mounted modals exist. Root Ego development checks observed the login
input receiving the hit-test above a retained Gate, keys 1/2 leaving Gate state
unchanged, cancellation retaining the Gate, and the result fixture mounting the login modal directly (not a cancelled state) without
an authentication action. The focused Gate/modal suite reports 58 passing tests.
These are isolated development results, not real login or production acceptance;
preview providers for every real Gate mount must remain memory-only.

## 2026-12-15 当前收尾事实（未部署）

- 生产：PR138 commit `08427428` 仍为 Cloudflare fresh read 的 **5 stages success** 版本；当前分支未部署。
- ADB 只读 refetch：`D:/Tools/artemis-local/adb-direct-readback-20261215/formal-gate-raw-v5-adb-refetch-20261215.json`，10697 bytes，SHA256 `3C40F6E49F821E1D567327A81CF63225794690ED40E647823BC93BCA8A627F32`；user0；`cache/widget_evidence` 不存在为非权限路径缺失。不保存 payload、实体 ID 或凭据。
- 开发证据（root 最终统计）：contracts **157/1544 绿**、focused **10/469 绿**（含 quiescence 34）、root UI **8 files/120 绿**、tsc 绿、ESLint **0 errors/23 warnings**；tscr6 exit0、typecheck r7 exit0（session 75296）；preview guard final r4 ok=true/322/changedComponentCount=2；5633 preview boot lint exit0；不得据此宣称生产通过。
- ADB 复核（聚合）：设备在线；raw v5 10697 bytes，设备与电脑 SHA256 一致 `3C40F6…F32`；`run-as app` 可读 `files/datastore/nanoflow_widget.preferences_pb`（4985 bytes）；`cache/widget_evidence` 不存在；Chrome `run-as` = `package not debuggable`。不含私密 payload。
- exact-root doctor：exit0、ok=true、pendingHostRestart=false、0 active leases。
- 实机登录续验：ARTEMIS trace `ad8c35dd-0a4b-4ca6-add2-1c496bc95114` 为 **cancelled**；仅观察到 before 态与登录 modal，点击 email 后 modal 消失（原因未归因，可能为 HMR/Vite 重载），输入、取消、result 未完成，stderr 未生成。设备端登录链路未验收。
- Native 数据仓：`native-widget-preferences-adb-refetch-20261215.pb`，4985 bytes，SHA256 `9821C199EBC11EE28DD601ECFA686B0C0AFE5FF28232B5F3344CB2E41744AF9F`，`phase=EMPTY`；`cache/widget_evidence` 目录不存在为非权限路径缺失，不是权限拒绝。
- v5 双源差异：IDB 2 行 / LS 1 行；唯一匹配行在 LS 侧缺少非空 `actionQueueSupersessions`，另一条 IDB 行在 LS 无对应记录；writer 未归因，两份保留，不归一化、不选边覆盖。
- 已知风险：canonical 递归挂起（127 调用）、单设备延迟 **UNKNOWN**、Native **ACTIVE 未证**（`phase=EMPTY`）、设备端登录未验收。
- Reserve/fallback 修复（已 RED→GREEN、冻结，未部署）：`saveToLocalStorage` 要求受影响 ID 先在 IDB 确认（affected IDs 确认集，不是删除意图），未确认时返回 false 并保留原 LS 证据；`retry-queue.service.ts` 传入该集合（31986/3F9B731B）；storage focused 240 绿、typecheck 绿。
- 实机第 5 步复测（watch/HMR/live-reload 关闭）：trace `7c2068fc…` 点击 email 后 hierarchy 只剩 Gate、无 modal，未改 URL、27 tabs，input/cancel/result 未完成；notes pending，root forced stop 后 cancelled，stderr 未生成，原因未归因；未把失败归因于工具坐标。候选修复仅把 fixture 的 login wrapper 移出 transform/overflow 并补回归；pointer 事件假说不作根因。
- restore fence 时序（只读证明）：restore 前已注册 writer 会被 drain 等待完成；哨兵期间新 `addDurably` 抛 `LocalBackupUiRestoreWriterPausedError`，不是 false；显式 false 仅出现在 owner/epoch 变更路径，调用方表现为同步错误或 `success:false`，非静默丢弃。
- 冻结快照：base `AD87480557C174C6B0EBFE89D849EAB2C97698CB7E55163DBCBBACB67E24C5E4`，restore spec `6779C661188BB91E6EC61BC4362C68BF0FB3E5904031B5C9D3EAB01A6A02A8E5`，8/8 绿。P1/P2/P3 由 advance 前置、owner+type identity、owner 切换/ABA/排队用例与 workspace-shell reload 链路覆盖；null-preimage 保留为防御。
- Boot 修复（candidate，未部署）：`markBoot` 在 `afterNextRender` 之后发布（当前页 `478855..`）；真实 `index.html` 脚本以 vm fake-25s 对照测试：ready 不跳转、未 ready 跳转，绿。
- root Ego 34（`performance.timeOrigin 1797294239040.2`）：19.6s modal/input（preview@example.invalid）；84.7s 同 origin、modal 在、text 相同且 bootready；取消一次后 modal=false、Gate=true，timeOrigin 不变。
- 平板 root ADB（`-d0`）：登录 tap `(1387,1369)` → modal；email tap `(1515,901)` + synthetic input 后 modal 保持 >60s；注入文字错序，精确输入 NOTPASS，focus/text presence 稳定；取消 tap `(1308,1215)` 一次 → modal 消失，Gate 1/3 相同，URL/tab 不变，无业务动作。不宣称生产登录或 Native ACTIVE。
- 收敛（CURRENT，未部署）：testdeploy 重试 5094 files/0 violations/exit0；contracts r5 157/1544 exit0；矩阵 r2 exit1（browser 209 files 10 segments 全过、node 1086 仅前 4 segments、shared 04 两失败→42 segments skip），不得称全矩阵通过。
- 修复与风险：runner 805>800 已压至 800、boundary 3/3 green；storage identity fixture 改 `createdAt` 后 integration 8 green；`beforeunload` 年龄过滤未确认（归档证据真实丢失风险），pr133 本批根修、node 待 freeze 重跑；auth 最终不调用 `startRelogin`，只 `authCoord.authError.set(null)`（37 绿）；storage 的 RED 操作 `git checkout` 覆盖未提交改动，root 已存 47 dirty 到 `tmp/root-candidate-safety-20261215`（设备/用户数据未动），正从 06:37 TEMP + session diff 重建，重建 bytes 非原字节、不得标原 hash 相同；typecheck r8 OOM exit134 保留，r9 4GB exit0 但执行中切版，freeze 后重跑；生产 d6e3cde3/08427428 5 success，候选未部署。

## Android widget completion retry boundary (2026-12-29 candidate)

A thrown widget bootstrap completion is treated as transient only while the captured owner, initialized session, generation and exact durable pending request remain current. The shell may retry with bounded exponential backoff from 1 second up to 30 seconds for at most six attempts; each retry rechecks all identity/request fences before dispatch.

A new pending request, owner/session change, teardown or stale generation cancels the timer without deleting the durable ticket. A later explicit failure clears the transient retry banner instead of leaving a stale “正在自动重试” message. Exhaustion leaves the original request available for reload recovery and reports a refresh action; it never converts transport failure into a successful binding or removes the ticket.
