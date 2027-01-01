---
title: Auth and Security Errors
status: canonical
audience: ai-agent, maintainer, operator
last_verified: 2026-06-09
source_paths:
  - src/services/auth*.ts
  - src/services/guards/project.guard.ts
  - supabase/migrations/
  - scripts/contracts/check-secrets.cjs
---

# Auth and Security Errors

| Symptom | Likely cause | Fix route |
| --- | --- | --- |
| user cannot read own project | RLS policy mismatch or wrong owner field | inspect migration and auth user |
| offline edits rejected after reconnect | permission denied after local writes | use rejected-data isolation |
| blank workspace after opening a project link | a second load in the project guard retires its own navigation | let the shell start session recovery once and check for a mounted editor or project list |
| sign-in stalls immediately after returning to the app | the browser resume grace period suppresses the password request | verify the visible online tab, active credential binding, configured origin and password grant endpoint |
| entry script fails after an update | a stale document references an unavailable JavaScript module | verify the one-time online worker bypass and the retry action when local recovery is blocked |
| secret detected in source | key committed or template misuse | run `npm run audit:secrets` |
| Edge Function CORS error | function response missing expected headers | inspect function boundary |
| deep link stalls after snapshot prehydrate | initial owner captured before snapshot establishes identity, canceling first navigation | capture async session context after synchronous prehydrate; keep owner and generation change rejection; run project guard specs |
| upload denied | storage policy or path ownership mismatch | inspect storage RLS |

Read [../contracts/security-contract.md](../contracts/security-contract.md).
