import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from './auth.service';
import { AttachmentRestoreHoldRegistryService } from './attachment-restore-hold-registry.service';
import { AttachmentRestoreHoldTerminalService } from './attachment-restore-hold-terminal.service';
import type { AttachmentRestoreHoldRegistryRecord } from './attachment-restore-hold-registry.types';
import type { LocalBackupUiRestoreMarker } from './local-backup-ui-restore-types';

const owner = 'owner';
const marker = { ownerUserId: owner, runId: 'new-takeover-run',
  actionQueueRestoreIdentity: { restoreRunId: 'stable-queue-run' },
  source: { kind: 'local-file', checksum: 'sha256:source' } } as LocalBackupUiRestoreMarker;
const record = { ownerUserId: owner, runId: 'original-hold-run', origin: 'live', phase: 'restore-running',
  actionQueueRestoreRunId: 'stable-queue-run', sourceKind: 'local-file', sourceChecksum: 'sha256:source',
  history: [], abandonEvidence: null } as unknown as AttachmentRestoreHoldRegistryRecord;

function setup(records: AttachmentRestoreHoldRegistryRecord[] = [record]) {
  const auth = { owner: owner as string | null, fence: 'session', currentUserId: () => auth.owner,
    captureAuthIdentityFence: () => auth.fence };
  const registry = { exportSnapshot: vi.fn(async () => ({ records, malformed: [] as { key: string; raw: unknown }[] })),
    recordRestoreOutcome: vi.fn(async (input: { outcome: string }) => ({ ...record,
      abandonEvidence: input.outcome === 'rolled-back' ? 'rollback-complete' : null,
      history: input.outcome === 'restored-local' ? [{ code: 'restore-completed' }] : [],
    })) };
  TestBed.configureTestingModule({ providers: [
    { provide: AuthService, useValue: auth }, { provide: AttachmentRestoreHoldRegistryService, useValue: registry },
  ] });
  return { service: TestBed.inject(AttachmentRestoreHoldTerminalService), registry, auth };
}
afterEach(() => TestBed.resetTestingModule());

describe('AttachmentRestoreHoldTerminalService', () => {
  it('uses the original hold run through stable queue identity after a takeover', async () => {
    const { service, registry } = setup();
    await service.record(marker, 'completed');
    expect(registry.recordRestoreOutcome).toHaveBeenCalledWith({ ownerUserId: owner,
      runId: 'original-hold-run', authFence: 'session', outcome: 'restored-local' });
  });
  it('records rollback proof only after terminal rollback is invoked', async () => {
    const { service, registry } = setup();
    await service.record(marker, 'rolled-back');
    expect(registry.recordRestoreOutcome).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'rolled-back' }));
  });
  it('allows a signed-out local-mode restore without inventing remote authority', async () => {
    const { service, registry, auth } = setup([]);
    auth.owner = null;
    await expect(service.record({ ...marker, ownerUserId: 'local-user' }, 'completed')).resolves.toBeUndefined();
    expect(registry.exportSnapshot).toHaveBeenCalled();
    expect(registry.recordRestoreOutcome).not.toHaveBeenCalled();
  });

  it('allows pre-registry restores without inventing a hold record', async () => {
    const { service, registry } = setup([]);
    await service.record(marker, 'completed');
    expect(registry.recordRestoreOutcome).not.toHaveBeenCalled();
  });
  it('does not match another source with the same queue run', async () => {
    const { service, registry } = setup([{ ...record, sourceChecksum: 'other-source' }]);
    await expect(service.record(marker, 'completed')).rejects.toThrow('source does not match');
    expect(registry.recordRestoreOutcome).not.toHaveBeenCalled();
  });
  it('rejects ambiguous stable identities without writing evidence', async () => {
    const { service, registry } = setup([record, { ...record, runId: 'other-hold' }]);
    await expect(service.record(marker, 'completed')).rejects.toThrow('ambiguous');
    expect(registry.recordRestoreOutcome).not.toHaveBeenCalled();
  });
  it('keeps malformed owner evidence blocked rather than assuming no hold', async () => {
    const { service, registry } = setup();
    registry.exportSnapshot.mockResolvedValueOnce({ records: [], malformed: [{ key: 'broken', raw: null }] });
    await expect(service.record(marker, 'completed')).rejects.toThrow('malformed');
    expect(registry.recordRestoreOutcome).not.toHaveBeenCalled();
  });
  it('does not let unrelated malformed import evidence block a fully matched live hold', async () => {
    const { service, registry } = setup();
    registry.exportSnapshot.mockResolvedValueOnce({ records: [record],
      malformed: [{ key: 'other-import', raw: { actionQueueRestoreRunId: 'other-queue' } }] });
    await expect(service.record(marker, 'completed')).resolves.toBeUndefined();
    expect(registry.recordRestoreOutcome).toHaveBeenCalledOnce();
  });
  it('blocks malformed competing evidence for the same stable queue identity', async () => {
    const { service, registry } = setup();
    registry.exportSnapshot.mockResolvedValueOnce({ records: [record],
      malformed: [{ key: 'damaged-same-restore', raw: { actionQueueRestoreRunId: 'stable-queue-run' } }] });
    await expect(service.record(marker, 'completed')).rejects.toThrow('malformed');
    expect(registry.recordRestoreOutcome).not.toHaveBeenCalled();
  });
  it('rejects a session change while reading the registry', async () => {
    const { service, registry, auth } = setup();
    registry.exportSnapshot.mockImplementationOnce(async () => { auth.fence = 'changed'; return { records: [record], malformed: [] }; });
    await expect(service.record(marker, 'completed')).rejects.toThrow('identity changed');
    expect(registry.recordRestoreOutcome).not.toHaveBeenCalled();
  });
  it('rejects a non-confirming outcome and leaves journal finalization to retry', async () => {
    const { service, registry } = setup();
    registry.recordRestoreOutcome.mockResolvedValueOnce({ ...record, history: [], abandonEvidence: null });
    await expect(service.record(marker, 'completed')).rejects.toThrow('not confirmed');
  });
  it('persists completion against the original run in the real IndexedDB registry after takeover', async () => {
    TestBed.resetTestingModule();
    const registry = new AttachmentRestoreHoldRegistryService();
    await registry.deleteDatabaseForTests();
    TestBed.configureTestingModule({ providers: [
      { provide: AuthService, useValue: { currentUserId: () => owner, captureAuthIdentityFence: () => 'session' } },
      { provide: AttachmentRestoreHoldRegistryService, useValue: registry },
    ] });
    try {
      await registry.begin({ ownerUserId: owner, runId: 'original-hold-run', actionQueueRestoreRunId: 'stable-queue-run',
        sourceKind: 'local-file', sourceChecksum: 'sha256:source', authFence: 'session' });
      await registry.recordAcquire({ ownerUserId: owner, runId: 'original-hold-run', authFence: 'session',
        result: { kind: 'held', runId: 'original-hold-run', payloadDigest: 'a'.repeat(64),
          objectCount: 1, missingCount: 0, batchCount: 1 } });
      await registry.markRestoreRunning(owner, 'original-hold-run', 'session');
      await TestBed.inject(AttachmentRestoreHoldTerminalService).record(marker, 'completed');
      expect(await registry.find(owner, 'original-hold-run')).toMatchObject({ phase: 'restored-local',
        expectedDigest: 'a'.repeat(64), history: expect.arrayContaining([expect.objectContaining({ code: 'restore-completed' })]) });
      expect(await registry.find(owner, 'new-takeover-run')).toBeNull();
      const snapshot = await registry.exportSnapshot(owner);
      expect(snapshot.records).toHaveLength(1);
      expect(snapshot.malformed).toEqual([]);
    } finally { await registry.deleteDatabaseForTests(); }
  });

  it('retries a real rollback finalization without changing its durable receipt', async () => {
    TestBed.resetTestingModule();
    const registry = new AttachmentRestoreHoldRegistryService();
    await registry.deleteDatabaseForTests();
    TestBed.configureTestingModule({ providers: [
      { provide: AuthService, useValue: { currentUserId: () => owner, captureAuthIdentityFence: () => 'session' } },
      { provide: AttachmentRestoreHoldRegistryService, useValue: registry },
    ] });
    try {
      await registry.begin({ ownerUserId: owner, runId: 'original-hold-run', actionQueueRestoreRunId: 'stable-queue-run',
        sourceKind: 'local-file', sourceChecksum: 'sha256:source', authFence: 'session' });
      await registry.recordAcquire({ ownerUserId: owner, runId: 'original-hold-run', authFence: 'session',
        result: { kind: 'held', runId: 'original-hold-run', payloadDigest: 'a'.repeat(64),
          objectCount: 1, missingCount: 0, batchCount: 1 } });
      const service = TestBed.inject(AttachmentRestoreHoldTerminalService);
      await service.record(marker, 'rolled-back');
      const durable = await registry.find(owner, 'original-hold-run');
      await service.record(marker, 'rolled-back');
      expect(await registry.find(owner, 'original-hold-run')).toEqual(durable);
      expect(durable).toMatchObject({ phase: 'abandon-pending', abandonEvidence: 'rollback-complete', conflicts: [] });
    } finally { await registry.deleteDatabaseForTests(); }
  });

  it.each([
    ['completed', 'abandoned'], ['rolled-back', 'released'], ['rolled-back', 'settled'],
  ] as const)('blocks contradictory %s transaction and %s protection receipt', async (outcome, phase) => {
    const { service, registry } = setup([{ ...record, phase }]);
    await expect(service.record(marker, outcome)).rejects.toThrow('contradicts');
    expect(registry.recordRestoreOutcome).not.toHaveBeenCalled();
  });

  it('does not rewrite rollback proof when journal cleanup is retried', async () => {
    const { service, registry } = setup([{ ...record, phase: 'abandon-pending',
      abandonEvidence: 'rollback-complete' }]);
    await service.record(marker, 'rolled-back');
    expect(registry.recordRestoreOutcome).not.toHaveBeenCalled();
  });

  it('ignores provably unrelated malformed evidence for a pre-registry restore', async () => {
    const { service, registry } = setup([]);
    registry.exportSnapshot.mockResolvedValueOnce({ records: [], malformed: [{ key: 'unrelated',
      raw: { actionQueueRestoreRunId: 'another-run' } }] });
    await expect(service.record(marker, 'completed')).resolves.toBeUndefined();
    expect(registry.recordRestoreOutcome).not.toHaveBeenCalled();
  });

  it('does not rewrite an already recorded completion', async () => {
    const { service, registry } = setup([{ ...record, phase: 'restored-local',
      history: [{ at: '2026-12-13T00:00:00Z', phase: 'restored-local', code: 'restore-completed' }] }]);
    await service.record(marker, 'completed');
    expect(registry.recordRestoreOutcome).not.toHaveBeenCalled();
  });
});
