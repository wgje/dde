import { Injector } from '@angular/core';
import { expect, it, vi } from 'vitest';
import type { Project } from '../models';
import type { BackupData } from '../../supabase/functions/_shared/backup-utils';
import { SYNC_CONFIG } from '../config';
import { bindSyncReplayReconciliationRetry, createSyncReplayReconciliationError,
  getSyncReplayReconciliationRetryDelay } from '../utils/sync-replay-reconciliation-error';
import type { QueuedAction } from './action-queue.types';
import { extractBackupActionQueueActionsForRestore } from './action-queue-restore.helpers';
import { restoreActionQueueFromBackup } from './import-backup-conversion.helpers';
import { QueueBackupService } from './queue-backup.service';
import { LoggerService } from './logger.service';
import type { DisasterBackupService } from './disaster-backup.service';

interface ReconciliationIdbSpecContext {
  createProject(): Project;
  createBackupForOwner(ownerUserId: string): DisasterBackupService;
}
const options = { autoBackupEnabled: false, autoBackupIntervalMs: 900000 };

function deferredAction(ownerUserId: string, now: number): QueuedAction {
  const operationId = crypto.randomUUID();
  const error = createSyncReplayReconciliationError(operationId, {
    reason: 'legacy_receipt_identity_unproven', payloadDigest: 'original-raw-evidence',
    replayPayloadDigest: 'original-logical-evidence',
    diagnostics: { version: 1, phase: 'remote-row', reason: 'remote-row-incomplete', receipt: 'missing' },
  });
  return bindSyncReplayReconciliationRetry({
    id: crypto.randomUUID(), operationId, type: 'update', entityType: 'preference', entityId: ownerUserId,
    payload: { userId: ownerUserId, sourceUserId: ownerUserId, preferences: { theme: 'default' },
      baseUpdatedAt: '2026-12-01T00:00:00Z' },
    timestamp: now, localCommittedAt: now, syncState: 'retry_scheduled', retryCount: 7,
    errorType: 'deferred', lastError: JSON.stringify(Reflect.get(error, 'details')),
  } satisfies QueuedAction, ownerUserId, error, now);
}
function queueBackup(): QueueBackupService {
  return Injector.create({ providers: [QueueBackupService,
    { provide: LoggerService, useValue: { category: () => ({
      info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(),
    }) } },
  ] }).get(QueueBackupService);
}
async function seededQueues() {
  const now = Date.now(); const original = deferredAction('user-1', now); const foreign = deferredAction('user-2', now);
  const durable = queueBackup();
  expect(await durable.backupQueue([original], 'user-1')).toBe(true);
  expect(await durable.backupQueue([foreign], 'user-2')).toBe(true);
  expect(localStorage.getItem('nanoflow.action-queue.user-1')).toBeNull();
  return { now, original, foreign, durable };
}
export function registerDisasterBackupReconciliationIdbSpecs(context: ReconciliationIdbSpecContext): void {
  it('buildLocalPayload exports owner-scoped IDB pending receipts with retry evidence and original task content', async () => {
    const { now, original, foreign } = await seededQueues(); const project = context.createProject();
    const payload = await context.createBackupForOwner('user-1').buildLocalPayload([project], options);
    const serialized = JSON.parse(JSON.stringify(payload)) as BackupData;
    const exported = extractBackupActionQueueActionsForRestore(serialized.localState?.actionQueue);
    expect(exported).toEqual([original]);
    expect(payload.tasks?.[0]?.content).toBe(project.tasks[0].content);
    expect(serialized.localState?.dataSafety?.ownerUserId).toBe('user-1');
    expect(serialized.localState?.retryQueueCoverage).toMatchObject({
      schemaVersion: 2,
      ownerComplete: true,
      memory: {
        source: 'memory',
        status: 'parsed',
        ownerComplete: true,
        fullRecoveryEligible: true,
      },
      foreign: { status: 'none', consistent: true, payloadIncluded: false },
    });
    expect(serialized.localState?.dataSafety?.replayPlan?.steps).toEqual([
      expect.objectContaining({ operationId: original.operationId, source: 'actionQueue',
        replayable: true, reason: 'action-queue-restored', retryCount: 7 }),
    ]);
    expect(getSyncReplayReconciliationRetryDelay(exported[0], 'user-1', now)).toBe(SYNC_CONFIG.POLLING_INTERVAL);
    expect(getSyncReplayReconciliationRetryDelay(exported[0], 'user-2', now)).toBe(0);
    const otherPayload = await context.createBackupForOwner('user-2').buildLocalPayload([project], options);
    expect(extractBackupActionQueueActionsForRestore(otherPayload.localState?.actionQueue)).toEqual([foreign]);
    expect(otherPayload.localState?.dataSafety?.ownerUserId).toBe('user-2');
  });
  it('restores the serialized disaster package by original operation without borrowing another operation deadline', async () => {
    const { now, original, foreign, durable } = await seededQueues(); const backup = context.createBackupForOwner('user-1');
    const payload = await backup.buildLocalPayload([context.createProject()], options);
    const sourceJson = JSON.stringify(payload); const imported = JSON.parse(sourceJson) as BackupData;
    expect(imported.localState?.dataSafety?.ownerUserId).toBe('user-1');
    const current: QueuedAction = { ...original, id: crypto.randomUUID(), operationId: crypto.randomUUID() };
    Reflect.deleteProperty(current, 'syncReplayReconciliationRetry');
    expect(await durable.backupQueue([current], 'user-1')).toBe(true);
    expect(await restoreActionQueueFromBackup(imported, 'user-1', durable)).toBe(1);
    // A new provider reads actual IndexedDB; no pending mirror can supply these actions.
    const reopened = queueBackup(); const snapshot = await reopened.restoreQueueSnapshot('user-1');
    expect(snapshot?.recordFound).toBe(true); expect(snapshot?.actions).toEqual([current, original]);
    expect(getSyncReplayReconciliationRetryDelay(snapshot!.actions[0], 'user-1', now)).toBe(0);
    expect(getSyncReplayReconciliationRetryDelay(snapshot!.actions[1], 'user-1', now)).toBe(SYNC_CONFIG.POLLING_INTERVAL);
    expect(getSyncReplayReconciliationRetryDelay(snapshot!.actions[1], 'user-2', now)).toBe(0);
    expect(await reopened.restoreQueue('user-2')).toEqual([foreign]);
    const reexported = await backup.buildLocalPayload([context.createProject()], options);
    expect(extractBackupActionQueueActionsForRestore(reexported.localState?.actionQueue)).toEqual([current, original]);
    expect(JSON.stringify(imported)).toBe(sourceJson);
  });
}
