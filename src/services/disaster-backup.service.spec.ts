import 'fake-indexeddb/auto';

import { Injector, runInInjectionContext, signal } from '@angular/core';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { clear as clearKeyvalStore, get as getKeyvalValue, set as setKeyvalValue } from 'idb-keyval';
import { ActionQueueService } from './action-queue.service';
import { LOCAL_QUEUE_CONFIG } from './action-queue-storage.helpers';
import { LoggerService } from './logger.service';
import { DisasterBackupService } from './disaster-backup.service';
import { AuthService } from './auth.service';
import type { DeadLetterItem, FocusSessionPayload, QueuedAction } from './action-queue.types';
import { ActionQueueOwnerStorageService } from './action-queue-owner-storage.service';
import {
  createActionQueueServiceTestInjector,
  resetActionQueueServiceMocks,
} from './action-queue-service-test-harness.spec-helpers';
import {
  getLocalBackupUiRestoreQuiescenceSentinelStorageKey,
  LocalBackupUiRestoreWriterPausedError,
} from './local-backup-ui-restore-writer-quiescence.service';
import { QueueBackupService } from './queue-backup.service';
import { ToastService } from './toast.service';
import { createMockDestroyRef } from '../test-setup.mocks';
import type { RetryQueueItem } from '../app/core/services/sync/retry-queue.types';
import type { RetryQueueSupersessionReservation } from './action-queue.types';
import { createRetryQueueServiceSpecHarness, resetRetryQueueServiceSpecEnvironment } from '../app/core/services/sync/retry-queue-service.spec-fixture';
import { createOfflineCommandStore } from './sync/offline-command-store';
import { OfflineSyncCommandCoordinator } from './sync/offline-sync-command-coordinator';
import { ThemeService } from './theme.service';
import { UiStateService } from './ui-state.service';
import { PreferenceService } from './preference.service';
import { FocusPreferenceService } from './focus-preference.service';
import { BlackBoxService } from './black-box.service';
import { ConflictStorageService } from './conflict-storage.service';
import { SupabaseClientService } from './supabase-client.service';
import { ExternalSourceLinkService } from '../app/core/external-sources/external-source-link.service';
import { ExternalSourceCacheService } from '../app/core/external-sources/external-source-cache.service';
import { AttachmentUploadOutboxService } from './attachment-upload-outbox.service';
import type { ExternalSourceLink } from '../app/core/external-sources/external-source.model';
import { resetBrowserNetworkSuspensionTrackingForTests } from '../utils/browser-network-suspension';
import { AUTH_CONFIG } from '../config/auth.config';
import { FOCUS_CONFIG } from '../config/focus.config';
import { registerDisasterBackupLocalStateSpecs } from './disaster-backup-local-state.spec-helpers';
import { registerDisasterBackupReconciliationIdbSpecs } from './disaster-backup-reconciliation-idb.spec-helpers';
import { registerDisasterBackupOwnerScopeSpecs } from './disaster-backup-owner-scope.spec-helpers';
import { registerDisasterBackupOwnerRestoreSpecs } from './disaster-backup-owner-restore.spec-helpers';
import { createProjectConflictRecordFingerprint, type ConflictRecord } from './conflict-storage.helpers';
import { createLegacySettledConflictMirrorFingerprint } from './conflict-storage-source-merge.helpers';
import { RETRY_QUEUE_MEMORY_EVIDENCE_UNAVAILABLE_CODE } from './retry-queue-raw-evidence';
import { RetryQueueService } from '../core-bridge';
import {
  BACKUP_PREFERENCE_EVIDENCE_INCOMPLETE_CODE,
  isBackupPreferenceEvidenceIncompleteError,
} from './disaster-backup-preference-evidence';
import { LOCAL_COLOR_MODE_STORAGE_KEY } from './preference-storage-keys';
import { archiveStageContext, archiveStageOperations, captureArchiveStageMarker, createArchiveRoundtripHarness } from './focus-archive-backup-roundtrip.spec-helpers';
import { readFocusArchiveDeadLetterExportSnapshot } from './focus-conflict-archive-backup.helpers';
import { buildFocusConflictSupersededAttemptReason, decodeFocusConflictArchiveRecord, legacyFocusConflictReplacementOperationId, type FocusConflictArchiveRecord } from './focus-conflict-archive.helpers';
import { decodeFocusConflictSourceObservation } from './focus-conflict-source-observation.helpers';
import { canonicalizePersistedValue } from './action-queue-identity.helpers';
import { normalizeDockSnapshotEntry } from './dock-snapshot-entry-normalization.helpers';
import { focusConflictItem, focusRemoteEvidence } from './queue-backup-focus-conflict-archive.spec-helpers';
import type { BackupData } from '../../supabase/functions/_shared/backup-utils';
import { canonicalProjects, canonicalize } from './local-reload-checkpoint.helpers';
import {
  TASK_CONFLICT_EVIDENCE_MARKER,
  TASK_CONFLICT_EVIDENCE_PENDING_CODE,
  buildTaskReplayIdentityConflictError,
} from './action-queue-task-conflict-evidence.helpers';
import { buildDeadLetterRetryAction } from './action-queue-storage-dead-letter-transition.helpers';
import { DB_CONFIG } from '../app/core/state/persistence/indexeddb.service';
import {
  PRIMARY_RAW_EVIDENCE_REQUIRED_CODE,
  PrimaryRawEvidenceRequiredError,
  readPrimaryRawEvidence,
} from './primary-raw-evidence';

import {
  createBackupTableClient,
  createPersonalBackupTableFixtures,
  createProject,
  seedStore,
} from './disaster-backup.service.spec-helpers';

const DISASTER_BACKUP_TEST_TIMEOUT_MS = 10000;
const DISASTER_BACKUP_TEST_HOOK_TIMEOUT_MS = 15000;
const BLACK_BOX_ID = '11111111-1111-4111-8111-111111111111';

function strictEmptyAttachmentOutboxProvider() {
  return {
    provide: AttachmentUploadOutboxService,
    useValue: {
      snapshotPendingUploadsForExport: vi.fn().mockResolvedValue({ records: [], legacyEvidence: [] }),
      listPendingUploads: vi.fn().mockResolvedValue([]),
    },
  };
}

vi.setConfig({
  testTimeout: DISASTER_BACKUP_TEST_TIMEOUT_MS,
  hookTimeout: DISASTER_BACKUP_TEST_HOOK_TIMEOUT_MS,
});

function createBlackBoxRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: BLACK_BOX_ID, projectId: null, userId: 'user-1', content: 'durable capture', date: '2026-07-31',
    createdAt: '2026-07-31T00:00:00.000Z', updatedAt: '2026-07-31T00:00:01.000Z', completedAt: null,
    isRead: false, isCompleted: false, isArchived: false, snoozeUntil: null, snoozeCount: 0,
    deletedAt: null, focusMeta: null, _localVersion: 1, ...overrides,
  };
}

async function seedBlackBoxRows(rows: Record<string, unknown>[]): Promise<void> {
  await seedStore(FOCUS_CONFIG.SYNC.IDB_NAME, FOCUS_CONFIG.SYNC.IDB_VERSION, db => {
    if (!db.objectStoreNames.contains(FOCUS_CONFIG.IDB_STORES.BLACK_BOX_ENTRIES)) {
      db.createObjectStore(FOCUS_CONFIG.IDB_STORES.BLACK_BOX_ENTRIES, { keyPath: 'id' });
    }
  }, db => new Promise<void>((resolve, reject) => {
    const tx = db.transaction(FOCUS_CONFIG.IDB_STORES.BLACK_BOX_ENTRIES, 'readwrite');
    rows.forEach(row => tx.objectStore(FOCUS_CONFIG.IDB_STORES.BLACK_BOX_ENTRIES).put(row));
    tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error);
  }));
}

function createLocalBackupService(
  entries: Record<string, unknown>[] = [],
  activeLinksForTask: (taskId: string) => ExternalSourceLink[] = () => [],
  ensureExternalSourceLinksLoaded: () => Promise<void> = vi.fn().mockResolvedValue(undefined),
  currentUserId: () => string | null = () => 'user-1',
  conflicts: Record<string, unknown>[] = [],
  retryQueueFactory?: () => unknown,
): DisasterBackupService {
  return Injector.create({ providers: [
    { provide: DisasterBackupService, useClass: DisasterBackupService },
    { provide: LoggerService, useValue: { category: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) } },
    { provide: AuthService, useValue: { currentUserId: vi.fn(currentUserId), captureAuthIdentityFence: vi.fn(() => `fence-${currentUserId() ?? 'none'}`) } },
    { provide: ThemeService, useValue: { theme: signal('forest'), colorMode: signal('dark') } },
    { provide: UiStateService, useValue: { layoutDirection: signal('ltr'), floatingWindowPref: signal('auto') } },
    { provide: PreferenceService, useValue: { autoResolveConflicts: signal(false) } },
    { provide: FocusPreferenceService, useValue: { preferences: signal({}), getPreferences: vi.fn(() => ({})) } },
    { provide: BlackBoxService, useValue: { entriesMap: signal(new Map(entries.map(row => [String(row['id']), row]))) } },
    { provide: ConflictStorageService, useValue: {
      readAllConflictEvidenceForExport: vi.fn((expected: { ownerUserId: string }) => {
        const byProject = new Map<string, Record<string, unknown>>();
        for (const record of conflicts) {
          const projectId = record['projectId'];
          const ownerUserId = record['ownerUserId'];
          if (typeof projectId === 'string'
            && (!ownerUserId || ownerUserId === expected.ownerUserId)) {
            byProject.set(projectId, record);
          }
        }
        return Promise.resolve({
          status: 'captured',
          entries: [...byProject].map(([projectId, record]) => ({
            projectId, indexedDb: null, fallback: record,
          })),
        });
      }),
    } },
    { provide: SupabaseClientService, useValue: { isConfigured: false, client: vi.fn(() => null) } },
    { provide: ExternalSourceLinkService, useValue: {
      ensureLoaded: ensureExternalSourceLinksLoaded,
      activeLinksForTask: vi.fn(activeLinksForTask),
    } },
    { provide: ExternalSourceCacheService, useValue: { loadPendingLinks: vi.fn().mockResolvedValue([]) } },
    strictEmptyAttachmentOutboxProvider(),
    ...(retryQueueFactory
      ? [{ provide: RetryQueueService, useFactory: retryQueueFactory }]
      : []),
  ] }).get(DisasterBackupService);
}

async function seedPrimaryDatabase(rows: Array<[string, Record<string, unknown>]> = []): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open(DB_CONFIG.name, DB_CONFIG.version);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(DB_CONFIG.stores.projects)) db.createObjectStore(DB_CONFIG.stores.projects, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(DB_CONFIG.stores.tasks)) db.createObjectStore(DB_CONFIG.stores.tasks, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(DB_CONFIG.stores.connections)) db.createObjectStore(DB_CONFIG.stores.connections, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(DB_CONFIG.stores.meta)) db.createObjectStore(DB_CONFIG.stores.meta, { keyPath: 'key' });
      if (!db.objectStoreNames.contains(DB_CONFIG.stores.syncCursors)) db.createObjectStore(DB_CONFIG.stores.syncCursors, { keyPath: 'key' });
    };
    request.onsuccess = () => {
      const db = request.result;
      if (rows.length === 0) {
        db.close();
        resolve();
        return;
      }
      const tx = db.transaction([...new Set(rows.map(([store]) => store))], 'readwrite');
      for (const [storeName, value] of rows) tx.objectStore(storeName).put(value);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error); };
      tx.onabort = () => { db.close(); reject(tx.error ?? new Error('primary seed aborted')); };
    };
    request.onerror = () => reject(request.error);
  });
}

function createRemoteBackupService(
  logger: {
    info: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
    error: ReturnType<typeof vi.fn>;
    debug: ReturnType<typeof vi.fn>;
  },
  queryError: unknown,
): DisasterBackupService {
  const { client } = createBackupTableClient({}, { error: queryError });
  return Injector.create({ providers: [
    { provide: DisasterBackupService, useClass: DisasterBackupService },
    { provide: LoggerService, useValue: { category: () => logger } },
    { provide: AuthService, useValue: { currentUserId: vi.fn(() => 'user-1'), captureAuthIdentityFence: vi.fn(() => 'fence-user-1') } },
    { provide: ThemeService, useValue: { theme: signal('forest'), colorMode: signal('dark') } },
    { provide: UiStateService, useValue: { layoutDirection: signal('rtl'), floatingWindowPref: signal('fixed') } },
    { provide: PreferenceService, useValue: { autoResolveConflicts: signal(false) } },
    { provide: FocusPreferenceService, useValue: { preferences: signal({}), getPreferences: vi.fn(() => ({})) } },
    { provide: BlackBoxService, useValue: { entriesMap: signal(new Map()) } },
    { provide: ConflictStorageService, useValue: { readAllConflictEvidenceForExport: vi.fn().mockResolvedValue({ status: 'captured', entries: [] }) } },
    { provide: SupabaseClientService, useValue: { isConfigured: true, client: vi.fn(() => client) } },
    { provide: ExternalSourceLinkService, useValue: { ensureLoaded: vi.fn().mockResolvedValue(undefined), activeLinksForTask: vi.fn(() => []) } },
    { provide: ExternalSourceCacheService, useValue: { loadPendingLinks: vi.fn().mockResolvedValue([]) } },
    strictEmptyAttachmentOutboxProvider(),
  ] }).get(DisasterBackupService);
}

function createActionQueueOwnerStorageService(): ActionQueueOwnerStorageService {
  return Injector.create({ providers: [
    { provide: ActionQueueOwnerStorageService, useClass: ActionQueueOwnerStorageService },
    { provide: AuthService, useValue: { currentUserId: vi.fn(() => 'user-1'), captureAuthIdentityFence: vi.fn(() => 'fence-user-1') } },
    { provide: QueueBackupService, useValue: { backupQueue: vi.fn() } },
    { provide: LoggerService, useValue: { category: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) } },
    { provide: ToastService, useValue: { info: vi.fn(), error: vi.fn(), warning: vi.fn() } },
  ] }).get(ActionQueueOwnerStorageService);
}

describe('DisasterBackupService', () => {
  let trackedConflictStorage: ConflictStorageService | null = null;
  let fixtureIndexedDb: typeof indexedDB;

  beforeAll(async () => {
    fixtureIndexedDb = indexedDB;
    // A previous shared-worker suite may already have opened idb-keyval's cached default store.
    // Keep this real connection warm so fixture isolation cannot rely on file execution order.
    await getKeyvalValue('disaster-backup-fixture-connection-probe');
  });

  beforeEach(async () => {
    // Keep native readers and idb-keyval's cached connection on the same physical factory.
    vi.stubGlobal('indexedDB', fixtureIndexedDb);
    localStorage.clear();
    resetBrowserNetworkSuspensionTrackingForTests();
    trackedConflictStorage = null;

    // idb-keyval caches the default DB connection across shared-worker files. Deleting that
    // database leaves a blocked deletion that queues later readers forever; clear its real
    // object store instead so subsequent seed/export calls use the same live durable source.
    await clearKeyvalStore();

    for (const name of [
      'nanoflow-offline-snapshots',
      'focus_mode',
      'nanoflow-retry-queue',
      'nanoflow-queue-backup',
      'nanoflow-conflicts',
      'nanoflow-store-cache',
      'nanoflow-offline-command-store',
    ]) {
      await new Promise<void>((resolve) => {
        const request = indexedDB.deleteDatabase(name);
        request.onsuccess = () => resolve();
        request.onerror = () => resolve();
        request.onblocked = () => resolve();
      });
    }
  }, DISASTER_BACKUP_TEST_HOOK_TIMEOUT_MS);

  afterEach(async () => {
    if (trackedConflictStorage) {
      await trackedConflictStorage.closeStorageConnections();
      trackedConflictStorage = null;
    }

    resetBrowserNetworkSuspensionTrackingForTests();
    vi.unstubAllGlobals();
  }, DISASTER_BACKUP_TEST_HOOK_TIMEOUT_MS);

  registerDisasterBackupReconciliationIdbSpecs({
    createProject,
    createBackupForOwner: owner => createLocalBackupService([], undefined, undefined, () => owner),
  });

  registerDisasterBackupOwnerRestoreSpecs({
    createBackupTableClient,
    createProject,
    seedStore,
  });

  registerDisasterBackupOwnerScopeSpecs({
    createProject,
    seedStore,
  });

  it('does not eagerly construct RetryQueueService when DisasterBackupService is created', () => {
    const retryQueueFactory = vi.fn(() => ({
      getOwnerRawEvidenceSnapshot: vi.fn(() => ({ status: 'unknown' as const })),
    }));

    createLocalBackupService([], undefined, undefined, undefined, [], retryQueueFactory);

    expect(retryQueueFactory).not.toHaveBeenCalled();
  });

  it('rejects a backup when its owner changes while external source links load', async () => {
    let effectiveUserId = 'user-1';
    let resolveLinksLoaded!: () => void;
    const linksLoaded = new Promise<void>(resolve => { resolveLinksLoaded = resolve; });
    const activeLinksForTask = vi.fn((taskId: string): ExternalSourceLink[] => (
      effectiveUserId === 'user-2'
        ? [{
            id: 'owner-b-link',
            taskId,
            sourceType: 'siyuan-block',
            targetId: '20260426123456-abc1234',
            uri: 'siyuan://blocks/20260426123456-abc1234',
            sortOrder: 0,
            createdAt: '2026-05-18T00:00:00.000Z',
            updatedAt: '2026-05-18T00:00:00.000Z',
          }]
        : []
    ));
    const backup = createLocalBackupService(
      [],
      activeLinksForTask,
      () => linksLoaded,
      () => effectiveUserId,
    );

    const pendingBackup = backup.buildLocalPayload([createProject()], {
      autoBackupEnabled: false,
      autoBackupIntervalMs: 900000,
    });
    effectiveUserId = 'user-2';
    resolveLinksLoaded();

    await expect(pendingBackup).rejects.toThrow(/owner changed/i);
    expect(activeLinksForTask).not.toHaveBeenCalled();
  });

  it('buildLocalPayload should read all personal tables through keyset queries without calling the snapshot RPC', async () => {
    const tableData = createPersonalBackupTableFixtures(1);
    const { client, from, keysetCursors, limits, rpc } = createBackupTableClient(tableData, {
      rpcData: tableData,
    });
    const injector = Injector.create({
      providers: [
        { provide: DisasterBackupService, useClass: DisasterBackupService },
        { provide: LoggerService, useValue: { category: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) } },
        { provide: AuthService, useValue: { currentUserId: vi.fn(() => 'user-1'), captureAuthIdentityFence: vi.fn(() => 'fence-user-1') } },
        { provide: ThemeService, useValue: { theme: signal('forest'), colorMode: signal('dark') } },
        { provide: UiStateService, useValue: { layoutDirection: signal('rtl'), floatingWindowPref: signal('fixed') } },
        { provide: PreferenceService, useValue: { autoResolveConflicts: signal(false) } },
        { provide: FocusPreferenceService, useValue: { preferences: signal({}), getPreferences: vi.fn(() => ({})) } },
        { provide: BlackBoxService, useValue: { entriesMap: signal(new Map()) } },
        { provide: ConflictStorageService, useValue: { readAllConflictEvidenceForExport: vi.fn().mockResolvedValue({ status: 'captured', entries: [] }) } },
        { provide: SupabaseClientService, useValue: { isConfigured: true, client: vi.fn(() => client) } },
        { provide: ExternalSourceLinkService, useValue: { ensureLoaded: vi.fn().mockResolvedValue(undefined), activeLinksForTask: vi.fn(() => []) } },
        { provide: ExternalSourceCacheService, useValue: { loadPendingLinks: vi.fn().mockResolvedValue([]) } },
        strictEmptyAttachmentOutboxProvider(),
      ],
    });

    const payload = await injector.get(DisasterBackupService).buildLocalPayload([createProject()], {
      autoBackupEnabled: true,
      autoBackupIntervalMs: 900000,
    });

    expect(rpc).not.toHaveBeenCalled();
    for (const table of Object.keys(tableData)) {
      expect(from).toHaveBeenCalledWith(table);
      expect(keysetCursors[table]).toEqual([null]);
      expect(limits[table]).toEqual([1000]);
    }
    expect(payload.userPreferences).toEqual([
      expect.objectContaining({ id: 'pref-0000', userId: 'user-1' }),
    ]);
    expect(payload.focusSessions).toEqual([
      expect.objectContaining({ id: 'focus-0000', userId: 'user-1' }),
    ]);
    expect(payload.transcriptionUsage).toEqual([
      expect.objectContaining({ id: 'usage-0000', audioSeconds: 42 }),
    ]);
    expect(payload.routineTasks).toEqual([
      expect.objectContaining({ id: 'routine-0000', title: 'Routine 0000' }),
    ]);
    expect(payload.routineCompletions).toEqual([
      expect.objectContaining({ id: 'completion-0000', count: 1 }),
    ]);
  });

  it('buildLocalPayload should preserve more than 1000 rows from every personal table across keyset pages', async () => {
    const tableData = createPersonalBackupTableFixtures(1001);
    const truncatedSnapshot = Object.fromEntries(Object.entries(tableData).map(([table, rows]) => [
      table,
      rows.slice(0, 1000),
    ]));
    const { client, keysetCursors, limits, ranges } = createBackupTableClient(tableData, {
      rpcData: truncatedSnapshot,
    });
    const injector = Injector.create({
      providers: [
        { provide: DisasterBackupService, useClass: DisasterBackupService },
        { provide: LoggerService, useValue: { category: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) } },
        { provide: AuthService, useValue: { currentUserId: vi.fn(() => 'user-1'), captureAuthIdentityFence: vi.fn(() => 'fence-user-1') } },
        { provide: ThemeService, useValue: { theme: signal('forest'), colorMode: signal('dark') } },
        { provide: UiStateService, useValue: { layoutDirection: signal('rtl'), floatingWindowPref: signal('fixed') } },
        { provide: PreferenceService, useValue: { autoResolveConflicts: signal(false) } },
        { provide: FocusPreferenceService, useValue: { preferences: signal({}), getPreferences: vi.fn(() => ({})) } },
        { provide: BlackBoxService, useValue: { entriesMap: signal(new Map()) } },
        { provide: ConflictStorageService, useValue: { readAllConflictEvidenceForExport: vi.fn().mockResolvedValue({ status: 'captured', entries: [] }) } },
        { provide: SupabaseClientService, useValue: { isConfigured: true, client: vi.fn(() => client) } },
        { provide: ExternalSourceLinkService, useValue: { ensureLoaded: vi.fn().mockResolvedValue(undefined), activeLinksForTask: vi.fn(() => []) } },
        { provide: ExternalSourceCacheService, useValue: { loadPendingLinks: vi.fn().mockResolvedValue([]) } },
        strictEmptyAttachmentOutboxProvider(),
      ],
    });

    const service = injector.get(DisasterBackupService);
    const payload = await service.buildLocalPayload([createProject()], {
      autoBackupEnabled: true,
      autoBackupIntervalMs: 900000,
    });

    expect(payload.userPreferences).toHaveLength(1001);
    expect(payload.userPreferences[1000]).toEqual(expect.objectContaining({ id: 'pref-1000' }));
    expect(payload.focusSessions).toHaveLength(1001);
    expect(payload.focusSessions[1000]).toEqual(expect.objectContaining({ id: 'focus-1000' }));
    expect(payload.transcriptionUsage).toHaveLength(1001);
    expect(payload.transcriptionUsage[1000]).toEqual(expect.objectContaining({ id: 'usage-1000' }));
    expect(payload.routineTasks).toHaveLength(1001);
    expect(payload.routineTasks[1000]).toEqual(expect.objectContaining({ id: 'routine-1000' }));
    expect(payload.routineCompletions).toHaveLength(1001);
    expect(payload.routineCompletions[1000]).toEqual(expect.objectContaining({ id: 'completion-1000' }));

    for (const [table, cursor] of [
      ['user_preferences', 'pref-0999'],
      ['focus_sessions', 'focus-0999'],
      ['transcription_usage', 'usage-0999'],
      ['routine_tasks', 'routine-0999'],
      ['routine_completions', 'completion-0999'],
    ] as const) {
      expect(keysetCursors[table]).toEqual([null, cursor]);
      expect(limits[table]).toEqual([1000, 1000]);
      expect(ranges[table]).toBeUndefined();
    }
  });

  it('buildLocalPayload should include data safety before local-mode cache is persisted', async () => {
    const injector = Injector.create({
      providers: [
        { provide: DisasterBackupService, useClass: DisasterBackupService },
        { provide: LoggerService, useValue: { category: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) } },
        { provide: AuthService, useValue: { currentUserId: vi.fn(() => null), captureAuthIdentityFence: vi.fn(() => 'fence-none') } },
        { provide: ThemeService, useValue: { theme: signal('forest'), colorMode: signal('dark') } },
        { provide: UiStateService, useValue: { layoutDirection: signal('ltr'), floatingWindowPref: signal('auto') } },
        { provide: PreferenceService, useValue: { autoResolveConflicts: signal(false) } },
        { provide: FocusPreferenceService, useValue: { preferences: signal({}), getPreferences: vi.fn(() => ({})) } },
        { provide: BlackBoxService, useValue: { entriesMap: signal(new Map()) } },
        { provide: ConflictStorageService, useValue: { readAllConflictEvidenceForExport: vi.fn().mockResolvedValue({ status: 'captured', entries: [] }) } },
        { provide: SupabaseClientService, useValue: { isConfigured: false, client: vi.fn(() => null) } },
        { provide: ExternalSourceLinkService, useValue: { ensureLoaded: vi.fn().mockResolvedValue(undefined), activeLinksForTask: vi.fn(() => []) } },
        { provide: ExternalSourceCacheService, useValue: { loadPendingLinks: vi.fn().mockResolvedValue([]) } },
        strictEmptyAttachmentOutboxProvider(),
      ],
    });

    const payload = await injector.get(DisasterBackupService).buildLocalPayload([createProject()], {
      autoBackupEnabled: false,
      autoBackupIntervalMs: 900000,
    });

    expect(localStorage.getItem(AUTH_CONFIG.LOCAL_MODE_CACHE_KEY)).toBeNull();
    expect(payload.coverage.includesCloudUserState).toBe(false);
    expect(payload.localState?.retryQueueCoverage).toMatchObject({
      schemaVersion: 1,
      ownerUserId: AUTH_CONFIG.LOCAL_MODE_USER_ID,
      retryQueueContainsMemoryRows: false,
      memory: {
        source: 'memory',
        status: 'unavailable',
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
      },
    });
    expect(payload.localState?.retryQueueMemoryEvidence).toMatchObject({
      source: 'memory',
      readStatus: 'unavailable',
      ownerStatus: 'unverified',
      restorable: false,
      rawJson: null,
      rawDigest: null,
      itemCount: null,
      ownerItemCount: null,
    });
    await expect(injector.get(DisasterBackupService).buildLocalPayload([createProject()], {
      autoBackupEnabled: false,
      autoBackupIntervalMs: 900000,
      requireRestorableMemoryCoverage: true,
    })).rejects.toMatchObject({
      code: RETRY_QUEUE_MEMORY_EVIDENCE_UNAVAILABLE_CODE,
      reason: 'retry-queue-memory-evidence-unavailable',
    });
    expect(payload.localState?.dataSafety).toEqual(expect.objectContaining({
      schemaVersion: '1.0.0',
      ownerUserId: AUTH_CONFIG.LOCAL_MODE_USER_ID,
      syncSnapshot: expect.any(Object),
      replayLog: expect.any(Array),
      replayPlan: expect.any(Object),
    }));
    expect(payload.localState?.dataSafety?.offlineCommandStore).toEqual(expect.any(Object));
  });

  it('reports unreadable preference evidence as partial and rejects strict recovery instead of using defaults', async () => {
    const originalGetItem = localStorage.getItem.bind(localStorage);
    const getItemSpy = vi.spyOn(localStorage, 'getItem').mockImplementation((key: string) => {
      if (key === 'nanoflow.theme'
        || key === 'nanoflow.colorMode.local'
        || key === 'focus_preferences'
        || key.includes('.autoResolveConflicts')) {
        throw new DOMException('storage denied', 'SecurityError');
      }
      return originalGetItem(key);
    });
    try {
      const service = createLocalBackupService();
      const payload = await service.buildLocalPayload([createProject()], {
        autoBackupEnabled: false,
        autoBackupIntervalMs: 900000,
      });

      expect(payload.coverage.userPreferences).toEqual({
        status: 'partial',
        local: {
          theme: 'unreadable',
          colorMode: 'unreadable',
          autoResolveConflicts: 'unreadable',
          focusPreferences: 'unreadable',
        },
        remoteFallbackFields: [],
        invalidFields: [],
        unreadableFields: ['theme', 'colorMode', 'autoResolveConflicts', 'focusPreferences'],
      });
      expect(payload.userPreferences[0]).toEqual(expect.objectContaining({
        theme: 'default',
        colorMode: 'system',
        autoResolveConflicts: true,
        focusPreferences: expect.any(Object),
      }));
      const error = await service.buildLocalPayload([createProject()], {
        autoBackupEnabled: false,
        autoBackupIntervalMs: 900000,
        requireRestorableMemoryCoverage: true,
      }).then(() => null, rejection => rejection);
      expect(isBackupPreferenceEvidenceIncompleteError(error)).toBe(true);
      expect(error).toMatchObject({
        code: BACKUP_PREFERENCE_EVIDENCE_INCOMPLETE_CODE,
        reason: 'preference-evidence-incomplete',
      });
    } finally {
      getItemSpy.mockRestore();
    }
  });

  it('readRawExportEvidence preserves owner-scoped preference raw bytes when a key is unreadable', async () => {
    localStorage.setItem(LOCAL_COLOR_MODE_STORAGE_KEY, '  "dark"  ');
    const originalGetItem = localStorage.getItem.bind(localStorage);
    const getItemSpy = vi.spyOn(localStorage, 'getItem').mockImplementation((key: string) => {
      if (key === 'nanoflow.theme' || key === 'focus_preferences') {
        throw new DOMException('storage denied', 'SecurityError');
      }
      return originalGetItem(key);
    });
    try {
      const evidence = await createLocalBackupService().readRawExportEvidence(
        () => [createProject()],
        { ownerUserId: 'user-1', authFence: 'fence-user-1' },
      );
      expect(evidence.localState.userPreferences).toMatchObject({
        schemaVersion: 1,
        source: 'browser-local-preferences',
        ownerUserId: 'user-1',
        fields: {
          theme: { storage: { storageKey: 'nanoflow.theme', readStatus: 'unreadable', raw: null } },
          colorMode: { storage: { storageKey: LOCAL_COLOR_MODE_STORAGE_KEY, readStatus: 'present', raw: '  "dark"  ' } },
        },
      });
    } finally {
      getItemSpy.mockRestore();
    }
  });

  it('rejects filtered primary evidence strictly and preserves exact raw rows through the raw exit', async () => {
    await seedPrimaryDatabase([
      [DB_CONFIG.stores.projects, { id: 'project-1', name: 'valid' }],
      [DB_CONFIG.stores.projects, { id: '', name: 'broken project' }],
      [DB_CONFIG.stores.tasks, { id: 'task-1' }],
      [DB_CONFIG.stores.connections, { id: 'connection-1' }],
      [DB_CONFIG.stores.meta, { key: 'meta' }],
      [DB_CONFIG.stores.meta, { key: 'extra-meta', raw: 'unrepresented' }],
    ]);
    const service = createLocalBackupService();

    const error = await service.buildLocalBlob([createProject()], {
      autoBackupEnabled: false,
      autoBackupIntervalMs: 900000,
    }).then(() => null, (rejected: unknown) => rejected);

    expect(error).toBeInstanceOf(PrimaryRawEvidenceRequiredError);
    expect((error as PrimaryRawEvidenceRequiredError).code).toBe(PRIMARY_RAW_EVIDENCE_REQUIRED_CODE);
    expect((error as PrimaryRawEvidenceRequiredError).assessment.invalidEntityRowCounts)
      .toMatchObject({ [DB_CONFIG.stores.projects]: 1 });
    expect((error as PrimaryRawEvidenceRequiredError).assessment.unexpectedMetaRowCount).toBe(2);

    const raw = await service.readRawExportEvidence(
      () => [createProject()],
      { ownerUserId: 'user-1', authFence: 'fence-user-1' },
    );
    const primary = raw.localState.primaryStoreEvidence;
    expect(primary).toMatchObject({ restorable: false, deviceScoped: true, ownerProven: false });
    expect(primary?.stores.find(store => store.name === DB_CONFIG.stores.projects)?.rows)
      .toContainEqual({ physicalKey: '', physicalKeyKind: 'string', value: { id: '', name: 'broken project' } });
    expect(primary?.stores.find(store => store.name === DB_CONFIG.stores.meta)?.rows).toEqual([
      { physicalKey: 'extra-meta', physicalKeyKind: 'string', value: { key: 'extra-meta', raw: 'unrepresented' } },
      { physicalKey: 'meta', physicalKeyKind: 'string', value: { key: 'meta' } },
    ]);
  });

  it('returns explicit partial companion coverage while retaining a foreign primary cursor row', async () => {
    await seedPrimaryDatabase([
      [DB_CONFIG.stores.syncCursors, {
        key: 'project:user-1:project-1',
        scope: 'task',
        userId: 'user-2',
        projectId: 'project-1',
        cursor: { updatedAt: '2026-03-11T00:00:00.000Z', entityType: 'task', id: 'task-9' },
        committedAt: '2026-03-11T00:00:01.000Z',
      }],
    ]);

    const raw = await createLocalBackupService().readRawExportEvidence(
      () => [createProject()],
      { ownerUserId: 'user-1', authFence: 'fence-user-1' },
    );

    expect(raw.localState.partialEvidence?.reasonCodes).toEqual(
      expect.arrayContaining(['owner-scoped-evidence-unverified', 'companion-owner-mismatch']),
    );
    expect(raw.localState.coverage).toMatchObject({
      cursorStoreRead: false,
      cursors: { missingProjectIds: ['project-1'] },
    });
    expect(raw.localState.primaryStoreEvidence).toMatchObject({
      restorable: false,
      deviceScoped: true,
      ownerProven: false,
    });
    const cursorStore = raw.localState.primaryStoreEvidence?.stores
      .find(store => store.name === DB_CONFIG.stores.syncCursors);
    expect(cursorStore?.rows).toEqual([expect.objectContaining({
      physicalKey: 'project:user-1:project-1',
      value: expect.objectContaining({ userId: 'user-2' }),
    })]);
  });

  it('rejects raw export when the owner changes while primary evidence is being read', async () => {
    await seedPrimaryDatabase([[DB_CONFIG.stores.projects, { id: 'project-1' }]]);
    let ownerUserId = 'user-1';
    const service = createLocalBackupService([], undefined, undefined, () => ownerUserId);
    const originalOpenCursor = IDBObjectStore.prototype.openCursor;
    vi.spyOn(IDBObjectStore.prototype, 'openCursor').mockImplementation(function (this: IDBObjectStore) {
      const request = originalOpenCursor.call(this);
      ownerUserId = 'user-2';
      return request;
    });

    await expect(service.readRawExportEvidence(
      () => [createProject()],
      { ownerUserId: 'user-1', authFence: 'fence-user-1' },
    )).rejects.toThrow(/owner changed/i);
  });

  it('rejects strict export when captured physical entities are missing from the authoritative projection', async () => {
    await seedPrimaryDatabase([
      [DB_CONFIG.stores.projects, { id: 'project-1', name: 'physical project' }],
      [DB_CONFIG.stores.tasks, { id: 'task-1', content: 'physical task', projectId: 'project-1' }],
      [DB_CONFIG.stores.connections, {
        id: 'conn-1', source: 'task-1', target: 'task-1', projectId: 'project-1',
      }],
    ]);
    const before = await readPrimaryRawEvidence();
    const projected = { ...createProject(), id: 'project-extra', tasks: [], connections: [] };
    const service = createLocalBackupService();

    const error = await service.buildLocalBlob([projected], {
      autoBackupEnabled: false,
      autoBackupIntervalMs: 900000,
    }).then(() => null, (rejected: unknown) => rejected);

    expect(error).toBeInstanceOf(PrimaryRawEvidenceRequiredError);
    expect((error as PrimaryRawEvidenceRequiredError).assessment.reasons).toEqual(
      expect.arrayContaining([
        'projection-missing-projects:1',
        'projection-missing-tasks:1',
        'projection-missing-connections:1',
      ]),
    );
    expect((await readPrimaryRawEvidence()).stores).toEqual(before.stores);

    const raw = await service.readRawExportEvidence(
      () => [projected],
      { ownerUserId: 'user-1', authFence: 'fence-user-1' },
    );
    expect(raw.localState.primaryStoreEvidence?.stores
      .find(store => store.name === DB_CONFIG.stores.projects)?.rows)
      .toContainEqual(expect.objectContaining({
        physicalKey: 'project-1',
        value: expect.objectContaining({ id: 'project-1' }),
      }));
  });

  it('rejects duplicate projection project IDs even when the physical database is missing', async () => {
    const original = createProject();
    const projection = [
      original,
      { ...createProject(), name: 'duplicate project', tasks: [], connections: [] },
    ];
    const service = createLocalBackupService();

    const error = await service.buildLocalBlob(projection, {
      autoBackupEnabled: false,
      autoBackupIntervalMs: 900000,
    }).then(() => null, (rejected: unknown) => rejected);

    expect(error).toBeInstanceOf(PrimaryRawEvidenceRequiredError);
    expect((error as PrimaryRawEvidenceRequiredError).assessment.reasons).toEqual(
      expect.arrayContaining(['projection-duplicate-project-ids:1']),
    );
    const raw = await service.readRawExportEvidence(
      () => projection,
      { ownerUserId: 'user-1', authFence: 'fence-user-1' },
    );
    expect(raw.source.projects.map(project => project['id'])).toEqual(['project-1', 'project-1']);
  });

  it('rejects duplicate task and connection IDs across projects and preserves raw projection and physical rows', async () => {
    await seedPrimaryDatabase([
      [DB_CONFIG.stores.projects, { id: 'project-1' }],
      [DB_CONFIG.stores.projects, { id: 'project-2' }],
      [DB_CONFIG.stores.tasks, { id: 'task-1', projectId: 'project-1' }],
      [DB_CONFIG.stores.connections, {
        id: 'conn-1', source: 'task-1', target: 'task-1', projectId: 'project-1',
      }],
    ]);
    const before = await readPrimaryRawEvidence();
    const projectOne = createProject();
    projectOne.tasks.push({ ...projectOne.tasks[0] });
    const projectTwo = {
      ...createProject(),
      id: 'project-2',
      name: 'second project',
      tasks: [{ ...projectOne.tasks[0] }],
      connections: [{ ...projectOne.connections[0] }],
    };
    const extra = {
      ...createProject(),
      id: 'project-extra',
      name: 'extra project',
      tasks: [{ ...projectOne.tasks[0], id: 'task-extra' }],
      connections: [{ ...projectOne.connections[0], id: 'conn-extra' }],
    };
    const projection = [projectOne, projectTwo, extra];
    const service = createLocalBackupService();

    const error = await service.buildLocalBlob(projection, {
      autoBackupEnabled: false,
      autoBackupIntervalMs: 900000,
    }).then(() => null, (rejected: unknown) => rejected);

    expect(error).toBeInstanceOf(PrimaryRawEvidenceRequiredError);
    expect((error as PrimaryRawEvidenceRequiredError).assessment.reasons).toEqual(
      expect.arrayContaining([
        'projection-duplicate-task-ids:1',
        'projection-duplicate-connection-ids:1',
      ]),
    );
    expect((await readPrimaryRawEvidence()).stores).toEqual(before.stores);

    const raw = await service.readRawExportEvidence(
      () => projection,
      { ownerUserId: 'user-1', authFence: 'fence-user-1' },
    );
    const rawProjects = raw.source.projects as Array<{ id?: unknown; tasks?: unknown[] }>;
    expect(rawProjects.map(project => project.id)).toEqual(['project-1', 'project-2', 'project-extra']);
    expect(rawProjects[0]?.tasks).toHaveLength(2);
    expect(rawProjects[1]?.tasks).toHaveLength(1);
    expect(raw.localState.primaryStoreEvidence?.stores
      .find(store => store.name === DB_CONFIG.stores.tasks)?.rows)
      .toContainEqual(expect.objectContaining({
        physicalKey: 'task-1',
        value: expect.objectContaining({ projectId: 'project-1' }),
      }));
  });

  it('rejects projection mutation during deferred primary evidence so the gate and payload stay on one captured snapshot', async () => {
    await seedPrimaryDatabase([
      [DB_CONFIG.stores.projects, { id: 'project-1' }],
      [DB_CONFIG.stores.projects, { id: 'project-2' }],
      [DB_CONFIG.stores.tasks, { id: 'task-2', projectId: 'project-2' }],
      [DB_CONFIG.stores.connections, {
        id: 'conn-2', source: 'task-2', target: 'task-2', projectId: 'project-2',
      }],
    ]);
    const originalProjection: Array<ReturnType<typeof createProject>> = [
      { ...createProject(), tasks: [], connections: [] },
    ];
    const lateProject = {
      ...createProject(),
      id: 'project-2',
      tasks: [{ ...createProject().tasks[0], id: 'task-2' }],
      connections: [{ ...createProject().connections[0], id: 'conn-2' }],
    };
    let mutated = false;
    const originalOpenCursor = IDBObjectStore.prototype.openCursor;
    const cursorSpy = vi.spyOn(IDBObjectStore.prototype, 'openCursor').mockImplementation(function (this: IDBObjectStore) {
      const request = originalOpenCursor.call(this);
      if (!mutated && this.name === DB_CONFIG.stores.tasks) {
        mutated = true;
        originalProjection.push(lateProject);
      }
      return request;
    });

    let error: unknown;
    try {
      error = await createLocalBackupService().buildLocalBlob(originalProjection, {
        autoBackupEnabled: false,
        autoBackupIntervalMs: 900000,
      }).then(() => null, (rejected: unknown) => rejected);
    } finally {
      cursorSpy.mockRestore();
    }

    expect(mutated).toBe(true);
    expect(originalProjection).toHaveLength(2);
    expect(error).toBeInstanceOf(PrimaryRawEvidenceRequiredError);
    expect((error as PrimaryRawEvidenceRequiredError).assessment.reasons).toEqual(
      expect.arrayContaining([
        'projection-missing-projects:1',
        'projection-missing-tasks:1',
        'projection-missing-connections:1',
      ]),
    );
  });

  it('keeps strict export complete for newer, extra-memory, soft-deleted, and legacy projectId-less physical rows', async () => {
    await seedPrimaryDatabase([
      [DB_CONFIG.stores.projects, { id: 'project-1', name: 'older physical project' }],
      [DB_CONFIG.stores.tasks, {
        id: 'task-1', content: 'older physical task', deletedAt: '2026-12-16T00:00:00.000Z',
      }],
      [DB_CONFIG.stores.connections, {
        id: 'conn-1', source: 'task-1', target: 'task-1', title: 'older physical connection',
        deletedAt: '2026-12-16T00:00:00.000Z',
      }],
    ]);
    const before = await readPrimaryRawEvidence();
    const current = createProject();
    current.name = 'newer memory project';
    current.tasks[0].content = 'newer memory task';
    current.tasks[0].deletedAt = '2026-12-16T00:00:00.000Z';
    current.connections[0].title = 'newer memory connection';
    current.connections[0].deletedAt = '2026-12-16T00:00:00.000Z';
    const extra = {
      ...createProject(),
      id: 'project-extra',
      name: 'extra memory project',
      tasks: [{ ...current.tasks[0], id: 'task-extra', content: 'extra memory task' }],
      connections: [{ ...current.connections[0], id: 'conn-extra', title: 'extra memory connection' }],
    };

    const { payload } = await createLocalBackupService().buildLocalBlob([current, extra], {
      autoBackupEnabled: false,
      autoBackupIntervalMs: 900000,
    });

    expect(payload.projects.map(project => project.id)).toEqual(['project-1', 'project-extra']);
    expect(payload.tasks.find(item => item.id === 'task-1')?.content).toBe('newer memory task');
    expect(payload.tasks.find(item => item.id === 'task-extra')?.content).toBe('extra memory task');
    expect(payload.connections.find(item => item.id === 'conn-1')?.title).toBe('newer memory connection');
    expect(payload.connections.find(item => item.id === 'conn-extra')?.title).toBe('extra memory connection');
    expect((await readPrimaryRawEvidence()).stores).toEqual(before.stores);
  });

  it('rejects cross-project foreign assignment even when the entity ID exists in memory', async () => {
    await seedPrimaryDatabase([
      [DB_CONFIG.stores.projects, { id: 'project-1' }],
      [DB_CONFIG.stores.projects, { id: 'project-2' }],
      [DB_CONFIG.stores.tasks, { id: 'task-1', projectId: 'project-1' }],
      [DB_CONFIG.stores.connections, {
        id: 'conn-1', source: 'task-1', target: 'task-1', projectId: 'project-1',
      }],
    ]);
    const before = await readPrimaryRawEvidence();
    const projectOne = { ...createProject(), tasks: [], connections: [] };
    const projectTwo = { ...createProject(), id: 'project-2' };

    const error = await createLocalBackupService().buildLocalBlob([projectOne, projectTwo], {
      autoBackupEnabled: false,
      autoBackupIntervalMs: 900000,
    }).then(() => null, (rejected: unknown) => rejected);

    expect(error).toBeInstanceOf(PrimaryRawEvidenceRequiredError);
    expect((error as PrimaryRawEvidenceRequiredError).assessment.reasons).toEqual(
      expect.arrayContaining([
        'projection-task-project-mismatch:1',
        'projection-connection-project-mismatch:1',
      ]),
    );
    expect((await readPrimaryRawEvidence()).stores).toEqual(before.stores);
  });

  it('keeps foreign physical owners fail-closed before projection coverage', async () => {
    await seedPrimaryDatabase([
      [DB_CONFIG.stores.projects, { id: 'project-1', ownerUserId: 'user-2' }],
    ]);
    const projected = { ...createProject(), tasks: [], connections: [] };

    const error = await createLocalBackupService().buildLocalBlob([projected], {
      autoBackupEnabled: false,
      autoBackupIntervalMs: 900000,
    }).then(() => null, (rejected: unknown) => rejected);

    expect(error).toBeInstanceOf(PrimaryRawEvidenceRequiredError);
    expect((error as PrimaryRawEvidenceRequiredError).assessment).toMatchObject({
      entityOwnerMismatchRowCounts: { projects: 1, tasks: 0, connections: 0 },
    });
  });

  it('buildLocalPayload should export the current owner dock snapshot', async () => {
    const snapshot = {
      savedAt: '2026-11-05T00:00:00.000Z',
      session: { mainTaskId: 'task-1' },
    };
    const rawSnapshot = JSON.stringify(snapshot);
    localStorage.setItem('nanoflow.dock-snapshot.v3.user-1', rawSnapshot);

    const payload = await createLocalBackupService().buildLocalPayload([createProject()], {
      autoBackupEnabled: false,
      autoBackupIntervalMs: 900000,
    });

    expect(payload.localState?.dockSnapshot).toEqual(expect.objectContaining({
      localStorage: rawSnapshot,
    }));
  });

  it('exports current-owner external source links and excludes foreign-owner links', async () => {
    const currentOwnerLink: ExternalSourceLink = {
      id: '33333333-3333-4333-8333-333333333333',
      taskId: 'task-1',
      sourceType: 'siyuan-block',
      targetId: '20261106000000-ownerA',
      uri: 'siyuan://blocks/20261106000000-ownerA',
      label: 'current owner link',
      sortOrder: 0,
      deletedAt: null,
      createdAt: '2026-11-06T00:00:00.000Z',
      updatedAt: '2026-11-06T00:00:00.000Z',
    };
    const foreignOwnerLink: ExternalSourceLink = {
      ...currentOwnerLink,
      id: '44444444-4444-4444-8444-444444444444',
      targetId: '20261106000000-ownerB',
      uri: 'siyuan://blocks/20261106000000-ownerB',
      label: 'foreign owner link',
    };
    const storedLinks = [
      { ownerUserId: 'user-1', link: currentOwnerLink },
      { ownerUserId: 'user-2', link: foreignOwnerLink },
    ];
    let linksLoaded = false;
    const ensureLoaded = vi.fn(async () => { linksLoaded = true; });
    const activeLinksForTask = vi.fn((taskId: string) => linksLoaded
      ? storedLinks
        .filter(entry => entry.ownerUserId === 'user-1' && entry.link.taskId === taskId)
        .map(entry => entry.link)
      : []);

    const payload = await createLocalBackupService([], activeLinksForTask, ensureLoaded)
      .buildLocalPayload([createProject()], {
        autoBackupEnabled: false,
        autoBackupIntervalMs: 900000,
      });

    const exportedLinks = payload.tasks.find(task => task.id === 'task-1')?.externalSourceLinks;
    expect(ensureLoaded).toHaveBeenCalledOnce();
    expect(activeLinksForTask).toHaveBeenCalledWith('task-1');
    expect(exportedLinks?.map(link => link.id)).toEqual([currentOwnerLink.id]);
    expect(exportedLinks?.some(link => link.id === foreignOwnerLink.id)).toBe(false);
  });

  it('buildLocalBlob exports complete offline conflict evidence through the legacy backup entry point', async () => {
    const store = createOfflineCommandStore();
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    const base = { ownerUserId: 'user-1', installationId: 'installation-1', deviceId: 'device-1', entityType: 'task' as const, entityId: 'task-backup-evidence', command: 'task.update' as const, intent: { fields: ['content'] }, normalizedResultPatch: { content: 'base' }, nowMs: 1_000 };
    await coordinator.commit({ command: { ...base, operationId: 'backup-losing', normalizedResultPatch: { content: 'losing' }, logicalClock: { physicalMs: 10, logical: 0 } }, initialProjection: { content: 'base' } });
    await coordinator.commit({ command: { ...base, operationId: 'backup-winning', normalizedResultPatch: { content: 'winning' }, logicalClock: { physicalMs: 20, logical: 0 } }, initialProjection: { content: 'base' } });
    const { payload } = await createLocalBackupService().buildLocalBlob([createProject()], { autoBackupEnabled: false, autoBackupIntervalMs: 900000 });
    const evidence = (payload.localState as { dataSafety?: { offlineCommandStore?: { conflictEvidence?: Array<Record<string, unknown>> } } } | undefined)?.dataSafety?.offlineCommandStore?.conflictEvidence;
    expect(evidence).toHaveLength(1);
    expect(evidence?.[0]).toMatchObject({ losingOperationId: 'backup-losing', winningOperationId: 'backup-winning', evidence: { losingValue: 'losing', winningValue: 'winning' } });
  });

  it('retains frozen queue replay evidence when a storage retry remains blocked', async () => {
    // Companion coverage for owner scoped queue persistence used by recovery barriers.
    resetActionQueueServiceMocks();
    const destroyRef = createMockDestroyRef();
    const injector = createActionQueueServiceTestInjector(signal<string | null>('user-1'), destroyRef.destroyRef);
    const queue = runInInjectionContext(injector, () => injector.get(ActionQueueService));
    const project = createProject();
    const action: QueuedAction = { id: crypto.randomUUID(), operationId: crypto.randomUUID(),
      type: 'update', entityType: 'project', entityId: project.id,
      payload: { project, sourceUserId: 'user-1' }, timestamp: 1, retryCount: 0, syncState: 'held' };
    const key = `${LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY}.user-1`;
    try {
      localStorage.setItem(key, JSON.stringify([action]));
      await queue.reloadFromStorageForCurrentOwner();
      queue.storage.queueFrozen.set(true); queue.storage.storageFailure.set(true);
      vi.spyOn(queue.storage, 'saveQueueToStorage').mockRejectedValueOnce(new Error('storage-blocked'));
      expect(await queue.retryFrozenStorage()).toBe(false);
      const { blob } = await createLocalBackupService().buildLocalBlob([project], {
        autoBackupEnabled: false, autoBackupIntervalMs: 0,
      });
      const exported = JSON.parse(await blob.text()) as BackupData;
      expect(exported.localState?.actionQueue).toEqual([action]);
      expect(localStorage.getItem(key)).toBe(JSON.stringify([action]));
      expect(queue.queueFrozen()).toBe(true);
    } finally { queue.reset(); destroyRef.destroy(); resetActionQueueServiceMocks(); }
  });

  it('exports acknowledged and pending handoff evidence with exact retirement identity', async () => {
    const localProject = createProject();
    const conflict = { projectId: localProject.id, ownerUserId: 'user-1', localProject,
      localVersion: 1, conflictedAt: '2026-12-03T00:00:00.000Z', reason: 'version_mismatch', acknowledged: true,
      deferredConflictSnapshots: [{ localProject: { ...localProject, name: 'Late unsent edit' },
        localVersion: 2, conflictedAt: '2026-12-03T00:01:00.000Z' }],
      historicalConflictSnapshots: [{ localProject: { ...localProject, name: 'Earlier retained edit' },
        localVersion: 1, conflictedAt: '2026-12-03T00:00:30.000Z' }],
      decisionGeneration: 'decision-after-stale-receipt',
      remoteProject: { ...localProject, name: 'Remote retained version' },
      fieldConflicts: [{ entityType: 'project', entityId: localProject.id, field: 'name',
        localValue: 'Local retained version', remoteValue: 'Remote retained version',
        localTruncated: false, remoteTruncated: false }],
      retiredLocalHandoffs: [{ ownerUserId: 'user-1', projectId: localProject.id,
        actionId: 'retired-action', operationId: 'retired-operation', payloadDigest: 'payload',
        conflictFingerprint: 'fingerprint', reservationId: 'reservation' }],
    };
    const { blob } = await createLocalBackupService([], undefined, undefined, undefined, [conflict])
      .buildLocalBlob([localProject], { autoBackupEnabled: false, autoBackupIntervalMs: 900000 });
    const exported = JSON.parse(await blob.text()) as BackupData;
    expect(exported.localState?.conflicts).toEqual([conflict]);
    expect(JSON.stringify(exported)).toContain('Late unsent edit');
    expect(JSON.stringify(exported)).toContain('Earlier retained edit');
    expect(JSON.stringify(exported)).toContain('retired-operation');
    expect(JSON.stringify(exported)).toContain('decision-after-stale-receipt');
    expect(JSON.stringify(exported)).toContain('Remote retained version');
    expect(exported.localState?.conflicts?.[0]).toEqual(expect.objectContaining({
      fieldConflicts: conflict.fieldConflicts, decisionGeneration: conflict.decisionGeneration,
    }));
  });

  it('buildLocalBlob preserves task replay identity candidate evidence inside the dead letter', async () => {
    const taskId = '77777777-7777-4777-8777-777777777771';
    const candidate = {
      id: 'retry-candidate-backup', type: 'task', operation: 'upsert',
      operationId: '00000000-0000-4000-8000-000000000911',
      projectId: 'project-1', sourceUserId: 'user-1', retryCount: 2, createdAt: 1,
      writeIntent: 'task_full_upsert',
      data: {
        id: taskId, displayId: 'T-1', title: 'Retry candidate', content: 'candidate body retained',
        stage: 0, parentId: null, order: 0, rank: 1, status: 'active' as const, x: 0, y: 0,
        createdDate: '2026-12-16T00:00:00.000Z', updatedAt: '2026-12-16T00:01:00.000Z',
        deletedAt: null,
      },
    };
    const error = buildTaskReplayIdentityConflictError({
      actionId: '88888888-8888-4888-8888-888888888881',
      operationId: '00000000-0000-4000-8000-000000000912',
      taskId, projectId: 'project-1', sourceUserId: 'user-1', actionType: 'task:update',
      conflictKind: 'retry-identity-mismatch', retryCandidates: [candidate],
      capturedAt: '2026-12-16T00:02:00.000Z',
    });
    const deadLetter: DeadLetterItem = {
      action: {
        id: '88888888-8888-4888-8888-888888888881',
        operationId: '00000000-0000-4000-8000-000000000912',
        type: 'update', entityType: 'task', entityId: taskId,
        payload: {
          task: { ...candidate.data, title: 'Failed action', content: 'failed action body retained' },
          projectId: 'project-1', sourceUserId: 'user-1', writeIntent: 'task_full_upsert',
        },
        timestamp: 1, retryCount: 2, syncState: 'dead_letter', errorType: 'business',
        lastError: `${error.code} | ${error.message}`,
      },
      failedAt: '2026-12-16T00:03:00.000Z', reason: 'business',
    };
    localStorage.setItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.user-1`, JSON.stringify([deadLetter]));

    const { payload, blob } = await createLocalBackupService().buildLocalBlob([createProject()], {
      autoBackupEnabled: false, autoBackupIntervalMs: 900000,
    });
    const text = await blob.text();
    const decoded = decodeURIComponent(text);
    expect(text).toContain('__NANOFLOW_TASK_REPLAY_IDENTITY_EVIDENCE_V1__:');
    expect(decoded).toContain('candidate body retained');
    expect(text).toContain('retry-candidate-backup');
    expect(payload.localState?.deadLetters).toEqual([deadLetter]);
  });

  it('buildLocalBlob preserves ActionQueue replay identity and dead letters', async () => {
    const actionQueue: QueuedAction[] = [{
      id: '88888888-8888-4888-8888-888888888888',
      operationId: '99999999-9999-4999-8999-999999999999',
      type: 'update',
      entityType: 'task',
      entityId: '77777777-7777-4777-8777-777777777777',
      payload: {
        task: {
          id: '77777777-7777-4777-8777-777777777777',
          title: 'Restored task',
          content: 'preserve for replay',
          stage: 1,
          parentId: null,
          order: 0,
          rank: 500,
          status: 'active',
          x: 0,
          y: 0,
          createdDate: '2026-06-18T00:00:00.000Z',
          displayId: '1',
        },
        projectId: 'project-1',
      },
      timestamp: 1,
      retryCount: 0,
    }];
    const deadLetters: DeadLetterItem[] = [{
      action: actionQueue[0],
      failedAt: '2026-06-18T00:00:00.000Z',
      reason: 'sync failure',
    }];
    const ownerStorage = createActionQueueOwnerStorageService();
    expect(ownerStorage.refreshQueueMirrorForOwnerAfterRestore('user-1', actionQueue)).toBe(true);
    localStorage.setItem('nanoflow.dead-letter-queue.user-1', JSON.stringify(deadLetters));

    const { payload, blob } = await createLocalBackupService().buildLocalBlob([createProject()], {
      autoBackupEnabled: false,
      autoBackupIntervalMs: 900000,
    });
    const serialized = JSON.parse(await blob.text()) as {
      localState?: { actionQueue?: unknown; deadLetters?: unknown[] };
    };
    const exportedActions = payload.localState?.actionQueue;

    expect(Array.isArray(exportedActions)).toBe(true);
    if (!Array.isArray(exportedActions)) throw new Error('exported ActionQueue was not an array');
    expect(exportedActions).toHaveLength(1);
    expect(exportedActions[0]).toMatchObject({
      id: '88888888-8888-4888-8888-888888888888',
      operationId: '99999999-9999-4999-8999-999999999999',
      payload: { task: { content: 'preserve for replay' } },
    });
    expect(payload.localState?.deadLetters).toEqual(deadLetters);
    expect(serialized.localState?.actionQueue).toEqual(payload.localState?.actionQueue);
    expect(serialized.localState?.deadLetters).toEqual(deadLetters);
  });

  it('preserves a scoped-parked ordinary RetryQueue replay across unrelated settlement and active snapshots', async () => {
    const owner = 'user-1';
    const parkedId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const parkedTaskId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const parkedOperationId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const unrelatedId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const unrelatedTaskId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const baseUpdatedAt = '2026-12-12T00:00:05.000Z';
    const createdAt = Date.now() - 1000;
    const parked: RetryQueueItem = {
      id: parkedId,
      type: 'task',
      operation: 'delete',
      data: { id: parkedTaskId, baseUpdatedAt },
      projectId: 'project-parked',
      retryCount: 2,
      createdAt,
      sourceUserId: owner,
      operationId: parkedOperationId,
      lastFailure: {
        errorType: 'TimeoutError',
        message: 'remote outcome unknown',
        recordedAt: createdAt + 1,
        remoteOutcome: 'unknown',
      },
    };
    const unrelated: RetryQueueItem = {
      ...parked,
      id: unrelatedId,
      projectId: 'project-unrelated',
      data: { id: unrelatedTaskId, baseUpdatedAt },
      retryCount: 1,
      operationId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    };
    const key = 'nanoflow.retry-queue';
    localStorage.setItem(key, JSON.stringify({ version: 1, items: [parked, unrelated] }));

    const service = createLocalBackupService();
    const first = await service.buildLocalBlob([createProject()], {
      autoBackupEnabled: false, autoBackupIntervalMs: 900000,
    });
    const firstItems = first.payload.localState?.retryQueue as RetryQueueItem[];
    expect(firstItems).toHaveLength(2);
    const firstParked = firstItems.find(item => item.id === parkedId);
    expect(firstParked).toEqual(JSON.parse(JSON.stringify(parked)));
    expect((JSON.parse(await first.blob.text()) as BackupData).localState?.retryQueue)
      .toEqual(first.payload.localState?.retryQueue);

    // Unrelated replay settlement removes only its durable row; the parked record stays byte-equivalent.
    localStorage.setItem(key, JSON.stringify({ version: 1, items: [parked] }));
    const settledItems = (JSON.parse(localStorage.getItem(key) ?? '') as { items: RetryQueueItem[] }).items;
    expect(settledItems).toEqual([JSON.parse(JSON.stringify(parked))]);

    // Active snapshots before/after settlement must export the same parked record.
    const second = await service.buildLocalBlob([createProject()], {
      autoBackupEnabled: false, autoBackupIntervalMs: 900000,
    });
    const secondItems = second.payload.localState?.retryQueue as RetryQueueItem[];
    expect(secondItems).toEqual([JSON.parse(JSON.stringify(parked))]);
    expect(secondItems[0]).toEqual(firstParked);
    expect((JSON.parse(await second.blob.text()) as BackupData).localState?.retryQueue)
      .toEqual(secondItems);

    // Restore must preserve the original payload, IDs, CAS baseline and retry metadata.
    const harness = createRetryQueueServiceSpecHarness({ clearLocalStorage: false });
    harness.authServiceMock.currentUserId.mockReturnValue(owner);
    try {
      const restoredCount = await (harness.service as unknown as {
        restoreFromBackupItems(
          items: unknown[],
          ownerUserId: string,
          policy: { validationNow: number; terminalEvidence: 'forbid' },
        ): Promise<number>;
      }).restoreFromBackupItems(secondItems, owner, {
        validationNow: Date.now(),
        terminalEvidence: 'forbid',
      });
      expect(restoredCount).toBe(1);
      expect(harness.service.getItems()).toEqual([JSON.parse(JSON.stringify(parked))]);
      expect(harness.service.getItems()[0]).toMatchObject({
        id: parkedId,
        operationId: parkedOperationId,
        retryCount: 2,
        data: { id: parkedTaskId, baseUpdatedAt },
      });
    } finally {
      await harness.teardown();
      resetRetryQueueServiceSpecEnvironment();
    }
  });
  it('keeps an ActionQueue supersession reservation on the exported RetryQueue row', async () => {
    const owner = 'user-1';
    const itemId = '11111111-1111-4111-8111-111111111111';
    const taskId = '22222222-2222-4222-8222-222222222222';
    const operationId = '33333333-3333-4333-8333-333333333333';
    const createdAt = Date.now() - 500;
    const reservation: RetryQueueSupersessionReservation = {
      token: 'reservation-token-1',
      ownerUserId: owner,
      entityType: 'task',
      entityId: taskId,
      actionId: '55555555-5555-4555-8555-555555555555',
      actionOperationId: '44444444-4444-4444-8444-444444444444',
      retryItems: [{ id: itemId, operationId }],
    };
    const reserved: RetryQueueItem = {
      id: itemId,
      type: 'task',
      operation: 'upsert',
      data: { id: taskId, content: 'reserved payload', updatedAt: '2026-12-12T00:00:00.000Z' } as RetryQueueItem['data'],
      projectId: 'project-aqs',
      retryCount: 0,
      createdAt,
      sourceUserId: owner,
      operationId,
      actionQueueSupersessions: [reservation],
    };
    localStorage.setItem('nanoflow.retry-queue', JSON.stringify({ version: 1, items: [reserved] }));

    const { payload, blob } = await createLocalBackupService().buildLocalBlob([createProject()], {
      autoBackupEnabled: false, autoBackupIntervalMs: 0,
    });
    const exported = payload.localState?.retryQueue as RetryQueueItem[];
    expect(exported).toHaveLength(1);
    expect(exported[0].operationId).toBe(operationId);
    expect(exported[0].actionQueueSupersessions).toEqual([reservation]);

    // Exportability: the serialized package keeps the same reservation instead of dropping the field.
    const serialized = JSON.parse(await blob.text()) as BackupData;
    expect(serialized.localState?.retryQueue).toEqual(exported);
    expect((serialized.localState?.retryQueue as RetryQueueItem[])[0].actionQueueSupersessions)
      .toEqual([reservation]);
  });

  it('safety package retains review-only evidence without replaying or consuming it', async () => {
    const key = 'nanoflow.retry-queue.legacy-review.user-1';
    const review = [{
      ownerUserId: 'user-1', reason: 'stale task payload requires review',
      quarantinedAt: '2026-12-02T00:00:00.000Z',
      item: { id: 'review-1', operationId: 'review-operation-1', sourceUserId: 'user-1',
        type: 'task', operation: 'upsert', retryCount: 3, createdAt: 1796169600000,
        data: { id: 'review-task-1', content: 'retain original local content' } },
    }];
    const original = JSON.stringify(review);
    localStorage.setItem(key, original);
    const { payload, blob } = await createLocalBackupService().buildLocalBlob([createProject()], {
      autoBackupEnabled: false, autoBackupIntervalMs: 0,
    });
    expect(payload.localState?.legacyRetryReview).toEqual(review);
    expect((JSON.parse(await blob.text()) as BackupData).localState?.legacyRetryReview).toEqual(review);
    expect(localStorage.getItem(key)).toBe(original);
  });

  it('roundtrips two Focus source representations and superseded attempts through full disaster export and restore', async () => {
    const owner = 'user-1'; const source = createArchiveRoundtripHarness(owner);
    let restored: ReturnType<typeof createArchiveRoundtripHarness> | undefined;
    const original = focusConflictItem(owner, 'full-package');
    original.action.id = crypto.randomUUID(); original.action.operationId = crypto.randomUUID();
    const payload = original.action.payload as FocusSessionPayload;
    const firstEntry = normalizeDockSnapshotEntry({ raw: { taskId: 'task-1', title: 'First' }, muteWaitTone: false });
    const secondEntry = normalizeDockSnapshotEntry({ raw: { taskId: 'task-2', title: 'Second' }, muteWaitTone: false });
    if (!firstEntry || !secondEntry) throw new Error('expected test dock entries');
    payload.record.snapshot.entries = [firstEntry, secondEntry];
    const entries = payload.record.snapshot.entries as unknown as Array<Record<string, unknown>>;
    entries[0]!.manualOrder = undefined;
    entries[0]!.inlineArchiveStatus = undefined;
    entries[1]!.manualOrder = undefined;
    const omitted = JSON.parse(JSON.stringify(original)) as DeadLetterItem;
    const attempt = structuredClone(original);
    attempt.action.id = crypto.randomUUID();
    attempt.action.operationId = legacyFocusConflictReplacementOperationId(original.action.operationId);
    attempt.reason = buildFocusConflictSupersededAttemptReason(original);
    const unrelated = focusConflictItem(owner, 'full-package-unrelated');
    unrelated.action.id = crypto.randomUUID(); unrelated.action.operationId = crypto.randomUUID();
    try {
      await source.backup.backupDeadLetters([original, omitted], owner);
      const fixtureDb = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('nanoflow-queue-backup', 1);
        request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
      });
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = fixtureDb.transaction('queue-backup', 'readwrite');
          tx.objectStore('queue-backup').put({ id: source.backup.getDeadLetterBackupRecordId(owner),
            ownerUserId: owner, deadLetters: [original, omitted], savedAt: 'legacy-raw' });
          tx.oncomplete = () => resolve(); tx.onabort = tx.onerror = () => reject(tx.error);
        });
      } finally { fixtureDb.close(); }
      // Existing duplicate originals must not block preservation of unrelated attempts or evidence.
      expect(await source.backup.appendDeadLettersStrictly([attempt, unrelated], owner)).toHaveLength(4);
      expect((await source.backup.restoreDeadLetters(owner))?.slice(0, 2)).toEqual([original, omitted]);
      expect(await source.backup.archiveFocusConflict(owner, original, focusRemoteEvidence(omitted),
        () => true, undefined, [attempt])).toMatchObject({ status: 'archived' });
      const { blob } = await createLocalBackupService().buildLocalBlob([createProject()], {
        autoBackupEnabled: false, autoBackupIntervalMs: 900000,
      });
      const backup = JSON.parse(await blob.text()) as BackupData;
      const archive = backup.localState?.focusConflictArchives as FocusConflictArchiveRecord;
      expect(archive.supersededAttempts?.[0].item).toEqual(JSON.parse(JSON.stringify(attempt)));
      expect(archive.supersededAttempts?.[0].sourceObservations).toHaveLength(1);
      expect(archive.archives[0].item).toEqual(omitted);
      const sourceObservations = (archive.archives[0].sourceObservations ?? [])
        .map(observation => decodeFocusConflictSourceObservation(observation));
      expect(sourceObservations).toHaveLength(2);
      expect(sourceObservations.every(item => item !== null)).toBe(true);
      expect(sourceObservations.map(item => canonicalizePersistedValue(item)).sort())
        .toEqual([canonicalizePersistedValue(original), canonicalizePersistedValue(omitted)].sort());
      await expect(decodeFocusConflictArchiveRecord(archive, owner)).resolves.toEqual(archive);
      expect(backup.localState?.deadLetters).toEqual([unrelated]);
      expect(JSON.stringify(backup.localState?.dataSafety?.replayPlan.steps))
        .not.toContain(attempt.action.operationId);
      source.storage.reset(); localStorage.clear();
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase('nanoflow-queue-backup');
        request.onsuccess = () => resolve(); request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error('queue backup fixture did not close'));
      });
      restored = createArchiveRoundtripHarness(owner);
      restored.storage.deadLetterQueue.set([structuredClone(original), structuredClone(omitted), structuredClone(unrelated)]);
      restored.storage.deadLetterSize.set(3);
      const mirrorKey = `${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`;
      localStorage.setItem(mirrorKey, JSON.stringify([original, omitted, unrelated]));
      const marker = await captureArchiveStageMarker(owner);
      const operations = archiveStageOperations(restored, backup, marker);
      const context = archiveStageContext(marker);
      await operations.apply('dead-letters', context);
      await operations.verifyApplied('dead-letters', context);
      const snapshot = await readFocusArchiveDeadLetterExportSnapshot(owner);
      const snapshotDeadLetters = snapshot.deadLetters as DeadLetterItem[];
      expect(snapshot.focusConflictArchives).toEqual(archive);
      expect(snapshotDeadLetters).toHaveLength(1);
      expect(snapshotDeadLetters[0]?.action.operationId).toBe(unrelated.action.operationId);
      expect(restored.storage.deadLetterQueue()).toHaveLength(1);
      expect(restored.storage.deadLetterQueue()[0]?.action.operationId).toBe(unrelated.action.operationId);
      expect(restored.storage.deadLetterSize()).toBe(1);
      const restoredMirror = JSON.parse(localStorage.getItem(mirrorKey) ?? 'null') as DeadLetterItem[];
      expect(restoredMirror).toHaveLength(1);
      expect(restoredMirror[0]?.action.operationId).toBe(unrelated.action.operationId);
      const { blob: reexported } = await createLocalBackupService().buildLocalBlob([createProject()], {
        autoBackupEnabled: false, autoBackupIntervalMs: 900000,
      });
      expect((JSON.parse(await reexported.text()) as BackupData).localState?.focusConflictArchives).toEqual(archive);
    } finally { source.storage.reset(); restored?.storage.reset(); }
  });

  it('roundtrips resolved project failure archives with original IDs and inspectable evidence through disaster JSON', async () => {
    const owner = 'user-1'; const project = createProject();
    project.tasks[0].completedAt = undefined;
    const source = createArchiveRoundtripHarness(owner);
    let restored: ReturnType<typeof createArchiveRoundtripHarness> | undefined;
    const failed: DeadLetterItem = { action: {
      id: '88888888-8888-4888-8888-888888888888', operationId: '99999999-9999-4999-8999-999999999999',
      type: 'update', entityType: 'project', entityId: project.id,
      payload: { project: structuredClone(project), sourceUserId: owner,
        taskIdsToDelete: [], taskDeleteBaseUpdatedAtMap: undefined,
        writePlan: { taskUpsertIds: [project.tasks[0].id], taskDeleteIds: [], connectionUpsertIds: [],
          connectionDeleteIds: [], taskWriteIntents: { [project.tasks[0].id]: 'task_text_update' } } },
      timestamp: Date.parse('2026-12-01T10:00:00Z'), retryCount: 5, syncState: 'dead_letter',
      lastError: 'SYNC_PROJECT_WRITE_FAILED',
    }, failedAt: '2026-12-01T10:05:00Z', reason: 'max retries' };
    const unrelated = structuredClone(failed);
    unrelated.action.id = '77777777-7777-4777-8777-777777777777';
    unrelated.action.operationId = '66666666-6666-4666-8666-666666666666';
    unrelated.action.timestamp = Date.parse('2026-12-01T10:20:00Z');
    const conflictRecord = { projectId: project.id, ownerUserId: owner, localProject: structuredClone(project),
      localVersion: project.version ?? 1, reason: 'version_mismatch' as const, conflictedAt: '2026-12-01T10:10:00Z',
      remoteProject: undefined, pendingTaskDeleteIds: undefined, pendingTaskDeleteBaseUpdatedAtMap: undefined };
    const originalFingerprint = createProjectConflictRecordFingerprint(conflictRecord);
    try {
      await source.backup.backupDeadLetters([failed, unrelated], owner);
      source.storage.deadLetterQueue.set([failed, unrelated]);
      source.storage.deadLetterSize.set(2);
      expect(await source.storage.settleResolvedProjectDeadLetters({ ownerUserId: owner, projectId: project.id,
        actionId: '55555555-5555-4555-8555-555555555555', operationId: '44444444-4444-4444-8444-444444444444',
        payloadDigest: 'resolved-project-payload', conflictRecord,
        conflictFingerprint: originalFingerprint,
      }, () => true)).toBe(true);
      const { blob } = await createLocalBackupService().buildLocalBlob([project], {
        autoBackupEnabled: false, autoBackupIntervalMs: 900000,
      });
      const backup = JSON.parse(await blob.text()) as BackupData;
      const archive = backup.localState?.focusConflictArchives as FocusConflictArchiveRecord;
      expect(archive.projectResolutions?.[0].item).toEqual(JSON.parse(JSON.stringify(failed)));
      expect(archive.projectResolutions?.[0].resolutionEvidence.conflictRecord).toEqual(JSON.parse(JSON.stringify(conflictRecord)));
      expect(archive.projectResolutions?.[0].resolutionEvidence.conflictFingerprint).toBe(originalFingerprint);
      expect(archive.projectResolutions?.[0].resolutionEvidence.conflictRecordUndefinedPaths)
        .toContainEqual(['localProject', 'tasks', '0', 'completedAt']);
      expect(archive.projectResolutions?.[0].decision).toBe('superseded-by-user-conflict-resolution');
      expect(archive.projectResolutions?.[0].itemDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
      const exportedDeadLetters = backup.localState?.deadLetters as DeadLetterItem[];
      expect(new Set(exportedDeadLetters.map(item => item.action.operationId)))
        .toEqual(new Set([unrelated.action.operationId]));
      expect(exportedDeadLetters.every(item => item.action.retryCount === 5)).toBe(true);
      expect(JSON.stringify(backup.localState?.dataSafety?.replayPlan.steps)).not.toContain(failed.action.operationId);
      source.storage.reset(); localStorage.clear();
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase('nanoflow-queue-backup');
        request.onsuccess = () => resolve(); request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error('queue backup fixture did not close'));
      });
      restored = createArchiveRoundtripHarness(owner);
      restored.storage.deadLetterQueue.set([failed]); restored.storage.deadLetterSize.set(1);
      const marker = await captureArchiveStageMarker(owner);
      const operations = archiveStageOperations(restored, backup, marker);
      const context = archiveStageContext(marker);
      await operations.apply('dead-letters', context);
      await operations.verifyApplied('dead-letters', context);
      const snapshot = await readFocusArchiveDeadLetterExportSnapshot(owner);
      expect(snapshot.focusConflictArchives).toEqual(archive);
      expect(snapshot.deadLetters).toHaveLength(1);
      expect(snapshot.deadLetters[0]).toMatchObject(JSON.parse(JSON.stringify(unrelated)));
      expect(restored.storage.deadLetterQueue()).toHaveLength(1);
      expect(restored.storage.deadLetterQueue()[0].action.operationId).toBe(unrelated.action.operationId);
      const { blob: reexported } = await createLocalBackupService().buildLocalBlob([project], {
        autoBackupEnabled: false, autoBackupIntervalMs: 900000,
      });
      expect((JSON.parse(await reexported.text()) as BackupData).localState?.focusConflictArchives).toEqual(archive);
    } finally { source.storage.reset(); restored?.storage.reset(); }
  });

  it('exports a preserved remote-newer focus conflict without changing its identity', async () => {
    resetActionQueueServiceMocks();
    const focusAction: QueuedAction = {
      id: 'focus-conflict-action',
      operationId: 'focus-conflict-operation',
      type: 'update',
      entityType: 'focus-session',
      entityId: 'focus-session-1',
      payload: {
        focusSession: {
          id: 'focus-session-1',
          userId: 'user-1',
          startedAt: '2026-06-18T00:00:00.000Z',
          endedAt: null,
          snapshot: { taskId: 'task-1' },
          updatedAt: '2026-06-18T00:01:00.000Z',
        },
      } as any,
      timestamp: 1,
      retryCount: 0,
      lastError: 'FOCUS_CONSOLE_SAVE_FAILED | 远端专注会话已更新，本地变更已保留等待处理',
    };
    localStorage.setItem(
      `${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.user-1`,
      JSON.stringify([{ action: focusAction, failedAt: '2026-06-18T00:00:00.000Z', reason: 'remote-newer' }]),
    );

    const payload = await createLocalBackupService().buildLocalPayload([createProject()], {
      autoBackupEnabled: false,
      autoBackupIntervalMs: 900000,
    });
    const exported = payload.localState?.deadLetters as DeadLetterItem[] | undefined;

    expect(exported).toHaveLength(1);
    expect(exported?.[0]).toMatchObject({
      reason: 'remote-newer',
      action: {
        entityType: 'focus-session',
        entityId: 'focus-session-1',
        operationId: 'focus-conflict-operation',
        lastError: expect.stringContaining('远端专注会话已更新'),
      },
    });
    expect(exported?.[0].action.payload).toEqual(focusAction.payload);
  });

  it('exports and restores blocked task retry identity with exact pending-conflict raw evidence', async () => {
    resetActionQueueServiceMocks();
    const project = createProject();
    const taskId = 'task-conflict-evidence-export';
    const rawMarkerSuffix = `${TASK_CONFLICT_EVIDENCE_MARKER}%7B%22version%22%3A1%7D%0Alegacy-label%20%7C%20raw`;
    const original: QueuedAction = {
      id: crypto.randomUUID(),
      operationId: crypto.randomUUID(),
      type: 'update',
      entityType: 'task',
      entityId: taskId,
      payload: {
        task: {
          id: taskId,
          title: 'Pending conflict export task',
          content: 'offline content must roundtrip byte-for-byte',
          stage: 1,
          parentId: null,
          order: 0,
          rank: 1,
          status: 'active',
          x: 0,
          y: 0,
          displayId: '1',
          createdDate: '2026-12-16T00:00:00.000Z',
        },
        projectId: project.id,
        sourceUserId: 'user-1',
        writeIntent: 'task_full_upsert',
      },
      timestamp: 1,
      localCommittedAt: 1,
      retryCount: 0,
      syncState: 'syncing',
      priority: 'normal',
      lastError: `${TASK_CONFLICT_EVIDENCE_PENDING_CODE} | pending ${rawMarkerSuffix}`,
    };
    const queueKey = `${LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY}.user-1`;
    const deadLetterKey = `${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.user-1`;
    const destroyRef = createMockDestroyRef();
    const exportInjector = createActionQueueServiceTestInjector(
      signal<string | null>('user-1'),
      destroyRef.destroyRef,
    );
    const queue = runInInjectionContext(exportInjector, () => exportInjector.get(ActionQueueService));
    let exportedDeadLetters: DeadLetterItem[] = [];
    try {
      localStorage.setItem(queueKey, JSON.stringify([original]));
      await queue.reloadFromStorageForCurrentOwner();
      const queued = queue.pendingActions()[0];
      expect(queued).toBeDefined();
      const blocked = buildTaskReplayIdentityConflictError({
        actionId: queued.id,
        operationId: queued.operationId,
        actionType: 'task:update',
        taskId,
        projectId: project.id,
        sourceUserId: 'user-1',
        writeIntent: 'task_full_upsert',
        conflictKind: 'duplicate-retry-candidates',
      });

      expect(await queue.storage.handleRetryDurably(queued, blocked)).toBe('dead-letter');
      const liveDeadLetters = JSON.parse(JSON.stringify(queue.deadLetterQueue())) as DeadLetterItem[];
      expect(liveDeadLetters).toHaveLength(1);
      expect(liveDeadLetters[0].action.id).toBe(original.id);
      expect(liveDeadLetters[0].action.operationId).toBe(original.operationId);
      expect(liveDeadLetters[0].action.payload).toEqual(original.payload);
      expect(liveDeadLetters[0].action.lastError?.endsWith(rawMarkerSuffix)).toBe(true);

      const payload = await createLocalBackupService().buildLocalPayload([project], {
        autoBackupEnabled: false,
        autoBackupIntervalMs: 900000,
      });
      const exported = JSON.parse(JSON.stringify(payload)) as BackupData;
      exportedDeadLetters = exported.localState?.deadLetters as DeadLetterItem[];
      expect(exportedDeadLetters).toEqual(liveDeadLetters);
      expect(exportedDeadLetters[0].action.operationId).toBe(original.operationId);
      expect(exportedDeadLetters[0].action.lastError?.endsWith(rawMarkerSuffix)).toBe(true);

      const retried = buildDeadLetterRetryAction(exportedDeadLetters[0].action, () => crypto.randomUUID());
      expect(retried.operationId).toBe(original.operationId);
      expect(retried.lastError).toBe(rawMarkerSuffix);
    } finally {
      queue.reset();
      destroyRef.destroy();
      resetActionQueueServiceMocks();
      localStorage.removeItem(queueKey);
      localStorage.removeItem(deadLetterKey);
    }

    const restoreDestroyRef = createMockDestroyRef();
    const restoreInjector = createActionQueueServiceTestInjector(
      signal<string | null>('user-1'),
      restoreDestroyRef.destroyRef,
    );
    const restoredQueue = runInInjectionContext(restoreInjector, () => restoreInjector.get(ActionQueueService));
    try {
      await restoredQueue.reloadFromStorageForCurrentOwner();
      const restoredCount = restoredQueue.storage.restoreDeadLettersFromBackupItems(exportedDeadLetters, 'user-1');
      expect(restoredCount).toBe(1);
      expect(JSON.parse(JSON.stringify(restoredQueue.deadLetterQueue()))).toEqual(exportedDeadLetters);
      expect(restoredQueue.deadLetterQueue()[0].action.operationId).toBe(original.operationId);
      expect(restoredQueue.deadLetterQueue()[0].action.lastError?.endsWith(rawMarkerSuffix)).toBe(true);
    } finally {
      restoredQueue.reset();
      restoreDestroyRef.destroy();
      resetActionQueueServiceMocks();
      localStorage.removeItem(queueKey);
      localStorage.removeItem(deadLetterKey);
    }
  });

  it('keeps blocked owner dead-letter restore exportable with its operation identity', async () => {
    resetActionQueueServiceMocks();
    const destroyRef = createMockDestroyRef();
    const action = (id: string, operationId: string): QueuedAction => ({
      id,
      operationId,
      type: 'update',
      entityType: 'task',
      entityId: 'task-1',
      payload: {
        task: {
          id: 'task-1',
          title: 'Preserved task',
          content: 'Keep replayable data',
          stage: 1,
          parentId: null,
          order: 0,
          rank: 500,
          status: 'active',
          x: 0,
          y: 0,
          createdDate: '2026-06-18T00:00:00.000Z',
          displayId: '1',
        },
        projectId: 'project-1',
      },
      timestamp: 1,
      retryCount: 0,
    });
    const original: DeadLetterItem = {
      action: action('dead-letter-original', 'operation-original'),
      failedAt: '2026-06-18T00:00:00.000Z',
      reason: 'sync failure',
    };
    const attempted: DeadLetterItem = {
      action: action('dead-letter-attempted', 'operation-attempted'),
      failedAt: '2026-06-19T00:00:00.000Z',
      reason: 'backup restore',
    };
    const storageKey = `${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.user-1`;
    const sentinelKey = getLocalBackupUiRestoreQuiescenceSentinelStorageKey('user-1');
    localStorage.setItem(storageKey, JSON.stringify([original]));
    const injector = createActionQueueServiceTestInjector(
      signal<string | null>('user-1'),
      destroyRef.destroyRef,
    );
    const queue = runInInjectionContext(injector, () => injector.get(ActionQueueService));

    try {
      await queue.reloadFromStorageForCurrentOwner();
      expect(queue.deadLetterQueue()).toEqual([original]);
      const beforeRestore = localStorage.getItem(storageKey);
      localStorage.setItem(sentinelKey, JSON.stringify({
        ownerUserId: 'user-1',
        runId: 'restore-run',
        state: 'quiesced',
      }));

      expect(() => queue.storage.restoreDeadLettersFromBackupItems([attempted], 'user-1'))
        .toThrow(LocalBackupUiRestoreWriterPausedError);
      expect(localStorage.getItem(storageKey)).toBe(beforeRestore);
      expect(queue.deadLetterQueue()).toEqual([original]);

      const payload = await createLocalBackupService().buildLocalPayload([createProject()], {
        autoBackupEnabled: false,
        autoBackupIntervalMs: 900000,
      });
      const exportedDeadLetters = payload.localState?.deadLetters as DeadLetterItem[] | undefined;
      expect(exportedDeadLetters).toEqual([original]);
      expect(exportedDeadLetters?.[0].action.operationId)
        .toBe('operation-original');
    } finally {
      localStorage.removeItem(sentinelKey);
      queue.reset();
      destroyRef.destroy();
      resetActionQueueServiceMocks();
    }
  });

  it('exports canonical durable Black Box rows without hydration or IndexedDB writes', async () => {
    const current = createBlackBoxRow();
    const foreign = createBlackBoxRow({ id: 'foreign-store-key', userId: 'user-2', content: undefined });
    await seedBlackBoxRows([current, foreign]);
    const open = vi.spyOn(indexedDB, 'open');
    const transaction = vi.spyOn(IDBDatabase.prototype, 'transaction');
    const put = vi.spyOn(IDBObjectStore.prototype, 'put');
    const remove = vi.spyOn(IDBObjectStore.prototype, 'delete');
    const clear = vi.spyOn(IDBObjectStore.prototype, 'clear');

    const payload = await createLocalBackupService().buildLocalPayload([createProject()], {
      autoBackupEnabled: false, autoBackupIntervalMs: 900000,
    });

    const { _localVersion: _ignored, ...expected } = current;
    expect(payload.blackBoxEntries).toEqual([expected]);
    expect(open).toHaveBeenCalledWith(FOCUS_CONFIG.SYNC.IDB_NAME);
    expect(transaction).toHaveBeenCalledWith(FOCUS_CONFIG.IDB_STORES.BLACK_BOX_ENTRIES, 'readonly');
    expect(put).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled(); expect(clear).not.toHaveBeenCalled();
  });

  it('exports the real default keyval store through its existing cached connection', async () => {
    const snapshot = {
      savedAt: '2026-11-27T00:00:00.000Z',
      entries: [{ taskId: 'synthetic-cached-store-task' }],
    };
    await setKeyvalValue('nanoflow.focus-session.v5.user-1', snapshot);
    const payload = await createLocalBackupService().buildLocalPayload([createProject()], {
      autoBackupEnabled: false, autoBackupIntervalMs: 900000,
    });
    expect(payload.localState?.dockSnapshot?.indexedDb).toEqual(snapshot);
  });

  it.each([
    ['memory-only', [], [createBlackBoxRow()]],
    ['canonical divergence', [createBlackBoxRow()], [createBlackBoxRow({ content: 'newer memory' })]],
    ['ownerless durable row', [createBlackBoxRow({ userId: undefined })], []],
    ['malformed current-owner row', [createBlackBoxRow({ content: undefined })], []],
  ])('rejects %s Black Box evidence', async (_caseName, durable, memory) => {
    await seedBlackBoxRows(durable);
    await expect(createLocalBackupService(memory).buildLocalPayload([createProject()], {
      autoBackupEnabled: false, autoBackupIntervalMs: 900000,
    })).rejects.toThrow(/Black Box/i);
  });

  it('rejects a Black Box IndexedDB read failure', async () => {
    await seedBlackBoxRows([createBlackBoxRow()]);
    const getAll = vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementation(() => {
      throw new Error('black box read denied');
    });
    try {
      await expect(createLocalBackupService().buildLocalPayload([createProject()], {
        autoBackupEnabled: false, autoBackupIntervalMs: 900000,
      })).rejects.toThrow(/black box read denied/i);
    } finally { getAll.mockRestore(); }
  });

  it('rejects malformed durable Black Box evidence before checksum and Blob creation', async () => {
    await seedBlackBoxRows([createBlackBoxRow({ updatedAt: 'invalid' })]);
    const digest = vi.spyOn(crypto.subtle, 'digest'); const blobConstructor = vi.fn();
    vi.stubGlobal('Blob', blobConstructor);
    try {
      await expect(createLocalBackupService().buildLocalBlob([createProject()], {
        autoBackupEnabled: false, autoBackupIntervalMs: 900000,
      })).rejects.toThrow(/Black Box/i);
      expect(digest).not.toHaveBeenCalled(); expect(blobConstructor).not.toHaveBeenCalled();
    } finally { digest.mockRestore(); vi.unstubAllGlobals(); }
  });

  it('preserves content and boolean fields through Black Box projection', () => {
    const current = createBlackBoxRow();
    expect(current['content']).toBe('durable capture');
    expect(typeof current['isRead']).toBe('boolean');
    expect(typeof current['isCompleted']).toBe('boolean');
    expect(typeof current['isArchived']).toBe('boolean');
  });

  it('reads an exact durable reload checkpoint from owner-bound snapshot and IDB cursor', async () => {
    const project = { ...createProject(), connections: [] };
    const cursor = { updatedAt: '2026-03-02T00:00:00.000Z', entityType: 'project', id: project.id };
    await seedStore('nanoflow-store-cache', 3, db => {
      if (!db.objectStoreNames.contains('sync_cursors')) db.createObjectStore('sync_cursors', { keyPath: 'key' });
    }, async db => {
      const tx = db.transaction('sync_cursors', 'readwrite');
      tx.objectStore('sync_cursors').put({
        key: 'project:user-1:project-1', scope: 'project', userId: 'user-1', projectId: project.id,
        cursor, committedAt: '2026-03-02T00:00:01.000Z',
      });
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error);
      });
    });
    localStorage.setItem('nanoflow.offline-cache-v2.user-1', JSON.stringify({
      ownerUserId: 'user-1', projects: [project],
    }));
    localStorage.setItem('nanoflow.retry-queue', '[]');

    const checkpoint = await createLocalBackupService()
      .buildLocalReloadCheckpoint([project], 'user-1');

    expect(checkpoint).toEqual({
      projects: canonicalProjects([project]),
      retryQueue: [],
      cursors: { 'project-1': canonicalize(cursor) },
      metadata: true,
    });
  });

  it('rejects a durable snapshot owned by a different account', async () => {
    const project = createProject();
    localStorage.setItem('nanoflow.offline-cache-v2.user-1', JSON.stringify({
      ownerUserId: 'user-2', projects: [project],
    }));
    localStorage.setItem('nanoflow.retry-queue', '[]');

    const checkpoint = await createLocalBackupService()
      .buildLocalReloadCheckpoint([project], 'user-1');

    expect(checkpoint.projects).toBeNull();
    expect(checkpoint.metadata).toBe(false);
  });

  it('proves a genuinely missing cursor row as exact null absence', async () => {
    const project = { ...createProject(), connections: [] };
    await seedStore('nanoflow-store-cache', 3, db => {
      if (!db.objectStoreNames.contains('sync_cursors')) db.createObjectStore('sync_cursors', { keyPath: 'key' });
    }, async () => undefined);
    localStorage.setItem('nanoflow.offline-cache-v2.user-1', JSON.stringify({
      ownerUserId: 'user-1', projects: [project],
    }));
    localStorage.setItem('nanoflow.retry-queue', '[]');

    const checkpoint = await createLocalBackupService()
      .buildLocalReloadCheckpoint([project], 'user-1');

    expect(checkpoint.cursors).toEqual({ [project.id]: canonicalize(null) });
    expect(checkpoint.metadata).toBe(true);
  });

  it('does not treat a missing cursor store as exact absence', async () => {
    const project = { ...createProject(), connections: [] };
    await seedStore('nanoflow-store-cache', 3, db => {
      if (!db.objectStoreNames.contains('other_store')) db.createObjectStore('other_store', { keyPath: 'key' });
    }, async () => undefined);
    localStorage.setItem('nanoflow.offline-cache-v2.user-1', JSON.stringify({
      ownerUserId: 'user-1', projects: [project],
    }));
    localStorage.setItem('nanoflow.retry-queue', '[]');

    const checkpoint = await createLocalBackupService()
      .buildLocalReloadCheckpoint([project], 'user-1');

    expect(checkpoint.cursors).toBeNull();
    expect(checkpoint.metadata).toBe(false);
  });

  it('rejects malformed current-owner content fail-closed', async () => {
    await seedBlackBoxRows([createBlackBoxRow({ content: undefined })]);
    await expect(createLocalBackupService().buildLocalBlob([createProject()], {
      autoBackupEnabled: false, autoBackupIntervalMs: 900000,
    })).rejects.toThrow(/Black Box/i);
  });

  it('buildLocalBlob rejects a malformed visible cursor before checksum and Blob creation', async () => {
    await seedStore('nanoflow-store-cache', 3, db => {
      db.createObjectStore('sync_cursors', { keyPath: 'key' });
    }, async (db) => {
      const tx = db.transaction('sync_cursors', 'readwrite');
      tx.objectStore('sync_cursors').put({
        key: 'project:user-1:project-1',
        scope: 'task',
        userId: 'user-1',
        projectId: 'project-1',
        cursor: { updatedAt: '2026-03-11T00:00:00.000Z', entityType: 'task', id: 'task-9' },
        committedAt: '2026-03-11T00:00:01.000Z',
      });
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    });
    const injector = Injector.create({
      providers: [
        { provide: DisasterBackupService, useClass: DisasterBackupService },
        { provide: LoggerService, useValue: { category: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) } },
        { provide: AuthService, useValue: { currentUserId: vi.fn(() => 'user-1'), captureAuthIdentityFence: vi.fn(() => 'fence-user-1') } },
        { provide: ThemeService, useValue: { theme: signal('forest'), colorMode: signal('dark') } },
        { provide: UiStateService, useValue: { layoutDirection: signal('ltr'), floatingWindowPref: signal('auto') } },
        { provide: PreferenceService, useValue: { autoResolveConflicts: signal(false) } },
        { provide: FocusPreferenceService, useValue: { preferences: signal({}), getPreferences: vi.fn(() => ({})) } },
        { provide: BlackBoxService, useValue: { entriesMap: signal(new Map()) } },
        { provide: ConflictStorageService, useValue: { readAllConflictEvidenceForExport: vi.fn().mockResolvedValue({ status: 'captured', entries: [] }) } },
        { provide: SupabaseClientService, useValue: { isConfigured: false, client: vi.fn(() => null) } },
        { provide: ExternalSourceLinkService, useValue: { ensureLoaded: vi.fn(), activeLinksForTask: vi.fn(() => []) } },
        { provide: ExternalSourceCacheService, useValue: { loadPendingLinks: vi.fn().mockResolvedValue([]) } },
        strictEmptyAttachmentOutboxProvider(),
      ],
    });
    const digest = vi.spyOn(globalThis.crypto.subtle, 'digest');
    const blobConstructor = vi.fn();
    vi.stubGlobal('Blob', blobConstructor);

    try {
      const error = await injector.get(DisasterBackupService).buildLocalBlob([createProject()], {
        autoBackupEnabled: false,
        autoBackupIntervalMs: 900000,
      }).then(() => null, (rejected: unknown) => rejected);
      expect(error).toBeInstanceOf(PrimaryRawEvidenceRequiredError);
      expect((error as PrimaryRawEvidenceRequiredError).assessment).toMatchObject({
        cursorOwnerMismatchRowCount: 1,
      });
      expect((error as PrimaryRawEvidenceRequiredError).assessment.reasons)
        .toContain('cursor-owner-mismatch:1');
      expect(digest).not.toHaveBeenCalled();
      expect(blobConstructor).not.toHaveBeenCalled();
    } finally {
      digest.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('buildLocalPayload should continue with local data when remote user state is deferred by browser suspension', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const queryError = { message: 'BrowserNetworkSuspendedError: Browser network IO suspended' };
    const { client } = createBackupTableClient({}, { error: queryError });

    const injector = Injector.create({
      providers: [
        { provide: DisasterBackupService, useClass: DisasterBackupService },
        { provide: LoggerService, useValue: { category: () => logger } },
        { provide: AuthService, useValue: { currentUserId: vi.fn(() => 'user-1'), captureAuthIdentityFence: vi.fn(() => 'fence-user-1') } },
        { provide: ThemeService, useValue: { theme: signal('forest'), colorMode: signal('dark') } },
        { provide: UiStateService, useValue: { layoutDirection: signal('rtl'), floatingWindowPref: signal('fixed') } },
        { provide: PreferenceService, useValue: { autoResolveConflicts: signal(false) } },
        { provide: FocusPreferenceService, useValue: { preferences: signal({}), getPreferences: vi.fn(() => ({})) } },
        { provide: BlackBoxService, useValue: { entriesMap: signal(new Map()) } },
        { provide: ConflictStorageService, useValue: { readAllConflictEvidenceForExport: vi.fn().mockResolvedValue({ status: 'captured', entries: [] }) } },
        { provide: SupabaseClientService, useValue: { isConfigured: true, client: vi.fn(() => client) } },
        { provide: ExternalSourceLinkService, useValue: { ensureLoaded: vi.fn().mockResolvedValue(undefined), activeLinksForTask: vi.fn(() => []) } },
        { provide: ExternalSourceCacheService, useValue: { loadPendingLinks: vi.fn().mockResolvedValue([]) } },
        strictEmptyAttachmentOutboxProvider(),
      ],
    });

    const service = injector.get(DisasterBackupService);
    localStorage.setItem('nanoflow.theme', 'forest');
    const payload = await service.buildLocalPayload([createProject()], {
      autoBackupEnabled: true,
      autoBackupIntervalMs: 900000,
    });

    expect(payload.projects).toHaveLength(1);
    expect(payload.userPreferences).toEqual([
      expect.objectContaining({
        id: 'local-pref-user-1',
        userId: 'user-1',
        theme: 'forest',
      }),
    ]);
    expect(payload.focusSessions).toEqual([]);
    expect(payload.transcriptionUsage).toEqual([]);
    expect(payload.routineTasks).toEqual([]);
    expect(payload.routineCompletions).toEqual([]);
    expect(payload.coverage).toEqual(expect.objectContaining({
      includesProjectData: true,
      includesLocalState: true,
      includesCloudUserState: false,
    }));
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledWith(
      '备份远端用户状态读取已延后，继续生成本地备份',
      expect.objectContaining({ table: 'user_preferences' }),
    );
  });

  it.each([
    ['503', { code: '503', message: 'Service unavailable' }],
    ['408', { code: '408', message: 'Request timeout' }],
    ['429', { code: '429', message: 'Too many requests' }],
  ])('buildLocalPayload defers cloud coverage on transient %s without losing local data', async (_label, queryError) => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const service = createRemoteBackupService(logger, queryError);

    const payload = await service.buildLocalPayload([createProject()], {
      autoBackupEnabled: true,
      autoBackupIntervalMs: 900000,
    });

    expect(payload.projects).toHaveLength(1);
    expect(payload.coverage).toEqual(expect.objectContaining({
      includesProjectData: true,
      includesLocalState: true,
      includesCloudUserState: false,
    }));
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('exporting local evidence with cloud coverage deferred'),
      expect.objectContaining({ table: 'user_preferences' }),
    );
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('buildLocalPayload keeps auth failures fail-closed instead of exporting a partial cloud snapshot', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const service = createRemoteBackupService(logger, { code: '401', message: 'Unauthorized' });

    await expect(service.buildLocalPayload([createProject()], {
      autoBackupEnabled: true,
      autoBackupIntervalMs: 900000,
    })).rejects.toThrow(/Backup table user_preferences query failed/);

    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalled();
  });

  it('buildLocalPayload should include only current owner conflict records from real conflict storage', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    let currentUserId = 'user-1';

    const injector = Injector.create({
      providers: [
        { provide: DisasterBackupService, useClass: DisasterBackupService },
        { provide: ConflictStorageService, useClass: ConflictStorageService },
        { provide: LoggerService, useValue: { category: () => logger } },
        { provide: AuthService, useValue: { currentUserId: vi.fn(() => currentUserId), captureAuthIdentityFence: vi.fn(() => `fence-${currentUserId}`) } },
        { provide: ThemeService, useValue: { theme: signal('forest'), colorMode: signal('dark') } },
        { provide: UiStateService, useValue: { layoutDirection: signal('rtl'), floatingWindowPref: signal('fixed') } },
        { provide: PreferenceService, useValue: { autoResolveConflicts: signal(false) } },
        { provide: FocusPreferenceService, useValue: { preferences: signal({}), getPreferences: vi.fn(() => ({})) } },
        { provide: BlackBoxService, useValue: { entriesMap: signal(new Map()) } },
        { provide: SupabaseClientService, useValue: { isConfigured: false, client: vi.fn() } },
        { provide: ExternalSourceLinkService, useValue: { ensureLoaded: vi.fn().mockResolvedValue(undefined), activeLinksForTask: vi.fn(() => []) } },
        { provide: ExternalSourceCacheService, useValue: { loadPendingLinks: vi.fn().mockResolvedValue([]) } },
        strictEmptyAttachmentOutboxProvider(),
      ],
    });

    const conflictStorage = injector.get(ConflictStorageService);
  trackedConflictStorage = conflictStorage;
    const service = injector.get(DisasterBackupService);

    currentUserId = 'user-1';
    await conflictStorage.saveConflict({
      projectId: 'project-1',
      localProject: createProject(),
      conflictedAt: '2026-03-12T00:00:00.000Z',
      localVersion: 3,
      reason: 'field_conflict',
      conflictedFields: ['title'],
      acknowledged: false,
    });
    await conflictStorage.saveConflict({
      projectId: 'orphan-project',
      localProject: { ...createProject(), id: 'orphan-project', name: 'Orphan Evidence' },
      conflictedAt: '2026-03-12T00:01:00.000Z',
      localVersion: 5,
      reason: 'field_conflict',
      acknowledged: false,
    });

    currentUserId = 'user-2';
    await conflictStorage.saveConflict({
      projectId: 'project-1',
      localProject: {
        ...createProject(),
        name: 'Foreign Inbox',
      },
      conflictedAt: '2026-03-12T00:05:00.000Z',
      localVersion: 4,
      reason: 'concurrent_edit',
      acknowledged: false,
    });

    currentUserId = 'user-1';
    await conflictStorage.refreshConflictCount();
    const fallbackKey = 'nanoflow.conflict.user-1.project-1';
    const fallbackRaw = JSON.stringify({
      projectId: 'project-1',
      ownerUserId: 'user-1',
      localProject: { ...createProject(), name: 'Fallback Mirror' },
      conflictedAt: '2026-03-11T23:59:00.000Z',
      localVersion: 2,
      reason: 'field_conflict',
      acknowledged: false,
    });
    localStorage.setItem(fallbackKey, fallbackRaw);
    const orphanFallbackKey = 'nanoflow.conflict.user-1.orphan-project';
    const orphanFallbackRaw = JSON.stringify({
      projectId: 'orphan-project',
      ownerUserId: 'user-1',
      localProject: { ...createProject(), id: 'orphan-project', name: 'Orphan Fallback' },
      conflictedAt: '2026-03-12T00:02:00.000Z',
      localVersion: 6,
      reason: 'field_conflict',
      acknowledged: false,
    });
    localStorage.setItem(orphanFallbackKey, orphanFallbackRaw);
    const promoted = await conflictStorage.getConflict('project-1');
    expect(promoted?.localProject.name).toBe('Inbox');
    expect(localStorage.getItem(fallbackKey)).toBe(fallbackRaw);
    const getAllConflictsSpy = vi.spyOn(conflictStorage, 'getAllConflicts');
    const payload = await service.buildLocalPayload([createProject()], {
      autoBackupEnabled: true,
      autoBackupIntervalMs: 900000,
    });

    expect(getAllConflictsSpy).not.toHaveBeenCalled();
    expect(localStorage.getItem(fallbackKey)).toBe(fallbackRaw);
    expect(localStorage.getItem(orphanFallbackKey)).toBe(orphanFallbackRaw);
    expect(payload.localState?.conflicts).toEqual([
      expect.objectContaining({
        ownerUserId: 'user-1',
        projectId: 'orphan-project',
        localVersion: 6,
        localProject: expect.objectContaining({ name: 'Orphan Fallback' }),
      }),
      expect.objectContaining({
        ownerUserId: 'user-1',
        projectId: 'project-1',
        reason: 'field_conflict',
        localProject: expect.objectContaining({ name: 'Inbox' }),
      }),
    ]);
    const evidence = (payload.localState as {
      conflictStorageEvidence?: Array<{
        projectId: string;
        indexedDb: { localProject: { name: string } } | null;
        fallback: { localProject: { name: string } } | null;
      }>;
    } | undefined)?.conflictStorageEvidence;
    expect(evidence).toEqual([
      expect.objectContaining({
        projectId: 'orphan-project',
        indexedDb: expect.objectContaining({ localProject: expect.objectContaining({ name: 'Orphan Evidence' }) }),
        fallback: expect.objectContaining({ localProject: expect.objectContaining({ name: 'Orphan Fallback' }) }),
      }),
      expect.objectContaining({
        projectId: 'project-1',
        indexedDb: expect.objectContaining({ localProject: expect.objectContaining({ name: 'Inbox' }) }),
        fallback: expect.objectContaining({ localProject: expect.objectContaining({ name: 'Fallback Mirror' }) }),
      }),
    ]);

    const currentProjectConflict = await conflictStorage.getConflict('project-1');
    expect(currentProjectConflict).not.toBeNull();
    expect(await conflictStorage.deleteConflict('project-1', 'user-1', {
      expectedRecord: currentProjectConflict!,
    })).toBe(true);
    expect(localStorage.getItem(fallbackKey)).toBe(fallbackRaw);
    const afterDeletePayload = await service.buildLocalPayload([createProject()], {
      autoBackupEnabled: true,
      autoBackupIntervalMs: 900000,
    });
    expect(afterDeletePayload.localState?.conflicts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        projectId: 'project-1',
        acknowledged: true,
        settledMirrorFingerprints: expect.any(Array),
      }),
    ]));
    const afterDeleteEvidence = (afterDeletePayload.localState as {
      conflictStorageEvidence?: Array<{ projectId: string }>;
    } | undefined)?.conflictStorageEvidence;
    expect(afterDeleteEvidence).toEqual(expect.arrayContaining([
      expect.objectContaining({ projectId: 'project-1' }),
    ]));

    const legacyMarker = createLegacySettledConflictMirrorFingerprint(
      JSON.parse(fallbackRaw) as ConflictRecord,
    );
    const conflictDb = await (conflictStorage as unknown as {
      getDb(): Promise<IDBDatabase>;
    }).getDb();
    await new Promise<void>((resolve, reject) => {
      const transaction = conflictDb.transaction('conflicts', 'readwrite');
      const store = transaction.objectStore('conflicts');
      const request = store.get('user-1::project-1');
      request.onsuccess = () => {
        const tombstone = request.result as Record<string, unknown> | null;
        if (!tombstone) {
          reject(new Error('expected a settled tombstone before legacy compatibility check'));
          transaction.abort();
          return;
        }
        store.put({ ...tombstone, settledMirrorFingerprints: [legacyMarker] });
      };
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('legacy tombstone write failed'));
      transaction.onabort = () => reject(transaction.error ?? new Error('legacy tombstone write aborted'));
    });

    const afterLegacyPayload = await service.buildLocalPayload([createProject()], {
      autoBackupEnabled: true,
      autoBackupIntervalMs: 900000,
    });
    expect(afterLegacyPayload.localState?.conflicts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        projectId: 'project-1',
        acknowledged: true,
        settledMirrorFingerprints: [legacyMarker],
      }),
    ]));
    const afterLegacyEvidence = (afterLegacyPayload.localState as {
      conflictStorageEvidence?: Array<{
        projectId: string;
        indexedDb: Record<string, unknown> | null;
        fallback: Record<string, unknown> | null;
      }>;
    } | undefined)?.conflictStorageEvidence;
    expect(afterLegacyEvidence).toEqual(expect.arrayContaining([
      expect.objectContaining({
        projectId: 'project-1',
        indexedDb: expect.objectContaining({
          acknowledged: true,
          settledMirrorFingerprints: [legacyMarker],
        }),
        fallback: expect.objectContaining({
          acknowledged: false,
          localProject: expect.objectContaining({ name: 'Fallback Mirror' }),
        }),
      }),
    ]));
    expect(localStorage.getItem(fallbackKey)).toBe(fallbackRaw);
  });

  registerDisasterBackupLocalStateSpecs({
    createProject,
    createBackupTableClient,
    seedStore,
  });

  it('preserves content and boolean fields through Black Box projection', () => {
    const current = createBlackBoxRow();
    expect(current['content']).toBe('durable capture');
    expect(typeof current['isRead']).toBe('boolean');
    expect(typeof current['isCompleted']).toBe('boolean');
    expect(typeof current['isArchived']).toBe('boolean');
  });

  it('rejects malformed current-owner content fail-closed', async () => {
    await seedBlackBoxRows([createBlackBoxRow({ content: undefined })]);
    await expect(createLocalBackupService().buildLocalBlob([createProject()], {
      autoBackupEnabled: false, autoBackupIntervalMs: 900000,
    })).rejects.toThrow(/Black Box/i);
  });
});
