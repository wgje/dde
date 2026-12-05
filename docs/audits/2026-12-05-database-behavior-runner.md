# Database behavior runner verification — 2026-12-05

## Scope and actual evidence

This is synthetic PostgreSQL/Supabase-profile evidence, not production acceptance.
The runner enumerates all 25 `supabase/tests/database/*.sql` files; none are skipped.
It requires exact full container ID, sandbox label and container name, verifies isolation,
uses the prepared `sandbox` database, verifies copied SQL hashes, and reports every exit.
It never creates, starts, stops, resets, removes or bootstraps containers/databases.
The caller owns lifecycle and must stop the exact owned container in `finally`.

**Important:** `graph-integrity-delete-baseline.sql` deliberately commits synthetic graph
fixtures to test committed FK behavior. Do not claim that all suites roll back. A complete
repeat run requires caller-owned reset and preparation of a fresh sandbox, not replay of
bootstrap over an existing application database. The managed reset was used for this run.

## Fixes and retained RED evidence

1. Fresh-init function bodies differ from the historical production preimage that migration
   024 deliberately binds by hash. The test now loads the exact four historical function
   definitions inside its outer transaction, sets their reviewed INVOKER/STABLE metadata,
   and represents the pre-migration audit-table force-RLS state. All fixtures roll back.
   Production migration allowlists and frozen bootstrap bytes remain unchanged.
2. The runner's real PostgreSQL preflight initially failed because internal `"char"`
   `pg_class.relkind` was concatenated without a text cast. A RED regression was added;
   `c.relkind::text` fixes the actual query. Mock-only tests had not caught this.
3. Reusing the earlier sandbox exposed the deliberately committed graph fixtures as a
   duplicate synthetic ID. That RED was retained; no suite was skipped, data remapped,
   or assertion weakened. Managed reset and fresh preparation resolved the test lifecycle.
4. One local receipt capture used Python's Windows GBK default and failed decoding init
   output. The container was stopped in `finally`; the next read-only prepared-schema
   preflight and full test run succeeded using explicit UTF-8 capture. Bootstrap was not
   rerun over that prepared schema.

5. Main-thread review found that a refused in-repository report path still received a
   refusal JSON, and a missing directory below a junction could bypass the boundary.
   Two RED regressions demonstrated both writes. Resolving the nearest existing ancestor
   and discarding refused output locations now prevent both; no Docker calls occur.

Contract regressions: 6 passed. Runner regressions: 17 passed. Full contract matrix:
143 files / 1,377 passed. These counts overlap and must not be added together.

## Successful real run

- Source HEAD at execution: `e121842e4aff2aa42ee788ad20c27db3beb9516d` plus recorded uncommitted test/runner changes.
- Run ID: `20261205T082932Z-172bbf2d`.
- Prepared schema fingerprint: `bde5fabc59ce4555f4a0d99c2bf48b21` (runner's bounded catalog fingerprint, not a complete schema equivalence proof).
- Report SHA256: `5021246c355d373b54b26a02d68e9b084e34008be4c0e12d145bc53352c4ab02`.
- Result: **25 PASS / 0 FAIL / 0 TIMEOUT / 0 ABORT**, enumerated 25.
- Final exact owned container state: `exited no`; data retained.
- Frozen init SHA256: `7a0b1c0b4cc71fdde211470648135c2413f2d39fea6527cd12b1202ae476662e`.
- Production writes: **0**.

The detailed JSON report and lifecycle receipt remain outside Git under the task's local
Temp receipt directory. Each SQL input hash and output tail is recorded there. No customer
payloads or credentials are included in this document.

## Remaining objective — not closed by this matrix

- Wire behavior execution into CI with genuinely prepared, pinned Supabase platform
  prerequisites; a source-only contract job is not a behavior job.
- Add multi-session races for upsert/delete, focus logical clocks, same-operation changed
  payloads, widget actions, quota consume/release and Storage retirement/upload.
- Prove Edge-to-physical-blob deletion and retirement behavior beyond Storage metadata RLS.
- Add retention boundary/drain behavior, current query plans/interval performance evidence,
  authenticated cross-account checks, action-specific cloud receipts and original-phone QA.
- Revalidate target-bound migration ledger, deployment source parity and release gates.

No full-database closure or production success is claimed. Runner green is local evidence.
