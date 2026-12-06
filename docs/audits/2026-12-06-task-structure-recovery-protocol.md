# Task structure recovery and relation semantics execution contract

Status: accepted direction, implementation incomplete. Owner: primary design; workers implement disjoint lanes. Date: 2026-12-06. This does not replace the full 17-chain closure register or authorize bypassing a release gate.

## Verified current seams

- The live project was confirmed through Supabase MCP as fkhihclpghmmtbbywvoj. All reads in this continuation were schema/routine metadata only; no customer rows, Auth writes or business mutations were requested.
- Tasks have no deleted_meta/deleted_connections/structural_revision columns. The actual mapTaskToRow helper does not serialize local deletedMeta/deletedConnections. This alone is not evidence that all other recovery transports are absent.
- The existing public.sync_command_log retains intent, normalized_result_patch, envelope, field_versions and dependency_operation_ids. public.sync_command_domain_apply_log contains operation identity, result, attempt count/history. Reuse these seams where their actual retention and pull contracts suffice instead of inventing a parallel generic event framework.
- public.task_change_audit / archive retain old_record plus selected new fields, operation_id and origin_unverified. They are potential forensic evidence, not automatically a complete or trusted inverse receipt. In particular, the catalogue does not expose a full new_record or structural revision. Do not infer that any historical row has trustworthy identity or that the audit is an end-user restoration protocol.
- Connections have UUID primary identity and same-project endpoint foreign keys. IMPORTANT refreshed pg_index readback: an independent partial UNIQUE index uq_connections_project_source_target_active(project_id, source_id, target_id) WHERE deleted_at IS NULL DOES exist. The earlier pg_constraint-only query did not cover standalone indexes and was not evidence of their absence. Preserve distinct historical IDs locally, but remote roundtrip for multiple active original IDs sharing endpoints is an OPEN compatibility gate; do not claim it already works. Audit all active and older-client endpoint-based writers and explicitly migrate the chosen relation-identity contract without deleting or guessing historical relations. Retired writers remain retired. Receipt: tmp/logic-root-production-connection-index-readback-20261206.json.

## Decision 1: preserve history, explicitly describe future relations

1. Task.parentId remains canonical structural truth; derived hierarchy connectors are view data, never persisted business IDs.
2. Unknown historical persisted connections remain byte/field preserving through normalization, mutations, undo, import/merge, export/restore and actual sync. Never classify or tombstone them merely because endpoints overlap a hierarchy connector.
3. Any visual coalescing must retain an accessible selection/edit/export route for every original relation ID and its content. A title-bearing relationship must not disappear behind a structural connector.
4. New relationship semantics must be additive and versioned. Legacy absence stays unknown, not retrospectively guessed. Decide concrete column/model names only after auditing the active connection writer/reader and old-client behavior. Omitted metadata from an old writer must not erase known metadata.
5. Proof must cover model -> mutation -> queue/envelope -> RPC/domain row -> incremental pull -> local hydration -> Flow -> export/import, including nullable legacy records and unsupported future metadata. No local enum-only completion.

## Decision 2: a conditional inverse module, not snapshot replacement

The public interface should expose a small plan/apply surface while hiding storage, owner checks, deduplication and field-level comparison inside the implementation. Do not introduce a new aggregate Store facade.

### Receipt contract

- Versioned client-generated operation UUID, owner UUID, project UUID, operation kind, actual affected original entity UUIDs, and actual changed-field before/after values.
- Capture from the authoritative project received by the durable mutator and its final result, including layout side effects. Do not construct evidence from a stale metadata shell or from the intended direct children alone.
- Store only data needed for the inverse and its evidence. Do not retain full project snapshots or duplicate unrelated user content to solve a structural operation.
- Persist the local mutation, immutable recovery evidence and pending command in one proven local durable transaction. If any part fails, publish no successful settlement.
- Prefer the existing immutable envelope/intent and domain result transports. Explicitly pin required recovery evidence through command completion/archival/compaction for as long as its deleted entities remain recoverable. A separate generic event history is not the default solution.
- Remote evidence must be bound to the admitted operation identity/digest and actual applied result. Server application must verify owner/project/entity scope and capture or validate its own actual pre/postconditions; never trust a client-supplied preimage as arbitrary write authority.
- An atomic IndexedDB commit does not establish remote batch atomicity. Server settlement and pull/restore must have separate evidence.

### Plan and apply contract

- Pure iterative plan, O(tasks + connections + changed fields), with cycle, depth<=100, identity, endpoint and project validation. Use maps/sets; do not scan a full tree separately for each relation.
- Separate structural modifications from content-only edits: a later content edit must survive restoration. Changed structural intent must not be silently overwritten.
- Equal current values do not prove absence of intervening edits. The implementation must establish a structural mutation/revision witness across local tabs, reload and old-client remote writes. Existing updatedAt alone cannot both identify ABA and permit unrelated content edits.
- Recheck owner generation and all required structural preconditions inside the actual durable apply, not only before awaiting a write.
- Full-original-structure restore is successful only if all required plan entries apply. Missing evidence, a later move, an unavailable entity, a cycle or an unsupported remote contract yields an explainable non-success. Parent-only or approved partial recovery must be explicitly distinct, never reported as full restore.
- Retry is idempotent. A stale/failed/aborted result cannot clear current pending data, remove tombstones, emit a success toast or release another owner generation's in-flight action.
- Preserve the existing LWW synchronization contract; do not silently replace it globally. Integrate conditional structural recovery at the existing operation settlement seam, with original payload/evidence retained on conflict or unsupported capability.

### Legacy recovery

A verified operation-scoped audit/preimage may support a legacy recovery plan only after completeness and identity have been proven. Time proximity, endpoint coincidence or a matching title is not that proof. When evidence is absent, preserve the deleted entity and exportability; a parent-only fallback is not full closure.

## Implementation order and disjoint ownership

1. LC-REL worker: stop heuristic persisted deletion / import dropping, migrate contrary tests deliberately, prove actual import/export/mutation/Flow reachability.
2. UI worker: finish semantic preview merge; real TrashModal action catch/finally, same-owner deduplication, new-owner independence, stale completion fencing, ready/error/pending real-component previews.
3. Services worker: finish CAS/durable export/replay blockers first, preserving existing expected-record protection and original identity witnesses.
4. After those lanes stabilize, assign explicit future relation metadata / SQL compatibility and full structural receipt capture / inverse integration as disjoint phases against this contract. Do not claim phase 4 already exists.
5. Primary: independently rerun merged source gates, verify exact source hashes and public RPC SQL replay, then coordinate authorized release and nondestructive original-checkout reconciliation.

## Required acceptance matrix

- Ordinary delete, keep-children delete, cascade/batch delete, root/nested/unassigned/archived parent, deleted descendants, relation content and layout side effects.
- Later content edit, later move, A->B->A structural edit, repeated click, crash between commit/ACK, restart, two tabs, two devices, offline delete+restore before ACK, owner/project change and stale completion.
- Pending and completed/archived command export/import; original UUIDs and body content; receipt retention and malformed/missing receipt; no unsafe fallback when remote capability is missing.
- Legacy unknown relationship, multiple original relation IDs with identical endpoints, import merge into an existing project, relation edit/delete/undo, actual Flow selection and content visibility.
- Local transaction failure, RPC rejection/conflict, incomplete remote batch, RLS cross-owner negative cases, bounded query/index behavior and largest supported project shape.
- Real component default/result preview URLs and mount tests; Android/physical phone; same-SHA actual served assets and authenticated end-to-end acceptance. Local tests are not a substitute for these final scopes.

## Release / source preservation

The user reaffirmed release of all authorized workspace work after root-cause closure. First finish the candidate, freeze and verify it, preserve recovery refs/exportability, and obtain exact target-bound migration/deployment/smoke/rollback evidence. Then reconcile original source bytes through reviewed commits and verified ancestry. Never reset/clean/delete original work to manufacture a clean checkout. All unfinished gates stay explicit; goal remains active; productionProof=false.
