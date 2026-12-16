# Widget continuation checkpoint (2026-12-17)

This checkpoint separates published frontend, local candidate tests and physical-device results. Overall business acceptance remains HOLD.

## Verified publication

- PR #147 head `ad0694002b841b5d75dbc07129b70ebdc5291290`: three checks succeeded; the workflow deploy step was skipped for the PR. The patch only increases the bounded fresh-init coverage hook budget from 30 to 90 seconds.
- Production dispatch run `49895986073`, commit `75323ff708f7e1e16f855ff5e8314d9d3c1786c4`: test job, build, quality guards, actual deployment, edge health and header smoke all succeeded.
- Cloudflare canonical deployment readback: `34d40399-b639-4f55-ad63-35d43ba5782c`, same commit, deploy success.
- Cloudflare Git production auto-deploy was changed from true to false and read back; preview deployment setting remains `all`. This preserves the explicit workflow deployment path and does not upgrade business acceptance.

## Device and model evidence

- Main space user 0, serial `a472af56`, Android 16. Helper v6 / protocol 2, screenshot/hierarchy, scrcpy and FFmpeg passed ARTEMIS diagnosis. Installed NanoFlow reports version 0.1.2 / code 3, debuggable; this version label alone does not identify candidate bytes.
- Read-only Pro trace `7782cbf4-0006-4616-907a-55e507cfdacf` completed. Its stdout records ten calls using `custom:ccs-p0573b3/deepseek-v4.1-flash-1214`; no Sol route appears in that usage record. Screenshot and hierarchy observation succeeded. This proves this probe, not every future task or general model capability.
- Single-click trace `964be3f8-5fdc-4075-8ab6-00ba729c9052` completed with one click on Return to widget. The page remained in Chrome CustomTab at the initialization dialog; no home-screen or ACTIVE/summary success was established. Native navigation included owner-context, which may be an intermediate protocol phase and is not itself proof of the failing component.
- The trace reports observation times spanning roughly 59 seconds despite a requested 15-second window. Do not infer precise latency or fluidity. Its checker passes describe the bounded experiment and reporting, not successful widget binding. Raw trace/notes stay outside the business repository.
- Subsequent read-only ADB `run-as` preimage capture saved DataStore (5,172 bytes; SHA-256 `dc06c14823839690005a9109a5081b63196946723ce55062f80ab09a21858e71`) and native secure preferences (1,908 bytes; SHA-256 `ce374ff187dba11ab590d59217f14121f048482161b02b6ba079c537c064ac7e`) outside the repository. The instance 326 pending owner-context expired at epoch milliseconds `1797390426765`; its retained previous register attempt expired at `1797389181321`. Both predate the experiment. A fresh instance and ticket are required before attributing failure to the current implementation. No stored secret or raw preference value is included here.

## Local ticket renewal regression

Same-nonce requests with a changed opaque ticket or ticket ID previously published the obsolete callback and stalled the renewed request. Two deferred-completion regressions failed on that symptom before the fix. Ticket identity is now compared at publication, follow-up scheduling and gesture-wait deduplication. Focused controller coverage passed 38 tests. No schema, live queue, auth.users, browser state or business data was changed by this Web fix.

PR #149 head `171aa9be183df87f74ccadd2e9e7b2a43a481481` passed three checks after the startup handbook omission was corrected, then merged as `497300891c7defb8c631674bdcb3df5f482ab567`. Production dispatch `49911238547` passed tests, actual deployment, edge health and header smoke. Direct Cloudflare readback confirmed canonical production deployment `12f10a5c-8632-4b5c-b7b3-83b83f0ad7b8` at that commit; public `/version.json` matched it. Git production auto-deploy remains disabled. This establishes frontend publication, not authenticated widget/business acceptance.

## Integrated native candidate

Candidate source `8d1fe910a120c70d1c45f7c814a07d96b767632b` includes persisted owner-continuation checks and cache-only repaint guarded against owner/binding changes. Full native validation: 52 suites, 494 tests, zero failures/errors/skips; assembleDebug and lintDebug passed. Background WorkManager finalizer stack traces remain in the raw build log, so this does not claim warning-free runtime. APK SHA-256 `8f40e733ede7bfbc5447b3cf644eb1ff6fcc47cf04064230b887f64407ae4bd0`; not yet installed or accepted on-device at this checkpoint.

Independent review then found a same-generation authoritative/cache render ordering and late signature-write gap. The 494-test result predates its repair and must not be used to release an unresolved candidate. The Android worker is implementing that follow-up.

Direct Supabase project and deployed-function reads confirmed ticket v3 ACTIVE and five source files byte-identical to candidate Git blobs. The separate [source readback](2026-12-17-widget-ticket-v3-source-readback.json) supplements the historical v2 receipt without rewriting it; source parity is not authenticated business acceptance.

## Backup and tooling integration

Read-only owner-wide conflict export, fallback evidence retention, and command-store restore preflight were integrated. Nineteen suites / 591 tests passed, followed by a detached-input RED-to-GREEN regression: mutation during asynchronous preflight must not enter the journaled payload. Four related suites / 79 tests and typecheck passed after freezing input before the first await. Cross-tab fallback cleanup is under additional review.

ARTEMIS trace `0041af93-8109-4cfc-88a9-457c248885b3` reached the Android widget picker but failed on an operator LLM call timeout after 180 seconds; it did not establish component creation or binding. Its chunk-capsule memory path separately used a hardcoded Google default and repeatedly failed for missing Gemini credentials. The local tool patch routes implicit capsule defaults through the configured summarizer role, preserving explicit overrides and fail-closed route errors; 96 focused tool tests passed. Patch SHA-256 `af3727bfb7bb574d0c37876253f67e5d98c67ebd6a2234a06b7f164a8dcf2984`. New Pro task `3ea90a9e-40dd-441e-a641-d3a66dd2e08d` is running from the retained picker. Tool tests are not live business proof or a guarantee against upstream timeout/429.

## Remaining acceptance

### Resumed current-state evidence

- Creation trace `3ea90a9e-40dd-441e-a641-d3a66dd2e08d` completed with eight checks passed and created official widget instance 343 (host com.miui.home, user 0); existing instances were retained. Creation is distinct from binding. Its capsule path had no observed errors, but two planner-validation attempts still selected an unconfigured Google model.
- The unified ARTEMIS configuration expander omitted the two optional judge roles. A separate local patch now applies an explicit default and node overrides to planner_validation and validator_pixel_safety_net while retaining factory defaults when neither is configured. Regression: five failures / one pass before, six passes after. Capsule plus judge tests: ten passed; the local launcher route test passed. The broader configuration suite retained seven Google-credential setup failures (36 passed), so it is not an all-green tool-suite claim.
- Fresh process configuration reads resolve both judges and their fallbacks to custom DeepSeek 1214. Read-only Pro trace `c160196c-115b-4e6b-b8bd-270ed8b25742` completed with three checks passed, zero failures/inconclusive/unchecked; session usage records all 15 calls as custom:ccs-p0573b3/deepseek-v4.1-flash-1214. Its stdout contains no observed Google credential error; no stderr file was generated. There were no UI actions or business writes. The widget still displayed “Widget 尚未连接”. This short observation does not cover the pixel judge action path or long-session capsule execution.
- CC-Switch read-only configuration confirms provider ID 0573b322-52c1-4bec-b768-8ec68655b5bb, name 永久, configured model deepseek-v4.1-flash-1214. Worker effective runtime settings remain UNVERIFIED without authoritative per-turn settings; this readback does not replace them.
- Integrated conflict follow-up `953ff860` retains automatic-promotion fallback mirrors and skips unchanged durable writes. Three integration suites / 103 tests passed. Explicit settlement cleanup still requires its separate concurrent-writer fix; it must not be treated as closed merely because automatic promotion is safe.

Android continuation, cache-only repaint, authenticated summary, durable offline replay, resize/animation and cross-device latency need their own current-build evidence. Conflict fallback/backup and command-store preflight findings remain separate implementation tasks. This checkpoint does not claim full production proof.
