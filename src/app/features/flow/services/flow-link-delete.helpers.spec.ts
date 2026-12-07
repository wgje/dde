import { describe, expect, it } from 'vitest';
import {
  resolveCrossTreeDeleteRequests,
  resolveFlowLinkDeleteRequest,
} from './flow-link-delete.helpers';

describe('flow-link-delete.helpers', () => {
  it('normalizes valid link data into a delete request', () => {
    expect(resolveFlowLinkDeleteRequest({
      from: 'source-task',
      to: 'target-task',
      isCrossTree: true,
      connectionId: 'relation-a',
    })).toEqual({
      fromKey: 'source-task',
      toKey: 'target-task',
      connectionId: 'relation-a',
      isCrossTree: true,
    });

    expect(resolveFlowLinkDeleteRequest({
      from: 'parent-task',
      to: 'child-task',
      isCrossTree: false,
    })).toEqual({
      fromKey: 'parent-task',
      toKey: 'child-task',
      isCrossTree: false,
    });
  });

  it('rejects missing or non-string endpoints', () => {
    expect(resolveFlowLinkDeleteRequest(null)).toBeNull();
    expect(resolveFlowLinkDeleteRequest({ from: 'source-task' })).toBeNull();
    expect(resolveFlowLinkDeleteRequest({ from: 1, to: 'target-task' })).toBeNull();
    expect(resolveFlowLinkDeleteRequest({ from: '', to: 'target-task' })).toBeNull();
  });

  it('keeps same-endpoint relation delete requests bound to their original IDs', () => {
    expect(resolveCrossTreeDeleteRequests([
      { from: 'parent', to: 'child', isCrossTree: true, connectionId: 'legacy-v1' },
      { from: 'parent', to: 'child', isCrossTree: true, connectionId: 'explicit-v2' },
    ])).toEqual([
      { fromKey: 'parent', toKey: 'child', connectionId: 'legacy-v1', isCrossTree: true },
      { fromKey: 'parent', toKey: 'child', connectionId: 'explicit-v2', isCrossTree: true },
    ]);
  });

  it('filters selected links down to cross-tree delete requests', () => {
    expect(resolveCrossTreeDeleteRequests([
      { from: 'source-a', to: 'target-a', isCrossTree: true, connectionId: 'relation-a' },
      { from: 'parent', to: 'child', isCrossTree: false },
      { from: 'source-b', to: 'target-b', isCrossTree: true, connectionId: 'relation-b' },
      { from: 'broken' },
    ])).toEqual([
      { fromKey: 'source-a', toKey: 'target-a', connectionId: 'relation-a', isCrossTree: true },
      { fromKey: 'source-b', toKey: 'target-b', connectionId: 'relation-b', isCrossTree: true },
    ]);
  });
});
