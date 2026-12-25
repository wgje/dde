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
  - vercel.json
  - .github/workflows/vercel-prebuilt-recovery.yml
---

# Operations and Security

## Sentry coverage and budget

Production uses `sampleRate: 1` for error events, bounded offline diagnostic storage, and a 5% transaction trace sample. `captureMessage` events explicitly enable `attachStacktrace` so caught sync decisions retain a source-mappable call site; operational logs and Application Metrics remain allow-listed and budgeted. Sentry DSN validation is performed in CI, private sourcemaps upload before a production deployment, and sourcemaps are rejected from the public artifact. An empty Sentry search is not proof of no error: check dropped-event outcomes and client-side filters.

A module fetch failure that reaches the terminal startup screen keeps its Sentry error event under the normal event budget. The startup entry supplies its fatal recovery classification. Automatically recovered imports and unclassified asset-load noise continue through the existing filter.

Application Metrics require `@sentry/angular >= 10.25.0`; the lockfile currently resolves 10.57.0 and uses the existing `Sentry.init()` lifecycle. Metric names, types, units, value bounds, and low-cardinality attributes are defined in `src/services/sentry-metrics-policy.ts`. `beforeSendMetric` drops unregistered names and type/unit mismatches and strips enriched `user.*`, Replay IDs, tokens, task identifiers, and arbitrary attributes. SDK-created metrics are best-effort: pre-initialization calls are capped at 50, failures never affect business operations, and an empty `search_metrics` result is a coverage observation rather than proof that no metric was produced.

NanoFlow's cloud features rely on Supabase and static frontend deployment. Security and recoverability are part of the core architecture.

## Deployment

Recommended deployment target:

- Cloudflare Pages Direct Upload through GitHub Actions

Supported or fallback targets:

- Vercel
- Netlify
- Railway

Vercel Git-triggered deployments are paused in `vercel.json` with
`git.deploymentEnabled: false`. This disables automatic deployments for all
branches through the Vercel Git integration; it does not remove the project or
disable manual releases. Manual Vercel CLI deployments, Dashboard deployments,
and the guarded `.github/workflows/vercel-prebuilt-recovery.yml` workflow remain
available. The recovery workflow only deploys after a manual dispatch with
`deploy=true` and `confirm=DEPLOY_VERCEL_PREBUILT`, then uses
`vercel deploy --prebuilt --prod`.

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

Sentry is lazy-loaded. Do not eagerly load monitoring in the startup critical path.

Application Metrics reuse that lazy loader. Web Vitals send allowlisted `browser.web_vitals.*` distributions with rating/synthetic attributes, while lifecycle recovery sends bounded duration distributions and a per-ticket fast-path counter. Transport remains best-effort and metrics never gate persistence, sync, or recovery.

Use categorized logging and breadcrumbs for:

- sync transitions
- cloud load failures
- conflict handling
- IndexedDB integrity failures
- permission denied isolation
- recovery events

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
