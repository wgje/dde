import { describe, expect, it } from 'vitest';
import { normalizeSyncReconciliationDiagnostics } from './sync-reconciliation-diagnostics';

describe('sync reconciliation diagnostic envelope', () => {
  it('retains only bounded diagnostic facts through JSON serialization', () => {
    const value = { version: 1, phase: 'remote-row', reason: 'remote-row-incomplete', receipt: 'missing',
      taskId: 'private-id', content: 'private-content', response: { token: 'private-token' } };
    expect(normalizeSyncReconciliationDiagnostics(JSON.parse(JSON.stringify(value))))
      .toEqual({ version: 1, phase: 'remote-row', reason: 'remote-row-incomplete', receipt: 'missing' });
  });
  it.each([null, [], {}, { version: 2, phase: 'session', reason: 'session-mismatch' },
    { version: 1, phase: 'private-content', reason: 'private-content' }])('rejects malformed evidence %j', value => {
    expect(normalizeSyncReconciliationDiagnostics(value)).toBeUndefined();
  });
});
