import { describe, expect, it } from 'vitest';
import {
  isSavedFlowConnectionLink,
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

  it('separates hierarchy authority from legacy visual cross-tree flags', () => {
    expect(isSavedFlowConnectionLink({
      from: 'parent', to: 'child', isCrossTree: true, linkSource: 'hierarchy',
    })).toBe(false);
    expect(isSavedFlowConnectionLink({
      from: 'parent', to: 'child', isCrossTree: false, linkSource: 'stored-connection',
    })).toBe(true);
    expect(isSavedFlowConnectionLink({ from: 'a', to: 'b', connectionId: 'legacy-id' })).toBe(true);

    expect(resolveFlowLinkDeleteRequest({
      from: 'parent', to: 'child', isCrossTree: true, linkSource: 'hierarchy',
    })).toEqual({ fromKey: 'parent', toKey: 'child', isCrossTree: false });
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
