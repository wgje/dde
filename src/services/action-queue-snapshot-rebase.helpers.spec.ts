import { describe, expect, it } from 'vitest';
import type { QueuedAction } from './action-queue.types';
import { rebaseQueueSnapshotAgainstDurable } from './action-queue-snapshot-rebase.helpers';

function action(id: string, operationId: string, title = id, syncState: QueuedAction['syncState'] = 'pending_sync'): QueuedAction {
  return {
    id, operationId, type: 'update', entityType: 'task', entityId: id,
    payload: { projectId: 'project-1', task: { id, title, content: '' } } as never,
    timestamp: 100, localCommittedAt: 100, retryCount: 0, syncState, priority: 'normal',
  };
}

describe('rebaseQueueSnapshotAgainstDurable', () => {
  it('preserves a remote append when the local candidate is stale', () => {
    const a = action('a', 'operation-a');
    const b = action('b', 'operation-b');
    expect(rebaseQueueSnapshotAgainstDurable({
      baseline: { recordFound: true, actions: [a] },
      candidate: [a],
      durable: [a, b],
    })).toEqual({ status: 'rebased', queue: [a, b] });
  });

  it('applies a local append onto the latest durable queue', () => {
    const a = action('a', 'operation-a');
    const b = action('b', 'operation-b');
    const c = action('c', 'operation-c');
    expect(rebaseQueueSnapshotAgainstDurable({
      baseline: { recordFound: true, actions: [a, b] },
      candidate: [a, b, c],
      durable: [a, b],
    })).toEqual({ status: 'rebased', queue: [a, b, c] });
  });

  it('does not delete a remote update that happened after the baseline', () => {
    const a = action('a', 'operation-a');
    const changed = action('a', 'operation-a', 'remote title');
    expect(rebaseQueueSnapshotAgainstDurable({
      baseline: { recordFound: true, actions: [a] },
      candidate: [],
      durable: [changed],
    })).toEqual({ status: 'rebased', queue: [changed] });
  });

  it('applies a local delete only when durable still equals the baseline entry', () => {
    const a = action('a', 'operation-a');
    const b = action('b', 'operation-b');
    expect(rebaseQueueSnapshotAgainstDurable({
      baseline: { recordFound: true, actions: [a, b] },
      candidate: [b],
      durable: [a, b],
    })).toEqual({ status: 'rebased', queue: [b] });
  });

  it('refuses divergent edits for the same operation identity', () => {
    const a = action('a', 'operation-a', 'base');
    expect(rebaseQueueSnapshotAgainstDurable({
      baseline: { recordFound: true, actions: [a] },
      candidate: [action('a', 'operation-a', 'local')],
      durable: [action('a', 'operation-a', 'remote')],
    })).toEqual({ status: 'conflict', identity: 'operation-a' });
  });

  it('does not resurrect a remote deletion when the local side did not change it', () => {
    const a = action('a', 'operation-a');
    expect(rebaseQueueSnapshotAgainstDurable({
      baseline: { recordFound: true, actions: [a] },
      candidate: [a],
      durable: [],
    })).toEqual({ status: 'rebased', queue: [] });
  });

  it('refuses to discard a local edit when the remote side deleted the same identity', () => {
    const base = action('a', 'operation-a', 'base');
    expect(rebaseQueueSnapshotAgainstDurable({
      baseline: { recordFound: true, actions: [base] },
      candidate: [action('a', 'operation-a', 'local edit')],
      durable: [],
    })).toEqual({ status: 'conflict', identity: 'operation-a' });
  });

  it('preserves a remote sync state over a stale local pending state', () => {
    const a = action('a', 'operation-a');
    expect(rebaseQueueSnapshotAgainstDurable({
      baseline: { recordFound: true, actions: [a] },
      candidate: [a],
      durable: [action('a', 'operation-a', 'a', 'syncing')],
    })).toEqual({ status: 'rebased', queue: [action('a', 'operation-a', 'a', 'syncing')] });
  });

  it('propagates unprovable persisted payloads instead of rebasing them', () => {
    const unprovable: QueuedAction = {
      ...action('a', 'operation-a'),
      payload: new Map([['a', 1]]) as never,
    };
    expect(() => rebaseQueueSnapshotAgainstDurable({
      baseline: { recordFound: true, actions: [unprovable] },
      candidate: [unprovable],
      durable: [action('a', 'operation-a', 'remote title')],
    })).toThrow(TypeError);
  });
});
