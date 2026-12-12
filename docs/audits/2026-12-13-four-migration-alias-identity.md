# Four historical migration alias identities — 2026-12-13

Read-only provenance work. No SQL was executed, no migration was applied, and no ledger row was fabricated.

## Result

| Source | Applied target | Source SHA-256 | Target bytes | Target MD5 = remote MD5 | Normalized SQL |
|---|---|---|---:|---|---|
| 20260511024000 | 20260512035436 | 923874DA259628167B99C5BC3323B895DBC68BF83C0231F7FAE2556310B4E3C4 | 1074 | 60c93d92e1e8d76785ec9a6c9c71c38f | equal |
| 20260511030000 | 20260512035416 | 6A2DFBE613B625AC583291C4989C512B19BFC4FFD4296D557B4C23F50AF58614 | 13843 | 461db4e51c19a1ddc4c3112bafd9e7c6 | equal |
| 20260531063500 | 20260531064621 | 6DBF446FB95D51EF3DEA7DB9E22B0608649618C5987DA23AFB30754BAF519B8B | 6019 | 5baad245c87946d0daa4fcda95898908 | equal |
| 20260531070000 | 20260531065823 | AAE890E7403AA99DFB68179FB3648E28E5CFA34923A62EEE5ABCAE0263744044 | 2966 | f8ebcc08014e9aa2b7e70a025390fd2a | equal |

Each target local file's byte length and MD5 equal the hosted `schema_migrations.statements` capture from the Supabase MCP query at `2026-12-12T18:54:37.610932+00:00` (one statement per row). The ledger snapshot is 248 rows at `2026-12-12T11:04:42.154755Z`, source `e294de14`.

## Normalization

Line comments, nested block comments and whitespace outside literals were removed/collapsed. Single-quoted, `E''`, `U&''`, double-quoted identifier and dollar-quoted literal bodies were preserved. The four positive pairs are equal; three same-name later revisions are negative controls and are not equal.

## Collisions and gate

No source version is in the ledger. No target version or target name is already used by another alias. The migration guard moved from **102 to 98** unmatched historical local versions and remains `PRODUCTION_GATE_HOLD`; the exit code remains 1 by design.

## Boundaries

These are identity declarations only. They do not execute SQL, do not prove current catalog, data or ACL equivalence, and do not close the remaining 98 historical sources. No production writes or proof are claimed.

Evidence: [`2026-12-13-four-migration-alias-identity.json`](2026-12-13-four-migration-alias-identity.json).

## Cross-contract scope correction

The December 7 provenance contract previously selected its December alias cohort by slicing the
manifest after the policy snapshot and filtering by lexical version. The four May aliases added
here sort before `20261210014438`, so that heuristic included them and the contract failed with
ten targets instead of six. The contract now selects by the exact six expected target versions,
asserts each is unique and absent from the policy snapshot, and asserts that later aliases still
exist but remain outside the cohort. Full contracts: 153 files / 1,511 tests / 0 failures;
focused: 2 files / 19 tests; typecheck passed.
