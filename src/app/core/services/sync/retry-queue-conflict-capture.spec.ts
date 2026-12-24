import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConflictRecord } from '../../../../services/conflict-storage.helpers';
import { mergeConflictRecords } from '../../../../services/conflict-storage.helpers';
import { ConflictStorageService } from '../../../../services/conflict-storage.service';
import { PermanentFailureError } from '../../../../utils/permanent-failure-error';
import { createRetryQueueServiceSpecHarness, type RetryQueueServiceSpecHarness } from './retry-queue-service.spec-fixture';
import { createConnection, createProject, createTask } from './retry-queue-test-data.spec-helpers';
import { capturePermanentRetryConflict } from './retry-queue-conflict-capture';

const OPERATION = '00000000-0000-4000-8000-0000000000a1';
const teardowns: RetryQueueServiceSpecHarness[] = [];
afterEach(async () => { for (const h of teardowns.splice(0)) await h.teardown(); vi.restoreAllMocks(); });

function createHarness() {
  const records = new Map<string, ConflictRecord>();
  const storage = {
    getConflict: vi.fn(async (id: string) => records.get(id) ?? null),
    saveConflict: vi.fn(async (record: ConflictRecord, options?: { pendingTaskDeleteIntent?: 'replace' | 'preserve' }) => {
      records.set(record.projectId, mergeConflictRecords(records.get(record.projectId), record, options));
      return true;
    }),
  };
  const h = createRetryQueueServiceSpecHarness({ providers: [{ provide: ConflictStorageService, useValue: storage }] });
  teardowns.push(h);
  vi.spyOn(h.service, 'persistNow').mockResolvedValue(true);
  const project = createProject('notification');
  h.projectStateMock.getProjectWithCurrentData.mockReturnValue(project);
  const fail = (code: string) => new PermanentFailureError('Version conflict', Object.assign(new Error('remote newer'), {
    code, details: { remoteEntity: { id: 'remote-entity', updatedAt: '2026-12-01T10:00:00Z' } },
  }));
  return { ...h, records, storage, project, fail };
}

describe('RetryQueue durable conflict capture and notification', () => {
  it('persists a validated fresh remote project snapshot alongside local evidence', async () => {
    const h = createHarness();
    const local = createTask('remote-proof-local');
    h.service.add('task', 'upsert', local, h.project.id, 'test-user', undefined, 'task_full_upsert', undefined, OPERATION);
    const item = h.service.getItems()[0];
    const remote = { ...h.project, updatedAt: '2026-12-01T11:00:00.000Z', tasks: [createTask('remote-task')] };
    const error = new PermanentFailureError('Version conflict', Object.assign(new Error('remote newer'), {
      code: 'TASK_REMOTE_NEWER', details: { remoteUpdatedAt: '2026-12-01T10:00:00.000Z' },
    }));
    const saved = await capturePermanentRetryConflict(item, error, {
      storage: h.storage,
      project: h.project,
      loadRemoteProject: vi.fn().mockResolvedValue(remote),
      warn: vi.fn(),
      isCurrent: () => true,
    });
    expect(saved).toBe(true);
    expect(h.records.get(h.project.id)).toMatchObject({ remoteProject: remote, remoteSnapshotFresh: true });
  });

  it('fails closed when remote snapshot is stale, malformed, or owner fence drifts', async () => {
    const h = createHarness();
    h.service.add('task', 'upsert', createTask('remote-stale-local'), h.project.id, 'test-user', undefined, 'task_full_upsert', undefined, OPERATION);
    const item = h.service.getItems()[0];
    const error = new PermanentFailureError('Version conflict', Object.assign(new Error('remote newer'), {
      code: 'TASK_REMOTE_NEWER', details: { remoteUpdatedAt: '2026-12-01T10:00:00.000Z' },
    }));
    const stale = { ...h.project, updatedAt: '2026-12-01T09:00:00.000Z', tasks: [], connections: [] };
    await capturePermanentRetryConflict(item, error, {
      storage: h.storage, project: h.project, loadRemoteProject: vi.fn().mockResolvedValue(stale), warn: vi.fn(), isCurrent: () => true,
    });
    expect(h.records.get(h.project.id)?.remoteProject).toBeUndefined();

    h.records.clear();
    const malformed = { ...h.project, updatedAt: '2026-12-01T11:00:00.000Z', tasks: [{ id: 'missing-content' }] } as unknown as typeof h.project;
    await capturePermanentRetryConflict(item, error, {
      storage: h.storage, project: h.project, loadRemoteProject: vi.fn().mockResolvedValue(malformed), warn: vi.fn(), isCurrent: () => true,
    });
    expect(h.records.get(h.project.id)?.remoteProject).toBeUndefined();

    h.records.clear();
    let current = true;
    await capturePermanentRetryConflict(item, error, {
      storage: h.storage, project: h.project,
      loadRemoteProject: vi.fn(async () => { current = false; return { ...h.project, updatedAt: '2026-12-01T11:00:00.000Z', tasks: [], connections: [] }; }),
      warn: vi.fn(), isCurrent: () => current,
    });
    expect(h.records.get(h.project.id)?.remoteProject).toBeUndefined();
  });

  it.each(['task', 'connection', 'project'] as const)('%s permanent conflicts reach the conflict center before terminal archival', async type => {
    const h = createHarness();
    const entity = type === 'task' ? createTask('retry-local') : type === 'connection' ? createConnection('retry-local') : h.project;
    const handler = type === 'task' ? h.handler.pushTask : type === 'connection' ? h.handler.pushConnection : h.handler.pushProject;
    vi.mocked(handler).mockRejectedValue(h.fail(type === 'project' ? 'SYNC_RPC_REMOTE_NEWER' : `${type.toUpperCase()}_REMOTE_NEWER`));
    h.service.add(type, 'upsert', entity, h.project.id, 'test-user', undefined, type === 'task' ? 'task_full_upsert' : undefined, undefined, OPERATION);
    const original = h.service.getItems()[0];
    h.setOnline(true);
    await h.service.processQueueSlice({ maxItems: 1, maxDurationMs: 1000 });
    expect(h.storage.saveConflict).toHaveBeenCalledOnce();
    const record = h.records.get(h.project.id)!;
    expect(record).toMatchObject({ ownerUserId: 'test-user', acknowledged: false, localProject: { id: h.project.id } });
    if (type !== 'project') expect(record.operationConflicts?.[0]).toMatchObject({ actionId: original.id, operationId: OPERATION, localEntity: entity });
    else expect(record.localProject).toEqual(entity);
    expect(h.toastMock.warning).toHaveBeenCalledExactlyOnceWith('检测到数据冲突', expect.stringContaining(h.project.name));
    expect(h.service.length).toBe(0);
    const archive = localStorage.getItem('nanoflow.retry-queue.legacy-review.test-user');
    expect(archive).toContain(original.id);
    expect(archive).toContain(OPERATION);
  });

  it('captures connection endpoint identity conflicts without deleting the original relation', async () => {
    const h = createHarness();
    const local = createConnection('identity-local');
    vi.mocked(h.handler.pushConnection).mockRejectedValue(new PermanentFailureError(
      'Connection endpoint identity conflict',
      Object.assign(new Error('remote endpoint identity occupied'), {
        code: 'CONNECTION_ENDPOINT_IDENTITY_CONFLICT',
        isRetryable: false,
        details: 'connectionId=identity-local, remoteConnectionId=identity-remote, projectId=notification',
      }),
      { operation: 'pushConnection.endpointIdentityConflict', connectionId: local.id, projectId: h.project.id },
    ));
    h.service.add('connection', 'upsert', local, h.project.id, 'test-user', undefined, undefined, undefined, OPERATION);
    const original = structuredClone(h.service.getItems()[0]);
    h.setOnline(true);
    await h.service.processQueueSlice({ maxItems: 1, maxDurationMs: 1000 });

    const record = h.records.get(h.project.id)!;
    expect(record.operationConflicts?.[0]).toMatchObject({
      actionId: original.id,
      operationId: OPERATION,
      localEntity: local,
      code: 'CONNECTION_ENDPOINT_IDENTITY_CONFLICT',
      reason: 'identity-conflict',
    });
    expect(h.service.length).toBe(0);
    expect(h.toastMock.warning).toHaveBeenCalledOnce();
  });

  it('preserves an existing project pending-delete intent during a task operation-conflict patch', async () => {
    const h = createHarness();
    h.records.set(h.project.id, {
      projectId: h.project.id,
      ownerUserId: 'test-user',
      localProject: h.project,
      conflictedAt: '2026-12-01T09:00:00.000Z',
      localVersion: 1,
      reason: 'version_mismatch',
      pendingTaskDeleteIds: ['pending-delete'],
      pendingTaskDeleteBaseUpdatedAtMap: { 'pending-delete': '2026-12-01T08:00:00.000Z' },
    });
    vi.mocked(h.handler.pushTask).mockRejectedValue(h.fail('TASK_REMOTE_NEWER'));
    h.service.add('task', 'upsert', createTask('retry-task-patch'), h.project.id, 'test-user', undefined, 'task_full_upsert', undefined, OPERATION);
    h.setOnline(true);
    await h.service.processQueueSlice({ maxItems: 1, maxDurationMs: 1000 });

    const record = h.records.get(h.project.id)!;
    expect(record.pendingTaskDeleteIds).toEqual(['pending-delete']);
    expect(record.pendingTaskDeleteBaseUpdatedAtMap).toEqual({ 'pending-delete': '2026-12-01T08:00:00.000Z' });
    expect(h.storage.saveConflict).toHaveBeenLastCalledWith(expect.anything(), { pendingTaskDeleteIntent: 'preserve' });
  });

  it('keeps the original pending operation without retry burn or success toast when durable conflict storage rejects it', async () => {
    const h = createHarness();
    h.storage.saveConflict.mockResolvedValue(false);
    vi.mocked(h.handler.pushTask).mockRejectedValue(h.fail('TASK_REMOTE_NEWER'));
    h.service.add('task', 'upsert', createTask('storage-rejected'), h.project.id, 'test-user', undefined, 'task_full_upsert', undefined, OPERATION);
    const original = structuredClone(h.service.getItems()[0]);
    h.setOnline(true);
    await h.service.processQueueSlice({ maxItems: 1, maxDurationMs: 1000 });
    expect(h.service.getItems()).toEqual([original]);
    expect(h.toastMock.warning).not.toHaveBeenCalled();
    expect(h.toastMock.success).not.toHaveBeenCalled();
    expect(localStorage.getItem('nanoflow.retry-queue.legacy-review.test-user')).toBeNull();
  });

  it('notifies once for independent entity conflicts in one unresolved project and retains both operation identities', async () => {
    const h = createHarness();
    vi.mocked(h.handler.pushTask).mockRejectedValue(h.fail('TASK_REMOTE_NEWER'));
    vi.mocked(h.handler.pushConnection).mockRejectedValue(h.fail('CONNECTION_REMOTE_NEWER'));
    h.service.add('task', 'upsert', createTask('one'), h.project.id, 'test-user', undefined, 'task_full_upsert', undefined, OPERATION);
    h.service.add('connection', 'upsert', createConnection('two'), h.project.id, 'test-user');
    const original = h.service.getItems();
    h.setOnline(true);
    await h.service.processQueueSlice({ maxItems: 2, maxDurationMs: 1000 });
    expect(h.toastMock.warning).toHaveBeenCalledOnce();
    expect(h.records.get(h.project.id)?.operationConflicts?.map(e => e.operationId).sort()).toEqual(original.map(e => e.operationId).sort());
    expect(h.service.length).toBe(0);
  });

  it('does not notify a different owner after an in-flight durable save completes', async () => {
    const h = createHarness();
    let release!: (saved: boolean) => void;
    h.storage.saveConflict.mockImplementationOnce(() => new Promise<boolean>(resolve => { release = resolve; }));
    vi.mocked(h.handler.pushTask).mockRejectedValue(h.fail('TASK_REMOTE_NEWER'));
    h.service.add('task', 'upsert', createTask('owner-drift'), h.project.id, 'test-user', undefined, 'task_full_upsert');
    h.setOnline(true);
    const processing = h.service.processQueueSlice({ maxItems: 1, maxDurationMs: 1000 });
    await vi.waitFor(() => expect(h.storage.saveConflict).toHaveBeenCalledOnce());
    h.authServiceMock.currentUserId.mockReturnValue('another-owner');
    release(true);
    await processing;
    expect(h.toastMock.warning).not.toHaveBeenCalled();
  });
});
