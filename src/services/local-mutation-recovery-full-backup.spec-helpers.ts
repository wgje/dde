import { SnapshotDurableAuthority } from './offline-snapshot-durable-authority';
import {
  boundQueueBackupLocalMutationJournal,
  queueBackupLocalMutationEntryRow,
} from './queue-backup-local-mutation-entry-store';
import {
  createQueueBackupLocalMutationIntent,
  createQueueBackupLocalMutationSnapshotMarker,
  emptyQueueBackupLocalMutationJournal,
  planPrepareQueueBackupLocalMutationJournal,
  type QueueBackupLocalMutationJournal,
} from './queue-backup-local-mutation-journal';
import {
  QUEUE_BACKUP_DB_NAME,
  QUEUE_BACKUP_DB_VERSION,
  QUEUE_BACKUP_STORE_NAME,
  type QueueBackupRecord,
} from './queue-backup.service';
import type { QueuedAction } from './action-queue.types';

export interface SeededPreparedLocalMutationJournal {
  action: QueuedAction;
  candidateId: string;
  journal: QueueBackupLocalMutationJournal;
}

export async function seedPreparedLocalMutationJournal(
  ownerUserId: string,
  options: { withUndefined?: boolean } = {},
): Promise<SeededPreparedLocalMutationJournal> {
  const projectId = crypto.randomUUID();
  const candidateId = crypto.randomUUID();
  const payload: Record<string, unknown> = {
    project: { id: projectId, name: 'original content', tasks: [], connections: [] },
    sourceUserId: ownerUserId,
    ...(options.withUndefined ? { optionalEvidence: undefined } : {}),
  };
  const action = {
    id: crypto.randomUUID(),
    operationId: crypto.randomUUID(),
    type: 'update',
    entityType: 'project',
    entityId: projectId,
    payload,
    timestamp: 10,
    retryCount: 0,
  } as unknown as QueuedAction;
  const built = await createQueueBackupLocalMutationIntent({
    ownerUserId,
    operationIds: [action.operationId],
    projectIds: [projectId],
    actionIds: [action.id],
    actions: [action],
    touchedEntities: [{
      entityType: 'project',
      entityId: projectId,
      before: null,
      after: payload,
      structuralReceiptBindings: [],
    }],
    structuralReceiptBindings: [],
    baseline: 'original',
    timestamp: 10,
    expectedSnapshot: { candidateId },
  });
  const planned = planPrepareQueueBackupLocalMutationJournal(
    emptyQueueBackupLocalMutationJournal(),
    built.intent,
    built.intentIdentity,
    new Date().toISOString(),
  );
  const marker = createQueueBackupLocalMutationSnapshotMarker(
    built.intentIdentity,
    built.payloadBinding,
  );
  const savedAt = '2026-12-07T00:00:00.000Z';
  const authority = new SnapshotDurableAuthority({ indexedDB });
  try {
    await authority.reserve({
      id: candidateId,
      ownerUserId,
      savedAt,
      payload: JSON.stringify({
        ownerUserId,
        savedAt,
        projects: [],
        localMutationIntent: marker,
      }),
    });
  } finally {
    authority.close();
  }
  const journal = boundQueueBackupLocalMutationJournal(planned.journal);
  const entry = planned.journal.entries[0];
  if (!entry) throw new Error('prepared local mutation journal entry missing');
  const record: QueueBackupRecord = {
    id: `queue-backup:${ownerUserId}`,
    ownerUserId,
    actions: [],
    savedAt,
    localMutationJournal: journal,
  };
  await writeQueueBackupRows([record, queueBackupLocalMutationEntryRow(ownerUserId, entry)]);
  return { action, candidateId, journal: planned.journal };
}

export async function writeQueueBackupRows(rows: readonly unknown[]): Promise<void> {
  const db = await openQueueBackupDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(QUEUE_BACKUP_STORE_NAME, 'readwrite');
      const store = tx.objectStore(QUEUE_BACKUP_STORE_NAME);
      for (const row of rows) store.put(row);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export async function deleteQueueBackupOwnerRecord(ownerUserId: string): Promise<void> {
  const db = await openQueueBackupDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(QUEUE_BACKUP_STORE_NAME, 'readwrite');
      tx.objectStore(QUEUE_BACKUP_STORE_NAME).delete(`queue-backup:${ownerUserId}`);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export async function readQueueBackupRows(): Promise<unknown[]> {
  const db = await openQueueBackupDatabase();
  try {
    return await new Promise<unknown[]>((resolve, reject) => {
      const tx = db.transaction(QUEUE_BACKUP_STORE_NAME, 'readonly');
      const request = tx.objectStore(QUEUE_BACKUP_STORE_NAME).getAll();
      request.onsuccess = () => resolve(request.result ?? []);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

function openQueueBackupDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(QUEUE_BACKUP_DB_NAME, QUEUE_BACKUP_DB_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(QUEUE_BACKUP_STORE_NAME)) {
        request.result.createObjectStore(QUEUE_BACKUP_STORE_NAME, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('queue backup test database blocked'));
  });
}
