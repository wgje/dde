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

## Final local matrix and CI follow-up

- The separate final matrix at business source `e590abfd6b70b8f0bca94bdbb2a95f3e3405ffa4` exited 0 across four lanes and 64 segments: 1,591 unique files, 20,469 assertions passed, 0 failed, 70 skipped. This supersedes the earlier failed local matrix; it does not supersede production or physical business-chain gates. The matrix does not embed a Git SHA; the source binding uses the coordinator run record and subsequent doc-only commit diff.
- Independent reconstruction from all 64 leaf reports agrees with every summary and reports no duplicate/missing files. Matrix SHA-256: `529B9575AF6CC42A497D710295285FFE868444F69E91B05EE037259BDC637384`; independent receipt `tmp/continuation-matrix-evidence-1216.json` SHA-256: `1FC61E41A21F304FD5BA69A97F11DC53DDCFD386AF0AE56D5A942956BE404120`. The old 20,386 / 19-leaf claims have been corrected in PR #142.
- The first PR CI failed at the handbook coupling guard before its matrix. Commit `93a24a93` adds the missing migration and widget-summary release instructions; contracts pass 158 files / 1,549 tests. Its new CI remains pending at this checkpoint. No workflow or guard was relaxed.
- Retry runner final coverage is 68/68, with retry service minimal-node 193/193. The additional regression preserves old-owner failure evidence without touching a new owner/session row.
- A real adapter `--timeout-ms 1000` RED probe took 36,695ms: synchronous preflight validated the entire ~644 MB generation. The follow-up readiness probe checks the bounded control metadata/digests/file sizes and explicitly reports `verification=metadata-only`, `payloadValidated=false`; full payload/schema validation remains in doctor/gate. Frozen code passes 11 timeout and 84 CLI tests, typecheck and lint. Real 1s probe exits in 1,143.7ms including cleanup/jitter; 15s and 30s probes provide 22,559 bytes of usable base source in 14,628.3ms and 29,633.2ms. All still time out in the overlay (`partial=true`, `complete=false`); a strict <=1s wall bound and full overlay recovery are not proven. Report: `tmp/codegraph-adapter-preflight-fix-report-final-1216.txt`, SHA-256 `DA9CF73C2902F10D7CF83C59E37FD19D430827668DDEA511FECC4469C18C403D`.

## Android and remaining gates

The pinned Android build passed 50 suites / 478 tests, lint and assembly. All 167 source/config hashes match the integrated tree. The debug APK was backed up, replaced in user0 without uninstall/clear, and device SHA256 matched `F5BBC85466A814ED5B454814D5B27BD175334A6CAAD30BE8EF6F554E4F1DCECA`. See [physical-device evidence](android-widget-artemis-acceptance.md).

Independent device readback confirms the preview overlay dismisses and simulated export feedback appears with the original Gate item intact. Current desktop page shows five visible widgets, all still unconnected. Native business ACTIVE, authenticated summary/actions, offline replay and cross-device delivery remain unverified. Pro timing overruns/cancelled tasks are retained separately from verified UI checkpoints.

The real-time migration guard still reports `migration-ledger-snapshot-stale`; timestamps/maxAge were not altered. Supabase and Cloudflare tools are not exposed in the current session, so no production MCP mutation or deployment was performed. Current-SHA migration/deployment/readback/rollback and physical business-chain acceptance remain required.

CodeGraph exact-root setup/doctor passed before candidate import and was rechecked after integration. Fresh adapter/wrapper processes now return usable base source in the 15s/30s probes above; the overlay still times out. Existing Codex host sessions were not restarted, so those probes do not prove an already-connected host has reloaded the disk changes.

## Data-safety regressions closed — 2026-12-16

- RetryQueue owner ABA during in-flight replay is fenced by the slice-start owner/session/epoch through dispatch, settlement and durable finalization. Same-ID/same-fingerprint A→B→A probes now leave the new owner row intact and report zero remote successes; runner-focused coverage is 67/67 and the service regression filter is 49 passed.
- v4 retry-queue restore now preserves `legacyReviewArchiveLocalStorageValue` in stage identity and validates it against the pre-image owner before apply/read-back. Archive-only byte drift, malformed envelopes, foreign-owner claims and apply/rollback read-back are covered; core coverage is 56/56 and adjacent restore coverage is 201/201.
- These fixes are included in final local candidate HEAD `e590abfd6b70b8f0bca94bdbb2a95f3e3405ffa4`; they are not production deployment evidence.

## Independent SQL review and deployment gate — 2026-12-16

- Current local business candidate HEAD is `e590abfd6b70b8f0bca94bdbb2a95f3e3405ffa4` (integrated parent chain includes `d2651474abb66eb20b3c06c89bb76f854d927256`). It is a local candidate commit, not production deployment evidence. Requested model remains `ccs-p0573b3/deepseek-v4.1-flash-1214`; effective runtime settings remain **UNVERIFIED**.
- Independent read-only review of the widget-summary finalizer and its Edge/types/init chain found no Important ACL, lock-order, post-lock expiry-recheck, or mismatch partial-write defect. By this review: the migration (SHA-256 `40B7A77E81713DE5B1D58F1A781182AF50F8A3EAA8CBE6F1081DE817B7FDF607`), init (SHA-256 `14CD519D76EEED2D66C0A7415D8953BD76D501312EC86CBFA2FD5CE28CEF701A`), Edge (SHA-256 `ADA942477C464FEA2432F5A12F1E15B203EDC787C775491D16B41216DAE30555`), generated types (SHA-256 `2FCED6D536CB582E8F0CA7D0C4D73314610D9397C2C995BDF1E227DF3F880D64`) and official SQL test (SHA-256 `AF0DA2CE3AE5910699008CDE9E61084FEFBE685211D5F8CFE149F4F9654CB67D`) retain service_role-only ACL, device→instance lock order, post-instance-lock expiry recheck, fail-closed mismatches before writes, and repeated-uninstall/finalizer-first concurrency invariants. A non-blocking type-fidelity note remains: generated `p_token_hash: string` does not model the legacy `null` call path, while the Edge uses its untyped service-role admin client.
- **PG artifact reuse boundary:** historical PG41 report `C:/Users/MI/.codex/tools/run-db-behavior-verification-20261216/run-database-behavior-tests-20261215T170344Z-e8897af1.json` (SHA-256 `D21C2C6D523A4A69494F4AD89FB7564A61E8E1A38482264DEE1232A86890ACA1`) records 41/41 PASS but `sourceHead=084274...`; its `initSha256` `14CD...` matches the current init exactly. The independent audit `C:/Users/MI/.codex/tools/widget-summary-binding-finalize-audit-20261216/report.json` (SHA-256 `28CECFD77BA54EF479EE9DA0F2AF18995D8F19C90B9F928EFFD9A44AF35FE8BC`) binds the exact current migration/test hashes in the same sandbox/container and passes revoke, rotate, rebind, uninstall, expiry-after-lock-wait, and finalizer-first concurrency scenarios. This is real PG evidence for those exact SQL artifacts, not a fresh run against final HEAD `e590abfd...`, deployed parity, or HTTP route proof.
- **Release gate — UNVERIFIED PostgREST schema cache and real HTTP reachability:** the new migration and its exact init block contain no `NOTIFY pgrst, 'reload schema'`; the last init notification precedes the appended block, and `scripts/supabase-cli.cjs` only delegates `db push` with no post-push schema-cache readback or repository DDL/reload trigger evidence. Fresh-PG function existence, 4-spec/96-test and 2-spec/185-test contract greenness, and 56-site/54-name coverage do not prove the deployed PostgREST `/rpc/finalize_widget_summary_binding` route is reachable. After target-bound migration deployment, require a readback of PostgREST schema cache and a controlled authenticated Edge/HTTP smoke that does not return `PGRST202`/404; if the platform does not refresh automatically, use the approved platform-supported reload mechanism. Do not treat a source-only patch as evidence or claim production is live.
