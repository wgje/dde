import { Injector } from '@angular/core';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeadLetterItem, FocusSessionPayload, QueuedAction } from './action-queue.types';
import { canonicalizePersistedValue } from './action-queue-identity.helpers';
import {
  buildFocusConflictSupersededAttemptReason,
  decodeFocusConflictArchiveRecord,
  focusRecoveryComparisonSignature,
  payloadBoundFocusConflictReplacementOperationId,
  type FocusConflictLocalReplacement,
} from './focus-conflict-archive.helpers';
import { readFocusConflictArchiveBackupRecord } from './focus-conflict-archive-backup.helpers';
import { decodeFocusConflictSourceObservation } from './focus-conflict-source-observation.helpers';
import { LoggerService } from './logger.service';
import { QueueBackupService, QUEUE_BACKUP_DB_NAME, QUEUE_BACKUP_STORE_NAME } from './queue-backup.service';
import { focusConflictItem, focusRemoteEvidence } from './queue-backup-focus-conflict-archive.spec-helpers';

const owner = 'user-1';

function sessionFields(item: DeadLetterItem): Record<string, unknown> {
  return (item.action.payload as FocusSessionPayload).record.snapshot.session as unknown as Record<string, unknown>;
}

function replacementAttempt(
  item: DeadLetterItem,
  withExplicitUndefined: boolean,
): DeadLetterItem {
  const payload = JSON.parse(JSON.stringify(item.action.payload)) as FocusSessionPayload;
  payload.record.updatedAt = '2026-01-01T00:02:30.000Z';
  payload.record.snapshot.savedAt = payload.record.updatedAt;
  payload.record.endedAt = payload.record.snapshot.focusMode ? null : payload.record.updatedAt;
  if (withExplicitUndefined) {
    (payload.record.snapshot.session as unknown as Record<string, unknown>)['backupIds'] = undefined;
  }
  return {
    action: {
      id: crypto.randomUUID(),
      operationId: crypto.randomUUID(),
      type: 'update',
      entityType: 'focus-session',
      entityId: item.action.entityId,
      payload,
      timestamp: 2,
      retryCount: 1,
      syncState: 'dead_letter',
    } as QueuedAction,
    failedAt: '2026-01-01T00:01:30.000Z',
    reason: buildFocusConflictSupersededAttemptReason(item),
  };
}

function supersededAttemptPair(item: DeadLetterItem): {
  omitted: DeadLetterItem;
  explicit: DeadLetterItem;
} {
  const omitted = replacementAttempt(item, false);
  const explicit = structuredClone(omitted);
  (explicit.action.payload as FocusSessionPayload).record.snapshot.session.backupIds = undefined as never;
  return { omitted, explicit };
}

async function rawRecord(id: string): Promise<unknown> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(QUEUE_BACKUP_DB_NAME, 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(QUEUE_BACKUP_STORE_NAME, 'readonly');
      const request = tx.objectStore(QUEUE_BACKUP_STORE_NAME).get(id);
      tx.oncomplete = () => resolve(request.result ?? null);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

async function rawPut(value: Record<string, unknown> & { id: string }): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(QUEUE_BACKUP_DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(QUEUE_BACKUP_STORE_NAME)) {
        request.result.createObjectStore(QUEUE_BACKUP_STORE_NAME, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(QUEUE_BACKUP_STORE_NAME, 'readwrite');
      tx.objectStore(QUEUE_BACKUP_STORE_NAME).put(value);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

describe('Focus archive evidence boundaries', () => {
  let service: QueueBackupService;

  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal('indexedDB', new IDBFactory());
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    service = Injector.create({
      providers: [
        QueueBackupService,
        { provide: LoggerService, useValue: { category: () => logger } },
      ],
    }).get(QueueBackupService);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('roundtrips an explicit undefined replacement representation through JSON export', async () => {
    const item = focusConflictItem(owner, 'replacement-undefined');
    item.action.id = crypto.randomUUID();
    item.action.operationId = crypto.randomUUID();
    sessionFields(item)['backupIds'] = undefined;

    const payload = JSON.parse(JSON.stringify(item.action.payload)) as FocusSessionPayload;
    payload.record.updatedAt = '2026-01-01T00:02:00.001Z';
    payload.record.snapshot.savedAt = payload.record.updatedAt;
    payload.record.endedAt = null;
    (payload.record.snapshot.session as unknown as Record<string, unknown>)['backupIds'] = undefined;
    const replacement: FocusConflictLocalReplacement = {
      kind: 'apply-local-as-new-operation',
      operationId: payloadBoundFocusConflictReplacementOperationId(item, payload),
      payload,
      createdAt: '2026-01-01T00:02:00.001Z',
    };
    await service.backupDeadLetters([item], owner);

    const result = await service.archiveFocusConflict(
      owner, item, focusRemoteEvidence(item), () => true, replacement,
    );

    expect(result.status).toBe('archived');
    const stored = await readFocusConflictArchiveBackupRecord(owner);
    expect(stored).not.toBeNull();
    const jsonRoundtripped: unknown = JSON.parse(JSON.stringify(stored));
    const decoded = await decodeFocusConflictArchiveRecord(jsonRoundtripped, owner);
    expect(decoded).not.toBeNull();
    const archived = decoded!.archives[0]!;
    expect(archived.replacement?.operationId).toBe(replacement.operationId);
    expect(Object.hasOwn(
      (archived.replacement!.payload as FocusSessionPayload).record.snapshot.session,
      'backupIds',
    )).toBe(false);
    expect(archived.replacementObservation).toBeDefined();
    expect(archived.replacementObservationDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    const restoredReplacement = decodeFocusConflictSourceObservation<FocusConflictLocalReplacement>(
      archived.replacementObservation,
    );
    expect(restoredReplacement).not.toBeNull();
    expect(Object.hasOwn(
      (restoredReplacement!.payload as FocusSessionPayload).record.snapshot.session,
      'backupIds',
    )).toBe(true);
    expect(canonicalizePersistedValue(restoredReplacement)).toBe(canonicalizePersistedValue(replacement));
  });

  it('retains a late unrecorded source representation instead of deleting it from an existing archive', async () => {
    const item = focusConflictItem(owner, 'existing-late-source');
    item.action.id = crypto.randomUUID();
    item.action.operationId = crypto.randomUUID();
    await service.backupDeadLetters([item], owner);
    const first = await service.archiveFocusConflict(owner, item, focusRemoteEvidence(item));
    expect(first.status).toBe('archived');
    const archiveBefore = await rawRecord(service.getFocusConflictArchiveRecordId(owner));

    const late = structuredClone(item);
    (late.action as QueuedAction & { retryQueueSupersessions?: unknown }).retryQueueSupersessions = undefined;
    expect(canonicalizePersistedValue(late)).not.toBe(canonicalizePersistedValue(item));
    expect(focusRecoveryComparisonSignature(late)).toBe(focusRecoveryComparisonSignature(item));
    await rawPut({
      id: service.getDeadLetterBackupRecordId(owner),
      ownerUserId: owner,
      deadLetters: [late],
      savedAt: '2026-01-01T00:04:00.000Z',
    });

    const second = await service.archiveFocusConflict(owner, item, focusRemoteEvidence(item));

    expect(second).toEqual({ status: 'rejected', reason: 'identity-conflict' });
    const deadLetters = await rawRecord(service.getDeadLetterBackupRecordId(owner)) as {
      deadLetters: DeadLetterItem[];
    };
    expect(deadLetters.deadLetters).toHaveLength(1);
    expect(Object.hasOwn(deadLetters.deadLetters[0]!.action, 'retryQueueSupersessions')).toBe(true);
    expect(canonicalizePersistedValue(deadLetters.deadLetters[0])).toBe(canonicalizePersistedValue(late));
    const archiveAfter = await rawRecord(service.getFocusConflictArchiveRecordId(owner));
    expect(canonicalizePersistedValue(archiveAfter)).toBe(canonicalizePersistedValue(archiveBefore));
    await expect(decodeFocusConflictArchiveRecord(archiveAfter, owner)).resolves.not.toBeNull();
  });

  it.each(['explicit', 'omitted'] as const)(
    'preserves both same-comparison superseded observations when the %s current row was supplied last',
    async currentVariant => {
      const item = focusConflictItem(owner, `superseded-order-${currentVariant}`);
      item.action.id = crypto.randomUUID();
      item.action.operationId = crypto.randomUUID();
      sessionFields(item)['backupIds'] = undefined;
      const pair = supersededAttemptPair(item);
      const current = pair[currentVariant];
      const other = currentVariant === 'explicit' ? pair.omitted : pair.explicit;
      expect(canonicalizePersistedValue(current)).not.toBe(canonicalizePersistedValue(other));
      expect(focusRecoveryComparisonSignature(current)).toBe(focusRecoveryComparisonSignature(other));

      await service.backupDeadLetters([item, current], owner);
      const result = await service.archiveFocusConflict(
        owner, item, focusRemoteEvidence(item), () => true, undefined, [other, current],
      );

      expect(result.status).toBe('archived');
      const rawDeadLetters = await rawRecord(service.getDeadLetterBackupRecordId(owner)) as {
        deadLetters: DeadLetterItem[];
      };
      expect(rawDeadLetters.deadLetters).toEqual([]);
      const rawArchive = await rawRecord(service.getFocusConflictArchiveRecordId(owner));
      const decoded = await decodeFocusConflictArchiveRecord(
        JSON.parse(JSON.stringify(rawArchive)) as unknown,
        owner,
      );
      expect(decoded).not.toBeNull();
      const superseded = decoded!.supersededAttempts ?? [];
      expect(superseded).toHaveLength(1);
      const observations = superseded[0]!.sourceObservations ?? [];
      expect(observations).toHaveLength(2);
      const restored = observations.map(observation => decodeFocusConflictSourceObservation(observation));
      expect(restored.every(candidate => candidate !== null)).toBe(true);
      expect(restored.map(candidate => canonicalizePersistedValue(candidate)).sort()).toEqual([
        canonicalizePersistedValue(pair.explicit),
        canonicalizePersistedValue(pair.omitted),
      ].sort());
      expect(restored.map(candidate => Object.hasOwn(
        (candidate!.action.payload as FocusSessionPayload).record.snapshot.session,
        'backupIds',
      )).sort()).toEqual([false, true]);
    },
  );
});
