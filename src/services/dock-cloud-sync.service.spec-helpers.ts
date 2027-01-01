import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';

import { FocusConsoleSyncService } from '../core-bridge';
import type { DockSnapshot } from '../models/parking-dock';
import {
  ensureBrowserNetworkSuspensionTracking,
  resetBrowserNetworkSuspensionTrackingForTests,
} from '../utils/browser-network-suspension';
import { ActionQueueService } from './action-queue.service';
import { FocusDockLeaderService } from './focus-dock-leader.service';
import { QueueBackupService, type QueueBackupReloadWitnessRead } from './queue-backup.service';
import {
  DockCloudSyncService,
  type CloudSyncEngineCallbacks,
} from './dock-cloud-sync.service';
import {
  DockSnapshotPersistenceService,
  type DockFocusCloseJournalEntry,
} from './dock-snapshot-persistence.service';
import { DockDirectWidgetNotifyOutboxService } from './dock-direct-widget-notify-outbox.service';
import { LoggerService } from './logger.service';
import { terminalDockFingerprint } from './dock-focus-close-journal.helpers';
import { SupabaseClientService } from './supabase-client.service';

export const mockLoggerCategory = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
};

export const mockLogger = {
  category: vi.fn(() => mockLoggerCategory),
};

export const mockSyncService = {
  loadFocusSession: vi.fn().mockResolvedValue(null),
  readFocusSessionById: vi.fn().mockResolvedValue(null),
  listRoutineTasks: vi.fn().mockResolvedValue([]),
  importLegacyDockSnapshot: vi.fn().mockResolvedValue(null),
};

export const mockActionQueue = {
  enqueue: vi.fn((): string => crypto.randomUUID()),
  enqueueForOwner: vi.fn((): Promise<string> => Promise.resolve(crypto.randomUUID())),
  enqueueDurablyForOwner: vi.fn((): Promise<string> => Promise.resolve(crypto.randomUUID())),
  getCurrentOwnerStorageLoadState: vi.fn<() => 'loaded' | 'loading'>(() => 'loaded'),
  getActionsForEntity: vi.fn<() => Array<{ entityId: string }>>(() => []),
  deadLetterQueue: vi.fn<() => Array<{ action: { entityId: string; entityType: string } }>>(() => []),
};

export const mockFocusLeader = { isLeader: vi.fn(() => true) };
export const mockQueueBackup = {
  readReloadWitness: vi.fn<(owner: string) => Promise<QueueBackupReloadWitnessRead>>(),
  readFocusConflictArchiveRecordForOwner: vi.fn().mockResolvedValue(null),
};

const matchesConfirmedBaseline = async (_owner: string, snapshot: DockSnapshot, baseline?: DockSnapshot) =>
  baseline !== undefined && terminalDockFingerprint(baseline) === terminalDockFingerprint(snapshot);

export const mockSnapshotPersistence = {
  normalizeSnapshot: vi.fn(),
  isSnapshotNewer: vi.fn(),
  getRestoredQueueOperation: vi.fn(),
  persistKeptRemoteFocus: vi.fn().mockResolvedValue(true),
  recordQueuedSnapshot: vi.fn().mockResolvedValue(undefined),
  rememberConfirmedTerminalSnapshot: vi.fn(),
  getFocusCloseJournals: vi.fn<() => DockFocusCloseJournalEntry[]>(() => []),
  readFocusCloseSettlement: vi.fn<() => Promise<DockFocusCloseJournalEntry | undefined>>(),
  settleCoveredTerminalPush: vi.fn(matchesConfirmedBaseline),
  readFocusCloseJournal: vi.fn<(owner: string, operationId: string) => Promise<DockFocusCloseJournalEntry | null | undefined>>(),
  hasFocusCloseJournal: vi.fn(() => false),
  recordFocusCloseJournal: vi.fn().mockResolvedValue(true),
  reserveTerminalPushJournal: vi.fn(async (_owner: string, entry: DockFocusCloseJournalEntry) => entry),
  compareAndSwapFocusCloseJournal: vi.fn().mockResolvedValue(true),
  clearFocusCloseJournal: vi.fn().mockResolvedValue(true),
};

export const mockFunctionsInvoke = vi.fn().mockResolvedValue({ data: null, error: null });

export const mockDirectWidgetNotifyOutbox = {
  enqueueLatest: vi.fn(async (input: { focusSessionId: string; focusActive: boolean; updatedAt: string }) => ({
    operationId: `direct-widget-notify-${input.focusSessionId}`,
    webhookId: `pwa-direct-direct-widget-notify-${input.focusSessionId}`,
    focusSessionId: input.focusSessionId,
    focusActive: input.focusActive,
    updatedAt: input.updatedAt,
    createdAt: input.updatedAt,
    queuedAt: input.updatedAt,
    attemptCount: 0,
  })),
  removeRecord: vi.fn().mockResolvedValue(undefined),
  buildInvokeBody: vi.fn((record: { webhookId: string; focusSessionId: string; focusActive: boolean; updatedAt: string }) => ({
    directNotify: true,
    webhookId: record.webhookId,
    focusActive: record.focusActive,
    focusSessionId: record.focusSessionId,
    updatedAt: record.updatedAt,
  })),
};

export function createActiveSessionResult() {
  return {
    data: {
      session: {
        access_token: 'token',
        expires_at: Math.floor(Date.now() / 1000) + 3600,
      },
    },
    error: null,
  };
}

export const mockSupabaseClient = {
  clientAsync: vi.fn().mockResolvedValue({
    functions: {
      invoke: mockFunctionsInvoke,
    },
  }),
  getSession: vi.fn().mockResolvedValue(createActiveSessionResult()),
};

export function setVisibilityState(state: DocumentVisibilityState): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  });
}

export function makeSnapshot(overrides?: Partial<DockSnapshot>): DockSnapshot {
  return {
    version: 1,
    entries: [],
    focusMode: false,
    isDockExpanded: false,
    muteWaitTone: false,
    session: {
      firstDragIntervened: false,
      focusBlurOn: false,
      focusScrimOn: false,
      mainTaskId: null,
      comboSelectIds: [],
      backupIds: [],
    },
    dailySlots: [],
    suspendChainRootTaskId: null,
    suspendRecommendationLocked: false,
    pendingDecision: null,
    dailyResetDate: '2025-01-01',
    savedAt: new Date().toISOString(),
    ...overrides,
  };
}

export function makeCallbacks(
  overrides?: Partial<CloudSyncEngineCallbacks>,
): CloudSyncEngineCallbacks {
  return {
    exportSnapshot: vi.fn(() => makeSnapshot()),
    restoreSnapshot: vi.fn(),
    scheduleLocalPersist: vi.fn(),
    persistLocalSnapshotImmediately: vi.fn(() => Promise.resolve(true)),
    updateDailySlots: vi.fn(),
    getNonCriticalHoldDelay: vi.fn(() => 0),
    getFocusSessionContext: vi.fn(() => ({ id: 'session-1', startedAt: Date.now() })),
    setFocusSessionContext: vi.fn(),
    buildNormalizeContext: vi.fn(() => ({
      muteWaitTone: false,
      todayDateKey: '2025-01-01',
      buildOverflowMeta: () => ({ comboSelectOverflow: 0, backupOverflow: 0 }),
    })),
    getCurrentSnapshotUserId: vi.fn(() => 'user-1'),
    ...overrides,
  };
}

export function setupDockCloudSyncTestBed(): DockCloudSyncService {
  vi.useFakeTimers();
  resetBrowserNetworkSuspensionTrackingForTests();
  ensureBrowserNetworkSuspensionTracking();
  setVisibilityState('visible');

  mockActionQueue.enqueue.mockClear();
  mockActionQueue.enqueueForOwner.mockClear();
  mockActionQueue.enqueueDurablyForOwner.mockClear();
  mockActionQueue.getCurrentOwnerStorageLoadState.mockReset().mockReturnValue('loaded');
  mockActionQueue.getActionsForEntity.mockReset().mockReturnValue([]);
  mockActionQueue.deadLetterQueue.mockReset().mockReturnValue([]);
  mockFocusLeader.isLeader.mockReset().mockReturnValue(true);
  mockQueueBackup.readReloadWitness.mockReset().mockResolvedValue({
    status: 'verified',
    actionQueue: { status: 'verified-absent' },
    deadLetters: { status: 'verified-absent' },
    focusConflictArchive: null,
  });
  mockSyncService.loadFocusSession.mockClear();
  mockSyncService.readFocusSessionById.mockReset().mockResolvedValue(null);
  mockQueueBackup.readFocusConflictArchiveRecordForOwner.mockReset().mockResolvedValue(null);
  mockSyncService.listRoutineTasks.mockClear();
  mockSyncService.importLegacyDockSnapshot.mockClear();
  mockSnapshotPersistence.normalizeSnapshot.mockClear();
  mockSnapshotPersistence.isSnapshotNewer.mockClear();
  mockSnapshotPersistence.getRestoredQueueOperation.mockReset();
  mockSnapshotPersistence.persistKeptRemoteFocus.mockReset().mockResolvedValue(true);
  mockSnapshotPersistence.recordQueuedSnapshot.mockReset().mockResolvedValue(undefined);
  mockSnapshotPersistence.getFocusCloseJournals.mockReset().mockReturnValue([]);
  mockSnapshotPersistence.readFocusCloseSettlement.mockReset().mockResolvedValue(undefined);
  mockSnapshotPersistence.settleCoveredTerminalPush.mockReset().mockImplementation(matchesConfirmedBaseline);
  mockSnapshotPersistence.readFocusCloseJournal.mockReset().mockImplementation(async (owner, operationId) =>
    mockSnapshotPersistence.getFocusCloseJournals().find(entry => entry.ownerUserId === owner
      && entry.operationId === operationId) ?? null);
  mockSnapshotPersistence.hasFocusCloseJournal.mockReset().mockReturnValue(false);
  mockSnapshotPersistence.recordFocusCloseJournal.mockReset().mockResolvedValue(true);
  mockSnapshotPersistence.compareAndSwapFocusCloseJournal.mockReset().mockResolvedValue(true);
  mockSnapshotPersistence.clearFocusCloseJournal.mockReset().mockResolvedValue(true);
  mockLoggerCategory.info.mockClear();
  mockLoggerCategory.warn.mockClear();
  mockLoggerCategory.error.mockClear();
  mockLoggerCategory.debug.mockClear();
  mockSupabaseClient.clientAsync.mockClear();
  mockSupabaseClient.getSession.mockClear();
  mockSupabaseClient.getSession.mockResolvedValue(createActiveSessionResult());
  mockFunctionsInvoke.mockClear();
  mockFunctionsInvoke.mockResolvedValue({ data: null, error: null });
  mockDirectWidgetNotifyOutbox.enqueueLatest.mockClear();
  mockDirectWidgetNotifyOutbox.removeRecord.mockClear();
  mockDirectWidgetNotifyOutbox.removeRecord.mockResolvedValue(undefined);
  mockDirectWidgetNotifyOutbox.buildInvokeBody.mockClear();

  TestBed.configureTestingModule({
    providers: [
      DockCloudSyncService,
      { provide: FocusConsoleSyncService, useValue: mockSyncService },
      { provide: ActionQueueService, useValue: mockActionQueue },
      { provide: FocusDockLeaderService, useValue: mockFocusLeader },
      { provide: QueueBackupService, useValue: mockQueueBackup },
      { provide: DockSnapshotPersistenceService, useValue: mockSnapshotPersistence },
      { provide: LoggerService, useValue: mockLogger },
      { provide: SupabaseClientService, useValue: mockSupabaseClient },
      { provide: DockDirectWidgetNotifyOutboxService, useValue: mockDirectWidgetNotifyOutbox },
    ],
  });

  return TestBed.inject(DockCloudSyncService);
}

export function teardownDockCloudSyncTestBed(service: DockCloudSyncService): void {
  service.cancelTimers();
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  resetBrowserNetworkSuspensionTrackingForTests();
  setVisibilityState('visible');
}
