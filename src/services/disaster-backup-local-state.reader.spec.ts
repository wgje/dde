import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DataSafetyAuditPersistence } from './data-safety-audit-persistence';
import {
  collectLocalMutationRecoveryValidationErrors,
  type DataSafetyLocalMutationRecovery,
} from './local-mutation-data-safety-bridge';
import { seedPreparedLocalMutationJournal } from './local-mutation-recovery-full-backup.spec-helpers';
import { normalizeParkedTaskCacheRestoreSnapshot } from './data-safety-indexeddb-local-state';
import { DisasterBackupLocalStateReader, stableStringify } from './disaster-backup-local-state.reader';
import { DisasterBackupService } from './disaster-backup.service';
import {
  RETRY_QUEUE_DISK_READ_UNAVAILABLE_CODE,
  RETRY_QUEUE_EXPORT_DIVERGENCE_CODE,
  RETRY_QUEUE_FENCE_UNREADABLE_CODE,
  RETRY_QUEUE_FENCE_UNRESOLVED_CODE,
  RETRY_QUEUE_ITEM_INVALID_CODE,
  RETRY_QUEUE_MEMORY_EVIDENCE_UNAVAILABLE_CODE,
  RETRY_QUEUE_MEMORY_EVIDENCE_UNPROVEN_CODE,
  RETRY_QUEUE_MEMORY_OWNER_COVERAGE_INCOMPLETE_CODE,
  RETRY_QUEUE_REMOVAL_FENCE_UNVERIFIED_CODE,
  isRetryQueueRawInspectError,
  readRetryQueueRawEvidence,
  retryQueueRawInspectReasonOf,
} from './retry-queue-raw-evidence';
import { decodeRetryQueueStructuredRawRows } from './retry-queue-dual-source-hold-bundle';
import {
  RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY,
  buildMutationFingerprint,
  buildRetryQueueRemovalFenceStorageKey,
  createRetryQueueLocalRemovalIdentityDigest,
  getRetryQueueRemovalFenceStorageKeyPrefix,
  minifyItem,
} from '../app/core/services/sync/retry-queue-fingerprint';
import type { RetryQueueItem } from '../app/core/services/sync/retry-queue.types';
import { seedStore } from './disaster-backup.service.spec-helpers';
import { createOfflineCommandStore } from './sync/offline-command-store';
import { createOfflineSyncCommand } from './sync/offline-sync-command-envelope';
import { LocalBackupUiRestoreWriterQuiescenceService } from './local-backup-ui-restore-writer-quiescence.service';
import { legacyBlackBoxReconcileEvidenceId, legacyRetryReviewReconcileEvidenceStorageKey } from './legacy-retry-review-reconcile-evidence';
import {
  LocalBackupUiRestoreWriterPausedError,
  trackLocalBackupUiRestoreWriterPromise,
} from './local-backup-ui-restore-writer-quiescence-tracker';

const TEST_DBS = [
  'nanoflow-offline-snapshots',
  'focus_mode',
  'nanoflow-retry-queue',
  'nanoflow-queue-backup',
  'keyval-store',
  'nanoflow-store-cache',
  'nanoflow-offline-command-store',
];

async function deleteDb(name: string): Promise<void> {
  await new Promise<void>((resolve) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => resolve();
    request.onblocked = () => resolve();
  });
}

function emptyAttachmentOutbox() {
  return {
    snapshotPendingUploadsForExport: vi.fn().mockResolvedValue({ records: [], legacyEvidence: [] }),
  };
}

function createReader(overrides: Partial<ConstructorParameters<typeof DisasterBackupLocalStateReader>[0]> = {}) {
  return new DisasterBackupLocalStateReader({
    conflictStorage: {
      getAllConflicts: vi.fn().mockResolvedValue([
        { projectId: 'project-1', reason: 'field_conflict' },
      ]),
    },
    externalSourceCache: {
      loadPendingLinks: vi.fn().mockResolvedValue([
        { id: 'pending-link-1', targetId: 'task-1' },
      ]),
    },
    attachmentUploadOutbox: emptyAttachmentOutbox(),
    dataSafetyAuditPersistence: new DataSafetyAuditPersistence(),
    ...overrides,
  });
}

interface TestRetryQueueItem {
  id: string;
  operationId: string;
  sourceUserId: string;
  type: 'task';
  operation: 'upsert';
  data: { id: string; content: string; displayId?: string };
  projectId: string;
  retryCount: number;
  lastFailure?: {
    errorType: string;
    message: string;
    remoteOutcome: 'unknown';
    recordedAt: number;
  };
  createdAt: number;
}

function createRetryQueueItem(overrides: Partial<TestRetryQueueItem> = {}): TestRetryQueueItem {
  const id = overrides.id ?? crypto.randomUUID();
  return {
    id,
    operationId: overrides.operationId ?? crypto.randomUUID(),
    sourceUserId: overrides.sourceUserId ?? 'user-1',
    type: 'task',
    operation: 'upsert',
    data: overrides.data ?? { id: `task-${id}`, content: 'must survive export' },
    projectId: overrides.projectId ?? 'project-1',
    retryCount: overrides.retryCount ?? 0,
    ...(overrides.lastFailure ? { lastFailure: overrides.lastFailure } : {}),
    createdAt: overrides.createdAt ?? 1,
  };
}

function createStrictRemovalDigest(item: TestRetryQueueItem): string {
  const proof = buildMutationFingerprint(minifyItem(item as unknown as RetryQueueItem));
  if (!proof) throw new Error('test RetryQueue item must have a strict removal proof');
  return createRetryQueueLocalRemovalIdentityDigest({
    ownerUserId: item.sourceUserId,
    queueId: item.id,
    operationIdPresence: item.operationId.length > 0 ? 'value' : 'empty',
    operationId: item.operationId,
    proofKind: 'strict',
    proof,
  });
}

function createRemovalFenceRecord(
  item: TestRetryQueueItem,
  overrides: Partial<{
    ownerUserId: string;
    digest: string;
    state: 'pending' | 'settled';
  }> = {},
): {
  schemaVersion: 1;
  ownerUserId: string;
  queueId: string;
  digest: string;
  generation: number;
  state: 'pending' | 'settled';
  recordedAt: number;
} {
  return {
    schemaVersion: 1,
    ownerUserId: overrides.ownerUserId ?? item.sourceUserId,
    queueId: item.id,
    digest: overrides.digest ?? createStrictRemovalDigest(item),
    generation: 1,
    state: overrides.state ?? 'settled',
    recordedAt: 100,
  };
}

function seedRemovalFence(
  record: ReturnType<typeof createRemovalFenceRecord>,
): { key: string; raw: string } {
  const key = buildRetryQueueRemovalFenceStorageKey(record);
  const raw = JSON.stringify(record);
  localStorage.setItem(key, raw);
  return { key, raw };
}

function activeMemoryProvider(registrationEpoch = 1) {
  return {
    schemaVersion: 1 as const,
    status: 'active' as const,
    scopeId: 'memory-scope-1',
    scopeKind: 'environment' as const,
    scopeGeneration: registrationEpoch,
    registrationEpoch,
    registrationCount: registrationEpoch,
    activeProviderCount: 1,
    requestedScopeProviderCount: 1,
  };
}

function createRetryQueueUnknownOutcomeFence(item: TestRetryQueueItem) {
  return {
    schemaVersion: 1,
    ownerUserId: item.sourceUserId,
    queueItemId: item.id,
    entityType: item.type,
    operation: item.operation,
    entityId: item.data.id,
    sourceUserId: item.sourceUserId,
    operationId: item.operationId,
    lastFailure: {
      errorType: 'network',
      message: 'remote write outcome is unknown',
      remoteOutcome: 'unknown',
      recordedAt: 10,
    },
    createdAt: 10,
  } as const;
}

async function seedRetryQueue(items: TestRetryQueueItem[]): Promise<void> {
  await seedStore(
    'nanoflow-retry-queue',
    1,
    (db) => {
      if (!db.objectStoreNames.contains('offline_mutation_queue')) {
        db.createObjectStore('offline_mutation_queue', { keyPath: 'id' });
      }
    },
    async (db) => {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('offline_mutation_queue', 'readwrite');
        const store = tx.objectStore('offline_mutation_queue');
        items.forEach(item => store.put(item));
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    },
  );
}

async function readSeededRetryQueueRows(): Promise<unknown[]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('nanoflow-retry-queue', 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise<unknown[]>((resolve, reject) => {
      const tx = db.transaction('offline_mutation_queue', 'readonly');
      const request = tx.objectStore('offline_mutation_queue').getAll();
      request.onsuccess = () => resolve(request.result ?? []);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

type TestProjectCursorRecord = Record<string, unknown> & { key: string };

function createProjectCursorRecord(
  overrides: Record<string, unknown> = {},
): TestProjectCursorRecord {
  return {
    key: 'project:user-1:project-1',
    scope: 'project',
    userId: 'user-1',
    projectId: 'project-1',
    cursor: {
      updatedAt: '2026-03-11T00:00:00.000Z',
      entityType: 'task',
      id: 'task-9',
    },
    committedAt: '2026-03-11T00:00:01.000Z',
    ...overrides,
  };
}

async function seedProjectCursorRows(rows: TestProjectCursorRecord[]): Promise<void> {
  await seedStore(
    'nanoflow-store-cache',
    3,
    db => db.createObjectStore('sync_cursors', { keyPath: 'key' }),
    async (db) => {
      const tx = db.transaction('sync_cursors', 'readwrite');
      rows.forEach(row => tx.objectStore('sync_cursors').put(row));
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    },
  );
}

async function seedOfflineSnapshot(ownerUserId: string, data: string): Promise<void> {
  await seedStore(
    'nanoflow-offline-snapshots',
    1,
    (db) => {
      if (!db.objectStoreNames.contains('snapshots')) {
        db.createObjectStore('snapshots', { keyPath: 'id' });
      }
    },
    async (db) => {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('snapshots', 'readwrite');
        tx.objectStore('snapshots').put({ id: `offline-snapshot:${ownerUserId}`, data });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    },
  );
}

async function readIndexedDbRow(key: string, dbName = 'nanoflow-store-cache', storeName = 'sync_cursors'): Promise<unknown> {
  let row: unknown;
  await seedStore(dbName, 3, () => undefined, async (db) => {
    const request = db.transaction(storeName, 'readonly').objectStore(storeName).get(key);
    row = await new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
    });
  });
  return row;
}
function createParkedTaskRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ownerUserId: 'user-1', taskId: 'user-1:task-parked', projectId: 'project-1',
    task: { id: 'task-parked', content: 'parked content' }, updatedAt: '2026-03-08T00:00:00.000Z', ...overrides,
  };
}
async function seedParkedTaskRows(rows: unknown[]): Promise<void> {
  await seedStore('focus_mode', 3, db => {
    if (!db.objectStoreNames.contains('sync_metadata')) db.createObjectStore('sync_metadata', { keyPath: 'key' });
    if (!db.objectStoreNames.contains('parked_tasks')) db.createObjectStore('parked_tasks', { keyPath: 'taskId' });
  }, db => new Promise<void>((resolve, reject) => {
    const tx = db.transaction(['parked_tasks', 'sync_metadata'], 'readwrite');
    rows.forEach(row => tx.objectStore('parked_tasks').put(row)); tx.objectStore('sync_metadata').put({ key: 'parking_last_sync_time:user-1', value: 'cursor-1' });
    tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error);
  }));
}
describe('DisasterBackupLocalStateReader', () => {
  beforeEach(async () => {
    // Other no-isolate suites keep live connections; use a task-owned factory.
    // Own a private IDB factory per test: under isolate:false every spec shares the module-load
    // factory, and a prior file's unclosed connection makes a shared deleteDatabase block forever.
    vi.stubGlobal('indexedDB', new IDBFactory());
    localStorage.clear();
    sessionStorage.clear();
    await Promise.all([...TEST_DBS, 'nanoflow-offline-command-store'].map(deleteDb));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('exports raw owner local mutation journal evidence with explicit undefined paths', async () => {
    const seeded = await seedPreparedLocalMutationJournal('user-1', { withUndefined: true });

    const localState = await createReader().readLocalState('user-1', new Set(['project-1']));
    const recovery = localState.localMutationRecovery as DataSafetyLocalMutationRecovery;
    const evidence = recovery.evidence[0];

    expect(recovery.ownerUserId).toBe('user-1');
    expect(recovery.evidence).toHaveLength(1);
    expect(evidence.journal).toEqual({
      ...JSON.parse(JSON.stringify(seeded.journal)),
      journalEntryCount: 1,
      journalEntryRows: 1,
    });
    expect(evidence.sourceJournal?.entryRows).toHaveLength(1);
    expect(evidence.undefinedPaths?.some(path => path.at(-1) === 'optionalEvidence')).toBe(true);
    expect(localState.actionQueue).toEqual([]);

    const roundTripped = JSON.parse(JSON.stringify(localState.localMutationRecovery)) as unknown;
    expect(roundTripped).toEqual(localState.localMutationRecovery);
    expect(await collectLocalMutationRecoveryValidationErrors(roundTripped, 'user-1')).toEqual([]);
  });

  it('exports only the captured owner offline command store including conflict evidence', async () => {
    const store = createOfflineCommandStore();
    const losingCommand = createOfflineSyncCommand({
      ownerUserId: 'user-1', installationId: 'install-1', deviceId: 'device-a',
      entityType: 'task', entityId: 'task-1', command: 'task.update', intent: { field: 'content' },
      normalizedResultPatch: { content: 'losing' }, operationId: 'operation-loser', nowMs: 10,
    });
    const winningCommand = createOfflineSyncCommand({
      ownerUserId: 'user-1', installationId: 'install-2', deviceId: 'device-b',
      entityType: 'task', entityId: 'task-1', command: 'task.update', intent: { field: 'content' },
      normalizedResultPatch: { content: 'winning' }, operationId: 'operation-winner', nowMs: 20,
    });
    const conflictEvidence = {
      ownerUserId: 'user-1', conflictId: 'conflict-1', entityType: 'task', entityId: 'task-1',
      losingOperationId: losingCommand.operationId, winningOperationId: winningCommand.operationId,
      capturedAt: '2026-03-11T00:00:00.000Z',
      evidence: { losingCommand, winningCommand, losingValue: 'losing', winningValue: 'winning' },
    };
    await store.commitLocalChange({
      ownerUserId: 'user-1',
      projection: { ownerUserId: 'user-1', entityType: 'task', entityId: 'task-1', value: { content: 'winning' }, version: 1, updatedAt: winningCommand.createdAtIso },
      command: { ownerUserId: 'user-1', operationId: winningCommand.operationId, entityType: 'task', entityId: 'task-1', command: winningCommand, status: 'pending', createdAt: winningCommand.createdAtIso, updatedAt: winningCommand.createdAtIso },
      audit: { ownerUserId: 'user-1', operationId: winningCommand.operationId, entityType: 'task', entityId: 'task-1', operation: winningCommand.command, localTimestamp: winningCommand.createdAtIso, queueResult: 'pending', conflictEvidenceKeys: ['user-1:conflict:conflict-1'] },
      conflictEvidence: [conflictEvidence],
    });
    const foreignCommand = createOfflineSyncCommand({
      ownerUserId: 'user-2', installationId: 'install-2', deviceId: 'device-c',
      entityType: 'task', entityId: 'foreign-task', command: 'task.update', intent: { field: 'content' },
      normalizedResultPatch: { content: 'foreign' }, operationId: 'foreign-operation', nowMs: 30,
    });
    await store.commitLocalChange({
      ownerUserId: 'user-2',
      projection: { ownerUserId: 'user-2', entityType: 'task', entityId: 'foreign-task', value: { content: 'foreign' }, version: 1, updatedAt: foreignCommand.createdAtIso },
      command: { ownerUserId: 'user-2', operationId: foreignCommand.operationId, entityType: 'task', entityId: 'foreign-task', command: foreignCommand, status: 'pending', createdAt: foreignCommand.createdAtIso, updatedAt: foreignCommand.createdAtIso },
      audit: { ownerUserId: 'user-2', operationId: foreignCommand.operationId, entityType: 'task', entityId: 'foreign-task', operation: foreignCommand.command, localTimestamp: foreignCommand.createdAtIso },
    });

    const localState = await createReader().readLocalState('user-1', new Set(['project-1']));
    const exported = localState.dataSafety?.offlineCommandStore as { ownerUserId: string; commands: Array<{ operationId: string }>; conflictEvidence: Array<{ evidence: { losingCommand: unknown; winningCommand: unknown } }> };

    expect(exported.ownerUserId).toBe('user-1');
    expect(exported.commands.map(item => item.operationId)).toEqual(['operation-winner']);
    expect(exported.commands.some(item => item.operationId === 'foreign-operation')).toBe(false);
    expect(exported.conflictEvidence[0]?.evidence).toEqual(expect.objectContaining({ losingCommand, winningCommand }));
  });
  it('reads owner-scoped local state and filters project-scoped artifacts', async () => {
    // This owner belongs only to this fixture; prior failed snapshot evidence must remain exportable.
    localStorage.setItem('nanoflow.offline-cache-v2.reader-artifacts-owner', JSON.stringify({
      projects: [{ id: 'offline-project' }],
    }));
    localStorage.setItem('nanoflow.retry-queue', JSON.stringify([
      {
        id: 'retry-1',
        operationId: 'operation-retry-1',
        sourceUserId: 'reader-artifacts-owner',
        type: 'task',
        operation: 'upsert',
        data: { id: 'task-retry-1', content: 'legacy array item' },
        projectId: 'project-1',
        retryCount: 0,
        createdAt: 1,
      },
      {
        id: 'retry-foreign',
        operationId: 'operation-retry-foreign',
        sourceUserId: 'user-2',
        type: 'task',
        operation: 'upsert',
        data: { id: 'task-retry-foreign', content: 'foreign legacy array item' },
        projectId: 'project-2',
        retryCount: 0,
        createdAt: 2,
      },
    ]));
    localStorage.setItem('nanoflow.action-queue.reader-artifacts-owner', JSON.stringify([
      { id: 'action-1', entityType: 'project', operation: 'update' },
    ]));
    localStorage.setItem('nanoflow.action-queue.user-2', JSON.stringify([
      { id: 'action-foreign', entityType: 'project', operation: 'update' },
    ]));
    localStorage.setItem('nanoflow.dead-letter-queue.reader-artifacts-owner', JSON.stringify([
      { id: 'dead-1', reason: 'failed' },
    ]));
    localStorage.setItem('nanoflow.local-tombstones', JSON.stringify({
      'project-1': { 'task-deleted': 123 },
      'project-2': { 'task-foreign': 456 },
    }));
    localStorage.setItem('nanoflow.local-connection-tombstones', JSON.stringify([
      { projectId: 'project-1', connectionId: 'conn-deleted', timestamp: 123 },
      { projectId: 'project-2', connectionId: 'conn-foreign', timestamp: 456 },
    ]));
    localStorage.setItem('nanoflow.dock-snapshot.v3.reader-artifacts-owner', JSON.stringify({
      savedAt: '2026-03-10T00:00:00.000Z',
      session: { mainTaskId: 'task-1' },
    }));
    localStorage.setItem('nanoflow.launch-snapshot.v1', JSON.stringify({
      version: 1,
      userId: 'user-2',
      activeProjectId: 'project-2',
    }));
    localStorage.setItem('nanoflow.launch-snapshot.v2', JSON.stringify({
      version: 2,
      userId: 'reader-artifacts-owner',
      activeProjectId: 'project-1',
    }));

    await seedStore(
      'nanoflow-offline-snapshots',
      1,
      (db) => {
        if (!db.objectStoreNames.contains('snapshots')) {
          db.createObjectStore('snapshots', { keyPath: 'id' });
        }
      },
      async (db) => {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction('snapshots', 'readwrite');
          tx.objectStore('snapshots').put({
            id: 'offline-snapshot:reader-artifacts-owner',
            data: JSON.stringify({ projects: [{ id: 'snapshot-project' }] }),
          });
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
      },
    );

    await seedStore(
      'focus_mode',
      3,
      (db) => {
        if (!db.objectStoreNames.contains('sync_metadata')) {
          db.createObjectStore('sync_metadata', { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains('parked_tasks')) {
          db.createObjectStore('parked_tasks', { keyPath: 'taskId' });
        }
      },
      async (db) => {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(['sync_metadata', 'parked_tasks'], 'readwrite');
          tx.objectStore('sync_metadata').put({ key: 'parking_last_sync_time:reader-artifacts-owner', value: 'cursor-1' });
          tx.objectStore('sync_metadata').put({ key: 'parking_last_sync_time:user-2', value: 'cursor-2' });
          tx.objectStore('parked_tasks').put(createParkedTaskRow({ ownerUserId: 'reader-artifacts-owner', taskId: 'reader-artifacts-owner:task-parked' }));
          tx.objectStore('parked_tasks').put({
            ownerUserId: 'user-2',
            taskId: 'user-2:task-parked-foreign',
            projectId: 'project-1',
          });
          tx.objectStore('parked_tasks').put({
            ownerUserId: 'reader-artifacts-owner',
            taskId: 'reader-artifacts-owner:task-parked-hidden',
            projectId: 'project-2',
          });
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
      },
    );

    await seedProjectCursorRows([
      createProjectCursorRecord({ key: 'project:reader-artifacts-owner:project-1', userId: 'reader-artifacts-owner' }),
      createProjectCursorRecord({
        key: 'project:user-2:project-1',
        userId: 'user-2',
      }),
      createProjectCursorRecord({
        key: 'project:reader-artifacts-owner:project-2',
        userId: 'reader-artifacts-owner',
        projectId: 'project-2',
      }),
    ]);

    const localState = await createReader({
      readSyncState: () => ({
        lastSyncTime: '2026-03-11T00:00:02.000Z',
        pendingCount: 7,
      }),
    }).readLocalState('reader-artifacts-owner', new Set(['project-1']));

    expect(localState.offlineSnapshot).toEqual({
      localStorage: JSON.stringify({ projects: [{ id: 'offline-project' }] }),
      indexedDb: JSON.stringify({ projects: [{ id: 'snapshot-project' }] }),
    });
    expect(localState.retryQueue).toEqual([
      expect.objectContaining({ id: 'retry-1', sourceUserId: 'reader-artifacts-owner' }),
    ]);
    expect(localState.actionQueue).toEqual([
      expect.objectContaining({ id: 'action-1' }),
    ]);
    expect(localState.deadLetters).toEqual([
      expect.objectContaining({ id: 'dead-1' }),
    ]);
    expect(localState.taskTombstones).toEqual({ 'project-1': { 'task-deleted': 123 } });
    expect(localState.connectionTombstones).toEqual([
      expect.objectContaining({ connectionId: 'conn-deleted' }),
    ]);
    expect(localState.dockSnapshot).toEqual(expect.objectContaining({
      localStorage: JSON.stringify({
        savedAt: '2026-03-10T00:00:00.000Z',
        session: { mainTaskId: 'task-1' },
      }),
    }));
    expect(localState.launchSnapshot).toEqual({
      v1: null,
      v2: JSON.stringify({
        version: 2,
        userId: 'reader-artifacts-owner',
        activeProjectId: 'project-1',
      }),
    });
    expect(localState.parkedTaskCache).toEqual({
      entries: [expect.objectContaining({
        ownerUserId: 'reader-artifacts-owner',
        taskId: 'reader-artifacts-owner:task-parked',
        projectId: 'project-1',
      })],
      syncMetadata: { 'parking_last_sync_time:reader-artifacts-owner': 'cursor-1' },
    });
    expect(normalizeParkedTaskCacheRestoreSnapshot({
      present: true, ...localState.parkedTaskCache,
    }, 'reader-artifacts-owner')).not.toBeNull();
    expect(localState.conflicts).toEqual([
      expect.objectContaining({ projectId: 'project-1' }),
    ]);
    expect(localState.externalSourcePendingLinks).toEqual([
      expect.objectContaining({ id: 'pending-link-1' }),
    ]);
    expect(localState.dataSafety).toEqual(expect.objectContaining({
      ownerUserId: 'reader-artifacts-owner',
      syncSnapshot: expect.objectContaining({
        syncState: expect.objectContaining({
          lastSyncTime: '2026-03-11T00:00:02.000Z',
          pendingCount: 7,
        }),
        projectCursors: [{
          projectId: 'project-1',
          userId: 'reader-artifacts-owner',
          cursor: {
            updatedAt: '2026-03-11T00:00:00.000Z',
            entityType: 'task',
            id: 'task-9',
          },
        }],
        queueCounts: {
          retryQueue: 1,
          actionQueue: 1,
          deadLetters: 1,
        },
      }),
    }));
  });

  it('keeps unverified legacy cleanup bytes out of owner backups while retaining their count', async () => {
    const snapshotPendingCleanups = vi.fn().mockResolvedValue({
      schemaVersion: 1,
      ownerUserId: 'user-1',
      nextSequence: 2,
      records: [{
        ownerUserId: 'user-1',
        path: 'user-1/project-1/task-1/object.png',
        operationId: 'cleanup-operation-1',
        createdAt: '2026-12-08T00:00:00.000Z',
        updatedAt: '2026-12-08T00:01:00.000Z',
        sequence: 1,
        attemptCount: 0,
        bucketName: 'attachments',
      }],
      legacyRecords: [{ storageKey: 'legacy-key', raw: { ownerUserId: 'other-owner', bytes: 'foreign' } }],
      readWindow: { startedAt: '2026-12-08T00:00:00.000Z', finishedAt: '2026-12-08T00:01:00.000Z' },
    });
    const state = await createReader({
      attachmentCleanupOutbox: { snapshotPendingCleanups } as never,
    }).readLocalState('user-1', new Set(['project-1']));
    expect(state.attachmentCleanupOutbox).toEqual([
      expect.objectContaining({ source: 'cleanup-outbox', ownerUserId: 'user-1' }),
    ]);
    expect(JSON.stringify(state.attachmentCleanupOutbox)).not.toContain('other-owner');
    expect(state.attachmentCleanupMetadata).toMatchObject({
      ownerUserId: 'user-1',
      recordCount: 1,
      legacyEvidenceCount: 1,
    });
  });

  describe('project cursor export integrity', () => {
    it.each([
      ['scope', createProjectCursorRecord({ scope: 'task' })],
      ['owner', createProjectCursorRecord({ userId: 'user-2' })],
      ['project', createProjectCursorRecord({ projectId: 'project-2' })],
      ['bare envelope', { key: 'project:user-1:project-1', cursor: createProjectCursorRecord()['cursor'] }],
      ['committedAt', createProjectCursorRecord({ committedAt: 'invalid' })],
      ['cursor shape', createProjectCursorRecord({ cursor: { updatedAt: '2026-03-11T00:00:00.000Z' } })],
      ['cursor updatedAt', createProjectCursorRecord({ cursor: { updatedAt: 'invalid', entityType: 'task', id: 'task-9' } })],
    ] satisfies [string, TestProjectCursorRecord][])(
      'rejects malformed %s without changing its bytes',
      async (_field, row) => {
        await seedProjectCursorRows([row]);

        await expect(createReader().readLocalState('user-1', new Set(['project-1'])))
          .rejects.toThrow(/sync cursor/i);
        expect(await readIndexedDbRow(row.key)).toEqual(row);
      },
    );

    it('accepts a canonical legacy cursor with an empty project entity id', async () => {
      await seedProjectCursorRows([createProjectCursorRecord({
        cursor: { updatedAt: '2026-03-11T00:00:00.000Z', entityType: 'project', id: '' },
      })]);

      const state = await createReader().readLocalState('user-1', new Set(['project-1']));

      expect(state.dataSafety?.syncSnapshot?.projectCursors).toEqual([
        expect.objectContaining({ projectId: 'project-1', cursor: expect.objectContaining({ id: '' }) }),
      ]);
    });

    it('treats an absent exact key as empty without scanning an unrelated malformed row', async () => {
      const unrelated = createProjectCursorRecord({ key: 'unrelated', scope: null });
      await seedProjectCursorRows([unrelated]);

      const state = await createReader().readLocalState('user-1', new Set(['project-1']));

      expect(state.dataSafety?.syncSnapshot?.projectCursors).toEqual([]);
      expect(await readIndexedDbRow(unrelated.key)).toEqual(unrelated);
    });

    it('reads visible exact keys without enumerating the sync cursor store', async () => {
      await seedProjectCursorRows([createProjectCursorRecord()]);
      const getAll = vi.spyOn(IDBObjectStore.prototype, 'getAll');

      try {
        await createReader().readLocalState('user-1', new Set(['project-1']));
        expect(getAll.mock.contexts.map(context => {
          if (!(context instanceof IDBObjectStore)) {
            throw new TypeError('Expected getAll to run with an IDBObjectStore context');
          }
          return context.name;
        })).not.toContain('sync_cursors');
      } finally {
        getAll.mockRestore();
      }
    });
  });

  describe('tombstone export integrity', () => {
    it.each([
      'nanoflow.local-tombstones',
      'nanoflow.local-connection-tombstones',
    ])('rejects malformed JSON in %s without changing its bytes', async (key) => {
      const malformed = '{broken-json';
      localStorage.setItem(key, malformed);

      await expect(createReader().readLocalState('user-1', new Set(['project-1'])))
        .rejects.toThrow(/tombstone/i);
      expect(localStorage.getItem(key)).toBe(malformed);
    });

    it('accepts actually absent tombstone keys as empty', async () => {
      localStorage.removeItem('nanoflow.local-tombstones');
      localStorage.removeItem('nanoflow.local-connection-tombstones');

      const localState = await createReader().readLocalState('user-1', new Set(['project-1']));

      expect(localState.taskTombstones).toEqual({});
      expect(localState.connectionTombstones).toEqual([]);
    });

    it('rejects tombstone storage access failure', async () => {
      const originalGetItem = localStorage.getItem.bind(localStorage);
      vi.spyOn(localStorage, 'getItem').mockImplementation((key) => {
        if (key === 'nanoflow.local-tombstones') throw new Error('storage denied');
        return originalGetItem(key);
      });

      await expect(createReader().readLocalState('user-1', new Set(['project-1'])))
        .rejects.toThrow(/storage denied/);
    });

    it('prevents caller Blob construction when tombstone validation fails', async () => {
      localStorage.setItem('nanoflow.local-tombstones', '{broken-json');
      const blobConstructor = vi.fn();
      vi.stubGlobal('Blob', blobConstructor);

      try {
        await expect(Reflect.apply(DisasterBackupService.prototype.buildLocalBlob, {
          buildLocalPayload: () => createReader().readLocalState('user-1', new Set(['project-1'])),
          shouldDeferLocalBackupWrite: () => false,
        }, [[], { autoBackupEnabled: false, autoBackupIntervalMs: 900_000 }]))
          .rejects.toThrow(/tombstone/i);
        expect(blobConstructor).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  describe('RetryQueue export', () => {
    it('exports owner-proven per-key removal fence bytes while keeping foreign entries coverage-only', async () => {
      const ownerRecord = {
        schemaVersion: 1 as const,
        ownerUserId: 'user-1',
        queueId: 'queue-owner',
        digest: 'd'.repeat(64),
        generation: 2,
        state: 'pending' as const,
        recordedAt: 44,
      };
      const foreignRecord = {
        schemaVersion: 1 as const,
        ownerUserId: 'user-2',
        queueId: 'queue-foreign',
        digest: 'e'.repeat(64),
        generation: 2,
        state: 'settled' as const,
        recordedAt: 55,
      };
      const ownerRaw = JSON.stringify(ownerRecord, null, 2);
      const foreignRaw = JSON.stringify(foreignRecord);
      const ownerKey = buildRetryQueueRemovalFenceStorageKey(ownerRecord);
      const foreignKey = buildRetryQueueRemovalFenceStorageKey(foreignRecord);
      localStorage.setItem(ownerKey, ownerRaw);
      localStorage.setItem(foreignKey, foreignRaw);

      const state = await createReader().readLocalState('user-1', new Set(['project-1']));

      expect(state.retryQueueRemovalFenceJournal).toMatchObject({
        schemaVersion: 1,
        source: 'localStorage',
        ownerUserId: 'user-1',
        entries: [{ source: 'per-key', storageKey: ownerKey, raw: ownerRaw, record: ownerRecord }],
        coverage: {
          scanStatus: 'parsed',
          ownerScoped: true,
          complete: true,
          stable: true,
          scannedKeyCount: 2,
          ownerEntryCount: 1,
          pendingOwnerEntryCount: 1,
          settledOwnerEntryCount: 0,
          foreignEntryCount: 1,
          malformedEntryCount: 0,
          readErrorCount: 0,
          legacyGlobalPresent: false,
        },
      });
      expect(state.retryQueueCoverage).toMatchObject({
        removalFences: {
          ownerScoped: true,
          complete: true,
          ownerEntryCount: 1,
          foreignEntryCount: 1,
        },
      });
      expect(JSON.stringify(state.retryQueueRemovalFenceJournal)).not.toContain(foreignRaw);
      expect(JSON.stringify(state.retryQueueRemovalFenceJournal)).not.toContain('queue-foreign');
      expect(state.retryQueue).toEqual([]);
    });

    it('fails strict recovery when an owner removal fence entry is malformed', async () => {
      const item = createRetryQueueItem({ createdAt: 1 });
      await seedRetryQueue([item]);
      const malformedKey = `${getRetryQueueRemovalFenceStorageKeyPrefix('settled')}bad-key`;
      localStorage.setItem(malformedKey, '{broken-fence');
      const reader = createReader({
        retryQueueMemorySnapshot: () => ({ status: 'ready', items: [item] }),
      });

      const nonStrict = await reader.readLocalState('user-1', new Set(['project-1']));
      expect(nonStrict.retryQueueRemovalFenceJournal).toMatchObject({
        entries: [],
        coverage: {
          ownerScoped: false,
          complete: false,
          malformedEntryCount: 1,
        },
      });
      expect(localStorage.getItem(malformedKey)).toBe('{broken-fence');
      await expect(reader.readLocalState(
        'user-1',
        new Set(['project-1']),
        'user-1',
        { requireRestorableMemoryCoverage: true },
      )).rejects.toMatchObject({
        code: RETRY_QUEUE_REMOVAL_FENCE_UNVERIFIED_CODE,
        reason: 'retry-queue-removal-fence-unverified',
      });
    });

    it('fails strict recovery when a legacy global removal ledger exists instead of silently dropping it', async () => {
      const item = createRetryQueueItem({ createdAt: 1 });
      await seedRetryQueue([item]);
      localStorage.setItem(
        RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY,
        JSON.stringify({ version: 1, records: [] }),
      );
      const reader = createReader({
        retryQueueMemorySnapshot: () => ({ status: 'ready', items: [item] }),
      });

      const state = await reader.readLocalState('user-1', new Set(['project-1']));
      expect(state.retryQueueRemovalFenceJournal).toMatchObject({
        coverage: {
          complete: false,
          legacyGlobalPresent: true,
        },
      });
      await expect(reader.readLocalState(
        'user-1',
        new Set(['project-1']),
        'user-1',
        { requireRestorableMemoryCoverage: true },
      )).rejects.toMatchObject({
        code: RETRY_QUEUE_REMOVAL_FENCE_UNVERIFIED_CODE,
      });
    });

    it('projects an exact settled localStorage mirror out of the active disk queue for strict recovery', async () => {
      const mirrorItem = createRetryQueueItem({
        id: 'queue-settled-mirror',
        operationId: 'operation-settled-mirror',
        data: { id: 'task-settled-mirror', content: 'settled synthetic payload' },
      });
      const fence = seedRemovalFence(createRemovalFenceRecord(mirrorItem));
      await seedRetryQueue([]);
      const mirrorRaw = JSON.stringify({ version: 1, items: [mirrorItem], savedAt: 2 });
      localStorage.setItem('nanoflow.retry-queue', mirrorRaw);
      const reader = createReader({
        retryQueueMemorySnapshot: () => ({ status: 'ready', items: [] }),
      });

      const state = await reader.readLocalState(
        'user-1',
        new Set(['project-1']),
        'user-1',
        { requireRestorableMemoryCoverage: true },
      );

      expect(state.retryQueue).toEqual([]);
      expect(state.retryQueueCoverage).toMatchObject({
        ownerComplete: true,
        disk: { indexedDB: 'parsed', localStorage: 'parsed' },
        memory: {
          status: 'parsed',
          ownerComplete: true,
          itemCount: 0,
          ownerItemCount: 0,
          memoryOnlyItemCount: 0,
          conflictCount: 0,
          unprovableItemCount: 0,
          fullRecoveryEligible: true,
        },
        removalFences: {
          ownerScoped: true,
          complete: true,
          pendingOwnerEntryCount: 0,
          settledOwnerEntryCount: 1,
          malformedEntryCount: 0,
        },
      });
      expect(state.retryQueueRemovalFenceJournal).toMatchObject({
        entries: [{ storageKey: fence.key, raw: fence.raw }],
      });
      expect(localStorage.getItem('nanoflow.retry-queue')).toBe(mirrorRaw);
      expect(localStorage.getItem(fence.key)).toBe(fence.raw);
      expect(await readSeededRetryQueueRows()).toEqual([]);

      const raw = await readRetryQueueRawEvidence({
        ownerUserId: 'user-1',
        readMemorySnapshot: () => ({ status: 'ready', items: [] }),
      });
      expect(raw.sources.localStorage.items).toEqual([mirrorItem]);
      expect(raw.removalFenceJournal?.entries).toEqual([
        expect.objectContaining({ storageKey: fence.key, raw: fence.raw }),
      ]);
      expect(localStorage.getItem('nanoflow.retry-queue')).toBe(mirrorRaw);
      expect(localStorage.getItem(fence.key)).toBe(fence.raw);
    });

    const removalProjectionCounterexamples = [
      {
        label: 'changed payload with the same queue and operation identity',
        create: (base: TestRetryQueueItem) => ({
          mirror: { ...base, data: { ...base.data, content: 'drifted synthetic payload' } },
          fence: createRemovalFenceRecord(base),
        }),
      },
      {
        label: 'changed operationId with the same queue identity and payload',
        create: (base: TestRetryQueueItem) => ({
          mirror: { ...base, operationId: 'operation-drifted' },
          fence: createRemovalFenceRecord(base),
        }),
      },
      {
        label: 'matching digest stored under a foreign owner fence',
        create: (base: TestRetryQueueItem) => ({
          mirror: base,
          fence: createRemovalFenceRecord(base, { ownerUserId: 'user-2' }),
        }),
      },
      {
        label: 'pending fence rather than settled proof',
        create: (base: TestRetryQueueItem) => ({
          mirror: base,
          fence: createRemovalFenceRecord(base, { state: 'pending' }),
        }),
      },
      {
        label: 'settled fence with a non-matching digest',
        create: (base: TestRetryQueueItem) => ({
          mirror: base,
          fence: createRemovalFenceRecord(base, { digest: 'f'.repeat(64) }),
        }),
      },
    ] as const;

    it.each(removalProjectionCounterexamples)(
      'does not project a removal mirror on $label',
      async ({ create }) => {
        const base = createRetryQueueItem({
          id: 'queue-counterexample',
          operationId: 'operation-counterexample',
          data: { id: 'task-counterexample', content: 'original synthetic payload' },
        });
        const { mirror, fence: record } = create(base);
        await seedRetryQueue([]);
        const mirrorRaw = JSON.stringify({ version: 1, items: [mirror], savedAt: 2 });
        localStorage.setItem('nanoflow.retry-queue', mirrorRaw);
        const fence = seedRemovalFence(record);
        const reader = createReader({
          retryQueueMemorySnapshot: () => ({ status: 'ready', items: [] }),
        });

        await expect(reader.readLocalState(
          'user-1',
          new Set(['project-1']),
          'user-1',
          { requireRestorableMemoryCoverage: true },
        )).rejects.toMatchObject({
          code: RETRY_QUEUE_MEMORY_EVIDENCE_UNPROVEN_CODE,
          reason: 'retry-queue-memory-evidence-unproven',
        });
        expect(localStorage.getItem('nanoflow.retry-queue')).toBe(mirrorRaw);
        expect(localStorage.getItem(fence.key)).toBe(fence.raw);
      },
    );

    it('reads the production localStorage envelope when IndexedDB is absent', async () => {
      const fallbackItem = createRetryQueueItem({ createdAt: 2 });
      localStorage.setItem('nanoflow.retry-queue', JSON.stringify({
        version: 1,
        items: [fallbackItem],
        savedAt: 2,
      }));

      const localState = await createReader().readLocalState('user-1', new Set(['project-1']));

      expect(localState.retryQueue).toEqual([fallbackItem]);
    });

    it.each(['localStorage', 'sessionStorage'] as const)(
      'exports the pending unknown-outcome marker from %s',
      async (storageKind) => {
        const item = createRetryQueueItem();
        const fence = createRetryQueueUnknownOutcomeFence(item);
        await seedRetryQueue([item]);
        const storage = storageKind === 'localStorage' ? localStorage : sessionStorage;
        storage.setItem(
          `nanoflow.retry-queue.pending-unknown-outcome.${encodeURIComponent(item.sourceUserId)}`,
          JSON.stringify(fence),
        );

        const localState = await createReader().readLocalState('user-1', new Set(['project-1']));

        expect(localState.retryQueue).toEqual([
          expect.objectContaining({
            id: item.id,
            operationId: item.operationId,
            lastFailure: fence.lastFailure,
          }),
        ]);
      },
    );

    it('uses the newest matching fence when localStorage and sessionStorage both have a copy', async () => {
      const item = createRetryQueueItem();
      const fence = createRetryQueueUnknownOutcomeFence(item);
      const staleFence = {
        ...fence,
        lastFailure: { ...fence.lastFailure, message: 'stale failure', recordedAt: 9 },
      };
      await seedRetryQueue([item]);
      const key = `nanoflow.retry-queue.pending-unknown-outcome.${encodeURIComponent(item.sourceUserId)}`;
      localStorage.setItem(key, JSON.stringify(fence));
      sessionStorage.setItem(key, JSON.stringify(staleFence));

      const localState = await createReader().readLocalState('user-1', new Set(['project-1']));

      expect(localState.retryQueue).toEqual([
        expect.objectContaining({ id: item.id, lastFailure: fence.lastFailure }),
      ]);
    });

    it('fails closed without changing malformed owner fence bytes', async () => {
      const key = 'nanoflow.retry-queue.pending-unknown-outcome.user-1';
      const malformed = '{broken-json';
      localStorage.setItem(key, malformed);

      await expect(createReader().readLocalState('user-1', new Set(['project-1'])))
        .rejects.toMatchObject({
          code: RETRY_QUEUE_FENCE_UNREADABLE_CODE,
          reason: 'retry-queue-fence-unreadable',
        });
      expect(localStorage.getItem(key)).toBe(malformed);
    });

    it('fails closed when a pending fence has no matching owner queue item', async () => {
      const item = createRetryQueueItem();
      const fence = createRetryQueueUnknownOutcomeFence(item);
      localStorage.setItem(
        `nanoflow.retry-queue.pending-unknown-outcome.${encodeURIComponent(item.sourceUserId)}`,
        JSON.stringify(fence),
      );

      await expect(createReader().readLocalState('user-1', new Set(['project-1'])))
        .rejects.toMatchObject({
          code: RETRY_QUEUE_FENCE_UNRESOLVED_CODE,
          reason: 'retry-queue-fence-unresolved',
        });
    });

    it('classifies fence storage read failures without leaking the raw error message', async () => {
      const fencePrefix = 'nanoflow.retry-queue.pending-unknown-outcome.';
      const originalLocalGetItem = localStorage.getItem.bind(localStorage);
      const originalSessionGetItem = sessionStorage.getItem.bind(sessionStorage);
      const localSpy = vi.spyOn(localStorage, 'getItem').mockImplementation((key: string) => {
        if (key.startsWith(fencePrefix)) throw new Error('raw storage detail');
        return originalLocalGetItem(key);
      });
      const sessionSpy = vi.spyOn(sessionStorage, 'getItem').mockImplementation((key: string) => {
        if (key.startsWith(fencePrefix)) throw new Error('raw storage detail');
        return originalSessionGetItem(key);
      });

      try {
        const error = await createReader()
          .readLocalState('user-1', new Set(['project-1']))
          .catch((caught: unknown) => caught);

        expect(error).toMatchObject({
          code: RETRY_QUEUE_FENCE_UNREADABLE_CODE,
          reason: 'retry-queue-fence-unreadable',
        });
        expect(String((error as Error).message)).not.toContain('raw storage detail');
      } finally {
        localSpy.mockRestore();
        sessionSpy.mockRestore();
      }
    });

    it('exports the deterministic union of IndexedDB and fallback writes without duplicating the same item', async () => {
      const indexedDbItem = createRetryQueueItem({ createdAt: 1 });
      const fallbackOnlyItem = createRetryQueueItem({ createdAt: 2 });
      await seedRetryQueue([indexedDbItem]);
      localStorage.setItem('nanoflow.retry-queue', JSON.stringify({
        version: 1,
        items: [indexedDbItem, fallbackOnlyItem],
        savedAt: 2,
      }));

      const localState = await createReader().readLocalState('user-1', new Set(['project-1']));

      expect(localState.retryQueue).toEqual([indexedDbItem, fallbackOnlyItem]);
    });

    it('deduplicates the same mirror when IndexedDB keeps undefined fields omitted by JSON', async () => {
      const baseItem = createRetryQueueItem({ createdAt: 1 });
      const indexedDbItem = {
        ...baseItem,
        writeIntent: undefined,
        lastFailure: undefined,
        taskIdsToDelete: undefined,
      };
      const fallbackMirror = JSON.parse(JSON.stringify(indexedDbItem)) as TestRetryQueueItem;
      await seedRetryQueue([indexedDbItem]);
      localStorage.setItem('nanoflow.retry-queue', JSON.stringify({
        version: 1,
        items: [fallbackMirror],
        savedAt: 2,
      }));

      const localState = await createReader().readLocalState('user-1', new Set(['project-1']));

      expect(localState.retryQueue).toHaveLength(1);
      expect(localState.retryQueue).toEqual([
        expect.objectContaining({ id: baseItem.id, operationId: baseItem.operationId }),
      ]);
    });

    it('deduplicates task mirrors when persistence removes displayId only', async () => {
      const indexedDbItem = createRetryQueueItem({
        data: {
          id: 'task-display-id-mirror',
          content: 'content remains authoritative',
          displayId: '42',
        },
      });
      const fallbackMirror = {
        ...indexedDbItem,
        data: {
          id: indexedDbItem.data.id,
          content: indexedDbItem.data.content,
        },
      };
      await seedRetryQueue([indexedDbItem]);
      localStorage.setItem('nanoflow.retry-queue', JSON.stringify({
        version: 1,
        items: [fallbackMirror],
        savedAt: 2,
      }));

      const localState = await createReader().readLocalState('user-1', new Set(['project-1']));

      expect(localState.retryQueue).toHaveLength(1);
      expect(localState.retryQueue).toEqual([
        expect.objectContaining({
          id: indexedDbItem.id,
          operationId: indexedDbItem.operationId,
          data: expect.objectContaining({ content: 'content remains authoritative' }),
        }),
      ]);
    });

    it.each([
      ['IndexedDB is newer', 200, 100],
      ['localStorage is newer', 100, 200],
    ] as const)(
      'selects the newer createdAt when owner, operation, payload and retry state match (%s)',
      async (_label, indexedDbCreatedAt, localStorageCreatedAt) => {
        const indexedDbItem = createRetryQueueItem({
          id: 'same-lifecycle-identity',
          operationId: 'same-lifecycle-operation',
          createdAt: indexedDbCreatedAt,
        });
        const fallbackItem = { ...indexedDbItem, createdAt: localStorageCreatedAt };
        await seedRetryQueue([indexedDbItem]);
        const fallbackRaw = JSON.stringify({ version: 1, items: [fallbackItem], savedAt: 2 });
        localStorage.setItem('nanoflow.retry-queue', fallbackRaw);
        const indexedDbBefore = await readRetryQueueIndexedDbRows();
        const localState = await createReader().readLocalState('user-1', new Set(['project-1']));

        expect(localState.retryQueue).toEqual([
          expect.objectContaining({
            id: indexedDbItem.id,
            operationId: indexedDbItem.operationId,
            createdAt: Math.max(indexedDbCreatedAt, localStorageCreatedAt),
          }),
        ]);
        expect(await readRetryQueueIndexedDbRows()).toEqual(indexedDbBefore);
        expect(localStorage.getItem('nanoflow.retry-queue')).toBe(fallbackRaw);
      },
    );

    it('uses the newer createdAt when retryCount and recorded failure are also identical', async () => {
      const lastFailure = {
        errorType: 'network',
        message: 'same failure',
        remoteOutcome: 'unknown' as const,
        recordedAt: 10,
      };
      const indexedDbItem = createRetryQueueItem({
        id: 'same-failure-lifecycle',
        operationId: 'same-failure-operation',
        retryCount: 2,
        lastFailure,
        createdAt: 100,
      });
      const fallbackItem = { ...indexedDbItem, createdAt: 200 };
      await seedRetryQueue([indexedDbItem]);
      localStorage.setItem('nanoflow.retry-queue', JSON.stringify({
        version: 1,
        items: [fallbackItem],
        savedAt: 2,
      }));

      const localState = await createReader().readLocalState('user-1', new Set(['project-1']));

      expect(localState.retryQueue).toEqual([expect.objectContaining({
        id: indexedDbItem.id,
        operationId: indexedDbItem.operationId,
        retryCount: 2,
        createdAt: 200,
      })]);
    });

    it('orders higher retryCount before createdAt for the same operation payload', async () => {
      const indexedDbItem = createRetryQueueItem({
        id: 'retry-count-before-created-at',
        operationId: 'retry-count-before-created-at-operation',
        retryCount: 2,
        createdAt: 100,
      });
      const fallbackItem = {
        ...indexedDbItem,
        retryCount: 1,
        createdAt: 200,
      };
      await seedRetryQueue([indexedDbItem]);
      localStorage.setItem('nanoflow.retry-queue', JSON.stringify({
        version: 1,
        items: [fallbackItem],
        savedAt: 2,
      }));

      const localState = await createReader().readLocalState('user-1', new Set(['project-1']));

      expect(localState.retryQueue).toEqual([expect.objectContaining({
        id: indexedDbItem.id,
        retryCount: 2,
        createdAt: 100,
      })]);
    });

    it('orders newer lastFailure.recordedAt before createdAt when retryCount ties', async () => {
      const indexedDbItem = createRetryQueueItem({
        id: 'failure-before-created-at',
        operationId: 'failure-before-created-at-operation',
        retryCount: 1,
        lastFailure: {
          errorType: 'network',
          message: 'older failure',
          remoteOutcome: 'unknown',
          recordedAt: 10,
        },
        createdAt: 100,
      });
      const fallbackItem = {
        ...indexedDbItem,
        createdAt: 200,
        lastFailure: {
          ...indexedDbItem.lastFailure!,
          message: 'newer failure',
          recordedAt: 20,
        },
      };
      await seedRetryQueue([indexedDbItem]);
      localStorage.setItem('nanoflow.retry-queue', JSON.stringify({
        version: 1,
        items: [fallbackItem],
        savedAt: 2,
      }));

      const localState = await createReader().readLocalState('user-1', new Set(['project-1']));

      expect(localState.retryQueue).toEqual([expect.objectContaining({
        id: indexedDbItem.id,
        retryCount: 1,
        lastFailure: fallbackItem.lastFailure,
        createdAt: 200,
      })]);
    });

    it('does not relax unknown-owner rejection when the queue and operation identity match', async () => {
      const ownerItem = createRetryQueueItem({
        id: 'unknown-owner-same-identity',
        operationId: 'unknown-owner-same-operation',
        createdAt: 100,
      });
      await seedRetryQueue([ownerItem]);
      localStorage.setItem('nanoflow.retry-queue', JSON.stringify({
        version: 1,
        items: [{ ...ownerItem, sourceUserId: '' }],
        savedAt: 2,
      }));

      const error = await createReader()
        .readLocalState('user-1', new Set(['project-1']))
        .then(() => null, (rejected: unknown) => rejected);

      expect(isRetryQueueRawInspectError(error)).toBe(true);
      expect((error as { code?: string }).code).toBe(RETRY_QUEUE_ITEM_INVALID_CODE);
      expect((error as { field?: string }).field).toBe('sourceUserId');
    });

    it('exports the monotonic newer retry state for the same queue identity', async () => {
      const indexedDbItem = createRetryQueueItem({
        retryCount: 1,
        lastFailure: {
          errorType: 'network',
          message: 'first failure',
          remoteOutcome: 'unknown',
          recordedAt: 10,
        },
      });
      const fallbackItem = {
        ...indexedDbItem,
        retryCount: 2,
        lastFailure: {
          ...indexedDbItem.lastFailure!,
          message: 'second failure',
          recordedAt: 20,
        },
      };
      await seedRetryQueue([indexedDbItem]);
      localStorage.setItem('nanoflow.retry-queue', JSON.stringify({
        version: 1,
        items: [fallbackItem],
        savedAt: 2,
      }));

      const localState = await createReader().readLocalState('user-1', new Set(['project-1']));

      expect(localState.retryQueue).toEqual([fallbackItem]);
    });

    it('fails closed when the same queue identity carries different task content', async () => {
      const indexedDbItem = createRetryQueueItem({ createdAt: 1 });
      const fallbackItem = {
        ...indexedDbItem,
        data: { ...indexedDbItem.data, content: 'divergent content' },
      };
      await seedRetryQueue([indexedDbItem]);
      localStorage.setItem('nanoflow.retry-queue', JSON.stringify({
        version: 1,
        items: [fallbackItem],
        savedAt: 2,
      }));

      await expect(
        createReader().readLocalState('user-1', new Set(['project-1'])),
      ).rejects.toMatchObject({ code: RETRY_QUEUE_EXPORT_DIVERGENCE_CODE });
    });

    it('fails closed when the same owner entity has different queue and operation identities', async () => {
      const indexedDbItem = createRetryQueueItem({ createdAt: 1 });
      const fallbackItem = createRetryQueueItem({
        createdAt: 2,
        data: { ...indexedDbItem.data },
      });
      await seedRetryQueue([indexedDbItem]);
      localStorage.setItem('nanoflow.retry-queue', JSON.stringify({
        version: 1,
        items: [fallbackItem],
        savedAt: 2,
      }));

      await expect(
        createReader().readLocalState('user-1', new Set(['project-1'])),
      ).rejects.toMatchObject({ code: RETRY_QUEUE_EXPORT_DIVERGENCE_CODE });
    });

    it('keeps filtered owner memory evidence independent and non-restorable without leaking foreign rows', async () => {
      const blockedMemoryRow = {
        id: 'memory-hidden-blocked',
        operationId: '',
        sourceUserId: 'user-1',
        type: 'task',
        operation: 'upsert',
        data: {
          id: crypto.randomUUID(),
          content: 'memory-only blocked evidence',
          rawMap: new Map([['key', new Set([1, { nested: undefined }])]]),
        },
        retryCount: 0,
        createdAt: 1,
      };
      const foreignMemoryRow = createRetryQueueItem({
        id: 'memory-foreign',
        sourceUserId: 'other-user',
        data: { id: 'task-foreign', content: 'foreign-memory-secret' },
      });
      const reader = createReader({
        retryQueueMemorySnapshot: () => ({
          status: 'partial',
          items: [blockedMemoryRow],
          foreignItemCount: 1,
          unknownOwnerItemCount: 0,
        }),
      });

      const state = await reader.readLocalState('user-1', new Set(['project-1']));

      expect(state.retryQueue).toEqual([]);
      const memoryEvidence = state.retryQueueMemoryEvidence as {
        rawJson?: string;
        [key: string]: unknown;
      };
      expect(memoryEvidence).toMatchObject({
        source: 'memory',
        readStatus: 'partial',
        ownerStatus: 'mixed',
        restorable: false,
        selection: 'none',
        independentSource: true,
        encoding: 'lossless-tagged-json-v1',
        itemCount: 2,
        ownerItemCount: 1,
        foreignItemCount: 1,
        unknownOwnerItemCount: 0,
        ownerComplete: false,
        rawTextIncluded: false,
      });
      expect(decodeRetryQueueStructuredRawRows(memoryEvidence.rawJson!)).toEqual([
        blockedMemoryRow,
      ]);
      expect(JSON.stringify(state)).not.toContain('foreign-memory-secret');
      expect(state.retryQueueCoverage).toMatchObject({
        memory: {
          source: 'memory',
          status: 'partial',
          ownerScoped: false,
          complete: false,
          restorable: false,
          mergedIntoRestorableQueue: false,
          itemCount: 2,
          ownerItemCount: 1,
          memoryOnlyItemCount: 1,
          conflictCount: 0,
          unprovableItemCount: 1,
          fullRecoveryEligible: false,
        },
      });
    });

    it('fails closed ready memory rows containing a foreign owner and never encodes owner rows', async () => {
      const owner = createRetryQueueItem({
        id: 'ready-owner-with-foreign',
        operationId: 'ready-owner-with-foreign-operation',
        sourceUserId: 'user-1',
        data: { id: 'task-ready-owner', content: 'ready-owner-secret' },
      });
      const foreign = createRetryQueueItem({
        id: 'ready-foreign-with-owner',
        operationId: 'ready-foreign-with-owner-operation',
        sourceUserId: 'user-2',
        data: { id: 'task-ready-foreign', content: 'ready-foreign-secret' },
      });
      await seedRetryQueue([owner]);
      const reader = createReader({
        retryQueueMemorySnapshot: () => ({
          provider: activeMemoryProvider(),
          snapshot: {
            status: 'ready',
            items: [owner, foreign],
          },
        }),
      });

      const state = await reader.readLocalState('user-1', new Set(['project-1']));

      expect(state.retryQueue).toEqual([owner]);
      expect(state.retryQueueMemoryEvidence).toMatchObject({
        readStatus: 'unknown',
        ownerStatus: 'unverified',
        ownerComplete: false,
        itemCount: null,
        ownerItemCount: null,
        foreignItemCount: null,
        unknownOwnerItemCount: null,
        rawJson: null,
        rawDigest: null,
      });
      expect(state.retryQueueCoverage).toMatchObject({
        ownerComplete: false,
        memory: {
          status: 'unknown',
          ownerComplete: false,
          foreignItemCount: null,
          fullRecoveryEligible: false,
        },
      });
      expect(JSON.stringify(state.retryQueueMemoryEvidence)).not.toContain('ready-owner-secret');
      expect(JSON.stringify(state)).not.toContain('ready-foreign-secret');

      await expect(reader.readLocalState(
        'user-1',
        new Set(['project-1']),
        'user-1',
        { requireRestorableMemoryCoverage: true },
      )).rejects.toMatchObject({
        code: RETRY_QUEUE_MEMORY_EVIDENCE_UNAVAILABLE_CODE,
        reason: 'retry-queue-memory-evidence-unavailable',
      });
    });
    it('allows a complete recovery only when ready memory rows match the disk queue', async () => {
      const diskItem = createRetryQueueItem({ createdAt: 1 });
      await seedRetryQueue([diskItem]);
      const reader = createReader({
        retryQueueMemorySnapshot: () => ({ status: 'ready', items: [diskItem] }),
      });

      const state = await reader.readLocalState(
        'user-1',
        new Set(['project-1']),
        'user-1',
        { requireRestorableMemoryCoverage: true },
      );

      expect(state.retryQueue).toEqual([diskItem]);
      expect(state.retryQueueCoverage).toMatchObject({
        memory: {
          status: 'parsed',
          ownerScoped: true,
          complete: true,
          restorable: false,
          mergedIntoRestorableQueue: false,
          itemCount: 1,
          ownerItemCount: 1,
          memoryOnlyItemCount: 0,
          conflictCount: 0,
          unprovableItemCount: 0,
          fullRecoveryEligible: true,
        },
      });
    });

    it('allows owner-complete recovery when every source contains only a proven foreign residual', async () => {
      const foreignDb = createRetryQueueItem({
        id: 'foreign-only-db',
        sourceUserId: 'user-2',
        data: { id: 'task-foreign-only-db', content: 'foreign-db-secret' },
      });
      const foreignLocal = createRetryQueueItem({
        id: 'foreign-only-local',
        sourceUserId: 'user-2',
        data: { id: 'task-foreign-only-local', content: 'foreign-local-secret' },
      });
      await seedRetryQueue([foreignDb]);
      localStorage.setItem('nanoflow.retry-queue', JSON.stringify({
        version: 1,
        items: [foreignLocal],
        savedAt: 2,
      }));
      const provider = activeMemoryProvider();
      const reader = createReader({
        retryQueueMemorySnapshot: () => ({
          provider,
          snapshot: {
            status: 'partial',
            items: [],
            foreignItemCount: 1,
            unknownOwnerItemCount: 0,
          },
        }),
      });

      const state = await reader.readLocalState(
        'user-1',
        new Set(['project-1']),
        'user-1',
        { requireRestorableMemoryCoverage: true },
      );

      expect(state.retryQueue).toEqual([]);
      expect(state.retryQueueCoverage).toMatchObject({
        ownerComplete: true,
        disk: { indexedDB: 'parsed', localStorage: 'parsed' },
        memory: {
          status: 'partial',
          ownerScoped: false,
          complete: false,
          ownerComplete: true,
          provider,
          itemCount: 1,
          ownerItemCount: 0,
          foreignItemCount: 1,
          unknownOwnerItemCount: 0,
          unsupportedItemCount: 0,
          memoryOnlyItemCount: 0,
          conflictCount: 0,
          unprovableItemCount: 0,
          fullRecoveryEligible: true,
        },
        foreign: {
          status: 'present',
          memoryItemCount: 1,
          indexedDBItemCount: 1,
          localStorageItemCount: 1,
          consistent: true,
          excludedFromOwnerProjection: true,
          payloadIncluded: false,
        },
      });
      expect(JSON.stringify(state)).not.toContain('foreign-db-secret');
      expect(JSON.stringify(state)).not.toContain('foreign-local-secret');
      expect(await readSeededRetryQueueRows()).toEqual([foreignDb]);
      expect(JSON.parse(localStorage.getItem('nanoflow.retry-queue') ?? 'null')).toMatchObject({
        items: [foreignLocal],
      });
    });

    it('allows owner rows to recover while preserving a proven foreign residual independently', async () => {
      const owner = createRetryQueueItem({
        id: 'owner-with-foreign',
        operationId: 'owner-with-foreign-operation',
        sourceUserId: 'user-1',
        data: { id: 'task-owner-with-foreign', content: 'owner-secret' },
      });
      const foreign = createRetryQueueItem({
        id: 'foreign-with-owner',
        operationId: 'foreign-with-owner-operation',
        sourceUserId: 'user-2',
        data: { id: 'task-foreign-with-owner', content: 'foreign-secret' },
      });
      await seedRetryQueue([owner, foreign]);
      localStorage.setItem('nanoflow.retry-queue', JSON.stringify({
        version: 1,
        items: [owner, foreign],
        savedAt: 2,
      }));
      const provider = activeMemoryProvider();
      const reader = createReader({
        retryQueueMemorySnapshot: () => ({
          provider,
          snapshot: {
            status: 'partial',
            items: [owner],
            foreignItemCount: 1,
            unknownOwnerItemCount: 0,
          },
        }),
      });

      const state = await reader.readLocalState(
        'user-1',
        new Set(['project-1']),
        'user-1',
        { requireRestorableMemoryCoverage: true },
      );

      expect(state.retryQueue).toEqual([owner]);
      expect(state.retryQueueCoverage).toMatchObject({
        ownerComplete: true,
        memory: {
          status: 'partial',
          ownerScoped: false,
          complete: false,
          ownerComplete: true,
          itemCount: 2,
          ownerItemCount: 1,
          foreignItemCount: 1,
          unknownOwnerItemCount: 0,
          memoryOnlyItemCount: 0,
          conflictCount: 0,
          unprovableItemCount: 0,
          fullRecoveryEligible: true,
        },
        foreign: {
          status: 'present',
          memoryItemCount: 1,
          indexedDBItemCount: 1,
          localStorageItemCount: 1,
          consistent: true,
          excludedFromOwnerProjection: true,
          payloadIncluded: false,
        },
      });
      expect(JSON.stringify(state)).not.toContain('foreign-secret');
      expect(await readSeededRetryQueueRows()).toEqual(expect.arrayContaining([owner, foreign]));
      expect(JSON.parse(localStorage.getItem('nanoflow.retry-queue') ?? 'null')).toMatchObject({
        items: [owner, foreign],
      });
    });

    it('fails closed when an active-provider memory snapshot reports an owner-only row not present on disk', async () => {
      const diskItem = createRetryQueueItem({ id: 'disk-only-memory-missing', createdAt: 1 });
      const memoryOnlyItem = createRetryQueueItem({ id: 'memory-only-row', createdAt: 2 });
      await seedRetryQueue([diskItem]);
      const reader = createReader({
        retryQueueMemorySnapshot: () => ({
          provider: activeMemoryProvider(),
          snapshot: { status: 'ready', items: [diskItem, memoryOnlyItem] },
        }),
      });

      await expect(reader.readLocalState(
        'user-1',
        new Set(['project-1']),
        'user-1',
        { requireRestorableMemoryCoverage: true },
      )).rejects.toMatchObject({
        code: RETRY_QUEUE_MEMORY_EVIDENCE_UNPROVEN_CODE,
        reason: 'retry-queue-memory-evidence-unproven',
      });
    });

    it('fails closed malformed provider evidence instead of trusting an owner-looking snapshot', async () => {
      const reader = createReader({
        retryQueueMemorySnapshot: () => ({
          provider: { status: 'active' },
          snapshot: { status: 'ready', items: [] },
        } as never),
      });

      await expect(reader.readLocalState(
        'user-1',
        new Set(['project-1']),
        'user-1',
        { requireRestorableMemoryCoverage: true },
      )).rejects.toMatchObject({
        code: RETRY_QUEUE_MEMORY_EVIDENCE_UNAVAILABLE_CODE,
        reason: 'retry-queue-memory-evidence-unavailable',
      });
    });

    it('fails closed a contradictory active provider result even when its snapshot looks ready', async () => {
      const reader = createReader({
        retryQueueMemorySnapshot: () => ({
          provider: {
            ...activeMemoryProvider(),
            activeProviderCount: 0,
          },
          snapshot: { status: 'ready', items: [] },
        }),
      });

      await expect(reader.readLocalState(
        'user-1',
        new Set(['project-1']),
        'user-1',
        { requireRestorableMemoryCoverage: true },
      )).rejects.toMatchObject({
        code: RETRY_QUEUE_MEMORY_EVIDENCE_UNAVAILABLE_CODE,
        reason: 'retry-queue-memory-evidence-unavailable',
      });
    });

    it('fails closed an unexplained partial snapshot instead of treating it as owner-complete', async () => {
      const reader = createReader({
        retryQueueMemorySnapshot: () => ({
          provider: activeMemoryProvider(),
          snapshot: {
            status: 'partial',
            items: [],
            foreignItemCount: 0,
            unknownOwnerItemCount: 0,
          },
        }),
      });

      await expect(reader.readLocalState(
        'user-1',
        new Set(['project-1']),
        'user-1',
        { requireRestorableMemoryCoverage: true },
      )).rejects.toMatchObject({
        code: RETRY_QUEUE_MEMORY_OWNER_COVERAGE_INCOMPLETE_CODE,
        reason: 'retry-queue-owner-coverage-incomplete',
      });
    });

    it('fails closed when the active provider epoch changes during the memory evidence digest', async () => {
      const diskItem = createRetryQueueItem({ id: 'epoch-during-digest', createdAt: 1 });
      await seedRetryQueue([diskItem]);
      const provider = activeMemoryProvider(1);
      const currentProvider = activeMemoryProvider(2);
      let current = true;
      let memoryReadStarted = false;
      const cancel = vi.fn();
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const started = new Promise<void>(resolve => { entered = resolve; });
      const digest = crypto.subtle.digest.bind(crypto.subtle);
      const hashing = vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (...args) => {
        if (!memoryReadStarted) return digest(...args);
        entered();
        await gate;
        return digest(...args);
      });
      const reader = createReader({
        retryQueueMemorySnapshot: () => {
          memoryReadStarted = true;
          return {
            provider,
            snapshot: { status: 'ready', items: [diskItem] },
            observation: {
              provider,
              isCurrent: () => current,
              currentProvider: () => currentProvider,
              cancel,
            },
          };
        },
      });
      const reading = reader.readLocalState(
        'user-1',
        new Set(['project-1']),
        'user-1',
        { requireRestorableMemoryCoverage: true },
      );
      try {
        await started;
        current = false;
        release();
        hashing.mockRestore();

        await expect(reading).rejects.toMatchObject({
          code: RETRY_QUEUE_MEMORY_EVIDENCE_UNAVAILABLE_CODE,
          reason: 'retry-queue-memory-evidence-unavailable',
        });
        expect(cancel).toHaveBeenCalledTimes(1);
      } finally {
        release();
        hashing.mockRestore();
        await reading.catch(() => undefined);
      }
    });
    it('reports a non-instantiated memory provider conservatively and does not claim empty coverage', async () => {
      const reader = createReader({
        retryQueueMemorySnapshot: () => ({
          provider: {
            schemaVersion: 1,
            status: 'not-instantiated',
            scopeId: 'memory-scope-1',
            scopeKind: 'environment',
            scopeGeneration: 0,
            registrationEpoch: null,
            registrationCount: 0,
            activeProviderCount: 0,
            requestedScopeProviderCount: 0,
          },
          snapshot: { status: 'unavailable' },
        }),
      });

      await expect(reader.readLocalState(
        'user-1',
        new Set(['project-1']),
        'user-1',
        { requireRestorableMemoryCoverage: true },
      )).rejects.toMatchObject({
        code: 'RETRY_QUEUE_MEMORY_PROVIDER_NOT_INSTANTIATED',
        reason: 'retry-queue-memory-provider-not-instantiated',
      });
    });

    it('treats an existing IndexedDB without the RetryQueue store as unreadable for full recovery', async () => {
      const request = indexedDB.open('nanoflow-retry-queue', 1);
      await new Promise<void>((resolve, reject) => {
        request.onupgradeneeded = () => request.result.createObjectStore('unrelated', { keyPath: 'id' });
        request.onsuccess = () => { request.result.close(); resolve(); };
        request.onerror = () => reject(request.error);
      });
      const reader = createReader({
        retryQueueMemorySnapshot: () => ({ status: 'ready', items: [] }),
      });

      const state = await reader.readLocalState('user-1', new Set(['project-1']));

      expect(state.retryQueueCoverage).toMatchObject({
        disk: { indexedDB: 'store-missing', localStorage: 'missing' },
        memory: { fullRecoveryEligible: false },
      });
      await expect(reader.readLocalState(
        'user-1',
        new Set(['project-1']),
        'user-1',
        { requireRestorableMemoryCoverage: true },
      )).rejects.toMatchObject({ code: RETRY_QUEUE_DISK_READ_UNAVAILABLE_CODE });
    });

    it('fails strict recovery when the RetryQueue IndexedDB open is blocked', async () => {
      const originalOpen = indexedDB.open.bind(indexedDB);
      vi.spyOn(indexedDB, 'open').mockImplementation((name, version) => {
        if (name !== 'nanoflow-retry-queue') {
          return version === undefined ? originalOpen(name) : originalOpen(name, version);
        }
        const request = {
          onupgradeneeded: null,
          onsuccess: null,
          onerror: null,
          onblocked: null,
          result: null,
          transaction: null,
          error: null,
        } as unknown as IDBOpenDBRequest;
        queueMicrotask(() => request.onblocked?.(new Event('blocked') as IDBVersionChangeEvent));
        return request;
      });
      const reader = createReader({
        retryQueueMemorySnapshot: () => ({ status: 'ready', items: [] }),
      });

      await expect(reader.readLocalState(
        'user-1',
        new Set(['project-1']),
        'user-1',
        { requireRestorableMemoryCoverage: true },
      )).rejects.toMatchObject({ code: RETRY_QUEUE_DISK_READ_UNAVAILABLE_CODE });
    });

    it.each([
      ['memory-only blocked evidence', () => ({
        id: 'memory-only-unproven',
        operationId: '',
        sourceUserId: 'user-1',
        type: 'task',
        operation: 'upsert',
        data: { id: crypto.randomUUID(), rawMap: new Map([['k', 1]]) },
        retryCount: 0,
        createdAt: 1,
      }), RETRY_QUEUE_MEMORY_OWNER_COVERAGE_INCOMPLETE_CODE],
    ] as const)('fails closed a required recovery for %s', async (_label, makeRow, code) => {
      const reader = createReader({
        retryQueueMemorySnapshot: () => ({ status: 'ready', items: [makeRow()] }),
      });

      await expect(reader.readLocalState(
        'user-1',
        new Set(['project-1']),
        'user-1',
        { requireRestorableMemoryCoverage: true },
      )).rejects.toMatchObject({ code });
    });

    it('fails closed a required recovery when no queue service snapshot exists', async () => {
      const reader = createReader({
        retryQueueMemorySnapshot: () => ({ status: 'unavailable' }),
      });

      await expect(reader.readLocalState(
        'user-1',
        new Set(['project-1']),
        'user-1',
        { requireRestorableMemoryCoverage: true },
      )).rejects.toMatchObject({
        code: RETRY_QUEUE_MEMORY_EVIDENCE_UNAVAILABLE_CODE,
        reason: 'retry-queue-memory-evidence-unavailable',
      });
    });

    it('keeps an owner-switch unknown snapshot null and out of the restorable retry queue', async () => {
      const reader = createReader({
        retryQueueMemorySnapshot: () => ({ status: 'unknown' }),
      });

      const state = await reader.readLocalState('user-1', new Set(['project-1']));

      expect(state.retryQueue).toEqual([]);
      expect(state.retryQueueMemoryEvidence).toMatchObject({
        source: 'memory',
        readStatus: 'unknown',
        ownerStatus: 'unverified',
        restorable: false,
        selection: 'none',
        rawJson: null,
        rawDigest: null,
        byteLength: null,
        itemCount: null,
        ownerItemCount: null,
        foreignItemCount: null,
        unknownOwnerItemCount: null,
        preservationFailure: null,
      });
      expect(state.retryQueueCoverage).toMatchObject({
        schemaVersion: 2,
        ownerUserId: 'user-1',
        retryQueueContainsMemoryRows: false,
        memory: {
          source: 'memory',
          status: 'unknown',
          ownerScoped: false,
          complete: false,
          restorable: false,
          mergedIntoRestorableQueue: false,
          itemCount: null,
          ownerItemCount: null,
          memoryOnlyItemCount: null,
          conflictCount: null,
          unprovableItemCount: null,
          fullRecoveryEligible: false,
          preservationFailure: null,
        },
      });
      await expect(reader.readLocalState(
        'user-1',
        new Set(['project-1']),
        'user-1',
        { requireRestorableMemoryCoverage: true },
      )).rejects.toMatchObject({ code: RETRY_QUEUE_MEMORY_EVIDENCE_UNAVAILABLE_CODE });
    });

    it('fails a malformed ready memory snapshot closed instead of treating it as empty complete coverage', async () => {
      const reader = createReader({
        retryQueueMemorySnapshot: () => ({ status: 'ready', items: null }) as never,
      });

      const state = await reader.readLocalState('user-1', new Set(['project-1']));

      expect(state.retryQueue).toEqual([]);
      expect(state.retryQueueMemoryEvidence).toMatchObject({
        source: 'memory',
        readStatus: 'unknown',
        ownerStatus: 'unverified',
        rawJson: null,
        rawDigest: null,
        itemCount: null,
        ownerItemCount: null,
        foreignItemCount: null,
        unknownOwnerItemCount: null,
      });
      expect(state.retryQueueCoverage).toMatchObject({
        memory: {
          status: 'unknown',
          ownerScoped: false,
          complete: false,
          fullRecoveryEligible: false,
        },
      });
      await expect(reader.readLocalState(
        'user-1',
        new Set(['project-1']),
        'user-1',
        { requireRestorableMemoryCoverage: true },
      )).rejects.toMatchObject({ code: RETRY_QUEUE_MEMORY_EVIDENCE_UNAVAILABLE_CODE });
    });

    it('keeps filtered unknown-owner rows partial instead of producing an empty complete snapshot', async () => {
      const reader = createReader({
        retryQueueMemorySnapshot: () => ({
          status: 'partial',
          items: [],
          foreignItemCount: 0,
          unknownOwnerItemCount: 2,
        }),
      });

      const state = await reader.readLocalState('user-1', new Set(['project-1']));

      expect(state.retryQueue).toEqual([]);
      expect(state.retryQueueMemoryEvidence).toMatchObject({
        source: 'memory',
        readStatus: 'partial',
        ownerStatus: 'mixed',
        restorable: false,
        selection: 'none',
        itemCount: 2,
        ownerItemCount: 0,
        foreignItemCount: 0,
        unknownOwnerItemCount: 2,
      });
      expect(state.retryQueueCoverage).toMatchObject({
        ownerUserId: 'user-1',
        retryQueueContainsMemoryRows: false,
        ownerComplete: false,
        memory: {
          status: 'partial',
          ownerScoped: false,
          complete: false,
          ownerComplete: false,
          restorable: false,
          mergedIntoRestorableQueue: false,
          itemCount: 2,
          ownerItemCount: 0,
          foreignItemCount: 0,
          unknownOwnerItemCount: 2,
          memoryOnlyItemCount: 0,
          conflictCount: 0,
          unprovableItemCount: 0,
          fullRecoveryEligible: false,
        },
      });
      await expect(reader.readLocalState(
        'user-1',
        new Set(['project-1']),
        'user-1',
        { requireRestorableMemoryCoverage: true },
      )).rejects.toMatchObject({
        code: RETRY_QUEUE_MEMORY_OWNER_COVERAGE_INCOMPLETE_CODE,
        reason: 'retry-queue-owner-coverage-incomplete',
      });
    });

    it('fails closed a required recovery when memory conflicts with the disk queue', async () => {
      const diskItem = createRetryQueueItem({ createdAt: 1 });
      const conflictingMemory = {
        ...diskItem,
        data: { ...diskItem.data, content: 'newer memory content' },
      };
      await seedRetryQueue([diskItem]);
      const reader = createReader({
        retryQueueMemorySnapshot: () => ({ status: 'ready', items: [conflictingMemory] }),
      });

      await expect(reader.readLocalState(
        'user-1',
        new Set(['project-1']),
        'user-1',
        { requireRestorableMemoryCoverage: true },
      )).rejects.toMatchObject({ code: RETRY_QUEUE_MEMORY_EVIDENCE_UNPROVEN_CODE });
    });

    it('fails closed a required recovery when a disk queue row is absent from memory', async () => {
      const diskItemA = createRetryQueueItem({ createdAt: 1 });
      const diskItemB = createRetryQueueItem({ createdAt: 2 });
      await seedRetryQueue([diskItemA, diskItemB]);
      const reader = createReader({
        retryQueueMemorySnapshot: () => ({ status: 'ready', items: [diskItemA] }),
      });

      const state = await reader.readLocalState('user-1', new Set(['project-1']));

      expect(state.retryQueue).toHaveLength(2);
      expect(state.retryQueueCoverage).toMatchObject({
        memory: {
          status: 'parsed',
          ownerScoped: true,
          complete: true,
          memoryOnlyItemCount: 0,
          conflictCount: 1,
          unprovableItemCount: 0,
          fullRecoveryEligible: false,
        },
      });
      await expect(reader.readLocalState(
        'user-1',
        new Set(['project-1']),
        'user-1',
        { requireRestorableMemoryCoverage: true },
      )).rejects.toMatchObject({ code: RETRY_QUEUE_MEMORY_EVIDENCE_UNPROVEN_CODE });
    });

    it.each([
      { field: 'operationId' as const, expected: /operationId/ },
      { field: 'sourceUserId' as const, expected: /sourceUserId/ },
    ])('fails closed without generating identity when $field is missing', async ({ field, expected }) => {
      const completeItem = createRetryQueueItem({ createdAt: 1 });
      const item = { ...completeItem } as Partial<TestRetryQueueItem>;
      delete item[field];
      localStorage.setItem('nanoflow.retry-queue', JSON.stringify({
        version: 1,
        items: [item],
        savedAt: 2,
      }));
      const randomUuid = vi.spyOn(crypto, 'randomUUID');

      try {
        await expect(
          createReader().readLocalState('user-1', new Set(['project-1'])),
        ).rejects.toThrow(expected);
        expect(randomUuid).not.toHaveBeenCalled();
      } finally {
        randomUuid.mockRestore();
      }
    });

    it('fails closed for an unknown RetryQueue localStorage envelope version', async () => {
      localStorage.setItem('nanoflow.retry-queue', JSON.stringify({
        version: 2,
        items: [createRetryQueueItem()],
        savedAt: 2,
      }));

      await expect(
        createReader().readLocalState('user-1', new Set(['project-1'])),
      ).rejects.toThrow(/unsupported version/);
    });

    it.each([
      {
        identity: 'id',
        createFallback: (indexedDbItem: TestRetryQueueItem) => createRetryQueueItem({
          id: indexedDbItem.id,
          operationId: crypto.randomUUID(),
          data: { id: 'task-diverged-by-id', content: 'different write' },
        }),
      },
      {
        identity: 'operationId',
        createFallback: (indexedDbItem: TestRetryQueueItem) => createRetryQueueItem({
          operationId: indexedDbItem.operationId,
          data: { id: 'task-diverged-by-operation', content: 'different write' },
        }),
      },
    ])('fails closed when the same $identity identifies divergent RetryQueue writes', async ({ createFallback }) => {
      const indexedDbItem = createRetryQueueItem({ createdAt: 1 });
      const fallbackItem = createFallback(indexedDbItem);
      await seedRetryQueue([indexedDbItem]);
      localStorage.setItem('nanoflow.retry-queue', JSON.stringify({
        version: 1,
        items: [fallbackItem],
        savedAt: 2,
      }));

      await expect(
        createReader().readLocalState('user-1', new Set(['project-1'])),
      ).rejects.toThrow(/RetryQueue export divergence/);
    });
  });

  describe('parked task cache export', () => {
    it.each([
      ['ownerless', { ownerUserId: undefined }], ['projectless', { projectId: undefined }],
      ['task key mismatch', { taskId: 'user-1:other' }], ['invalid timestamp', { updatedAt: 'invalid' }],
      ['missing task id', { task: { content: 'parked content' } }], ['missing task content', { task: { id: 'task-parked' } }],
    ])('rejects %s visible evidence', async (_caseName, overrides) => {
      const row = createParkedTaskRow(overrides); await seedParkedTaskRows([row]);
      const taskKey = row['taskId']; if (typeof taskKey !== 'string') throw new Error('test fixture taskId must be a string');
      const keys = [taskKey, 'parking_last_sync_time:user-1']; const stores = ['parked_tasks', 'sync_metadata'];
      const before = await Promise.all(keys.map((key, index) => readIndexedDbRow(key, 'focus_mode', stores[index])));
      await expect(createReader().readLocalState('user-1', new Set(['project-1'])))
        .rejects.toThrow(/parked task cache/i);
      await expect(Promise.all(keys.map((key, index) => readIndexedDbRow(key, 'focus_mode', stores[index]))))
        .resolves.toEqual(before);
    });
    it('fails buildLocalBlob before checksum digest or Blob construction', async () => {
      await seedParkedTaskRows([createParkedTaskRow({ taskId: 'user-1:other' })]);
      const digest = vi.spyOn(crypto.subtle, 'digest');
      const blobConstructor = vi.fn(); vi.stubGlobal('Blob', blobConstructor);
      try {
        const context = {
          buildLocalPayload: DisasterBackupService.prototype.buildLocalPayload,
          resolveEffectiveUserId: () => 'user-1', externalSourceLinks: { ensureLoaded: vi.fn() },
          buildProjectPayload: () => ({ projects: [], tasks: [], connections: [] }),
          collectUserPreferences: async () => [], collectBlackBoxBackupState: () => ({ entries: [] }),
          collectRemoteUserState: async () => ({ focusSessions: [], transcriptionUsage: [], routineTasks: [], routineCompletions: [] }),
          localStateReader: createReader(), supabase: { isConfigured: false }, shouldDeferLocalBackupWrite: () => false,
        };
        await expect(Reflect.apply(DisasterBackupService.prototype.buildLocalBlob, context,
          [[{ id: 'project-1' }], { autoBackupEnabled: false, autoBackupIntervalMs: 900_000 }])).rejects.toThrow(/parked task cache/i);
        expect(digest).not.toHaveBeenCalled(); expect(blobConstructor).not.toHaveBeenCalled();
      } finally { digest.mockRestore(); vi.unstubAllGlobals(); }
    });
  });

  it('exports the exact queued recovery envelope including immutable object generation', async () => {
    const recovery = { operationId: 'op-1', payload: { attachment: {
      id: 'attachment-1', storageGeneration: '11111111-1111-4111-8111-111111111111',
    } } };
    const reader = createReader({ attachmentUploadOutbox: {
      snapshotPendingUploadsForExport: vi.fn().mockResolvedValue({ records: [{
        ownerUserId: 'user-1', operationId: 'op-1', attachmentId: 'attachment-1', blobKey: 'attachment-1',
        fileName: 'file.txt', mimeType: 'text/plain', size: 2, createdAt: '2026-06-18T00:00:00.000Z',
        blob: new Blob(['NF']), recovery,
      }], legacyEvidence: [] }),
    } });
    expect((await reader.readLocalState('user-1', new Set(['project-1']))).attachmentUploadOutbox?.[0].recovery).toEqual(recovery);
  });

  it('serializes pending attachment upload blobs when an outbox is available', async () => {
    const snapshotPendingUploadsForExport = vi.fn().mockResolvedValue({ records: [{
      ownerUserId: 'user-1',
      operationId: 'attachment:create:attachment-1',
      attachmentId: 'attachment-1',
      blobKey: 'attachment-1',
      fileName: 'offline.txt',
      mimeType: 'text/plain',
      size: 2,
      createdAt: '2026-06-18T00:00:00.000Z',
      blob: new Blob([new Uint8Array([78, 70])], { type: 'text/plain' }),
    }], legacyEvidence: [] });
    const reader = createReader({
      attachmentUploadOutbox: {
        snapshotPendingUploadsForExport,
      },
    });

    const localState = await reader.readLocalState('user-1', new Set(['project-1']));

    expect(snapshotPendingUploadsForExport).toHaveBeenCalledWith('user-1');
    expect(localState.attachmentUploadOutbox).toEqual([{
      ownerUserId: 'user-1',
      operationId: 'attachment:create:attachment-1',
      attachmentId: 'attachment-1',
      blobKey: 'attachment-1',
      fileName: 'offline.txt',
      mimeType: 'text/plain',
      size: 2,
      createdAt: '2026-06-18T00:00:00.000Z',
      encoding: 'base64',
      blobBase64: 'TkY=',
    }]);
  });

  it('fails closed when the attachment upload outbox dependency is missing', async () => {
    await expect(createReader({ attachmentUploadOutbox: null }).readLocalState('user-1', new Set(['project-1'])))
      .rejects.toThrow(/attachment upload outbox/i);
  });

  it('fails closed when the attachment upload outbox owner scope is missing', async () => {
    await expect(createReader({ attachmentUploadOutbox: null }).readLocalState(null, new Set(['project-1'])))
      .rejects.toThrow(/attachment upload outbox/i);
  });

  it('reads required reload checkpoint evidence under a real quiescence fence without calling side-effect exporters', async () => {
    const ownerUserId = 'user-1';
    const rawSnapshot = JSON.stringify({ ownerUserId, projects: [] });
    await seedOfflineSnapshot(ownerUserId, rawSnapshot);
    await seedProjectCursorRows([createProjectCursorRecord()]);
    localStorage.setItem('nanoflow.retry-queue', '[]');

    const quiescence = new LocalBackupUiRestoreWriterQuiescenceService({ pollIntervalMs: 1 });
    const handle = await quiescence.prepare(ownerUserId);
    try {
      const snapshotPendingUploadsForExport = vi.fn(() => trackLocalBackupUiRestoreWriterPromise(
        ownerUserId, 'attachment-outbox', async () => ({ records: [], legacyEvidence: [] }),
      ));
      const listPendingUploads = vi.fn(() => trackLocalBackupUiRestoreWriterPromise(
        ownerUserId, 'attachment-outbox', async () => [],
      ));
      const getAllConflicts = vi.fn(async () => {
        throw new LocalBackupUiRestoreWriterPausedError(ownerUserId);
      });
      const loadPendingLinks = vi.fn(async () => {
        throw new LocalBackupUiRestoreWriterPausedError(ownerUserId);
      });
      const snapshotPendingCleanups = vi.fn(async () => {
        throw new LocalBackupUiRestoreWriterPausedError(ownerUserId);
      });
      const exportSnapshot = vi.fn(async () => {
        throw new LocalBackupUiRestoreWriterPausedError(ownerUserId);
      });

      const checkpoint = await createReader({
        conflictStorage: { getAllConflicts } as never,
        externalSourceCache: { loadPendingLinks } as never,
        attachmentUploadOutbox: {
          snapshotPendingUploadsForExport,
          listPendingUploads,
        } as never,
        attachmentCleanupOutbox: { snapshotPendingCleanups } as never,
        attachmentRestoreHoldRegistry: { exportSnapshot } as never,
      }).readReloadCheckpointState(ownerUserId, new Set(['project-1']));

      expect(checkpoint.localState.offlineSnapshot?.indexedDb).toBe(rawSnapshot);
      expect(checkpoint.localState.retryQueue).toEqual([]);
      expect(checkpoint.localState).not.toHaveProperty('attachmentUploadOutbox');
      expect(checkpoint.projectCursorRead?.rows).toEqual([{
        projectId: 'project-1',
        userId: ownerUserId,
        cursor: createProjectCursorRecord().cursor,
      }]);
      expect(snapshotPendingUploadsForExport).not.toHaveBeenCalled();
      expect(listPendingUploads).not.toHaveBeenCalled();
      expect(getAllConflicts).not.toHaveBeenCalled();
      expect(loadPendingLinks).not.toHaveBeenCalled();
      expect(snapshotPendingCleanups).not.toHaveBeenCalled();
      expect(exportSnapshot).not.toHaveBeenCalled();
    } finally {
      await handle.abortBeforeMutation();
    }
  });

  it('keeps full local-state export on the strict attachment path and propagates a paused writer', async () => {
    const ownerUserId = 'user-1';
    const quiescence = new LocalBackupUiRestoreWriterQuiescenceService({ pollIntervalMs: 1 });
    const handle = await quiescence.prepare(ownerUserId);
    try {
      const snapshotPendingUploadsForExport = vi.fn(() => trackLocalBackupUiRestoreWriterPromise(
        ownerUserId, 'attachment-outbox', async () => ({ records: [], legacyEvidence: [] }),
      ));
      const reader = createReader({
        attachmentUploadOutbox: { snapshotPendingUploadsForExport } as never,
      });

      await expect(reader.readLocalState(ownerUserId, new Set(['project-1'])))
        .rejects.toBeInstanceOf(LocalBackupUiRestoreWriterPausedError);
      expect(snapshotPendingUploadsForExport).toHaveBeenCalledWith(ownerUserId);
    } finally {
      await handle.abortBeforeMutation();
    }
  });

  it('keeps the reload checkpoint path compatible when the attachment outbox is unavailable', async () => {
    const checkpoint = await createReader({ attachmentUploadOutbox: null })
      .readReloadCheckpointState('user-1', new Set(['project-1']));

    expect(checkpoint.localState).not.toHaveProperty('attachmentUploadOutbox');
  });

  it('uses the strict export snapshot rather than the tolerant list path', async () => {
    const snapshotPendingUploadsForExport = vi.fn().mockResolvedValue({ records: [], legacyEvidence: [] });
    const reader = createReader({
      attachmentUploadOutbox: { snapshotPendingUploadsForExport } as never,
    });

    const state = await reader.readLocalState('user-1', new Set(['project-1']));

    expect(snapshotPendingUploadsForExport).toHaveBeenCalledWith('user-1');
    expect(state.attachmentUploadOutbox).toEqual([]);
  });

  it('fails closed rather than exporting attachment uploads without an owner scope', async () => {
    await expect(createReader().readLocalState(null, new Set(['project-1'])))
      .rejects.toThrow(/attachment upload outbox/i);
  });

  it('exports Legacy Retry Review from only the captured owner bucket', async () => {
    const ownerRecord = {
      item: createRetryQueueItem({
        id: 'retry-review-owner',
        operationId: 'operation-review-owner',
        sourceUserId: 'user-1',
        data: { id: 'task-review-owner', content: 'manual review' },
      }),
      reason: 'terminal outcome requires review',
      quarantinedAt: '2026-06-16T00:00:00.000Z',
      ownerUserId: 'user-1',
    };
    const foreignRecord = {
      item: createRetryQueueItem({
        id: 'retry-review-foreign',
        operationId: 'operation-review-foreign',
        sourceUserId: 'user-2',
        data: { id: 'task-review-foreign', content: 'foreign review' },
      }),
      reason: 'foreign owner review',
      quarantinedAt: '2026-06-16T00:00:00.000Z',
      ownerUserId: 'user-2',
    };
    localStorage.setItem('nanoflow.retry-queue.legacy-review.user-1', JSON.stringify([ownerRecord]));
    localStorage.setItem('nanoflow.retry-queue.legacy-review.user-2', JSON.stringify([foreignRecord]));

    const localState = await createReader().readLocalState('user-1', new Set(['project-1']));

    expect(localState.legacyRetryReview).toEqual([ownerRecord]);
    expect(localState.dataSafety?.replayPlan.steps.map(step => step.operationId))
      .not.toContain('operation-review-owner');
  });

  it('exports archived legacy review marks from only the captured owner bucket', async () => {
    const ownerMark = {
      evidenceDigest: `sha256:${'a'.repeat(64)}`,
      operationId: 'operation-review-owner',
      id: 'retry-review-owner',
      reason: 'terminal outcome requires review',
      quarantinedAt: '2026-06-16T00:00:00.000Z',
      archivedAt: '2026-06-17T00:00:00.000Z',
      exportToken: 'export-token-owner',
      exportedAt: '2026-06-17T00:00:00.000Z',
    };
    const foreignMark = { ...ownerMark, evidenceDigest: `sha256:${'b'.repeat(64)}`, exportToken: 'export-token-foreign' };
    localStorage.setItem('nanoflow.retry-queue.legacy-review-archive.user-1', JSON.stringify({
      schemaVersion: 1, marks: [ownerMark],
    }));
    localStorage.setItem('nanoflow.retry-queue.legacy-review-archive.user-2', JSON.stringify({
      schemaVersion: 1, marks: [foreignMark],
    }));

    const localState = await createReader().readLocalState('user-1', new Set(['project-1']));

    expect(localState.legacyRetryReviewArchive).toEqual([ownerMark]);
  });

  it('includes owner-scoped BlackBox reconcile observations in the disaster backup', async () => {
    const body = {
      schemaVersion: 1 as const,
      ownerUserId: 'user-1', evidenceDigest: 'local-digest', queueItemId: 'queue-1', operationId: 'operation-1',
      entityType: 'blackbox' as const, entityId: 'entry-1', projectId: null,
      observedAt: '2026-12-22T00:00:00.000Z', decision: 'remote-divergent' as const,
      remote: { state: 'absent' as const }, receipt: { state: 'absent' as const },
      localEntry: { id: 'entry-1', projectId: null, userId: 'user-1', content: 'owner content', date: '2026-12-22', createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z', isRead: false, isCompleted: false, isArchived: false, deletedAt: null },
    };
    const ownerRecord = { ...body, id: legacyBlackBoxReconcileEvidenceId(body) };
    const foreignBody = { ...body, ownerUserId: 'user-2', localEntry: { ...body.localEntry, userId: 'user-2' } };
    const foreignRecord = { ...foreignBody, id: legacyBlackBoxReconcileEvidenceId(foreignBody) };
    localStorage.setItem(legacyRetryReviewReconcileEvidenceStorageKey('user-1'), JSON.stringify({ schemaVersion: 1, ownerUserId: 'user-1', records: [ownerRecord] }));
    localStorage.setItem(legacyRetryReviewReconcileEvidenceStorageKey('user-2'), JSON.stringify({ schemaVersion: 1, ownerUserId: 'user-2', records: [foreignRecord] }));

    const localState = await createReader().readLocalState('user-1', new Set(['project-1']));

    expect(localState.legacyRetryReviewReconcileEvidence).toEqual([ownerRecord]);
    expect(JSON.stringify(localState.legacyRetryReviewReconcileEvidence)).not.toContain('user-2');
  });

  it('fails the local-state export instead of omitting malformed owner archive marks', async () => {
    localStorage.setItem('nanoflow.retry-queue.legacy-review-archive.user-1', JSON.stringify({
      schemaVersion: 1,
      marks: [{ evidenceDigest: 'not-a-digest' }],
    }));

    await expect(createReader().readLocalState('user-1', new Set(['project-1'])))
      .rejects.toThrow(/Legacy Retry Review archive read failed|archive/i);
  });

  it('exports only the current owner raw and reports unknown/foreign evidence without payloads', async () => {
    const rawOwner = JSON.stringify([{
      action: { id: 'legacy-owner', operationId: 'legacy-owner-operation', type: 'update', entityType: 'task', entityId: 'task-1', payload: { task: { id: 'task-1', content: 'owner raw' } }, timestamp: 1, retryCount: 0 },
      source: 'legacy-global-queue', capturedAt: '2026-12-07T00:00:00.000Z', ownerUserId: 'user-1',
    }]);
    const rawUnknown = JSON.stringify([{
      action: { id: 'legacy-unknown', operationId: 'legacy-unknown-operation', type: 'update', entityType: 'task', entityId: 'task-2', payload: { task: { id: 'task-2', content: 'unknown raw' } }, timestamp: 1, retryCount: 0 },
      source: 'legacy-global-queue', capturedAt: '2026-12-07T00:00:00.000Z', ownerUserId: '__legacy_unknown__',
    }]);
    const rawForeign = JSON.stringify([{
      action: { id: 'legacy-foreign', operationId: 'legacy-foreign-operation', type: 'update', entityType: 'task', entityId: 'task-3', payload: { task: { id: 'task-3', content: 'foreign raw' } }, timestamp: 1, retryCount: 0 },
      source: 'legacy-global-queue', capturedAt: '2026-12-07T00:00:00.000Z', ownerUserId: 'user-2',
    }]);
    localStorage.setItem('nanoflow.action-queue.legacy-review.user-1', rawOwner);
    localStorage.setItem('nanoflow.action-queue.legacy-review.__legacy_unknown__', rawUnknown);
    localStorage.setItem('nanoflow.action-queue.legacy-review.user-2', rawForeign);

    const localState = await createReader().readLocalState('user-1', new Set(['project-1']));
    const captured = localState.legacyActionReview as {
      snapshots: Array<{ storageKey: string }>;
      scope: string;
      ownerUserId: string;
      coverage: string;
      verifiedAbsent: boolean;
      unknownEvidenceCount: number;
      foreignEvidenceCount: number;
    };
    const serialized = JSON.stringify(captured);

    expect(localState.legacyRetryReview).toEqual([]);
    expect(captured).toMatchObject({
      scope: 'owner', ownerUserId: 'user-1', coverage: 'blocked', verifiedAbsent: false,
      unknownEvidenceCount: 1, foreignEvidenceCount: 1,
    });
    expect(captured.snapshots.map((snapshot: { storageKey: string }) => snapshot.storageKey))
      .toEqual(['nanoflow.action-queue.legacy-review.user-1']);
    expect(serialized).toContain('owner raw');
    expect(serialized).not.toContain('unknown raw');
    expect(serialized).not.toContain('foreign raw');
    expect(serialized).not.toContain('user-2');
  });

  it('classifies malformed legacy RetryQueue rows as typed raw-inspect errors without payload detail', async () => {
    localStorage.setItem('nanoflow.retry-queue', JSON.stringify([
      {
        id: 'retry-bad-row',
        operationId: 'operation-retry-bad',
        sourceUserId: 'user-1',
        type: 'task',
        operation: 'upsert',
        data: { id: 'task-bad-row', content: 'kept out of the message' },
        projectId: 'project-1',
        retryCount: 0,
        createdAt: 'not-a-number',
      },
    ]));

    const error = await createReader()
      .readLocalState('user-1', new Set(['project-1']))
      .then(() => null, (rejected: unknown) => rejected);

    expect(isRetryQueueRawInspectError(error)).toBe(true);
    expect((error as { code?: string }).code).toBe(RETRY_QUEUE_ITEM_INVALID_CODE);
    expect(retryQueueRawInspectReasonOf(error)).toBe('retry-queue-item-invalid');
    expect((error as { field?: string }).field).toBe('createdAt');
    expect((error as Error).message).toBe('RetryQueue item is not restorable: createdAt');
    expect((error as Error).message).not.toContain('retry-bad-row');
    expect((error as Error).message).not.toContain('not-a-number');
  });


  it('classifies a non-record IndexedDB RetryQueue row as a typed raw-inspect error', async () => {
    await seedStore(
      'nanoflow-retry-queue',
      2,
      db => {
        if (db.objectStoreNames.contains('offline_mutation_queue')) {
          db.deleteObjectStore('offline_mutation_queue');
        }
        db.createObjectStore('offline_mutation_queue');
      },
      db => new Promise<void>((resolve, reject) => {
        const tx = db.transaction('offline_mutation_queue', 'readwrite');
        tx.objectStore('offline_mutation_queue').put(42, 'non-record-key');
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      }),
    );

    const error = await createReader()
      .readLocalState('user-1', new Set(['project-1']))
      .then(() => null, (rejected: unknown) => rejected);

    expect(isRetryQueueRawInspectError(error)).toBe(true);
    expect((error as { code?: string }).code).toBe(RETRY_QUEUE_ITEM_INVALID_CODE);
    expect((error as { field?: string }).field).toBe('item');
    expect((error as Error).message).toBe('RetryQueue item is not restorable: item');
  });

  it('classifies a non-record localStorage RetryQueue row as a typed raw-inspect error', async () => {
    localStorage.setItem('nanoflow.retry-queue', JSON.stringify([42]));

    const error = await createReader()
      .readLocalState('user-1', new Set(['project-1']))
      .then(() => null, (rejected: unknown) => rejected);

    expect(isRetryQueueRawInspectError(error)).toBe(true);
    expect((error as { field?: string }).field).toBe('item');
  });


  it('skips foreign payloads before scanning and fails unknown owners typed', async () => {
    const foreign = createRetryQueueItem({ sourceUserId: 'user-2' });
    (foreign.data as Record<string, unknown>)['z'] = BigInt(1);
    const owner = createRetryQueueItem({ sourceUserId: 'user-1' });
    await seedRetryQueue([foreign, owner]);

    const state = await createReader().readLocalState('user-1', new Set(['project-1']));
    expect(state.retryQueue).toHaveLength(1);

    const blank = createRetryQueueItem({ sourceUserId: '   ' });
    await seedRetryQueue([blank]);
    const error = await createReader()
      .readLocalState('user-1', new Set(['project-1']))
      .then(() => null, (rejected: unknown) => rejected);
    expect(isRetryQueueRawInspectError(error)).toBe(true);
    expect((error as { field?: string }).field).toBe('sourceUserId');
  });

  it('fails owner rows closed on a fatal verdict and leaves the stored row untouched', async () => {
    const owner = createRetryQueueItem({ sourceUserId: 'user-1' });
    (owner.data as Record<string, unknown>)['z'] = BigInt(1);
    await seedRetryQueue([owner]);
    const before = await new Promise<unknown[]>((resolve, reject) => {
      const request = indexedDB.open('nanoflow-retry-queue', 1);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction('offline_mutation_queue', 'readonly');
        const get = tx.objectStore('offline_mutation_queue').getAll();
        get.onsuccess = () => { resolve(get.result as unknown[]); db.close(); };
        get.onerror = () => { reject(get.error); db.close(); };
      };
      request.onerror = () => reject(request.error);
    });

    const error = await createReader()
      .readLocalState('user-1', new Set(['project-1']))
      .then(() => null, (rejected: unknown) => rejected);
    expect(isRetryQueueRawInspectError(error)).toBe(true);
    expect((error as { reason?: string }).reason).toBe('retry-queue-row-fatal');
    expect((error as { fatal?: string }).fatal).toBe('bigint');
    expect((error as Error).message).not.toContain('entity-');
  });


  it.each([
    ['depth-limit', () => {
      const row = createRetryQueueItem();
      let cursor: Record<string, unknown> = {};
      const root = cursor;
      for (let index = 0; index < 300; index += 1) {
        const next: Record<string, unknown> = {};
        cursor['n'] = next;
        cursor = next;
      }
      (row.data as unknown as Record<string, unknown>)['chain'] = root;
      return row;
    }],
    ['nodes-limit', () => {
      const row = createRetryQueueItem();
      const data = row.data as unknown as Record<string, unknown>;
      for (let index = 0; index < 6000; index += 1) data['k' + index] = index;
      return row;
    }],
    ['path-length', () => {
      const row = createRetryQueueItem();
      const data = row.data as unknown as Record<string, unknown>;
      data['x'.repeat(1100)] = 1;
      return row;
    }],
  ] as const)('fails owner rows closed on %s', async (fatal, build) => {
    await seedRetryQueue([build()]);

    const error = await createReader()
      .readLocalState('user-1', new Set(['project-1']))
      .then(() => null, (rejected: unknown) => rejected);

    expect(isRetryQueueRawInspectError(error)).toBe(true);
    expect((error as { reason?: string }).reason).toBe('retry-queue-row-fatal');
    expect((error as { fatal?: string }).fatal).toBe(fatal);
  });


  function readRetryQueueIndexedDbRows(): Promise<unknown[]> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('nanoflow-retry-queue', 1);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction('offline_mutation_queue', 'readonly');
        const getAll = tx.objectStore('offline_mutation_queue').getAll();
        getAll.onsuccess = () => { resolve(getAll.result as unknown[]); db.close(); };
        getAll.onerror = () => { reject(getAll.error); db.close(); };
      };
      request.onerror = () => reject(request.error);
    });
  }

  function seedRetryQueueLocalStorage(row: unknown): void {
    localStorage.setItem('nanoflow.retry-queue', JSON.stringify([row]));
  }

  it('treats an IDB Date and the same instant as an ISO string as equal', async () => {
    const idbRow = createRetryQueueItem({ id: 'date-equal', operationId: 'operation-date-equal' });
    (idbRow.data as unknown as Record<string, unknown>)['date'] = new Date(0);
    await seedRetryQueue([idbRow]);
    seedRetryQueueLocalStorage({ ...idbRow, data: { ...idbRow.data, date: '1970-01-01T00:00:00.000Z' } });

    const state = await createReader().readLocalState('user-1', new Set(['project-1']));

    expect(state.retryQueue).toHaveLength(1);
  });

  it('keeps Date and an empty object divergent', async () => {
    const idbRow = createRetryQueueItem({ id: 'date-object', operationId: 'operation-date-object' });
    (idbRow.data as unknown as Record<string, unknown>)['date'] = new Date(0);
    await seedRetryQueue([idbRow]);
    seedRetryQueueLocalStorage({ ...idbRow, data: { ...idbRow.data, date: {} } });

    const error = await createReader()
      .readLocalState('user-1', new Set(['project-1']))
      .then(() => null, (rejected: unknown) => rejected);

    expect((error as { code?: string } | null)?.code).toBe(RETRY_QUEUE_EXPORT_DIVERGENCE_CODE);
  });

  it('treats an invalid Date and null as equal', async () => {
    const idbRow = createRetryQueueItem({ id: 'date-invalid', operationId: 'operation-date-invalid' });
    (idbRow.data as unknown as Record<string, unknown>)['date'] = new Date(Number.NaN);
    await seedRetryQueue([idbRow]);
    seedRetryQueueLocalStorage({ ...idbRow, data: { ...idbRow.data, date: null } });

    const state = await createReader().readLocalState('user-1', new Set(['project-1']));

    expect(state.retryQueue).toHaveLength(1);
  });

  it('expands a small shared DAG within budget and preserves the JSON value', async () => {
    const idbRow = createRetryQueueItem({ id: 'dag-small', operationId: 'operation-dag-small' });
    let node: Record<string, unknown> = { leaf: true };
    for (let index = 0; index < 5; index += 1) node = { a: node, b: node };
    (idbRow.data as unknown as Record<string, unknown>)['graph'] = node;
    await seedRetryQueue([idbRow]);
    const lsRow = JSON.parse(JSON.stringify(idbRow));
    seedRetryQueueLocalStorage(lsRow);

    const state = await createReader().readLocalState('user-1', new Set(['project-1']));

    expect(state.retryQueue).toHaveLength(1);
    const [exportedItem] = state.retryQueue ?? [];
    expect(JSON.stringify(exportedItem)).toBe(JSON.stringify(lsRow));
  });

  it('fails a large shared DAG closed on the node budget without touching IDB', async () => {
    const idbRow = createRetryQueueItem({ id: 'dag-large', operationId: 'operation-dag-large' });
    let node: Record<string, unknown> = { leaf: true };
    for (let index = 0; index < 13; index += 1) node = { a: node, b: node };
    (idbRow.data as unknown as Record<string, unknown>)['graph'] = node;
    await seedRetryQueue([idbRow]);
    seedRetryQueueLocalStorage({ ...idbRow, data: { ...idbRow.data, graph: { leaf: true } } });
    const before = await readRetryQueueIndexedDbRows();

    const error = await createReader()
      .readLocalState('user-1', new Set(['project-1']))
      .then(() => null, (rejected: unknown) => rejected);

    expect((error as { reason?: string } | null)?.reason).toBe('retry-queue-row-fatal');
    expect((error as { fatal?: string } | null)?.fatal).toBe('nodes-limit');
    expect(await readRetryQueueIndexedDbRows()).toEqual(before);
  });

  it('fails a recursive self-reference closed on cycle without touching IDB', async () => {
    const idbRow = createRetryQueueItem({ id: 'dag-cycle', operationId: 'operation-dag-cycle' });
    const data = idbRow.data as unknown as Record<string, unknown>;
    data['self'] = data;
    await seedRetryQueue([idbRow]);
    const before = await readRetryQueueIndexedDbRows();

    const error = await createReader()
      .readLocalState('user-1', new Set(['project-1']))
      .then(() => null, (rejected: unknown) => rejected);

    expect((error as { reason?: string } | null)?.reason).toBe('retry-queue-row-fatal');
    expect((error as { fatal?: string } | null)?.fatal).toBe('cycle');
    expect(await readRetryQueueIndexedDbRows()).toEqual(before);
  });


  it('never invokes own Date toJSON or toISOString overrides in canonical output', () => {
    const date = new Date(0) as Date & { toJSON?: () => string; toISOString?: () => string };
    let toJsonCalls = 0;
    let toIsoCalls = 0;
    date.toJSON = () => {
      toJsonCalls += 1;
      return 'custom-json';
    };
    date.toISOString = () => {
      toIsoCalls += 1;
      return 'custom-iso';
    };

    expect(stableStringify({ when: date })).toBe('{"when":"1970-01-01T00:00:00.000Z"}');
    expect(toJsonCalls).toBe(0);
    expect(toIsoCalls).toBe(0);

    const invalid = new Date(Number.NaN) as Date & { toJSON?: () => string };
    let invalidJsonCalls = 0;
    invalid.toJSON = () => {
      invalidJsonCalls += 1;
      return 'custom';
    };
    expect(stableStringify({ when: invalid })).toBe('{"when":null}');
    expect(invalidJsonCalls).toBe(0);
  });


  it('renders array holes and undefined as JSON null without colliding with empty arrays', () => {
    expect(stableStringify(new Array(1))).toBe('[null]');
    expect(stableStringify([])).toBe('[]');
    expect(stableStringify([undefined])).toBe('[null]');
    expect(stableStringify(new Array(1))).not.toBe(stableStringify([]));
  });

  it('counts every array slot against the canonical node budget', () => {
    let thrown: unknown = null;
    try {
      stableStringify(new Array(6000));
    } catch (error) {
      thrown = error;
    }
    expect((thrown as { reason?: string }).reason).toBe('retry-queue-row-fatal');
    expect((thrown as { fatal?: string }).fatal).toBe('nodes-limit');
  });

  it.each([
    ['nan', Number.NaN],
    ['infinity', Number.POSITIVE_INFINITY],
    ['map', new Map([['k', 1]])],
    ['set', new Set([1])],
    ['typedarray', new Uint8Array([1])],
  ] as const)('fails owner rows with %s closed and leaves IDB untouched', async (fatal, value) => {
    const row = createRetryQueueItem({ id: 'fatal-' + fatal, operationId: 'operation-fatal-' + fatal });
    (row.data as unknown as Record<string, unknown>)['value'] = value;
    await seedRetryQueue([row]);
    const before = await readRetryQueueIndexedDbRows();

    const error = await createReader()
      .readLocalState('user-1', new Set(['project-1']))
      .then(() => null, (rejected: unknown) => rejected);

    expect((error as { reason?: string } | null)?.reason).toBe('retry-queue-row-fatal');
    expect((error as { fatal?: string } | null)?.fatal).toBe(fatal);
    expect(await readRetryQueueIndexedDbRows()).toEqual(before);
  });

  it.each([
    ['sparse-array', (() => { const sparse = [1]; sparse.length = 2; return sparse; })()],
    ['array-undefined', [undefined]],
    ['object-undefined', { id: 'entity-undefined-key', unknown: undefined }],
  ] as const)('fails %s rows closed in the complete reader', async (label, data) => {
    const row = createRetryQueueItem({ id: 'fatal-' + label, operationId: 'operation-fatal-' + label });
    row.data = data as unknown as typeof row.data;
    await seedRetryQueue([row]);

    const error = await createReader()
      .readLocalState('user-1', new Set(['project-1']))
      .then(() => null, (rejected: unknown) => rejected);

    expect((error as { reason?: string } | null)?.reason).toBe('retry-queue-row-fatal');
  });


  it('bounds a single-source shared DAG without a duplicate identity', async () => {
    const row = createRetryQueueItem({ id: 'dag-single-large', operationId: 'operation-dag-single-large' });
    let node: Record<string, unknown> = { leaf: true };
    for (let index = 0; index < 13; index += 1) node = { a: node, b: node };
    (row.data as unknown as Record<string, unknown>)['graph'] = node;
    await seedRetryQueue([row]);
    const before = await readRetryQueueIndexedDbRows();

    const error = await createReader()
      .readLocalState('user-1', new Set(['project-1']))
      .then(() => null, (rejected: unknown) => rejected);

    expect((error as { reason?: string } | null)?.reason).toBe('retry-queue-row-fatal');
    expect((error as { fatal?: string } | null)?.fatal).toBe('nodes-limit');
    expect(await readRetryQueueIndexedDbRows()).toEqual(before);
  });

  it('keeps a single-source small shared DAG value intact', async () => {
    const row = createRetryQueueItem({ id: 'dag-single-small', operationId: 'operation-dag-single-small' });
    let node: Record<string, unknown> = { leaf: true };
    for (let index = 0; index < 5; index += 1) node = { a: node, b: node };
    (row.data as unknown as Record<string, unknown>)['graph'] = node;
    await seedRetryQueue([row]);

    const state = await createReader().readLocalState('user-1', new Set(['project-1']));

    expect(state.retryQueue).toHaveLength(1);
    const [exported] = state.retryQueue ?? [];
    expect(JSON.stringify(exported)).toBe(JSON.stringify(JSON.parse(JSON.stringify(row))));
  });

});
