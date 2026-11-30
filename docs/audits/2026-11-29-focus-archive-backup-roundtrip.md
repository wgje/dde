# Focus conflict archive backup and restore verification

Date: 2026-11-29 (Asia/Shanghai)
Workspace: `D:\Code\dde-main-20261128`, branch `main`
Base HEAD: `0d6aeafaec7f869a6a4506b4bfd88253af91d605`
Worker: `focus-archive-backup-roundtrip`

## Scope and status

Local implementation and regression verification are complete for this Focus archive write set. No commit, push, migration, deployment, browser-account operation, or production write was performed by this worker. This receipt does not establish production success: `productionProof=false`, `workerProductionWrites=0`, `NO_RELEASE` for this write set pending the coordinating release checks.

Existing attachment retirement, migration ordering, Black Box SQL, and other concurrent changes were preserved. The shared production ledger was left to its current lease owner.

## Reproduced failures and resulting behavior

1. Real dead-letter restore updated IndexedDB/localStorage but retained the previous `deadLetterQueue`/`deadLetterSize`. A normal subsequent save could therefore repersist the old queue. The restore now captures owner/session and restore generation, drains through the restore checkpoint, reads the durable result, and publishes the runtime queue and size before normal saves resume. Owner A to B and A to B to A invalidate publication.
2. DataSafety export's offline-command conversion omitted the independent Focus archive envelope. Its optional typed slot now survives JSON export, package conversion, validation and restore. It stays outside replayable work and retains original archive, action and operation IDs.
3. The disaster reader exported only the localStorage dead-letter mirror. It now reads the archive and IndexedDB dead letters together in one readonly transaction, combines surviving mirror evidence without normalization or ID mapping, and excludes exact archived source material before generating replay metadata.
4. Escape downloads now include verified owner-scoped archives with `focusConflictArchiveStatus=captured`. Archive read failures still permit an explicitly partial runtime-queue export marked `unavailable`; owner/session changes abort the old export. Archived source material remains inspect-only.
5. The shared dead-letter merge silently truncated above capacity or selected one of two differing payloads sharing an identity. Focus archive restores now reject those conditions before writes rather than discarding evidence.
6. Default shared-worker testing exposed an existing lower-version Focus fixture and deletion blocked by prior test connections. The project-stage fixture uses the existing adaptive opener; the disaster-reader fixture has its own IDBFactory. The new roundtrip suite waits for actual background normal saves before readback and closes its used test handles before restoring globals.

## Verification

The new `focus-archive-backup-roundtrip.spec.ts` contains 31 cases covering complete disaster JSON export to a fresh IndexedDB factory and the real restore stage, exact field readback, normal-save durable readback, DataSafety JSON roundtrip, escape export, malformed/foreign owner evidence, legacy undefined archive slots, captured-null deletion on rollback, existing-envelope rollback, identity and digest tampering, transaction failure, durable readback mismatch, mirror write failure, capacity/conflicting-identity rejection, and both owner-switch variants.

Final related run: **12 files / 515 tests passed** using the repository's default `isolate=false` shared-worker configuration. A separate isolated run also passed all 515 tests before the final fixture-only cleanup.

```powershell
npx vitest run --config vitest.config.mts src/services/focus-archive-backup-roundtrip.spec.ts src/services/action-queue-focus-conflict-archive.spec.ts src/services/action-queue-storage.service.spec.ts src/services/queue-backup.service.spec.ts src/services/local-backup-ui-restore-stage.service.spec.ts src/services/local-backup-ui-restore-stage-snapshots.spec.ts src/services/local-backup-ui-restore-pre-image.service.spec.ts src/services/data-safety-indexeddb-adapter.spec.ts src/services/data-safety-package.spec.ts src/services/disaster-backup-local-state.reader.spec.ts src/services/disaster-backup.service.spec.ts src/services/sync/offline-command-data-safety-bridge.spec.ts
npm run typecheck
```

Final full typecheck: **passed**, including correction of the transient `TS2345` in the test cleanup helper. Targeted ESLint over the 14 changed TypeScript files: **0 errors / 9 maintainability warnings** (file/function length and complexity). `git diff --check` passed. All 14 TypeScript files were checked as UTF-8 without BOM and LF.

Local evidence in `%TEMP%`:

- `focus-archive-runtime-red.txt`: durable/runtime mismatch before the fix.
- `focus-archive-export-red.txt`: missing export paths and IDB-only dead-letter omission.
- `focus-archive-capacity-red.txt`: silent truncation and identity collision before the fix.
- `focus-archive-related-tests.txt`: final default-mode 515-test green run.
- `focus-archive-related-isolated-tests.txt`: isolated comparison run.
- `focus-archive-typecheck.txt`: final full typecheck.
- `focus-archive-eslint.txt`: final lint result.
- `focus-archive-final-hashes.json`: SHA-256 and encoding receipt for the 14 TypeScript files.

## Context and remaining boundaries

Direct CodeGraph was called first. The exact-root adapter for this worktree returned usable base context but its overlay/log guard failed with `overlay-current-invalid`; this is not a healthy-overlay receipt. Exact target files and executable regressions supply implementation evidence. `CONTEXT7: N/A` for this local change. Effective model/reasoning settings: `UNVERIFIED` because authoritative per-turn metadata was not exposed.

These tests use synthetic data and fake IndexedDB. They do not prove real-browser quota/crash behavior, production deployment, authenticated production smoke, or the completion of the broader database audit. The nine lint maintainability warnings remain visible and were not hidden by suppressions.

## Final-review follow-up: coherent preimages, archived pending replay, pre-write digests

The prior verification above covered the first implementation pass. Independent review subsequently reproduced two additional P1 defects and an early-validation gap. This section supersedes the earlier completion boundary for the Focus write set.

- **Coherent rollback capture:** the former `Promise.all` opened different QueueBackup transactions for queue, dead letters and archive. The deterministic interleaving test captured `archive=null` together with `deadLetters=[]` after the archive writer committed, leaving rollback able to delete the only material. Queue, dead-letter and archive records are now captured in one readonly transaction. The direct snapshot and the independent DataSafety adapter crash/rollback entrance both retain source material across this interleaving.
- **Archive-aware pending queues:** a common pure guard compares normalized stable operation identity and business payload against both imported and current verified archives. Matching source remains in the original archive and is excluded from replayable queue material. Different payload or a reused action ID with a new operation ID fails closed, retaining the original source bytes. Actual UI transaction preparation, direct V2 QueueBackup preparation, DataSafety restore/export, disaster reader and escape export are covered. Tests assert unrelated incoming and existing pending operations survive filtering.
- **Queue preparation linearization:** the V2 preparation snapshot, compare-and-write transaction and independent readback now include the archive record. A concurrent archive commit rejects the old preparation snapshot before its queued operation can be introduced. Existing prepared-transition and recovery-proof contracts remain intact; runtime absence proofs are not cloned.
- **Cryptographic validation before writes:** full asynchronous archive decode runs before UI quiescence/queue preparation and before the independent DataSafety restore entry can claim recovery or write project/local state. Direct stage application and rollback also verify archive bytes. Recovery marker claims and direct local-state rollback verify captured archive digests before mutable effects. Actual UI file preview followed by confirmation, independent DataSafety restore and interrupted recovery, and direct rollback tests assert both IndexedDB readwrite-transaction count and localStorage mutations are zero for tampered archives.

### Follow-up RED to GREEN receipts

- `%TEMP%/focus-archive-coherent-red.txt`: one deterministic incoherent-preimage failure; `%TEMP%/focus-archive-coherent-green.txt`: fixed snapshot run.
- `%TEMP%/focus-archive-boundary-red.txt`: 12 failing entrance checks covering replay and early validation; `%TEMP%/focus-archive-boundary-green.txt`: 45 focused cases green at the first correction boundary.
- `%TEMP%/focus-archive-recovery-preflight-red.txt`: three failures for DataSafety export and rollback/recovery validation occurring after writes; the final focused run covers all three corrections.
- `%TEMP%/focus-archive-p1-full-boundaries.txt`: 56 focused cases passed.
- `%TEMP%/focus-archive-p1-related-tests.txt`: **18 files / 638 tests passed** under the repository default shared-worker configuration. This includes the original 515-test coverage plus the new boundaries, UI restore/race tests, transaction preparation, startup recovery and restore-stage protocol.
- `%TEMP%/focus-archive-p1-typecheck.txt`: final full `npm run typecheck` passed.
- `%TEMP%/focus-archive-p1-eslint.txt`: 0 errors, 12 file/function length or complexity warnings; no suppressions added.
- `%TEMP%/focus-archive-p1-final-hashes.json`: final SHA-256 and UTF-8/LF receipt. `git diff --check` passed.

The startup-recovery synthetic suites log the absence of configured Supabase environment values while still passing; those logs are not authenticated browser/production evidence. No environment or credential was added by this worker.

This worker remains local-only: no commit, push, deployment, migration or production writes. `productionProof=false`, `workerProductionWrites=0`, `NO_RELEASE` pending coordinator integration/release checks. All leased files are frozen and released at handoff. CodeGraph exact-root adapter still reported `overlay-current-invalid`; no healthy-overlay claim is made. Effective model/reasoning metadata remains `UNVERIFIED`.
