---
title: Edge Functions API Reference
status: canonical
audience: ai-agent, maintainer, operator
last_verified: 2026-12-16
source_paths:
  - supabase/functions/
  - src/config/focus.config.ts
  - supabase/functions/_shared/backup-utils.ts
---

# Edge Functions API Reference

## Functions

| Function | Public purpose | Secret boundary |
| --- | --- | --- |
| `transcribe` | speech-to-text proxy | `GROQ_API_KEY` |
| `virus-scan` | file scan workflow | scanner credentials if configured |
| `cleanup-attachments` | stale attachment cleanup | service-side access |
| `widget-register` | Widget device registration and rotation through the atomic `apply_widget_register_binding` RPC | user auth |
| `widget-uninstall` | Retire one Android widget instance | widget bearer and current device binding |
| `widget-summary` | widget summary read | user auth |
| `widget-notify` | widget refresh notification | FCM credentials |
| `widget-black-box-action` | Black Box widget actions | user auth |
| `widget-focus-action` | Focus widget actions | user auth |

## Transcription Config

| Field | Value |
| --- | --- |
| model | `whisper-large-v3` |
| language | `zh` |
| daily quota | `50` |
| max file size | 25 MB |
| function name | `transcribe` |

## Virus Scan Actions

`virus-scan` sets `verify_jwt = false` in `supabase/config.toml` so the function can accept both user requests and the internal cron request. This disables gateway JWT enforcement only; the function self-verifies every supported request path.

### User Actions

The user actions are `health`, `scan`, `status`, `verify-hash`, and `rescan`. They require `Authorization: Bearer <user-jwt>`. The function passes the token to `auth.getUser()`, rejects invalid or missing tokens, and scopes scan records by the verified `user_id`.

`rescan` performs a real re-scan, not a status-only stub:

1. Verify the caller owns the `attachment_scans` record for `fileId`, then mark it `scanning`.
2. Locate the stored object through `tasks.attachments` JSONB (`scanMetadata.fileId`) and download it from the private `attachments` bucket via the service-role client (`userId/projectId/taskId/attachmentId.ext`).
3. Run the same ClamAV scan as upload scanning and update the existing scan record (never insert a second row for the same `fileId`).

Failure paths are structured and fail-closed: missing attachment or storage object returns 404 `{ error: 'File not found in storage' }`, download failure returns 502, scanner failure returns the standard scan-failure shape with `status: 'failed'`; each failure also converges the scan record from `scanning` to `failed`.

### Internal Rescan Cron

`rescan-due` is an internal service-to-service action, not a user action. It does not accept a user JWT as its authorization boundary. The caller must send `x-virus-rescan-secret`, and the function self-verifies that header against the `VIRUS_RESCAN_CRON_SECRET` Edge Function secret before claiming due rows with the service-role RPC.

Configure the Edge Function secret with `supabase secrets set VIRUS_RESCAN_CRON_SECRET=<random-secret>`. The `virus_scan_cron_secret` value stored in Supabase Vault for `scripts/virus-rescan-cron-setup.sql` must contain the same secret. Do not expose either value to browser clients.

## Edge Function Rules

- Validate inputs.
- Check auth for user data.
- Never return secrets.
- Preserve CORS for browser calls.
- Use structured errors.


## Widget bootstrap ticket issue latency (2026-12-14 candidate)

`widget-bootstrap-ticket` issues and redeems short-lived bootstrap tickets; ticket success alone does not prove widget registration or summary connectivity. Issue enforces the IP quota before device work, then overlaps device quota enforcement with read-only device lookup. The quota is awaited before using the handled lookup result: a denied quota returns promptly even when lookup stalls or rejects, and lookup rejection is consumed. The read-only lookup may still finish in the background; this is not cancellation of all downstream work. The candidate has focused handler regression coverage for IP denial, concurrent start, quota precedence, and stalled lookup. Deployment/source-parity and authenticated binding readback remain separate acceptance steps.

The native ticket navigation adds a top-level `ngsw-bypass` only for widget bootstrap; Web startup removes that one-shot marker with `replaceState` while preserving history state, other query parameters and the ticket fragment. Ordinary offline workspace navigation and general startup recovery keep their existing worker policy. The bootstrap fragment's registration origin owner is `widgetOriginOwnerUserId`; callbacks retain their own `widgetOwnerUserId` field. Ambiguous aliases must fail closed.

## Backup package optional device evidence field (2026-12-16)

`supabase/functions/_shared/backup-utils.ts` declares `BackupLocalState.legacyRetryReviewDevice?: unknown`. The cloud backup path only transports the field:

- it must not assign an owner, promote the value into `legacyRetryReview`, or enqueue a retry;
- a package that omits the field stays valid, so older clients remain compatible;
- received content is not current-user data and must not surface in user-facing query results.

Client-side shape, validation and restore semantics: [../contracts/legacy-retry-device-evidence.md](../contracts/legacy-retry-device-evidence.md).

## Backup package BlackBox reconcile evidence

BackupLocalState.legacyRetryReviewReconcileEvidence is an optional owner-scoped
inspect-only array. It carries durable BlackBox receipt/entity reconciliation
observations for export and restore. The Edge backup transport must preserve the
field as opaque JSON, must not assign a new owner, promote observations into
legacyRetryReview, or enqueue/replay them. Older packages may omit the field.
Malformed, foreign-owner or conflicting same-ID observations are rejected by the
client restore validator.
