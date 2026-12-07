import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  buildTaskStructureKeepChildrenRpcPayload,
  parseTaskStructureKeepChildrenAppliedReceipt,
  parseTaskStructureKeepChildrenRestoreReceipt,
  validateTaskStructureKeepChildrenDeclaration,
  type TaskStructureKeepChildrenDeclaration,
  TaskStructureKeepChildrenManifestError,
} from '../../models/task-structure-keep-children-manifest';

const migration = readFileSync(
  'supabase/migrations/20261207110000_task_structure_keep_children_manifest.sql',
  'utf8',
);
const sqlTest = readFileSync('supabase/tests/task-structure-keep-children-manifest.sql', 'utf8');

const operationId = '11111111-1111-4111-8111-111111111111';
const projectId = '22222222-2222-4222-8222-222222222222';
const parentId = '33333333-3333-4333-8333-333333333333';
const childId = '44444444-4444-4444-8444-444444444444';

function declaration(overrides: Partial<TaskStructureKeepChildrenDeclaration> = {}): TaskStructureKeepChildrenDeclaration {
  return {
    version: 1,
    operationId,
    projectId,
    deletedTaskId: parentId,
    members: [
      { taskId: parentId, expectedPreRevision: '7', parentId: null, stage: 2, order: 1, rank: 100, x: 0, y: 0, shortId: 'A',
        deletedAt: null, parkingMeta: null, postParentId: null, postStage: null, postOrder: 1, postRank: 100,
        postX: 0, postY: 0, postShortId: 'A', postDeletedAt: '2026-12-07T00:00:00.000Z', postParkingMeta: null },
      { taskId: childId, expectedPreRevision: '3', parentId, stage: 3, order: 2, rank: 200, x: 10, y: 20, shortId: 'B',
        deletedAt: null, parkingMeta: null, postParentId: null, postStage: 1, postOrder: 2, postRank: 200,
        postX: 10, postY: 20, postShortId: 'B', postDeletedAt: null, postParkingMeta: null },
    ],
    ...overrides,
  };
}

describe('task structure keep-children manifest contract', () => {
  it('is an operation-bound, transaction-scoped migration rather than a full-row backup', () => {
    expect(migration).toContain('CREATE TABLE IF NOT EXISTS public.task_structure_operation_manifests');
    expect(migration).toContain('CREATE TABLE IF NOT EXISTS public.task_structure_operation_members');
    expect(migration).toContain('request_digest TEXT NOT NULL CHECK (request_digest ~ \'^[0-9a-f]{64}$\')');
    expect(migration).toContain('manifest_digest TEXT NOT NULL CHECK (manifest_digest ~ \'^[0-9a-f]{64}$\')');
    expect(migration).not.toMatch(/CREATE TABLE[^;]*\b(content|title|attachments|tags|attention_meta)\b/is);
    expect(migration).toContain("kind TEXT NOT NULL CHECK (kind = 'keep-children')");
    expect(migration).toContain('ALTER TABLE public.task_structure_operation_manifests FORCE ROW LEVEL SECURITY');
    expect(migration).toContain('ALTER TABLE public.task_structure_operation_members FORCE ROW LEVEL SECURITY');
    expect(migration).toContain('task_structure_manifests_owner_access');
    expect(migration).toContain('task_structure_members_owner_access');
    expect(migration).toContain('rolbypassrls');
    expect(migration).toContain('rolsuper');
    expect(migration).toContain('REVOKE ALL ON TABLE public.task_structure_operation_manifests');
    expect(migration).toContain('REVOKE ALL ON TABLE public.task_structure_operation_members');
    expect(migration).not.toContain('Deliberate: not FORCE');
    expect(migration).toContain('INSERT INTO public.sync_operation_log');
    expect(migration).toContain("'task-structure-keep-children'");
  });

  it('fails closed without 070 and uses auth.uid rather than caller owner authority', () => {
    expect(migration).toContain('20261207110000 requires 20261206070000_task_structure_revision.sql');
    expect(migration).toContain("v_owner UUID := auth.uid();");
    expect(migration).not.toMatch(/v_owner\s*:=\s*\(payload->>'owner/);
    expect(migration).toContain('operation_identity_mismatch');
    expect(migration).toContain('operation_payload_mismatch');
    expect(migration).toContain('pg_advisory_xact_lock');
    expect(migration).toContain('ORDER BY m.task_id');
  });

  it('rechecks current project ownership and active state before replay, restore, read or lookup', () => {
    expect(migration.match(/project_not_owned_or_deleted/g)).toHaveLength(5);
    expect(migration).toContain('IF v_existing.operation_id IS NOT NULL THEN');
    expect(sqlTest).toContain('owner-transfer denial wrote task or manifest state');
    expect(sqlTest).toContain('deleted-project denial wrote task or manifest state');
    expect(sqlTest).toContain('PASS: project ownership/active state fences replay restore read and lookup');
  });

  it('locks the complete member set and rejects missing/extra declared members', () => {
    expect(migration).toContain('ORDER BY t.id');
    expect(migration).toContain('FOR UPDATE');
    expect(migration).toContain('keep-children member missing');
    expect(migration).toContain('keep-children direct child set mismatch');
    // Layout rebalance can affect non-child members; only their structure move is prohibited.
    expect(migration).toContain('keep-children member role transition invalid');
    expect(migration).toContain('keep-children changed member count');
    expect(migration).toContain('keep-children declared preimage mismatch');
    expect(migration).toContain('keep-children postimage mismatch');
  });

  it('restores only exact postimages and advances each revision exactly once', () => {
    expect(migration).toContain('member_revision_or_postimage_mismatch');
    expect(migration).toContain('t.structure_revision <> m.post_structure_revision + 1');
    expect(migration).toContain('structure restore postcondition mismatch');
    expect(migration).toContain('status = \'restored\'');
    expect(migration).toContain('restore_request_digest');
    for (const field of ['parent_id', 'stage', '"order"', 'rank', 'x', 'y', 'short_id', 'deleted_at']) {
      expect(migration).toContain(`pre_${field.replaceAll('"', '')}`);
    }
    // Task restore may not touch content or attachments. Connection restore
    // legitimately rewrites its own title/description metadata from the manifest.
    for (const forbidden of ['content =', 'attachments =', 'tags =', 'attention_meta =']) {
      expect(migration).not.toContain(forbidden);
    }
    expect(migration.match(/title\s*=/g)).toEqual(['title =']);
    expect(migration).toContain('title = m.pre_title');
  });

  it('grants only authenticated RPC execution and keeps helpers private', () => {
    expect(migration).toMatch(/GRANT EXECUTE ON FUNCTION public\.sync_apply_task_structure_keep_children_v1\(jsonb\)\r?\n  TO authenticated;/);
    expect(migration).toMatch(/GRANT EXECUTE ON FUNCTION public\.sync_restore_task_structure_operation_v1\(jsonb\)\r?\n  TO authenticated;/);
    expect(migration).toContain('REVOKE ALL ON FUNCTION public.task_structure_manifest_digest');
    expect(migration).toContain('REVOKE ALL ON FUNCTION public.task_structure_validate_members');
    expect(migration).not.toMatch(/GRANT EXECUTE[^;]+(anon|service_role)/i);
  });

  it('has sandbox coverage for incomplete sets, stale revisions, content preservation and idempotence', () => {
    expect(sqlTest).toContain('missing direct child');
    expect(sqlTest).toContain('stale revision');
    expect(sqlTest).toContain('content preserved');
    expect(sqlTest).toContain('idempotent');
    expect(sqlTest).toContain('ROLLBACK');
    expect(sqlTest).toContain('forward operation settlement missing');
    expect(sqlTest).toContain('restorable soft delete must not write a task tombstone');
  });
  it('rejects declarations with missing parent, duplicate or unrelated member reparenting before RPC', () => {
    expect(() => validateTaskStructureKeepChildrenDeclaration(declaration())).not.toThrow();
    expect(() => validateTaskStructureKeepChildrenDeclaration(declaration({ deletedTaskId: '55555555-5555-4555-8555-555555555555' }))).toThrow(TaskStructureKeepChildrenManifestError);
    expect(() => validateTaskStructureKeepChildrenDeclaration(declaration({
      members: [declaration().members[0], declaration().members[1], declaration().members[1]],
    }))).toThrow('duplicate-member');
    expect(() => validateTaskStructureKeepChildrenDeclaration(declaration({
      members: [declaration().members[0], { ...declaration().members[1], parentId: '66666666-6666-4666-8666-666666666666' }],
    }))).toThrow('non-child-member-move');
  });

  it('maps camelCase declaration to the SQL wire shape without inventing preimages', () => {
    const payload = buildTaskStructureKeepChildrenRpcPayload(declaration());
    expect(payload).toEqual({
      operation_id: operationId,
      project_id: projectId,
      deleted_task_id: parentId,
      connections: [],
      members: [
        { task_id: parentId, expected_pre_revision: '7', parent_id: null, stage: 2, order: 1, rank: 100, x: 0, y: 0, short_id: 'A',
          deleted_at: null, parking_meta: null, post_parent_id: null, post_stage: null, post_order: 1, post_rank: 100,
          post_x: 0, post_y: 0, post_short_id: 'A', post_deleted_at: '2026-12-07T00:00:00.000Z', post_parking_meta: null },
        { task_id: childId, expected_pre_revision: '3', parent_id: parentId, stage: 3, order: 2, rank: 200, x: 10, y: 20, short_id: 'B',
          deleted_at: null, parking_meta: null, post_parent_id: null, post_stage: 1, post_order: 2, post_rank: 200,
          post_x: 10, post_y: 20, post_short_id: 'B', post_deleted_at: null, post_parking_meta: null },
      ],
    });
  });

  it('parses complete applied and restore receipts and rejects count/digest drift', () => {
    const applied = parseTaskStructureKeepChildrenAppliedReceipt({
      status: 'applied', operation_id: operationId, project_id: projectId, member_count: 2, connection_count: 0, connection_manifest: [],
      request_digest: 'a'.repeat(64), manifest_digest: 'b'.repeat(64),
      members: [
        { task_id: parentId, pre_revision: '7', post_revision: '8' },
        { task_id: childId, pre_revision: '3', post_revision: '4' },
      ],
    });
    expect(applied.memberCount).toBe(2);
    expect(() => parseTaskStructureKeepChildrenAppliedReceipt({
      status: 'applied', operation_id: operationId, project_id: projectId, member_count: 2, connection_count: 0, connection_manifest: [],
      request_digest: 'a'.repeat(64), manifest_digest: 'b'.repeat(64),
      members: [{ task_id: parentId, pre_revision: '7', post_revision: '8' }],
    })).toThrow('member-count-mismatch');
    expect(() => parseTaskStructureKeepChildrenAppliedReceipt({
      status: 'applied', operation_id: operationId, project_id: projectId, member_count: 2, connection_count: 0, connection_manifest: [],
      request_digest: 'A'.repeat(64), manifest_digest: 'b'.repeat(64),
      members: [],
    })).toThrow('invalid-requestDigest');

    const restored = parseTaskStructureKeepChildrenRestoreReceipt({
      status: 'applied', operation_id: operationId, restore_operation_id: '77777777-7777-4777-8777-777777777777',
      project_id: projectId, manifest_digest: 'b'.repeat(64), restored_count: 2, connection_count: 0, restored_connection_count: 0, connection_ids: [],
      members: [
        { task_id: parentId, restored_revision: '9' },
        { task_id: childId, restored_revision: '5' },
      ],
    });
    expect(restored.restoredCount).toBe(2);
  });
});
