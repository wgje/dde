# Widget Focus open-session pagination index

Forward: `supabase/migrations/20261225120000_widget_focus_open_session_index.sql`.
Rollback: `20261225-widget-focus-open-session-index.rollback.sql`.

The Widget Summary picker queries `focus_sessions` by owner, open state and UUID cursor, ordered by UUID. The partial B-tree covers that query and the open-session ambiguity check. It does not add index entries for completed sessions or duplicate the existing updated-at or retention indexes.

## Verification

- The managed PostgreSQL sandbox `ea395e15-9440-4255-a222-23951982b89a` loaded the frozen init at SHA-256 `14cd519d76eeed2d66c0a7415d8953bd76d501312ec86cbfa2fd5ce28cef701a`. The experiment used 200,000 synthetic sessions across four accounts. The 21 returned rows were identical before and after indexing.
- The cursor query switched from a parallel sequence scan and sorting to a B-tree range scan on the owner and cursor. Execution read 2,310 shared buffers before indexing and 22 after indexing. The measured executions were 12.192 ms and 0.030 ms in that sandbox.
- Exact forward and rollback SQL each succeeded twice. A wrong same-name index on `id` was rejected by both files and remained present in the sandbox. The sandbox was stopped and confirmed exited with synthetic data retained.
- The expanded new-device binding test passed against the frozen bootstrap SQL. The owner-context receipt created no binding, the register phase created one active binding, and register replay preserved both receipts. The test ran in a transaction and rolled back. Its SHA-256 was `be49888eebe0ef1393121c1bab3ec510d540871c5db045bf2feb16d17e3c48e0`.
- The 263-row production-ledger evidence reports 88 unmatched local historical versions and zero diagnostics for this declared pending migration. The migration schema guard and 97 relevant source and runner contracts passed.

Forward SHA-256 `2f77b779e5c2b01805638880ec8c682e1eb1dc34538684589d2221300b817440`.
Rollback SHA-256 `600b40f899b07e296bec2806b9536ececd399cac7704021f532e8752987a4b12`.

## Release

The index was absent before the production change. Supabase MCP recorded the applied index and catalog assertion as `20261225061104` under `widget_focus_open_session_index`. The stored statement matches the body of the local `20261225120000` file from `CREATE INDEX` through the catalog assertion. The remote statement omits the local transaction wrapper and `SET LOCAL` settings. The local version is absent from the remote ledger. Exact migration-version reconciliation is pending.

Production catalog readback confirmed the expected partial index definition. A bounded `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)` for the account tied to active launcher instance 390 used an index scan on `idx_focus_sessions_open_owner_id` and returned three open rows. The observed execution took 3.244 ms and hit nine shared buffers in the full query, including owner lookup. This is one warm read. Widget Summary and Android picker deployment and authenticated acceptance are still pending.

The guarded rollback is available for this index. Any future selected release should reconcile the ledger version and check the existing catalog definition before deciding whether to execute the local migration.
