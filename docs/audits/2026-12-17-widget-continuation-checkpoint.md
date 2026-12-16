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

PR #149 head `171aa9be183df87f74ccadd2e9e7b2a43a481481` passed three checks after the startup handbook omission was corrected, then merged as `497300891c7defb8c631674bdcb3df5f482ab567`. Production dispatch `49911238547` is queued/running; this is not a deployment-success receipt.

## Integrated native candidate

Candidate source `8d1fe910a120c70d1c45f7c814a07d96b767632b` includes persisted owner-continuation checks and cache-only repaint guarded against owner/binding changes. Full native validation: 52 suites, 494 tests, zero failures/errors/skips; assembleDebug and lintDebug passed. Background WorkManager finalizer stack traces remain in the raw build log, so this does not claim warning-free runtime. APK SHA-256 `8f40e733ede7bfbc5447b3cf644eb1ff6fcc47cf04064230b887f64407ae4bd0`; not yet installed or accepted on-device at this checkpoint.

Direct Supabase project and deployed-function reads confirmed ticket v3 ACTIVE and five source files byte-identical to candidate Git blobs. The separate [source readback](2026-12-17-widget-ticket-v3-source-readback.json) supplements the historical v2 receipt without rewriting it; source parity is not authenticated business acceptance.

## Remaining acceptance

Android continuation, cache-only repaint, authenticated summary, durable offline replay, resize/animation and cross-device latency need their own current-build evidence. Conflict fallback/backup and command-store preflight findings remain separate implementation tasks. This checkpoint does not claim full production proof.
