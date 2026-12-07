# PWA update-delivery investigation — 2026-12-05

## Objective and scope

Apply new deployments without asking users to clear browser data. Preserve offline
working state, original entity IDs, IndexedDB, auth identity, queued actions and
export/replay evidence. Candidate changes are in `D:/Code/dde`, not the separate
`D:/Code/dde-review-20261205` database candidate. Existing dirty work is preserved.

## Confirmed local defects (RED before repair)

1. `checkForUpdate()` returning true only logged; absent ready broadcasts produced
   no action. Regression failed with zero `markVersionReady`/toast calls.
2. An unresolved worker check held `swUpdateCheckInFlight=true` indefinitely.
   Regression failed after 30 seconds; subsequent checks could never start.
3. An unresolved `activateUpdate()` held the refresh action forever. Regression
   failed with zero navigation calls after 10 seconds.
4. A dismissed or evicted ready toast left `versionReloadState=prompted`, preventing
   another action on resume. Regression expected two prompts but received one.
5. Ordinary version changes called force-clear, discarding app caches and
   unregistering service workers unnecessarily. The non-destructive reload test
   failed before the coordinator was separated from that recovery path.

## Fix boundaries

Ready acknowledgements/events share the existing state gate; missing toast actions
are reoffered on an eligible foreground check. Worker check/activation waits are
bounded at 30s/10s with late-completion and lifecycle-generation protection. Normal
manual deployment updates reload without cache deletion; automatic exception
recovery remains separate and unchanged. No forced reload while editing was added.

## Live read-only observation

Cloudflare MCP project readback on 2026-12-05 identified canonical environment
`production`, deployment URL `https://5c9c07e2.nanoflow.pages.dev`, successful deploy
stage and source SHA `1b188d2e6d84f40e1849353e0348f0c5b9364129`. Public `/version.json`
returned the same SHA. `/index.html`, `/version.json`, `/ngsw.json`, `/sw-composed.js`
and `/ngsw-worker.js` all returned HTTP 200 and `no-store, must-revalidate, no-cache`.
This observation does not establish historical cache state or every CDN POP.

A new Ego Lite task space observed the public entry `/main-XXZJ4UYX.js`; at that
instant it had no controller/registrations. This was not the affected user's
installed PWA and cannot prove its upgrade. The task space was finished; no user
tabs or site data were cleared. Ego reported an available upgrade; it was not run.

## Verification

- Individual defects were demonstrated by focused failing tests before each fix.
- Final combined lifecycle/coordinator/orchestrator/timing/cache-helper and real
  preview/installed-version tests: 8 files, 133 passed.
- Typecheck and targeted ESLint passed. Demo preview guard passed (183 scenarios);
  Context7 coupled-change guard and scoped diff check passed. No production release
  has occurred for this candidate.
- Development preview uses real ToastContainer with in-memory results only; it is
  not a real deployment/worker switch acceptance test.

## Preview links (start the existing dev server first)

- Before: `http://localhost:4200/#/dev-preview/feedback/update-ready`
- Result only: `http://localhost:4200/#/dev-preview/feedback/update-applied`
- Click the existing refresh action in the before fixture: only its ephemeral
  result changes; opening the result URL executes no action.

## Missed ready event recovery

A separate RED service regression reproduced a ready event lost before lazy
subscription: `NO_NEW_VERSION_DETECTED` produced no prompt even when an installed
different shell was verified. The service now verifies a bypassed/no-store manifest
against the exact worker event SHA-1 fingerprint and compares its hashed main entry
to the loaded same-origin entry. A manifest merely available on the server is not
treated as installed. The probe is bounded at five seconds, single-flight, quiet
when unchanged/unknown/offline, and fenced across teardown. Tests cover the lost
broadcast, exact fingerprint, newer-but-not-installed server response, same shell,
missing identity, duplicate events and stale completion. No business reads/writes.

## Additional diagnostics regression

A throwing breadcrumb sink could skip navigation, while a throwing warning sink
could skip prompt reset. A RED regression demonstrated the first; diagnostics are
now contained, preserving navigation and retry/reset. This is not a worker switch
or data-persistence acceptance test.

## Open acceptance gates

- Controlled old-build -> new-build service-worker upgrade, including long-lived
  tabs, multi-tab, offline/online and a pending unsynced edit, with before/after IDs
  and queue evidence. No phone upgrade has been observed this turn.
- Full build/release CI and deployment SHA/byte readback for this candidate.
- Already-running old clients cannot execute code that has not yet reached them;
  source repair alone is not retroactive phone recovery.

`productionProof=false`; `productionWrites=0`; `NO_RELEASE`.
