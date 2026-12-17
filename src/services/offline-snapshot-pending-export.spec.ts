import { describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { OfflineSnapshotWriteOrderController } from './offline-snapshot-write-order.controller';
import { DisasterBackupLocalStateReader } from './disaster-backup-local-state.reader';
import { DataSafetyAuditPersistence } from './data-safety-audit-persistence';

// Assert the actual export builder carries recovery bytes; persistence is deliberately unavailable here.
describe('pending offline snapshot evidence export', () => {
  it('exports original failed payload bytes by owner without pretending they are the durable snapshot', async () => {
    const module = await import('./offline-snapshot-write-order.controller');
    const order = module.offlineSnapshotWriteOrder as OfflineSnapshotWriteOrderController & {
      capture(owner: string, payload: string, savedAt: string): number;
    };
    const owner = randomUUID(); const savedAt = '2026-12-06T00:00:00Z';
    const payload = JSON.stringify({ ownerUserId: owner, projects: [{ id: randomUUID(), name: 'retained exact local edit' }], savedAt });
    const unrelatedPayload = JSON.stringify({ ownerUserId: owner, projects: [{ id: randomUUID(), name: 'unrelated preserved edit' }], savedAt });
    const request = order.capture(owner, payload, savedAt);
    const unrelated = order.capture(owner, unrelatedPayload, savedAt);
    expect(unrelated).not.toBe(request);
    await expect(order.run(owner, request, async () => { throw new Error('synthetic disk full'); })).rejects.toThrow('synthetic disk full');
    const reader = new DisasterBackupLocalStateReader({
      conflictStorage: { readAllConflictEvidenceForExport: vi.fn(async () => ({ status: 'captured' as const, entries: [] })) },
      captureAuthIdentityFence: vi.fn(() => 'test-auth-fence'),
      externalSourceCache: { loadPendingLinks: vi.fn(async () => []) },
      attachmentUploadOutbox: {
        snapshotPendingUploadsForExport: async () => ({
          records: [],
          legacyEvidence: [],
          readWindow: {
            startedAt: '1970-01-01T00:00:00.000Z',
            finishedAt: '1970-01-01T00:00:00.000Z',
          },
        }),
      },
      dataSafetyAuditPersistence: new DataSafetyAuditPersistence(),
    });
    const exported = await reader.readLocalState(owner, new Set());
    expect(exported.offlineSnapshot).toMatchObject({ indexedDb: null, pendingWrites: [expect.objectContaining({ ownerUserId: owner, payload, state: 'failed', reason: 'write-failed' }), expect.objectContaining({ ownerUserId: owner, payload: unrelatedPayload, state: 'pending', reason: null })] });
    const foreign = await reader.readLocalState('different-owner', new Set());
    expect(((foreign.offlineSnapshot as { pendingWrites?: unknown[] }).pendingWrites ?? [])).toEqual([]);
    // A subsequent successful retry removes only its own pending evidence.
    await order.run(owner, request, async () => undefined);
    const remaining = ((await reader.readLocalState(owner, new Set())).offlineSnapshot as { pendingWrites?: Array<{ payload: string }> }).pendingWrites ?? [];
    expect(remaining).toEqual([expect.objectContaining({ payload: unrelatedPayload, state: 'pending', reason: null })]);
  });
});
