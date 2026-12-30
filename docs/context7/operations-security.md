---
title: Operations and Security
status: canonical
audience: ai-agent, maintainer, operator
last_verified: 2026-12-25
source_paths:
  - .env.template
  - supabase/migrations/
  - supabase/functions/
  - scripts/contracts/check-secrets.cjs
  - src/services/sentry-lazy-loader.service.ts
  - src/services/sentry-metrics-policy.ts
  - src/services/web-vitals.service.ts
  - scripts/prepare-sentry-artifacts.cjs
  - scripts/check-deployed-sentry-assets.cjs
  - scripts/verify-sentry-release-quality.cjs
  - scripts/smoke/sentry-release-acceptance.cjs
  - .github/workflows/deploy-cloudflare-pages.yml
---

# Operations and Security

## Sentry coverage and budget

The daily Sentry Real-user Performance workflow reads seven complete UTC days of production Web Vitals with the read-only credential. It publishes the sample counts, coverage verdict, and per-day percentiles with confidence in an Actions artifact. Release acceptance still runs separately on each production deployment.

Production uses `sampleRate: 1` for error events and bounded offline diagnostic storage. Tracing uses streamed spans (`traceLifecycle: 'stream'`) with flow-specific `tracesSampler` values: page load/navigation 50%, recovery/retry/manual sync 100%, Supabase/API requests 25%, ordinary work 5%, and static resources excluded. `SentryLazyLoaderService.traceOperation()` creates root-capable spans. Resume and manually triggered retry rounds start independent traces through the SDK's `startNewTrace` API to clear prior browser propagation and sampling decisions. Resume starts a dedicated `app.resume` trace and records `app.resume.interaction_ready` as a child when the session gate permits recovery. Streamed spans are sanitized through `withStreamedSpan`. Span names normalize Supabase routes and remove identifiers, query values, and payloads. A successful trace search must still check `no_parent_span` and other dropped-event reasons; `sample_rate`, `before_send`, `event_processor`, `network_error`, and Sentry's intentional default health-check `filtered-transaction` are the allowed reasons. An empty Sentry search is not proof of no error.

Production builds inject Debug IDs, stage JavaScript plus private Source Maps outside the public tree, remove all public `.map` files, refresh the service-worker manifest, and write `.tmp/sentry-artifacts.receipt.json`. Runtime `Sentry.init()` binds the same release and deployment `dist` that private map upload uses. CI verifies that receipt before deployment, verifies public JavaScript Debug IDs and full-file SHA-256 values after deployment, attaches local commits and private maps to the exact release/dist, records the deployment, and finalizes the release only after deployment exists. A CDN that ignores `Range` may return full JavaScript only after a bounded read and exact receipt SHA-256 match; if the CDN honors `Range`, CI checks the Debug ID tail and still reads one bounded full body for SHA verification. The application captures only the allow-listed release-probe parameters before Angular router initialization normalizes the URL, then waits up to 60 seconds for lazy Sentry initialization and an explicit probe-captured marker. Its acceptance root uses `forceTransaction: true`, `parentSpan: null`, and a sampler rule that returns `1` directly so it creates an independent sampled trace even when the enclosing page-load trace is unsampled. The controlled browser acceptance probe performs 20 production page loads, and `verify-sentry-release-quality.cjs` requires source-mapped TypeScript frames, linked cause, root/child Span correlation, structured log and metric correlation, at least 20 samples tagged as synthetic for each core Web Vital from Sentry's high-confidence aggregate counts, P50/P95/P99 summaries with their reported confidence, dropped-event policy, and alert dispatch. Any missing evidence fails the release gate. Each production run saves a separate real-user Web Vitals report using the preceding seven complete UTC days. It records sample counts, P50/P95/P99, and Sentry confidence for the cohort with the synthetic flag set to false. All four metrics require a high-confidence count of at least 20 per day and fewer than 1% low-confidence populated days. The report records insufficient coverage explicitly and the workflow emits a warning. The synthetic release receipt records delivery of the probe to Sentry. The workflow binds the synthetic issue fingerprint and telemetry readback to the release and workflow attempt so a rerun can trigger and verify its own issue alert.

The production acceptance job can use a project-authorized read credential in the GitHub Actions secret `SENTRY_RELEASE_READ_TOKEN` for error events, traces, logs, metrics, drop statistics and alert evidence. Release attribution continues to use `SENTRY_AUTH_TOKEN` when present, and private Source Map upload and release writes only use `SENTRY_AUTH_TOKEN`. If the dedicated credential is absent, existing installations use `SENTRY_AUTH_TOKEN` for all checks. A 401 or 403 from the configured read credential fails verification immediately without switching credentials or publishing a success receipt. Grant only the Sentry read permissions required by the queried endpoints and ensure the integration can access the NanoFlow project. The verifier reads the custom fingerprint from the raw event JSON and validates its event ID and release against the source-mapped event. The verifier binds spans and logs to that event's trace. It requires the full deployment commit and uses the matching Sentry deploy's completion timestamp as the lower bound when checking alert activity and dropped-event buckets. A structured log without release or environment attributes can be correlated by its exact trace and message within the project. Present attributes must agree with the selected release and environment. The alert check reads the enabled organization workflow and verifies that its linked issue detectors belong to the configured project before using the workflow trigger timestamp and active email action. It uses the legacy project rule only when the workflow endpoint returns 404. The trigger timestamp measures workflow activity, not delivery to a specific inbox.
Sentry log search can lag span and metric ingestion even when the probe emitted the structured log with the correct trace. The release-quality verifier therefore polls for up to 10 minutes; this extends only the wait window and does not add probe volume or Sentry quota.

Pull request deployment runs cancel superseded commits, while main production deployment and acceptance runs remain serialized so a later merge cannot cancel an in-flight release verification. A module fetch failure that reaches the terminal startup screen keeps its Sentry error event under the normal event budget. The startup entry supplies its fatal recovery classification. Automatically recovered imports and unclassified asset-load noise continue through the existing filter.

Application Metrics and streamed spans require `@sentry/angular >= 10.66.0`; the lockfile pins 10.77.1 and uses the existing `Sentry.init()` lifecycle. Metric names, types, units, value bounds, and low-cardinality attributes are defined in `src/services/sentry-metrics-policy.ts`. Supported metric families are Web Vitals, resume recovery, `sync.round_duration_ms`, `sync.round_total`, and `operation.expected_state_total`. Controlled Playwright release sampling records Web Vitals with `synthetic: true` for release-to-release comparison while poor synthetic navigation metrics remain excluded from alert issues. `beforeSendMetric` drops unregistered names and type/unit mismatches and strips enriched `user.*`, Replay IDs, tokens, task identifiers, and arbitrary attributes. SDK-created metrics are best-effort: pre-initialization calls are capped at 50, failures never affect business operations, and an empty `search_metrics` result is a coverage observation rather than proof that no metric was produced.

Expected states such as remote-newer conflicts, stale skips, optimistic conflicts, rate limits, offline handling, cancellation, and retryable intermediate states call `captureExpectedState()`. They emit an allow-listed warning log and metric without creating an Issue. Pending sync reconciliation and poor Web Vitals thresholds are deduplicated warning logs, and filtered offline/cancellation exceptions are converted to the same expected-state telemetry in `beforeSend`. Uncaught errors, terminal persistence failures, final retry exhaustion, and resource-load failures remain error events. Error fingerprints contain only `nanoflow + surface + operation + exception class/error code + release family`, and raw `[object Object]` or identifier-bearing messages are rejected or redacted.

NanoFlow's cloud features rely on Supabase and static frontend deployment. Security and recoverability are part of the core architecture.

## Deployment

Recommended deployment target:

- Cloudflare Pages Direct Upload through GitHub Actions

Current production target:

- Cloudflare Pages

The legacy Vercel configuration keeps Git-triggered deployments disabled. Use Cloudflare Pages for production deployments and rollbacks.

Required frontend environment variables for cloud features:

- `NG_APP_SUPABASE_URL`
- `NG_APP_SUPABASE_ANON_KEY`

Optional frontend variables:

- `NG_APP_SENTRY_DSN`
- `NG_APP_GOJS_LICENSE_KEY`

## Supabase Setup

Required:

1. Supabase project
2. private Storage bucket named `attachments`
3. database schema, RLS policies, RPC functions, triggers, and indexes
4. frontend env vars for Supabase URL and anon key
5. Edge Function secrets for optional server-side integrations

Never put service-role keys or third-party API secrets into Angular source or public environment variables.

## Secrets

Use Supabase Secrets or deployment platform secrets for:

- `GROQ_API_KEY`
- FCM credentials
- service-role credentials
- backup/alert credentials

Frontend code may use only public anon keys intended for browser usage.

Conflict recovery is owner-fenced. A recovery operation captures the current
user and auth fence, reads remote evidence for that owner, and checks the fence
again before archiving or enqueueing a replacement. If the owner, session,
candidate identity, or durable payload changes, the operation stops while
preserving the original evidence.

## RLS and Data Isolation

All user data tables must enforce RLS.

Expected isolation:

- project rows by owner/user
- task rows by project ownership
- connection rows by project ownership
- black box and focus rows by user
- storage objects by user or project ownership

When changing schema or policies, verify data isolation with critical E2E tests where possible.

## Input and Rendering Safety

Rules:

- Validate user input at service or boundary layers.
- Sanitize Markdown rendering to prevent XSS.
- Validate uploaded file types and sizes.
- Keep virus scan metadata and scan paths in sync with attachment handling.

## Observability

Sentry loads after startup. The lazy loader initializes the Angular SDK and then binds its `TraceService` to the application Router so hash-route changes emit navigation traces.

Application Metrics reuse that lazy loader. Web Vitals send allowlisted `browser.web_vitals.*` distributions with rating/synthetic attributes, while lifecycle recovery sends bounded duration distributions and a per-ticket fast-path counter. Transport remains best-effort and metrics never gate persistence, sync, or recovery. The Chromium release probe waits for Web Vitals registration and a short quiet window after the latest LCP candidate before the first interaction, which ends LCP observation. A missing candidate fails the probe with the existing sample budget.

Use categorized logging and breadcrumbs for:

- sync transitions and retry rounds
- cloud load failures
- conflict handling, with expected conflicts recorded as structured logs rather than Issues
- IndexedDB integrity failures
- permission denied isolation
- recovery events

`captureException()` normalizes non-Error throws into real `Error` objects with readable messages, stacks, and redacted causes. When an existing Error has no usable stack, the reporter captures the current call stack and retains the original cause. It preserves allow-listed stable error codes as `errorCode` so fingerprints and Sentry filters do not depend on random IDs or object coercion.

Global error severity levels:

- `SILENT`
- `NOTIFY`
- `RECOVERABLE`
- `FATAL`

## Recovery and Backup

Inconclusive task reconciliation has a dedicated `sync_reconciliation_pending` event and operational log. Its tags/fingerprint are restricted to bounded phase, reason and receipt enums; inherited payloads, entity IDs, contexts and breadcrumbs are stripped. Expected owner/session/lease cancellation and offline reads stay local. The same diagnostic is reported at most once per ten minutes per page, independently of the shared bounded event/log budgets. SDK and quota drops must be checked separately; an empty issue search never establishes that all operations succeeded. Original queue evidence remains local and exportable regardless of telemetry suppression.

Explicit full/raw recovery export failures emit a bounded recovery_export_failure issue and operational log with mode, stage, category and allowlisted coverage reason only. The reporting boundary rechecks the captured owner/auth fence; normal cancellation stays local. Reports are limited to one example per category per ten minutes plus shared budgets, and strip inherited requests, exceptions, contexts, payloads and breadcrumbs. Telemetry failures cannot change export rejection or evidence availability.

Recovery paths:

- local IndexedDB persistence
- localStorage emergency fallback for failed IndexedDB writes
- JSON project export/import
- attachment ZIP export/import
- trash restore for deleted and archived tasks
- rejected-data isolation on permission denial
- optional desktop local backups

Do not remove recovery paths as part of cleanup unless an equivalent or stronger recovery path is already implemented and verified.

## Performance Gates

Performance verification includes:

- startup guard
- no-JIT guard
- launch artifact closure checks
- font subset contract
- Supabase-ready contract
- weak-network and resume Playwright tests

Primary command:

```bash
npm run perf:guard
```

See the non-Context7 runbook at `docs/perf-gate-runbook.md` for operational details.

## Storage quota cleanup telemetry boundary (2026-12-29 candidate)

Emergency storage cleanup removes only allowlisted safe cache keys and never reports a successful removal when the persistence API throws. The cleanup result carries `cleaned`, `freedBytes` and `failed`; a genuine persistence failure keeps the original exception, is aggregated once with stable storage tags/fingerprint, and leaves the unremoved data intact.

No safe candidate and a successful cleanup are expected operational states and remain local logs, not Sentry Issues. Reaching the critical quota threshold still sets the critical state, shows the user warning and records bounded local diagnostics, but does not create a synthetic issue. Expected-state telemetry must not consume Sentry quota or obscure real persistence failures; absence of a new issue is only absence of observation and does not prove storage health.
