# Database chain repair acceptance — 2026-12-01

The confirmed defects from the December 1 acceptance review have been repaired. The selected database changes and required Edge revisions are deployed. Frontend publication is recorded separately when its verified workflow finishes. This document does not assert that every possible input or future production execution is error-free.

## Traceable scope

The historical baseline was 197 migrations, 119 public functions, 41 public tables, four views, 42 public user triggers and 11 Storage user triggers. The current production metadata readback is 218 migrations, 125 public functions, 42 tables, four views and 44 public user triggers. Counts are object denominators, not a percentage of business-branch coverage.

The inventory preserves every baseline function, table, policy, trigger, cron and Edge entry with its ingress classification. See `2026-12-01-database-chain-inventory.md`, the source-bound `2026-12-01-migration-forward-plan.md` and `2026-12-01-production-db-chain-receipt.json` in this directory. The receipt contains all 21 actual server versions and exact SQL-source SHA-256 values. No migration ledger repair or guessed applied identity was used.

## Corrected behavior

- Parent purge can detach tombstoned children without committing dangling graph references. Permanent connection IDs cannot be recreated or rewritten during concurrent deletes; active-project and row-lock checks preserve owner boundaries.
- Project/task deletes require usable baselines. The public task-delete input boundary remains capped at 100; a valid CAS soft-delete no longer falls into the retired 50-task/50-percent gate. Soft-deleted rows retain original IDs and content.
- Replay identity is bound to owner, operation, entity and logical payload. Unprovable historical receipts remain pending. Domain retry uses the same operation ID, bounded attempts and durable attempt history; transient SQL aborts and busy operations remain retryable without duplicate projection.
- Task field and attachment intent is written consistently. Missing content preserves existing text, explicit empty text can clear it, and malformed content remains unacknowledged without erasing the original row.
- Immutable reconciliation uses a durable per-operation backoff. One busy queue item cannot turn another item's historical evidence into a polling hotspot.
- The existing settings file import accepts queue escape packages, previews their scope, merges owner-bound pending actions, preserves original JSON evidence, reads back durable state, and then reloads runtime state. Frozen imports remain held. Recovery does not execute actions, revive dead letters or silently unfreeze the queue. Network listeners resume on verified success or safe abort, while uncertain commits stay on HOLD.
- Black Box CRUD follows the entry's user independently of project deletion; owning a linked project does not expose another user's entry.
- Dead-letter inspection/requeue is bounded, service-only and CAS-protected, with immutable recovery evidence. Cleanup dispatch references now connect the SQL request ID to the private worker checkpoint without logging credentials or object paths.
- Exact duplicate indexes are retired while their unique keys and FK dependencies remain. Maintenance batches are bounded; archive collisions preserve original evidence. Retired/internal RPC and Vault helper execution is narrowed without changing trusted owner execution.

## Executed evidence

The root-owned Supabase-profile sandbox used real pinned Auth/Storage/Vault prerequisites and synthetic business data only. It was stopped with its container and data retained.

- The exact production-shaped baseline plus all 21 frozen forward sources applied successfully, followed by 22 behavior suites. Function/trigger/effective ACL, RLS policy, index, constraint and default preimages were restored from production metadata. Two retired legacy tables, the fresh-only project-members table and modern Storage platform internals are explicit fixture differences.
- The final standalone initializer (SHA-256 `7a0b1c0b4cc71fdde211470648135c2413f2d39fea6527cd12b1202ae476662e`) and 25 suites passed. Original historical prefix bytes remain preserved. Fresh-only unused bootstrap aliases are removed, and original initPlan policy forms are retained where equivalent. Deleted-project tombstone reads are explicitly tested for both owners, foreign users and absent subjects. The final fresh `task_tombstones_owner_select` and `connection_tombstones_owner_select` use precomputed owner-set membership (`project_id IN (SELECT ... owner_id = (SELECT auth.uid()))`), with no `deleted_at` filter. This retains owned deleted-project tombstone reads; tasks/connections and INSERT policies keep their active-project semantics. The separate `final-contracts-r8.log` records the completed full contract run: 140 files and 1369 tests passed, including the owner-set performance contract and all prerequisite guards. Final typecheck and scoped lint also passed.
- Actual RED→GREEN SQL covered dangling references, missing delete baselines, malformed task content, Black Box visibility on both installation shapes, direct Vault execution, fresh TRUNCATE grants, soft-delete limits and dispatch propagation. Real concurrent transaction schedules covered the original resurrection race and retryable server aborts.
- Representative graph load used 24 projects, 24,000 tasks with content/parent references and 12,000 valid connections. Lookup/delete plans were inspected. This is representative synthetic evidence, not a claim that every latency improved.
- Node minimal: 915 unique files, latest file results 8,544 passed / two skipped; the initial red batch and narrow reruns are retained. Browser minimal: 197 files, 3,098 passed / 67 skipped. Service TestBed: 122 unique files, latest results 2,638 passed; an obsolete mock interface was corrected and unrun isolated files were covered. These are combined file-identity receipts, not a fabricated single-pass result.
- The DisasterBackup local-persistence companion passed **33 tests (31 existing + 2 added)**; [disaster-backup-reconciliation-companion-receipt.json](/D:/Code/dde-snapshots/db-chain-remediation-20261201/disaster-backup-reconciliation-companion-receipt.json) binds the exact spec/helper bytes and the focused result. It covers the real IndexedDB queue export, original operation and retry evidence, existing-helper restore, fresh-provider durable readback and foreign-owner isolation. This separate focused receipt is not added arithmetically to the Node matrix count.
- Required UI components/services and recovery entry scenarios passed focused tests; actual Ego Lite interaction verified the real preview's confirmation and independent result state. Strict production build, typecheck, schema coverage, encoding, secrets, preview coverage and lint were run; existing lint warnings remain documented.

Local detailed execution logs are retained under `D:/Code/dde-snapshots/db-chain-remediation-20261201/`, including `exact-production-all21-upgrade-results.json`, [final-initplan-fresh-r8-results.json](/D:/Code/dde-snapshots/db-chain-remediation-20261201/final-initplan-fresh-r8-results.json), `final-installation-parity-receipt.json`, `final-node-union-receipt.json`, `final-browser-matrix-receipt.json`, `final-service-testbed-matrix-receipt.json` and the failed attempts preceding their fixes. Public deployment facts are in the repository receipt rather than inferred from local tests.

## Production readback and limits

Fresh project-bound MCP readback attested 218 ledger rows and checksum `3e0515943142744d1ae3b1a0b091299e`. Invalid indexes, unvalidated constraints, dangling/cross-project parents and invalid connection references were all zero in the bounded aggregate. No production Auth user, business-row or Storage-object test mutation was performed.

All 12 Edge endpoints have a current source/metadata classification. Eleven endpoints were brought to their reviewed candidate source during this task; the unchanged focus endpoint's five modules already matched. Deployment operation count includes the two corrected manual-transcription mistakes. Negative authentication and retired-backup HTTP 410 smoke is not authenticated business-write proof.

Remaining evidence boundaries are explicit:

1. The correlated cleanup revision's next natural schedule is December 2, 2026 at 03:50 UTC / 11:50 Asia/Shanghai. The December 1 run used the preceding revision; enqueue success alone is not downstream business success.
2. SQL Storage metadata/RLS tests do not prove modern production Storage trigger parity or physical blob deletion through its HTTP service. No customer object was used as a test fixture.
3. A complete chronological empty-platform replay of all 352 active historical sources remains unproven. The supported standalone-init and selected upgrade paths are tested independently. The broad-push guard still rejects 102 genuine pending sources before CLI spawn; zero unexplained production identities does not authorize replaying them.
4. Auth leaked-password protection remains a separate configuration warning. Sixteen authenticated SECURITY DEFINER functions are intentional owner-gated sync/policy boundaries; the advisor warning was not hidden by removing required API functionality.
5. Optional periodic virus rescanning is not claimed configured merely because the repaired endpoint and bounded claim RPC exist.

For every future production incident or new branch, retain exportable local state and pending queues, restore original IDs, replay the original operation, and preserve the decision/receipt evidence. These guarantees remain the acceptance criteria, not a count of green tests alone.

Final platform-role verification: [final-initplan-fresh-r8-results.json](/D:/Code/dde-snapshots/db-chain-remediation-20261201/final-initplan-fresh-r8-results.json) records the exact 903573-byte initializer plus 25 SQL suites, all exit 0. The optional `ensure_rls` event hook is created only by a superuser; a real authenticated-role regression ran only the optional event-hook block, confirmed it skips creation without error, and verified that existing explicitly installed application-table RLS remains enabled. It does not prove an authenticated role can execute the complete initializer. The managed sandbox was stopped again, retaining its data and container.
