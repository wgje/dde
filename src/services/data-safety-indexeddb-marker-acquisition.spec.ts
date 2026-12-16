import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DB_CONFIG } from '../app/core/state/persistence/indexeddb.service';
import { restoreDataSafetyPackageToIndexedDb } from './data-safety-indexeddb-adapter';
import {
  cleanupDataSafetyAdapterStorage,
  getAllStoreValues,
  project,
  putStoreValue,
  resetDataSafetyAdapterStorage,
} from './data-safety-indexeddb-adapter.spec-helpers';
import {
  readDataSafetyRestoreMarker,
  type DataSafetyRestoreMarker,
} from './data-safety-indexeddb-local-state';
import {
  createDataSafetyRestoreMarkerLease,
  getDataSafetyRestoreMarkerStorageKey,
} from './data-safety-indexeddb-restore-marker-lease';
import {
  buildDataSafetyExportPackage,
  type DataSafetyEntityRecord,
} from './data-safety-package';
import * as markerJournal from './data-safety-restore-marker-journal';

const ownerUserId = 'user-1';
const markerStorageKey = getDataSafetyRestoreMarkerStorageKey(ownerUserId);
const journalDbName = 'nanoflow-data-safety-restore-journal';
const journalStoreName = 'restore_markers';
const journalKey = `full-restore:${ownerUserId}`;

function buildMinimalRestorePackage(projectToRestore: DataSafetyEntityRecord) {
  return buildDataSafetyExportPackage({
    exportedAt: '2026-06-16T00:00:00.000Z',
    ownerUserId,
    app: { appVersion: '1.0.0', syncProtocolVersion: 1, deploymentEpoch: 0 },
    localData: {
      projects: [projectToRestore],
      tasks: [],
      connections: [],
      syncCursors: [],
      meta: null,
    },
    localState: {
      retryQueue: [],
      actionQueue: [],
      deadLetters: [],
      conflicts: [],
      taskTombstones: {},
      connectionTombstones: [],
    },
    syncSnapshot: {
      syncState: { lastSyncTime: null, pendingCount: 0 },
      projectCursors: [],
      queueCounts: { retryQueue: 0, actionQueue: 0, deadLetters: 0 },
    },
    replayLog: [],
    lastWriteExplain: null,
  });
}

async function readRawRestoreMarkerJournalRecord(): Promise<unknown> {
  return await new Promise<unknown>((resolve, reject) => {
    const request = indexedDB.open(journalDbName, 1);
    request.onupgradeneeded = () => request.transaction?.abort();
    request.onerror = () => reject(request.error ?? new Error('marker journal open failed'));
    request.onsuccess = () => {
      const db = request.result;
      try {
        const transaction = db.transaction(journalStoreName, 'readonly');
        const getRequest = transaction.objectStore(journalStoreName).get(journalKey);
        getRequest.onsuccess = () => {
          db.close();
          resolve(getRequest.result);
        };
        getRequest.onerror = () => {
          db.close();
          reject(getRequest.error ?? new Error('marker journal record read failed'));
        };
      } catch (error) {
        db.close();
        reject(error);
      }
    };
  });
}

describe('data-safety IndexedDB marker acquisition diagnostics', () => {
  let db: IDBDatabase | null = null;

  beforeEach(async () => {
    db = await resetDataSafetyAdapterStorage();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (db) {
      await cleanupDataSafetyAdapterStorage(db, null, null);
      db = null;
    }
  });

  it('preserves another run marker unchanged when create loses the race', async () => {
    const initialProject = { ...project, name: 'Existing local project' };
    await putStoreValue(db!, DB_CONFIG.stores.projects, initialProject);
    const createJournal = markerJournal.createDataSafetyRestoreMarkerJournal;
    let attemptedMarker: DataSafetyRestoreMarker | null = null;
    let competingMarker: DataSafetyRestoreMarker | null = null;
    let competingSentinelRaw: string | null = null;
    let competingJournalRecord: unknown;

    vi.spyOn(markerJournal, 'createDataSafetyRestoreMarkerJournal').mockImplementation(options => {
      const journal = createJournal(options);
      return {
        ...journal,
        create: async marker => {
          const currentMarker = marker as DataSafetyRestoreMarker;
          attemptedMarker = currentMarker;
          const competingJournal = createJournal(options);
          const nextCompetingMarker: DataSafetyRestoreMarker = {
            ...currentMarker,
            ...createDataSafetyRestoreMarkerLease(options.ownerUserId),
          };
          competingMarker = nextCompetingMarker;
          await competingJournal.create(nextCompetingMarker);
          competingSentinelRaw = localStorage.getItem(markerStorageKey);
          competingJournalRecord = await readRawRestoreMarkerJournalRecord();
          return journal.create(marker);
        },
      };
    });
    const transactionSpy = vi.spyOn(db!, 'transaction');

    const result = await restoreDataSafetyPackageToIndexedDb(
      db!,
      buildMinimalRestorePackage({ ...project, name: 'Replacement that must not write' }),
    );

    expect(attemptedMarker).not.toBeNull();
    expect(competingMarker).not.toBeNull();
    expect(attemptedMarker!.runId).not.toBeNull();
    expect(competingMarker!.runId).not.toBeNull();
    expect(competingMarker!.ownerUserId).toBe(attemptedMarker!.ownerUserId);
    expect(competingMarker!.runId).not.toBe(attemptedMarker!.runId);
    expect(competingSentinelRaw).not.toBeNull();
    expect(competingJournalRecord).toBeDefined();
    expect(result.success).toBe(false);
    const message = result.errors.join(' ');
    expect(message).toMatch(/another run already owns the marker/i);
    expect(message).toMatch(/another run marker preserved unchanged/i);
    expect(message).not.toMatch(/cleanup incomplete|acquisition cleanup was not confirmed/i);
    expect(message).not.toMatch(/current run marker retained/i);
    expect(transactionSpy.mock.calls.some(([, mode]) => mode === 'readwrite')).toBe(false);
    expect(await getAllStoreValues(db!, DB_CONFIG.stores.projects)).toEqual([initialProject]);
    expect(await readRawRestoreMarkerJournalRecord()).toEqual(competingJournalRecord);

    vi.restoreAllMocks();
    await expect(readDataSafetyRestoreMarker(ownerUserId)).resolves.toEqual(competingMarker);
    expect(localStorage.getItem(markerStorageKey)).toBe(competingSentinelRaw);
  });

  it('preserves another run marker unchanged when ownership changes and cleanup throws', async () => {
    const secretCleanupDetail = 'SECRET_RACE_CLEANUP_PAYLOAD_1214';
    const initialProject = { ...project, name: 'Existing local project' };
    await putStoreValue(db!, DB_CONFIG.stores.projects, initialProject);
    const createJournal = markerJournal.createDataSafetyRestoreMarkerJournal;
    let attemptedMarker: DataSafetyRestoreMarker | null = null;
    let competingMarker: DataSafetyRestoreMarker | null = null;
    let competingSentinelRaw: string | null = null;
    let competingJournalRecord: unknown;

    vi.spyOn(markerJournal, 'createDataSafetyRestoreMarkerJournal').mockImplementation(options => {
      const journal = createJournal(options);
      return {
        ...journal,
        create: async marker => {
          attemptedMarker = marker as DataSafetyRestoreMarker;
          return journal.create(marker);
        },
        owns: async marker => {
          const currentMarker = marker as DataSafetyRestoreMarker;
          const nextCompetingMarker: DataSafetyRestoreMarker = {
            ...currentMarker,
            ...createDataSafetyRestoreMarkerLease(options.ownerUserId),
          };
          await journal.clear(currentMarker);
          const competingJournal = createJournal(options);
          await competingJournal.create(nextCompetingMarker);
          competingMarker = nextCompetingMarker;
          competingSentinelRaw = localStorage.getItem(markerStorageKey);
          competingJournalRecord = await readRawRestoreMarkerJournalRecord();
          return false;
        },
        clear: async () => {
          throw new Error(`cleanup failed with ${secretCleanupDetail}`);
        },
      };
    });
    const transactionSpy = vi.spyOn(db!, 'transaction');

    const result = await restoreDataSafetyPackageToIndexedDb(
      db!,
      buildMinimalRestorePackage({ ...project, name: 'Replacement that must not write' }),
    );

    expect(attemptedMarker).not.toBeNull();
    expect(competingMarker).not.toBeNull();
    expect(competingMarker!.runId).not.toBe(attemptedMarker!.runId);
    expect(competingSentinelRaw).not.toBeNull();
    expect(competingJournalRecord).toBeDefined();
    expect(result.success).toBe(false);
    const message = result.errors.join(' ');
    expect(message).toMatch(/ownership verification failed/i);
    expect(message).toMatch(/cleanup failed/i);
    expect(message).toMatch(/another run marker preserved unchanged/i);
    expect(message).not.toMatch(/cleanup incomplete|current run marker retained|marker state UNKNOWN/i);
    expect(message).not.toContain(secretCleanupDetail);
    expect(transactionSpy.mock.calls.some(([, mode]) => mode === 'readwrite')).toBe(false);
    expect(await getAllStoreValues(db!, DB_CONFIG.stores.projects)).toEqual([initialProject]);
    expect(await readRawRestoreMarkerJournalRecord()).toEqual(competingJournalRecord);

    vi.restoreAllMocks();
    await expect(readDataSafetyRestoreMarker(ownerUserId)).resolves.toEqual(competingMarker);
    expect(localStorage.getItem(markerStorageKey)).toBe(competingSentinelRaw);
  });

  it('reports current-run retention with a safe reason when cleanup throws', async () => {
    const secretCleanupDetail = 'SECRET_CLEANUP_PAYLOAD_1214';
    const initialProject = { ...project, name: 'Existing local project' };
    await putStoreValue(db!, DB_CONFIG.stores.projects, initialProject);
    const createJournal = markerJournal.createDataSafetyRestoreMarkerJournal;
    let attemptedMarker: DataSafetyRestoreMarker | null = null;

    vi.spyOn(markerJournal, 'createDataSafetyRestoreMarkerJournal').mockImplementation(options => {
      const journal = createJournal(options);
      return {
        ...journal,
        create: async marker => {
          attemptedMarker = marker as DataSafetyRestoreMarker;
          return journal.create(marker);
        },
        owns: async () => false,
        clear: async () => {
          throw new Error(`cleanup failed with ${secretCleanupDetail}`);
        },
      };
    });
    const transactionSpy = vi.spyOn(db!, 'transaction');

    const result = await restoreDataSafetyPackageToIndexedDb(
      db!,
      buildMinimalRestorePackage({ ...project, name: 'Replacement SECRET_PROJECT_PAYLOAD' }),
    );

    expect(attemptedMarker).not.toBeNull();
    expect(result.success).toBe(false);
    const message = result.errors.join(' ');
    expect(message).toMatch(/ownership verification failed/i);
    expect(message).toMatch(/cleanup failed/i);
    expect(message).toMatch(/current run marker retained for recovery/i);
    expect(message).not.toMatch(/cleanup incomplete|marker state unknown|another run marker preserved/i);
    expect(message).not.toContain(secretCleanupDetail);
    expect(message).not.toContain('SECRET_PROJECT_PAYLOAD');
    expect(transactionSpy.mock.calls.some(([, mode]) => mode === 'readwrite')).toBe(false);
    expect(await getAllStoreValues(db!, DB_CONFIG.stores.projects)).toEqual([initialProject]);

    vi.restoreAllMocks();
    await expect(readDataSafetyRestoreMarker(ownerUserId)).resolves.toEqual(attemptedMarker);
    expect(localStorage.getItem(markerStorageKey)).not.toBeNull();
  });

  it('reports UNKNOWN when cleanup throws and marker state read-back also fails', async () => {
    const secretErrorDetail = 'SECRET_STATE_READBACK_PAYLOAD_1214';
    const initialProject = { ...project, name: 'Existing local project' };
    await putStoreValue(db!, DB_CONFIG.stores.projects, initialProject);
    const createJournal = markerJournal.createDataSafetyRestoreMarkerJournal;
    let attemptedMarker: DataSafetyRestoreMarker | null = null;
    let acquisitionStarted = false;

    vi.spyOn(markerJournal, 'createDataSafetyRestoreMarkerJournal').mockImplementation(options => {
      const journal = createJournal(options);
      return {
        ...journal,
        create: async marker => {
          acquisitionStarted = true;
          attemptedMarker = marker as DataSafetyRestoreMarker;
          return journal.create(marker);
        },
        owns: async () => false,
        clear: async () => {
          throw new Error(`cleanup failed with ${secretErrorDetail}`);
        },
        read: async () => {
          if (acquisitionStarted) {
            throw new Error(`state read-back failed with ${secretErrorDetail}`);
          }
          return journal.read();
        },
      };
    });
    const transactionSpy = vi.spyOn(db!, 'transaction');

    const result = await restoreDataSafetyPackageToIndexedDb(
      db!,
      buildMinimalRestorePackage({ ...project, name: 'Replacement that must not write' }),
    );

    expect(attemptedMarker).not.toBeNull();
    expect(result.success).toBe(false);
    const message = result.errors.join(' ');
    expect(message).toMatch(/ownership verification failed/i);
    expect(message).toMatch(/cleanup failed/i);
    expect(message).toMatch(/marker state UNKNOWN/i);
    expect(message).toMatch(/state read-back failed/i);
    expect(message).not.toMatch(/current run marker retained|another run marker preserved|cleanup incomplete/i);
    expect(message).not.toContain(secretErrorDetail);
    expect(transactionSpy.mock.calls.some(([, mode]) => mode === 'readwrite')).toBe(false);
    expect(await getAllStoreValues(db!, DB_CONFIG.stores.projects)).toEqual([initialProject]);

    vi.restoreAllMocks();
    await expect(readDataSafetyRestoreMarker(ownerUserId)).resolves.toEqual(attemptedMarker);
  });
});