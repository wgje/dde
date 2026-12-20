import { describe, expect, it } from 'vitest';
import { classifyQueueRetryError } from './action-queue-storage.helpers';
import { buildProjectSyncRetryError } from './action-queue-retry-errors';
import { wasProjectFailureTransferredToRetryQueue } from './action-queue-project-retry-payload.helpers';

describe('project deferred retry contract', () => {
  const project = { id: 'project-1', name: 'P', description: '', createdDate: '2026-01-01', tasks: [], connections: [] };

  it.each([
    'project sync deferred by network awareness',
    'supabase client unavailable for project sync',
  ])('classifies %s as budget-neutral deferred', failureReason => {
    const error = buildProjectSyncRetryError(
      { success: false, deferred: true, failureReason, projectPushed: false, retryEnqueued: [] },
      'project:update',
      project.id,
    );
    expect(classifyQueueRetryError(error)).toBe('deferred');
  });

  it('recognizes a durable project handoff so ActionQueue settles instead of duplicating replay', () => {
    expect(wasProjectFailureTransferredToRetryQueue(
      { success: false, deferred: true, projectPushed: false, retryEnqueued: ['project:project-1'] },
      { project, sourceUserId: 'user-1' } as never,
      { projectRetryPayloadMatches: () => true },
    )).toBe(true);
  });
});
