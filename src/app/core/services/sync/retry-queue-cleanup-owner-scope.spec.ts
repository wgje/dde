import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AUTH_CONFIG } from '../../../../config/auth.config';
import type { RetryQueueItem, RetryQueueService } from './retry-queue.service';
import type { RetryQueueServiceSpecHarness } from './retry-queue-service.spec-fixture';
import { createRetryQueueServiceSpecHarness } from './retry-queue-service.spec-fixture';
import { createTask } from './retry-queue-test-data.spec-helpers';

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';

type QueueInternals = {
  queue: RetryQueueItem[];
  hiddenQueueItems: RetryQueueItem[];
};

function makeProjectRetry(
  label: string,
  sourceUserId?: string,
  taskIdsToDelete: string[] = [`task-${label}`],
): RetryQueueItem {
  const item: RetryQueueItem = {
    id: crypto.randomUUID(),
    operationId: crypto.randomUUID(),
    type: 'project',
    operation: 'delete',
    data: { id: PROJECT_ID, name: label } as unknown as RetryQueueItem['data'],
    retryCount: 0,
    createdAt: Date.now(),
    taskIdsToDelete,
  };
  return sourceUserId === undefined ? item : { ...item, sourceUserId };
}

function makeTaskRetry(label: string, sourceUserId?: string): RetryQueueItem {
  const item: RetryQueueItem = {
    id: crypto.randomUUID(),
    operationId: crypto.randomUUID(),
    type: 'task',
    operation: 'upsert',
    data: createTask(label),
    projectId: PROJECT_ID,
    retryCount: 0,
    createdAt: Date.now(),
  };
  return sourceUserId === undefined ? item : { ...item, sourceUserId };
}

function internals(service: RetryQueueService): QueueInternals {
  return service as unknown as QueueInternals;
}

describe('retry queue owner-scoped cleanup resolution', () => {
  let harness: RetryQueueServiceSpecHarness;

  beforeEach(() => {
    harness = createRetryQueueServiceSpecHarness();
  });

  afterEach(async () => {
    await harness.teardown();
  });

  it('resolves the current owner for project retry queries when sourceUserId is omitted', () => {
    const current = makeProjectRetry('current', 'test-user', ['task-current']);
    const foreign = makeProjectRetry('foreign', 'other-user', ['task-other']);
    const service = internals(harness.service);
    service.queue = [current];
    service.hiddenQueueItems = [foreign];

    expect(harness.service.hasProjectRetryForOwner(PROJECT_ID)).toBe(true);
    expect(harness.service.getProjectRetryTaskIdsToDeleteForOwner(PROJECT_ID))
      .toEqual(['task-current']);

    service.queue = [];
    service.hiddenQueueItems = [foreign];
    expect(harness.service.hasProjectRetryForOwner(PROJECT_ID)).toBe(false);
    expect(harness.service.getProjectRetryTaskIdsToDeleteForOwner(PROJECT_ID)).toBeUndefined();
  });

  it('removes legacy unowned project rows for the local-mode owner and keeps other owners', () => {
    harness.authServiceMock.currentUserId.mockReturnValue(AUTH_CONFIG.LOCAL_MODE_USER_ID);
    const legacyProject = makeProjectRetry('legacy-project');
    const legacyTask = makeTaskRetry('legacy-task');
    const foreignProject = makeProjectRetry('foreign-project', 'other-user');
    const service = internals(harness.service);
    service.queue = [legacyProject, legacyTask];
    service.hiddenQueueItems = [foreignProject];

    expect(harness.service.removeByProjectIdForOwner(PROJECT_ID)).toBe(2);

    expect(service.queue).toEqual([]);
    expect(service.hiddenQueueItems).toEqual([foreignProject]);
  });

  it('removes legacy project retries for the local-mode owner without touching task rows', () => {
    harness.authServiceMock.currentUserId.mockReturnValue(AUTH_CONFIG.LOCAL_MODE_USER_ID);
    const legacyProject = makeProjectRetry('legacy-project');
    const legacyTask = makeTaskRetry('legacy-task');
    const foreignProject = makeProjectRetry('foreign-project', 'other-user');
    const service = internals(harness.service);
    service.queue = [legacyProject, legacyTask];
    service.hiddenQueueItems = [foreignProject];

    expect(harness.service.removeProjectRetriesForOwner(PROJECT_ID)).toBe(1);

    expect(service.queue).toEqual([legacyTask]);
    expect(service.hiddenQueueItems).toEqual([foreignProject]);
  });

  it('uses the resolved owner for explicit-owner project cleanup without removing another owner row', () => {
    const currentProject = makeProjectRetry('current-project', 'test-user');
    const currentTask = makeTaskRetry('current-task', 'test-user');
    const foreignProject = makeProjectRetry('foreign-project', 'other-user');
    const service = internals(harness.service);
    service.queue = [currentProject, currentTask];
    service.hiddenQueueItems = [foreignProject];

    expect(harness.service.removeByProjectIdForOwner(PROJECT_ID)).toBe(2);

    expect(service.queue).toEqual([]);
    expect(service.hiddenQueueItems).toEqual([foreignProject]);
  });
});
