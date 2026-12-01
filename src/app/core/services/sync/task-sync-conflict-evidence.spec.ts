import { describe, expect, it } from 'vitest';
import { resolveRemoteVersionConflictEvidence } from '../../../../services/action-queue-operation-conflict.helpers';
import {
  createMissingTaskTimestampConflictError,
  createRemoteNewerConflictError,
} from './task-sync-conflict-errors';

describe('task conflict evidence from the real RPC error boundary', () => {
  it.each(['remote-newer', 'remote-tombstone'] as const)(
    'retains inspectable entity and server baseline for %s',
    reason => {
      const remoteUpdatedAt = '2026-12-01T09:59:00.123456Z';
      const error = createRemoteNewerConflictError('task-a', 'project-a', remoteUpdatedAt, reason);
      const evidence = resolveRemoteVersionConflictEvidence(error, [
        'TASK_REMOTE_NEWER', 'TASK_REMOTE_TOMBSTONE_NEWER',
      ]);
      expect(evidence?.details).toMatchObject({
        taskId: 'task-a', projectId: 'project-a', remoteUpdatedAt, reason,
      });
      expect(evidence?.reason).toBe(reason);
    },
  );

  it('preserves missing-baseline reason instead of disguising it as an unexplained version mismatch', () => {
    const error = createMissingTaskTimestampConflictError('task-a', 'project-a', null);
    const evidence = resolveRemoteVersionConflictEvidence(error, ['TASK_REMOTE_NEWER']);
    expect(evidence?.details).toMatchObject({
      taskId: 'task-a', projectId: 'project-a', remoteUpdatedAt: null,
      reason: 'missing_task_timestamp',
    });
  });
});
