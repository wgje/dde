# Workspace integration release ledger — 2026-12-06

## Requested endpoint

Publish reviewed root-cause fixes, finish known incomplete root causes, preserve all work, and leave the original checkout clean for review. A safety checkpoint is not release approval. No browser data clearing, destructive Git cleanup, business-data deletion, or production Auth mutation is permitted.

## Frozen inputs

- Original checkout: `D:\Code\dde`, branch `codex/ng0600-reactive-hydration-20261126`.
- Original HEAD: `c60e1e07c2fbe16a9393185110f6040695323221`.
- Read-back main at integration: `1b188d2e6d84f40e1849353e0348f0c5b9364129` (129 commits ahead).
- Safety checkpoint: `25906be717baa021fc5b13ebed8751f5d795acce`; tree `28943cf17313e44c3a34d7576fa1abbbe08068fd`; 430 paths. This includes original standalone artifacts as recovery material, not a claim that they are app features.
- Byte backup: `D:\Code\dde-release-safety\20261206-workspace-closeout\final-freeze` (manifest and per-path bytes).
- Original staging index was untouched when the checkpoint was created. Concurrent file hashes and status were checked before checkpoint publication.
- Isolated integration: `D:\Code\dde-release-20261206`, branch `codex/workspace-root-release-20261206`, real three-way merge, initially 114 conflicted paths.

## Non-negotiable semantic merge decisions

- Do not copy an old tree over main or delete main-only files.
- Preserve main's immutable legacy overlay profile and registered current capacity. Old unversioned 768 MiB changes are superseded, not silently accepted.
- Preserve production file replacements and development-only preview route/bootstrap separation.
- Preserve UUID-origin non-destructive Demo reset, memory-only preview preferences and lazy owner-fenced seeding.
- Preserve the event-aware CI preview baseline and single gate job; remove duplicate job/key additions from mechanical merge.
- Combine retained-focus snapshot protection with observed dead-letter row witnesses and explicit refused/throw retry feedback. Unknown row IDs cannot dispatch mutations; retained snapshots cannot be dismissed by stale controls.
- Keep frozen fresh-init preimages and the checked/preflight wrapper. Append forward migrations only; do not refresh frozen hashes to manufacture green.
- Keep main's operation/owner/payload receipt binding when adding complete task-delete receipts; skipped or unapplied deletes cannot settle successfully.

Full per-path decisions/hashes are in `D:\Code\dde\tmp\release-primary-merge-decisions-20261206.json`. Original proposals remain recoverable in the checkpoint even when superseded by stronger main behavior.

## Verified evidence so far

- Source checkpoint secret audit: 4321 files / 0 violations.
- Source editor lane after continuity/IME changes: 4 files / 79 tests passed, including all five previously RED/GREEN regroup probes. Not integrated-candidate proof.
- Integrated CodeGraph profile lane: 4 files / 61 tests passed.
- Integrated independent dialog/reload/hierarchy lane: 5 files / 55 tests passed; the combined command remains RED because the SW suite cannot transform still-unresolved queue imports.
- Integrated shared UI/auth command: 2 files / 18 tests passed; 4 suites blocked by unresolved service merge syntax. Preserve this RED, rerun after resolution.

## Open release gates

- Remaining service/sync, Text/preview and SQL semantic conflicts and regressions.
- Complete candidate contracts, focused matrix, typecheck, Angular template compiler, preview coverage and strict production build/artifact closure.
- Current GitHub candidate head/checks/reviews and exact-SHA merge.
- Cloudflare production deployment/source identity and public served version/route readback. Prior deployment metadata is historical, not proof for this candidate.
- Production database migration parity, authenticated smoke and rollback identity remain separately gated; no claim that all database chains are error-free.
- Original checkout reconciliation/clean status must happen through preserved reviewed commits, never reset/clean/discard.

`productionProof=false`; `productionBusinessWrites=0`; `releaseStatus=INTEGRATING_NOT_DEPLOYED`.
