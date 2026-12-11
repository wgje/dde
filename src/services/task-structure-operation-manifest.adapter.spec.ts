import { describe, expect, it } from 'vitest';
import {
  buildTaskStructureDeclarationFromReadback,
  parseTaskStructureOperationManifest,
  parseTaskStructureRecoveryManifest,
} from './task-structure-operation-manifest.adapter';
import {
  structureValuesEqual,
  type TaskStructureKeepChildrenPlan,
  type TaskStructureRestorePlan,
} from './task-structure-keep-children-plan';

const projectId = '20000000-0000-4000-8000-000000000001';
const parentId = '00000000-0000-4000-8000-000000000001';
const rootId = '00000000-0000-4000-8000-000000000003';
const connectionId = '00000000-0000-4000-8000-000000000002';
const forwardOperationId = '10000000-0000-4000-8000-000000000001';
const restoreOperationId = '10000000-0000-4000-8000-000000000003';
const requestDigest = 'b'.repeat(64);
const manifestDigest = 'c'.repeat(64);
const localDeletedAt = '2026-12-07T00:00:00.000Z';
const postgresDeletedAt = '2026-12-07T00:00:00.000000+00:00';

const active = {
  parentId: rootId, stage: 2, order: 1, rank: 10000, x: 0, y: 0,
  shortId: 'P', deletedAt: null, parkingMeta: null,
};
const deletedPost = { ...active, stage: null, deletedAt: localDeletedAt, parkingMeta: null };

const forwardPlan: TaskStructureKeepChildrenPlan = {
  version: 1, kind: 'keep-children', projectId, deletedTaskId: parentId,
  members: [{ taskId: parentId, pre: active, post: deletedPost }],
  connectionIds: [connectionId],
};
const restorePlan: TaskStructureRestorePlan = {
  version: 1, kind: 'keep-children-restore', projectId, deletedTaskId: parentId,
  operationId: forwardOperationId,
  members: [{ taskId: parentId, pre: deletedPost, post: active }],
  connectionIds: [connectionId],
};

function manifestMember() {
  return {
    task_id: parentId.toUpperCase(),
    pre_revision: '0', post_revision: '1',
    pre_parent_id: rootId.toUpperCase(), pre_stage: 2, pre_order: 1, pre_rank: 10000,
    pre_x: 0, pre_y: 0, pre_short_id: 'P', pre_deleted_at: null, pre_parking_meta: null,
    post_parent_id: rootId.toUpperCase(), post_stage: null, post_order: 1, post_rank: 10000,
    post_x: 0, post_y: 0, post_short_id: 'P', post_deleted_at: postgresDeletedAt,
    post_parking_meta: null,
  };
}

function manifestEnvelope(overrides: Record<string, unknown> = {}) {
  return {
    status: 'ok',
    manifest_status: 'applied',
    operation_id: forwardOperationId.toUpperCase(),
    deleted_task_id: parentId.toUpperCase(),
    project_id: projectId.toUpperCase(),
    member_count: 1,
    connection_count: 1,
    connection_manifest: [{ connection_id: connectionId.toUpperCase() }],
    request_digest: requestDigest,
    manifest_digest: manifestDigest,
    restore_operation_id: null,
    members: [manifestMember()],
    ...overrides,
  };
}

describe('task structure operation manifest adapter', () => {
  it('adapts the real ok/applied get envelope into a bound applied receipt', () => {
    const manifest = parseTaskStructureOperationManifest(
      { status: 'ok', raw: manifestEnvelope() }, forwardPlan, forwardOperationId, 'forward',
    );
    expect(manifest.manifestStatus).toBe('applied');
    expect(manifest.manifestDigest).toBe(manifestDigest);
    expect(manifest.restoreOperationId).toBeNull();
    expect(manifest.receipt.operationId.toUpperCase()).toBe(forwardOperationId.toUpperCase());
  });

  it('adapts the real ok/restored get envelope without widening the receipt model', () => {
    const manifest = parseTaskStructureOperationManifest({
      status: 'ok',
      raw: manifestEnvelope({ manifest_status: 'restored', restore_operation_id: restoreOperationId }),
    }, restorePlan, forwardOperationId, 'inverse');
    expect(manifest.manifestStatus).toBe('restored');
    expect(manifest.restoreOperationId).toBe(restoreOperationId);
  });

  it('rejects arbitrary ok envelopes and applied manifests carrying a restore id', () => {
    expect(() => parseTaskStructureOperationManifest({
      status: 'ok', raw: manifestEnvelope({ manifest_status: 'something-else' }),
    }, forwardPlan, forwardOperationId, 'forward')).toThrow('unexpected structure manifest status');
    expect(() => parseTaskStructureOperationManifest({
      status: 'ok', raw: manifestEnvelope({ restore_operation_id: restoreOperationId }),
    }, forwardPlan, forwardOperationId, 'forward')).toThrow('unexpectedly has restore operation');
  });

  it('binds readback by UUID identity and Postgres timestamp serialization', () => {
    const declaration = buildTaskStructureDeclarationFromReadback({
      status: 'ok',
      raw: {
        status: 'ok',
        project_id: projectId.toUpperCase(),
        members: [{
          task_id: parentId.toUpperCase(), structure_revision: '0',
          parent_id: rootId.toUpperCase(), stage: 2, order: 1, rank: 10000, x: 0, y: 0,
          short_id: 'P', deleted_at: null, parking_meta: null,
        }],
      },
    }, forwardPlan, forwardOperationId);
    expect(declaration.members[0].expectedPreRevision).toBe('0');
    expect(declaration.members[0].parentId).toBe(rootId.toUpperCase());
  });

  it('builds a cross-device restore plan only from the task-scoped server manifest', () => {
    const recovery = parseTaskStructureRecoveryManifest(
      { status: 'ok', raw: manifestEnvelope() }, projectId, parentId,
    );
    expect(recovery.operationId).toBe(forwardOperationId.toUpperCase());
    expect(recovery.restorePlan.members[0]).toMatchObject({
      taskId: parentId.toUpperCase(),
      pre: { stage: null, deletedAt: postgresDeletedAt },
      post: { stage: 2, deletedAt: null },
    });
    expect(recovery.restorePlan.connectionIds).toEqual([connectionId.toUpperCase()]);
    expect(recovery.restorePlan.localStructureRevisions).toEqual({ [parentId]: '1' });
  });

  it('rejects a partial connection preimage instead of treating it as a legacy manifest', () => {
    const partial = {
      ...manifestEnvelope(),
      connection_manifest: [{ connection_id: connectionId.toUpperCase(), pre_deleted_at: postgresDeletedAt }],
    };
    expect(() => parseTaskStructureOperationManifest(
      { status: 'ok', raw: partial },
      { ...forwardPlan, connectionIds: [connectionId, crypto.randomUUID()] },
      forwardOperationId,
      'forward',
    )).toThrow('structure manifest connection set mismatch');
  });

  it('binds a cross-device restore plan to the manifest post revision', () => {
    const recovery = parseTaskStructureRecoveryManifest(
      { status: 'ok', raw: manifestEnvelope() }, projectId, parentId,
    );
    expect(() => parseTaskStructureOperationManifest(
      { status: 'ok', raw: manifestEnvelope() },
      { ...recovery.restorePlan, localStructureRevisions: { [parentId]: '0' } },
      forwardOperationId,
      'inverse',
    )).toThrow('structure manifest local revision mismatch');
  });

  it('compares deleted_at instants while preserving the original payloads', () => {
    expect(structureValuesEqual(deletedPost, {
      ...deletedPost, deletedAt: postgresDeletedAt,
    })).toBe(true);
    expect(structureValuesEqual(deletedPost, {
      ...deletedPost, deletedAt: '2026-12-07T00:00:00.001Z',
    })).toBe(false);
    expect(deletedPost.deletedAt).toBe(localDeletedAt);
  });

  it('maps full v3 connection pre/post snapshots and uses post_deleted_at as the ABA tombstone', () => {
    const v3Connection = {
      connection_id: connectionId.toUpperCase(),
      pre_project_id: projectId.toUpperCase(), pre_source_id: rootId.toUpperCase(), pre_target_id: parentId.toUpperCase(),
      pre_title: 'relation', pre_description: 'desc', pre_updated_at: '2026-12-06T00:00:00.000Z',
      pre_deleted_at: null, pre_identity_version: 1,
      post_project_id: projectId.toUpperCase(), post_source_id: rootId.toUpperCase(), post_target_id: parentId.toUpperCase(),
      post_title: 'relation', post_description: 'desc', post_updated_at: postgresDeletedAt,
      post_deleted_at: postgresDeletedAt, post_identity_version: 1,
    };
    const recovery = parseTaskStructureRecoveryManifest(
      { status: 'ok', raw: manifestEnvelope({ connection_manifest: [v3Connection] }) },
      projectId, parentId,
    );
    const connection = recovery.restorePlan.connections?.[0];
    expect(connection?.deletedAt).toBe(postgresDeletedAt);
    expect(connection?.post).toMatchObject({
      deletedAt: postgresDeletedAt, updatedAt: postgresDeletedAt,
      source: rootId.toUpperCase(), target: parentId.toUpperCase(), identityVersion: 1,
    });
    expect(connection?.pre).toMatchObject({
      deletedAt: null, updatedAt: '2026-12-06T00:00:00.000Z',
      source: rootId.toUpperCase(), target: parentId.toUpperCase(), identityVersion: 1,
    });
  });
});
