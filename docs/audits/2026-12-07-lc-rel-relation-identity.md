# LC-REL relation identity closure — 2026-12-07

## Scope and contract

Endpoint equality is not relation identity. One relation is identified by its own client-generated ID.

- Persisted `Connection` IDs, content, timestamps and unknown metadata remain intact.
- Additive creation always uses a new UUID. Existing active or tombstoned rows with the same endpoints are never collapsed, reused, resurrected or deleted.
- Relink updates the explicitly addressed relation in place: only `source`, `target` and `updatedAt` change.
- Delete and content update address the explicit relation ID. If a legacy caller omits the ID, exactly one active endpoint match is accepted; more than one throws `ConnectionRelationAmbiguousError` with code `CONNECTION_RELATION_AMBIGUOUS` and performs zero writes.
- A stale explicit ID is a non-mutating `false`, not an endpoint-wide fallback.
- Parent-child duplicates are still rejected by endpoint when the pair is the active `parentId` topology; that is a topology invariant, not persisted-relation provenance.

## Implemented reachability

`TaskConnectionService` -> `TaskOperationService` -> `ConnectionAdapterService` -> Flow relink/event/editor controller all forward the optional relation ID. Flow explicitly forwards the GoJS link's `connectionId`; it is never inferred from endpoints. Flow relink no longer cancels because the target endpoint already has another active relation.

## Verification on current bytes

- Focused Flow/service/editor matrix: 6 files, 117 tests passed.
- Broader services matrix: 5 files, 82 tests passed.
- Component matrix: 3 files, 60 tests passed.
- Full-workspace `tsc --noEmit --incremental false`: passed.
- `npm run quality:guard:demo-preview`: `{ ok: true, scenarioCount: 252, changedComponentCount: 18 }`.
- Logs: `tmp/lc-rel-focused-20261207d.log`, `tmp/lc-rel-services-broader-20261207b.log`, `tmp/lc-rel-components-broader-20261207.log`, `tmp/lc-rel-typecheck-current-20261207.log`, `tmp/lc-rel-demo-preview-20261207.log`.

## Candidate database migration (not deployed)

`supabase/migrations/20261207090000_connection_identity_version.sql` is a reviewed candidate, not production state. It replaces the active endpoint unique index with a v1-only index, adds monotonic `identity_version`, and installs an owner-level request floor:

- Missing owner floor row means floor 1; legacy v1 Data API and RPC paths continue to work.
- A new relation insert with `identity_version=2` must carry `x-nanoflow-connection-identity: 2`; the trigger activates owner floor 2 in the same transaction.
- Once floor 2, every unversioned Data API request for that owner is rejected before the main query with `UPGRADE_REQUIRED`; GET never degrades to an empty array. The main SDK client sends the header globally.
- v1 rows cannot be promoted to v2 and v2 rows cannot be downgraded. A failed v2 insert rolls back floor activation.
- `service_role` has no EXECUTE grant on the pre-request function. Service-role maintenance paths are outside this Data API floor and remain an explicit operational HOLD.
- The pre-request hook is installed only when `authenticator` has no conflicting hook; an unknown existing hook fails closed.

Verification on the candidate bytes: fresh `scripts/init-supabase.sql` + candidate migration in the Supabase sandbox, 11/11 owner-floor SQL assertions passed; the migration's second run was idempotent. This is `SQL_SANDBOX_PASS`, not `POSTGREST_HTTP_VERIFIED` and not production proof.

## Open production compatibility HOLD

The migration has not been applied to production. Before release, the owner must provide target-bound migration apply/readback, real PostgREST HTTP behavior for old GET/old RPC/new header GET/new RPC, served-client version/header parity, rollback identity, and owner-floor backfill review. Existing v2 rows in an unfloored database must be treated as a migration HOLD rather than silently activated.

`productionProof=false`; `productionWrites=0`; `POSTGREST_HTTP=UNVERIFIED`; release remains gated by the broader open chain register.
