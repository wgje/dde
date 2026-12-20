import { describe, expect, it } from 'vitest';
import { buildTaskReplayIdentityConflictError } from './action-queue-task-conflict-evidence.helpers';

describe('task replay identity conflict evidence', () => {
  it('embeds the exact conflicting RetryQueue candidate payload in the durable error', () => {
    const candidate = {
      id: 'retry-item-conflict',
      type: 'task',
      operation: 'upsert',
      operationId: '00000000-0000-4000-8000-000000000010',
      projectId: 'project-1',
      sourceUserId: 'user-1',
      retryCount: 2,
      createdAt: 1700000000000,
      writeIntent: 'task_full_upsert',
      data: {
        id: 'task-1',
        title: 'conflicting retry payload',
        content: 'retained candidate body',
        stage: 0,
        parentId: null,
        order: 0,
        rank: 10000,
        status: 'active',
        x: 0,
        y: 0,
        createdDate: '2026-12-16T00:00:00.000Z',
        updatedAt: '2026-12-16T00:00:01.000Z',
        deletedAt: null,
      },
    };
    const input = {
      actionId: 'action-conflict',
      operationId: '00000000-0000-4000-8000-000000000020',
      taskId: 'task-1',
      projectId: 'project-1',
      sourceUserId: 'user-1',
      actionType: 'task:update' as const,
      conflictKind: 'retry-identity-mismatch',
      retryCandidates: [candidate],
    };

    const error = buildTaskReplayIdentityConflictError(input);

    const marker = '__NANOFLOW_TASK_REPLAY_IDENTITY_EVIDENCE_V1__:';
    expect(error.message).toContain(marker);
    const encoded = error.message.slice(error.message.indexOf(marker) + marker.length).split(/[|\s]/)[0];
    const evidence = JSON.parse(decodeURIComponent(encoded)) as Record<string, unknown>;
    expect(evidence).toMatchObject({
      version: 1,
      ownerUserId: 'user-1',
      projectId: 'project-1',
      taskId: 'task-1',
      actionId: 'action-conflict',
      operationId: '00000000-0000-4000-8000-000000000020',
      replayConflictKind: 'retry-identity-mismatch',
    });
    expect(evidence['retryCandidates']).toEqual([candidate]);
  });
});
