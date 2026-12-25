import { Injector } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { buildActionQueueEscapeExportJson, restoreActionQueueEscapeExportJson } from './action-queue-escape-export.helpers';
import { QueueBackupService } from './queue-backup.service';
import { LoggerService } from './logger.service';
import { getSyncReplayReconciliationRetryDelay } from '../utils/sync-replay-reconciliation-error';
import { validateImportDataStructure } from './import-data-validation.helpers';
import type { QueuedAction } from './action-queue.types';

const owner = '90c00300-0000-4000-8000-000000000001';
const operation = '90c00300-0000-4000-8000-000000000002';
const actionId = '90c00300-0000-4000-8000-000000000003';
const now = 1_796_083_200_000;

function action(overrides: Partial<QueuedAction> = {}): QueuedAction {
  return { id: actionId, operationId: operation, type: 'update', entityType: 'preference', entityId: owner,
    payload: { userId: owner, sourceUserId: owner, preferences: { theme: 'default' }, baseUpdatedAt: '2026-12-01T00:00:00Z' },
    timestamp: now, localCommittedAt: now, syncState: 'retry_scheduled', retryCount: 7,
    errorType: 'deferred', lastError: 'receipt identity pending', ...overrides };
}
function waiting(deadline = now + 450_000): QueuedAction {
  return Object.assign(action(), { syncReplayReconciliationRetry: { version: 1, ownerUserId: owner,
    operationId: operation, nextAutomaticAttemptAt: deadline, transientProofRetryCount: 3 } });
}
function source(pending = [waiting()], explicitOwner: string | undefined = owner) {
  return buildActionQueueEscapeExportJson({ pendingActions: pending, ownerUserId: explicitOwner,
    deadLetterQueue: [{ action: action({ id: '90c00300-0000-4000-8000-000000000004',
      operationId: '90c00300-0000-4000-8000-000000000005', syncState: 'dead_letter' }),
      failedAt: '2026-12-01T00:00:00Z', reason: 'terminal evidence retained' }],
    frozenState: true, freezeReason: 'storage-quota', exportedAt: '2026-12-01T00:00:00Z',
    focusConflictArchiveStatus: 'unavailable' });
}
function provider() {
  return Injector.create({ providers: [QueueBackupService,
    { provide: LoggerService, useValue: { category: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) } },
  ] }).get(QueueBackupService);
}

describe('escape JSON to owner-scoped durable queue recovery', () => {
  beforeEach(() => { localStorage.clear(); vi.stubGlobal('indexedDB', new IDBFactory()); });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it('round-trips the exact operation/payload/owner/wait state through a real IndexedDB queue and reopen', async () => {
    const json = source();
    expect(validateImportDataStructure(JSON.parse(json)).valid).toBe(false);
    const result = await restoreActionQueueEscapeExportJson(json, owner, provider());
    expect(result.restoredCount).toBe(1);
    expect(result.queue).toEqual([waiting()]);
    expect(result.sourceJson).toBe(json);
    expect(result.recoveryEvidence).toEqual(JSON.parse(json));
    expect(result.recoveryEvidence['deadLetterQueue']).toHaveLength(1);
    expect(result.recoveryEvidence).toMatchObject({ frozenState: true, freezeReason: 'storage-quota',
      focusConflictArchiveStatus: 'unavailable', metadata: { version: 1, source: 'action-queue-escape' } });
    const reopened = await provider().restoreQueue(owner);
    expect(reopened).toEqual([waiting()]);
    expect(reopened![0]).toMatchObject({ syncReplayReconciliationRetry: { transientProofRetryCount: 3 } });
    expect(getSyncReplayReconciliationRetryDelay(reopened![0], owner, now + 100_000)).toBe(350_000);
    expect(await provider().restoreQueue('foreign-owner')).toBeNull();
  });

  it('owner-binds a synchronous escape export from unambiguous payload evidence', async () => {
    const json = buildActionQueueEscapeExportJson({ pendingActions: [waiting()], deadLetterQueue: [],
      frozenState: false, freezeReason: null });
    expect(JSON.parse(json).ownerUserId).toBe(owner);
    await expect(restoreActionQueueEscapeExportJson(json, owner, provider())).resolves.toMatchObject({ restoredCount: 1 });
  });

  it('preserves the later original deadline after duplicate restore without resetting retry budget', async () => {
    const backup = provider();
    const current = { ...action(), retryCount: 12, timestamp: now + 20_000, localCommittedAt: now + 20_000 };
    await backup.backupQueue([current], owner);
    const first = await restoreActionQueueEscapeExportJson(source(), owner, backup);
    const second = await restoreActionQueueEscapeExportJson(source(), owner, backup);
    expect(first.restoredCount).toBe(0);
    expect(second.restoredCount).toBe(0);
    expect(second.queue[0]).toMatchObject({ id: actionId, operationId: operation, retryCount: 12,
      timestamp: current.timestamp, localCommittedAt: current.localCommittedAt,
      syncReplayReconciliationRetry: { nextAutomaticAttemptAt: now + 450_000, ownerUserId: owner, operationId: operation } });
    expect(getSyncReplayReconciliationRetryDelay(second.queue[0], owner, now + 100_000)).toBe(350_000);
  });

  it('rejects a foreign export and conflicting payload owner before durable writes', async () => {
    const backup = provider();
    const update = vi.spyOn(backup, 'updateQueueStrictly');
    await expect(restoreActionQueueEscapeExportJson(source(), 'foreign-owner', backup)).rejects.toThrow(/owner/i);
    const forged = JSON.parse(source());
    forged.pendingActions[0].payload.sourceUserId = 'foreign-owner';
    await expect(restoreActionQueueEscapeExportJson(JSON.stringify(forged), owner, backup)).rejects.toThrow(/owner/i);
    expect(update).not.toHaveBeenCalled();
    expect(await backup.restoreQueue(owner)).toBeNull();
  });

  it('does not use an envelope or retry timer to guess the owner of an unbound legacy action', async () => {
    const backup = provider();
    const exported = JSON.parse(source());
    delete exported.pendingActions[0].payload.userId;
    delete exported.pendingActions[0].payload.sourceUserId;
    await expect(restoreActionQueueEscapeExportJson(JSON.stringify(exported), owner, backup)).rejects.toThrow(/owner.*unverified/i);
    expect(await backup.restoreQueue(owner)).toBeNull();
  });

  it('does not replace a same-operation different command, even if restored backoff is stronger', async () => {
    const backup = provider();
    const current = action();
    await backup.backupQueue([current], owner);
    const forged = JSON.parse(source());
    forged.pendingActions[0].payload.preferences.theme = 'forest';
    await expect(restoreActionQueueEscapeExportJson(JSON.stringify(forged), owner, backup)).rejects.toThrow(/not committed/i);
    expect(await backup.restoreQueue(owner)).toEqual([current]);
  });

  it('rejects internally conflicting duplicate commands instead of choosing one during restore', async () => {
    const backup = provider();
    const conflicting = action({ payload: { userId: owner, sourceUserId: owner, preferences: { theme: 'forest' } } });
    await expect(restoreActionQueueEscapeExportJson(source([waiting(), conflicting]), owner, backup)).rejects.toThrow(/not committed/i);
    expect(await backup.restoreQueue(owner)).toBeNull();
  });

  it('retains protected restore and handoff barriers as explicit restore failures', async () => {
    const backup = provider();
    vi.spyOn(backup, 'updateQueueStrictly').mockResolvedValueOnce({ status: 'protected-restore' })
      .mockResolvedValueOnce({ status: 'protected-handoff', reason: 'reserved', actionIds: [actionId] });
    await expect(restoreActionQueueEscapeExportJson(source(), owner, backup)).rejects.toThrow(/protected-restore/);
    await expect(restoreActionQueueEscapeExportJson(source(), owner, backup)).rejects.toThrow(/protected-handoff/);
    expect(await backup.restoreQueue(owner)).toBeNull();
  });

  it('refuses action-ID collisions with a different operation without changing either operation', async () => {
    const backup = provider();
    const current = action();
    await backup.backupQueue([current], owner);
    const different = waiting();
    different.operationId = '90c00300-0000-4000-8000-000000000006';
    await expect(restoreActionQueueEscapeExportJson(source([different]), owner, backup)).rejects.toThrow(/not committed/i);
    expect(await backup.restoreQueue(owner)).toEqual([current]);
  });

  it('keeps owner-context loss and unavailable persistence out of success results', async () => {
    const backup = provider();
    await expect(restoreActionQueueEscapeExportJson(source(), owner, backup, () => false)).rejects.toThrow(/context/i);
    expect(await backup.restoreQueue(owner)).toBeNull();
    vi.stubGlobal('indexedDB', undefined);
    await expect(restoreActionQueueEscapeExportJson(source(), owner, backup)).rejects.toThrow(/not committed/i);
  });

  it('keeps malformed queue bytes exportable but refuses to turn them into a restored operation', async () => {
    const json = buildActionQueueEscapeExportJson({ pendingActions: [null as unknown as QueuedAction],
      deadLetterQueue: [], frozenState: true, freezeReason: 'corrupt-local-evidence' });
    expect(JSON.parse(json).pendingActions).toEqual([null]);
    const backup = provider();
    await expect(restoreActionQueueEscapeExportJson(json, owner, backup)).rejects.toThrow(/malformed/i);
    expect(await backup.restoreQueue(owner)).toBeNull();
  });

  it('refuses malformed identity and unverified readback while preserving the original JSON', async () => {
    const backup = provider();
    const malformed = JSON.parse(source());
    malformed.pendingActions[0].operationId = 'replace-my-operation';
    await expect(restoreActionQueueEscapeExportJson(JSON.stringify(malformed), owner, backup)).rejects.toThrow(/operationId/i);
    expect(await backup.restoreQueue(owner)).toBeNull();
    vi.spyOn(backup, 'restoreQueueSnapshot').mockResolvedValue({ recordFound: true, actions: [], savedAt: null });
    const json = source();
    await expect(restoreActionQueueEscapeExportJson(json, owner, backup)).rejects.toThrow(/readback unverified/i);
    expect(JSON.parse(json).pendingActions[0].operationId).toBe(operation);
    expect(await provider().restoreQueue(owner)).toEqual([waiting()]);
  });
});
