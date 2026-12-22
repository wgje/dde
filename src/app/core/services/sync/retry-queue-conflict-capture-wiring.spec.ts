import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConflictStorageService } from '../../../../services/conflict-storage.service';
import { PermanentFailureError } from '../../../../utils/permanent-failure-error';
import { ProjectDataService } from './project-data.service';
import { createRetryQueueServiceSpecHarness, type RetryQueueServiceSpecHarness } from './retry-queue-service.spec-fixture';
import { createProject, createTask } from './retry-queue-test-data.spec-helpers';
import type { ConflictRecord } from '../../../../services/conflict-storage.helpers';
import { mergeConflictRecords } from '../../../../services/conflict-storage.helpers';

const OPERATION = '00000000-0000-4000-8000-0000000000b1';
const teardowns: RetryQueueServiceSpecHarness[] = [];

afterEach(async () => {
  for (const harness of teardowns.splice(0)) await harness.teardown();
  vi.restoreAllMocks();
});

describe('RetryQueue project stale-CAS evidence wiring', () => {
  it('loads the owner-scoped remote baseline at the RPC watermark before retiring the retry item', async () => {
    const records = new Map<string, ConflictRecord>();
    const conflictStorage = {
      getConflict: vi.fn(async (id: string) => records.get(id) ?? null),
      saveConflict: vi.fn(async (record: ConflictRecord, options?: { pendingTaskDeleteIntent?: 'replace' | 'preserve' }) => {
        records.set(record.projectId, mergeConflictRecords(records.get(record.projectId), record, options));
        return true;
      }),
    };
    const localProject = { ...createProject('project-rpc-conflict'), updatedAt: '2026-12-01T09:00:00.000Z' };
    const remoteProject = {
      ...localProject,
      name: 'Remote baseline',
      updatedAt: '2026-12-01T11:00:00.000Z',
      tasks: [createTask('remote-task')],
    };
    const loadFullProjectFresh = vi.fn().mockResolvedValue(remoteProject);
    const harness = createRetryQueueServiceSpecHarness({ providers: [
      { provide: ConflictStorageService, useValue: conflictStorage },
      { provide: ProjectDataService, useValue: { loadFullProjectFresh } },
    ] });
    teardowns.push(harness);
    vi.spyOn(harness.service, 'persistNow').mockResolvedValue(true);

    const rpcError = new PermanentFailureError(
      'Version conflict',
      Object.assign(new Error('remote newer'), { code: 'SYNC_RPC_REMOTE_NEWER' }),
      { operation: 'pushProject', reason: 'stale_project_payload', remoteUpdatedAt: '2026-12-01T10:00:00.000Z' },
    );
    vi.mocked(harness.handler.pushProject).mockRejectedValue(rpcError);
    harness.service.add('project', 'upsert', localProject, localProject.id, 'test-user', undefined, undefined, undefined, OPERATION);
    harness.setOnline(true);

    await harness.service.processQueueSlice({ maxItems: 1, maxDurationMs: 1000 });

    expect(loadFullProjectFresh).toHaveBeenCalledWith(
      localProject.id, 'test-user', '2026-12-01T10:00:00.000Z',
    );
    expect(records.get(localProject.id)).toMatchObject({
      localProject,
      remoteProject,
      remoteSnapshotFresh: true,
      ownerUserId: 'test-user',
    });
    expect(harness.service.length).toBe(0);
    expect(harness.toastMock.success).not.toHaveBeenCalled();
  });
});
