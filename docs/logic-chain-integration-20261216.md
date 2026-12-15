# Logic-chain integration checkpoint — 2026-12-16

This is a local integration checkpoint, not a release receipt or a claim that every production chain has passed. User authorization to complete and release the work is already granted. `PRODUCTION_GATE_HOLD` / `NO_RELEASE` remain in force because execution evidence is incomplete.

## Preserved source and integration

- Base: `origin/main@cfc1c6677169fe506bc8b725c939dddb43acd2d6`, including the f99 retry settlement changes, DENY framing policy and unknown-owner device evidence/schema v4 support.
- Original worktree: `C:/Users/MI/.codex/worktrees/widget-replay-evidence-share-20261214/dde`; its staged, unstaged and untracked work remains intact.
- Verified backup and frozen manifest: `D:/Tools/nanoflow-closeout-backups/20261216-pre-integration/`. Frozen candidate patch SHA256: `6674F6F3D1B49DD7FAB079792E517E35BD7DA313CF8FD7BC03D0280BEA675C75`.
- Integrated 177 candidate paths through a three-way merge; all 29 untracked dependencies/tests were included. Three zero-reference, byte-identical v1-schema legacy copies were excluded; original bytes and index entries remain preserved. Ten merge conflicts were resolved by disjoint workers without taking whole-file candidate versions over main.
- Subagents were requested as `ccs-p0573b3/deepseek-v4.1-flash-1214`. Effective runtime model/reasoning remain UNVERIFIED without authoritative turn settings.

## Behavior retained and repaired

- RetryQueue preserves owner/session and fingerprint fences, clear/load ordering, durable terminal removal and quarantine evidence. Remote success is counted only after matching local removal is durably acknowledged; quarantine/permanent failure never count as remote success. Mixed-batch and owner ABA regressions were added.
- Data-safety restore preserves expected-write CAS and concurrent evidence union alongside main unknown-owner device evidence, schema v4 archives, pre-image and rollback paths.
- UI keeps actionable/preserved/total counts distinct and retains main device-evidence/manual-sync actions. Gate export fixtures now show completion feedback in the viewport without storage, network or downloads. Result links never perform the action on open.
- Widget-summary finalization uses one locked RPC rather than two REST updates. Migration/init/types/manifests remain coupled; this migration has not been applied to production in this session.
- quota test startup/HTTP/exit cleanup are bounded and diagnostic; the earlier proxy explanation for its fixed-port collision was withdrawn.

## Current focused evidence (overlapping; do not sum)

| Scope | Result | Local evidence |
|---|---|---|
| Widget backend and migration contracts | 4 files / 96 passed | `tmp/integration-widget-backend-r2.json` |
| Schema identity contracts | 2 files / 185 passed | `tmp/integration-schema-contracts-r1.json` |
| Schema coverage | 56 RPC sites / 54 names; no missing init/types | `tmp/integration-schema-coverage-r2.log` |
| CodeGraph compatibility | 1 file / 14 passed | `tmp/integration-codegraph-compat-r1.json` |
| UI/script merge | 6 files / 188 passed; typecheck and 332-scenario preview guard passed | `tmp/quota-fixture-1214-v2-conflicts/manifest.json` |
| Data-safety merge | 14 files / 668 passed / 66 skipped | `tmp/integration-datasafety-wave-receipt-1216.json` |
| Retry integration | 247 focused, 134 scope, 17 mirror passed in separate overlapping runs | `tmp/sync-integration-write-set-report-20261216.txt` |

Historical matrix failures and misassociated report copies remain documented in [the earlier evidence ledger](logic-chain-closure-20261215.md). None of the focused runs above is a source-bound, all-lane green matrix.

## Android and remaining gates

The pinned Android build passed 50 suites / 478 tests, lint and assembly. All 167 source/config hashes match the integrated tree. The debug APK was backed up, replaced in user0 without uninstall/clear, and device SHA256 matched `F5BBC85466A814ED5B454814D5B27BD175334A6CAAD30BE8EF6F554E4F1DCECA`. See [physical-device evidence](android-widget-artemis-acceptance.md).

Independent device readback confirms the preview overlay dismisses and simulated export feedback appears with the original Gate item intact. Current desktop page shows five visible widgets, all still unconnected. Native business ACTIVE, authenticated summary/actions, offline replay and cross-device delivery remain unverified. Pro timing overruns/cancelled tasks are retained separately from verified UI checkpoints.

The real-time migration guard still reports `migration-ledger-snapshot-stale`; timestamps/maxAge were not altered. Supabase and Cloudflare tools are not exposed in the current session, so no production MCP mutation or deployment was performed. Current-SHA migration/deployment/readback/rollback and physical business-chain acceptance remain required.

CodeGraph exact-root setup/doctor passed before candidate import. Explicit adapter timeout was found to be expanded to a 180s per-request floor without a total deadline; its separate repair and final source-bound validation are still in progress. Local configuration is not evidence that a fresh MCP host is connected.
