import { Injector, runInInjectionContext } from '@angular/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskSyncOperationsService } from '../core-bridge';
import { TaskStructureManifestRecoveryService } from './task-structure-manifest-recovery.service';

const projectId = '20000000-0000-4000-8000-000000000001';
const parentId = '00000000-0000-4000-8000-000000000001';
const rootId = '00000000-0000-4000-8000-000000000003';
const connectionId = '00000000-0000-4000-8000-000000000002';
const operationId = '10000000-0000-4000-8000-000000000001';
const digest = 'c'.repeat(64);
const deletedAt = '2026-12-07T00:00:00.000Z';

function envelope(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    status: 'ok', manifest_status: 'applied', operation_id: operationId,
    deleted_task_id: parentId, project_id: projectId, member_count: 1, connection_count: 1,
    connection_manifest: [{ connection_id: connectionId }],
    request_digest: 'b'.repeat(64), manifest_digest: digest, restore_operation_id: null,
    members: [{
      task_id: parentId, pre_revision: '0', post_revision: '1',
      pre_parent_id: rootId, pre_stage: 2, pre_order: 1, pre_rank: 10000,
      pre_x: 0, pre_y: 0, pre_short_id: 'P', pre_deleted_at: null, pre_parking_meta: null,
      post_parent_id: rootId, post_stage: null, post_order: 1, post_rank: 10000,
      post_x: 0, post_y: 0, post_short_id: 'P', post_deleted_at: deletedAt,
      post_parking_meta: null,
    }],
    ...overrides,
  };
}

describe('TaskStructureManifestRecoveryService', () => {
  let service: TaskStructureManifestRecoveryService;
  let getTaskStructureOperationForTask: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    getTaskStructureOperationForTask = vi.fn();
    const injector = Injector.create({
      providers: [{
        provide: TaskSyncOperationsService,
        useValue: { getTaskStructureOperationForTask },
      }],
    });
    service = runInInjectionContext(injector, () => new TaskStructureManifestRecoveryService());
  });

  it('treats only the exact manifest_not_found result as absence', async () => {
    getTaskStructureOperationForTask.mockResolvedValueOnce({ status: 'rejected', reason: 'manifest_not_found' });
    await expect(service.loadRestorePlan(projectId, parentId)).resolves.toBeNull();
    getTaskStructureOperationForTask.mockResolvedValueOnce({ status: 'rejected', reason: 'permission_denied' });
    await expect(service.loadRestorePlan(projectId, parentId)).rejects.toThrow('structure recovery lookup failed');
  });

  it('adapts the owner-bound applied manifest into an inverse restore plan', async () => {
    getTaskStructureOperationForTask.mockResolvedValueOnce({ status: 'ok', raw: envelope() });
    const manifest = await service.loadRestorePlan(projectId, parentId);
    expect(getTaskStructureOperationForTask).toHaveBeenCalledWith(projectId, parentId, undefined);
    expect(manifest).toMatchObject({
      operationId,
      projectId,
      deletedTaskId: parentId,
      manifestDigest: digest,
      restorePlan: {
        operationId,
        connectionIds: [connectionId],
        members: [{
          taskId: parentId,
          pre: { stage: null, deletedAt },
          post: { stage: 2, deletedAt: null },
        }],
      },
    });
  });

  it('propagates transport or ambiguous manifest failures', async () => {
    getTaskStructureOperationForTask.mockRejectedValueOnce(new Error('network down'));
    await expect(service.loadRestorePlan(projectId, parentId)).rejects.toThrow('network down');
  });
});
