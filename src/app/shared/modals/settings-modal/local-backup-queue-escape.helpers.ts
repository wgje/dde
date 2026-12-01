import { parseActionQueueEscapeExportJson, restoreActionQueueEscapeExportJson } from '../../../../services/action-queue-escape-export.helpers';
import { haveSameQueuedActionRestoreSnapshots } from '../../../../services/action-queue-restore.helpers';
import { localBackupUiRestoreWriterQuiescence } from '../../../../services/local-backup-ui-restore-writer-quiescence.service';
import type { QueueBackupService } from '../../../../services/queue-backup.service';
import type { QueuedAction } from '../../../../services/action-queue.types';
import type { ActionQueueService } from '../../../../services/action-queue.service';
import { saveQueueEscapeEvidence, type QueueEscapeEvidence } from './local-backup-queue-escape-evidence';

export interface QueueEscapePreview {
  pending: number;
  deadLettersEvidence: number;
  archivesEvidence: boolean;
  wasFrozen: boolean;
}
export interface QueueEscapeFile {
  sourceJson: string;
  checksum: string;
  filename: string;
  ownerUserId: string;
  preview: QueueEscapePreview;
  pendingActions: readonly QueuedAction[];
}
export function previewQueueEscapeFile(sourceJson: string, checksum: string, filename: string, ownerUserId: string): QueueEscapeFile | null {
  const source: unknown = JSON.parse(sourceJson);
  if (!source || typeof source !== 'object'
    || (source as { metadata?: { source?: unknown } }).metadata?.source !== 'action-queue-escape') return null;
  const { evidence, actions } = parseActionQueueEscapeExportJson(sourceJson, ownerUserId);
  return { sourceJson, checksum, filename, ownerUserId, pendingActions: actions, preview: {
    pending: actions.length, deadLettersEvidence: (evidence['deadLetterQueue'] as unknown[]).length,
    archivesEvidence: evidence['focusConflictArchives'] !== undefined, wasFrozen: evidence['frozenState'] === true,
  } };
}

export function queueEscapeEvidenceForFile(file: QueueEscapeFile): QueueEscapeEvidence {
  return { id: `${file.ownerUserId}:${file.checksum}`, ownerUserId: file.ownerUserId, checksum: file.checksum,
    filename: file.filename, sourceJson: file.sourceJson, createdAt: new Date().toISOString(), outcome: 'prepared' };
}

export async function restoreQueueEscapeFile(
  file: QueueEscapeFile, queueBackup: QueueBackupService, actionQueue: ActionQueueService, isCurrent: () => boolean,
): Promise<{ restoredCount: number; evidence: QueueEscapeEvidence }> {
  const evidence = queueEscapeEvidenceForFile(file);
  if (!isCurrent()) throw new Error('账号或恢复上下文已变化，请重新选择队列恢复包');
  await saveQueueEscapeEvidence(evidence);
  if (!isCurrent()) throw new Error('账号或恢复上下文已变化，原始恢复包已保留');
  const lease = await localBackupUiRestoreWriterQuiescence.prepare(file.ownerUserId);
  let committed = false;
  const verify = async () => isCurrent() && await lease.verifyOwnership() && isCurrent();
  try {
    if (!await verify()) throw new Error('恢复锁或账号上下文已变化');
    actionQueue.storage.removeNetworkListeners();
    const result = await lease.runMutation('action-queue', async () => {
      if (!await verify()) throw new Error('恢复锁或账号上下文已变化');
      const restored = await restoreActionQueueEscapeExportJson(file.sourceJson, file.ownerUserId, {
        updateQueueStrictly: async (owner, updater) => {
          const imported = new Set(file.pendingActions.map(action => action.operationId));
          const update = await queueBackup.updateQueueStrictly(owner, (current, context) => {
            const merged = updater(current, context);
            return file.preview.wasFrozen ? merged.map(action => imported.has(action.operationId)
              ? { ...action, syncState: 'held' as const } : action) : merged;
          });
          committed = update.status === 'committed';
          return update;
        },
        restoreQueueSnapshot: owner => queueBackup.restoreQueueSnapshot(owner),
      }, isCurrent);
      if (!await verify()) throw new Error('恢复写入后账号上下文已变化，原始包已保留');
      preserveQueueEscapeHold(file, actionQueue);
      await actionQueue.reloadFromStorageForCurrentOwner({ verifyRestoreOwnership: verify,
        runRestoreReadback: read => lease.runMutation('action-queue', read) });
      if (!await verify() || !haveSameQueuedActionRestoreSnapshots(actionQueue.pendingActions(), restored.queue)) {
        throw new Error('队列内存与持久化读回不一致，恢复尚未确认');
      }
      return restored;
    });
    evidence.outcome = 'completed';
    await saveQueueEscapeEvidence(evidence);
    await lease.prepareFinalization('completed');
    await lease.releaseFinalized();
    resumeQueueEscapeNetworkListeners(actionQueue, isCurrent);
    return { restoredCount: result.restoredCount, evidence };
  } catch (error) {
    evidence.outcome = committed ? 'uncertain' : 'not-committed';
    await saveQueueEscapeEvidence(evidence).catch(() => undefined);
    // A failed transaction can release its pause. An ambiguous committed result stays
    // held with the original export; no blind rollback, publication, thaw or dispatch.
    if (!committed) await lease.abortBeforeMutation().then(
      () => resumeQueueEscapeNetworkListeners(actionQueue, isCurrent), () => undefined,
    );
    throw error;
  }
}

function preserveQueueEscapeHold(file: QueueEscapeFile, actionQueue: ActionQueueService): void {
  if (file.preview.wasFrozen && !actionQueue.storage.queueFrozen()) {
    actionQueue.storage.queueFrozen.set(true);
    actionQueue.storage.queueFreezeReason.set('queue_escape_review_required');
  }
}

/** Restore future environment triggers only after safe exit; attaching does not process the queue. */
function resumeQueueEscapeNetworkListeners(actionQueue: ActionQueueService, isCurrent: () => boolean): void {
  if (isCurrent() && !actionQueue.storage.queueFrozen()) actionQueue.storage.setupNetworkListeners();
}
