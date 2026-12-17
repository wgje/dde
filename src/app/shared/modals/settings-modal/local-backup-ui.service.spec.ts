import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { LocalBackupUIService } from './local-backup-ui.service';
import { LocalBackupService } from '../../../../services/local-backup.service';
import { ImportService } from '../../../../services/import.service';
import { LoggerService } from '../../../../services/logger.service';
import { SyncRpcClientService } from '../../../../services/sync-rpc-client.service';
import {
  AttachmentRestoreHoldService,
  type AttachmentRestoreHoldRunResult,
} from '../../../../services/attachment-restore-hold.service';
import { AttachmentRestoreHoldRegistryService } from '../../../../services/attachment-restore-hold-registry.service';
import { AttachmentUploadOutboxService } from '../../../../services/attachment-upload-outbox.service';
import { QueueBackupService } from '../../../../services/queue-backup.service';
import { AuthService } from '../../../../services/auth.service';
import { ActionQueueService } from '../../../../services/action-queue.service';
import type { DeadLetterItem, QueuedAction } from '../../../../services/action-queue.types';
import { RetryQueueService } from '../../../core/services/sync/retry-queue.service';
import { ActionQueueStorageService } from '../../../../services/action-queue-storage.service';
import { ConflictStorageService } from '../../../../services/conflict-storage.service';
import { BackupDataSafetyMetadataRestoreService } from '../../../../services/backup-data-safety-metadata-restore.service';
import { DisasterBackupService, ExportConnectionIdentityVersionError } from '../../../../services/disaster-backup.service';
import { ProjectStateService } from '../../../../services/project-state.service';
import type { Project } from '../../../../models';
import { LocalBackupUiRestoreStageService } from '../../../../services/local-backup-ui-restore-stage.service';
import { LocalBackupUiRestoreTransactionService } from '../../../../services/local-backup-ui-restore-transaction.service';
import { convertBackupDataToExportData } from '../../../../services/import-backup-conversion.helpers';
import type { BackupData } from '../../../../../supabase/functions/_shared/backup-utils';
import type { ExportData } from '../../../../services/export.service';
import { LOCAL_BACKUP_CONFIG } from '../../../../config/local-backup.config';
import { getLocalBackupUiRestoreSentinelStorageKey } from '../../../../services/local-backup-ui-restore-journal';
import {
  OFFLINE_COMMAND_STORE_DB_NAME,
  OFFLINE_COMMAND_STORE_NAMES,
} from '../../../../services/sync/offline-command-store';

describe('LocalBackupUIService', () => {
  const autoBackupEnabled = signal(false);
  const autoBackupIntervalMs = signal(LOCAL_BACKUP_CONFIG.DEFAULT_INTERVAL_MS);
  const isAuthorized = signal(false);
  const alertMock = vi.fn();
  const confirmMock = vi.fn();

  const localBackupServiceMock = {
    autoBackupEnabled,
    autoBackupIntervalMs,
    isAuthorized,
    setProjectsProvider: vi.fn(),
    stopAutoBackup: vi.fn(),
    performBackup: vi.fn(),
    resumePermission: vi.fn(),
    startAutoBackup: vi.fn(),
    listBackupFiles: vi.fn(),
    readBackupFile: vi.fn(),
  };

  const importServiceMock = {
    validateFile: vi.fn(),
    generatePreview: vi.fn(),
    executeImport: vi.fn(),
  };

  const attachmentUploadOutboxMock = {
    savePendingUpload: vi.fn(),
  };

  const queueBackupMock = {
    updateQueue: vi.fn(),
    restoreQueueSnapshot: vi.fn(),
    restoreDeadLetters: vi.fn(),
  };

  const pendingActions = signal<QueuedAction[]>([]);
  const deadLetterQueue = signal<DeadLetterItem[]>([]);
  let ownerStorageLoadState: 'loaded' | 'unknown' = 'loaded';
  const actionQueueMock = {
    pendingActions,
    deadLetterQueue,
    reloadFromStorageForCurrentOwner: vi.fn(),
    getCurrentOwnerStorageLoadState: vi.fn(() => ownerStorageLoadState),
    clearCurrentView: vi.fn(() => {
      ownerStorageLoadState = 'unknown';
      pendingActions.set([]);
      deadLetterQueue.set([]);
    }),
  };

  const authMock = { currentUserId: vi.fn(), captureAuthIdentityFence: vi.fn() };

  const retryQueueMock = {
    restoreFromBackupItems: vi.fn(),
  };

  const actionQueueStorageMock = {
    restoreDeadLettersFromBackupItems: vi.fn(),
  };

  const conflictStorageMock = {
    saveConflict: vi.fn(),
  };

  const metadataRestoreMock = {
    preview: vi.fn(),
    restore: vi.fn(),
  };

  const disasterBackupMock = {
    buildLocalBlob: vi.fn(),
    readRawExportEvidence: vi.fn(),
    buildDeviceLocalOriginalBlob: vi.fn(),
  };

  const preparedRestoreRun = vi.fn();
  const abortPreparedRestore = vi.fn();
  const restoreTransactionMock = {
    prepare: vi.fn(),
  };
  const restoreStageMock = {
    createOperations: vi.fn(),
  };
  const attachmentRestoreHoldMock = {
    acquire: vi.fn(async () => ({ kind: 'not-required' as const })),
    acquireBatchedRun: vi.fn(async (): Promise<AttachmentRestoreHoldRunResult> => ({ kind: 'not-required' })),
    setTransportForTesting: vi.fn(),
  };
  const attachmentRestoreHoldRegistryMock = {
    importEvidence: vi.fn(async () => ({ imported: 0, rejected: 0, conflicts: 0 })),
    begin: vi.fn(async () => ({})),
    recordAcquire: vi.fn(async () => ({})),
    markRestoreRunning: vi.fn(async () => ({})),
    recordRestoreOutcome: vi.fn(async () => ({})),
  };

  // Default ProjectStateService stand-in. Raw-fallback seam tests replace it with a factory
  // spy via TestBed.overrideProvider to prove resolution never happens outside that path.
  const projectStateMock = { getProjectsWithCurrentData: vi.fn((): Project[] => []) };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('alert', alertMock);
    vi.stubGlobal('confirm', confirmMock);
    confirmMock.mockReturnValue(true);
    autoBackupEnabled.set(false);
    isAuthorized.set(false);
    pendingActions.set([]);
    deadLetterQueue.set([]);
    localStorage.removeItem('nanoflow:attachment-restore-hold-runs:user-1');
    ownerStorageLoadState = 'loaded';
    authMock.currentUserId.mockReturnValue('user-1');
    authMock.captureAuthIdentityFence.mockReturnValue('auth-fence-a');
    retryQueueMock.restoreFromBackupItems.mockResolvedValue(0);
    actionQueueStorageMock.restoreDeadLettersFromBackupItems.mockReturnValue(0);
    conflictStorageMock.saveConflict.mockResolvedValue(true);
    metadataRestoreMock.preview.mockResolvedValue({
      ownerUserId: 'user-1',
      target: {},
      counts: {
        projectCursors: 0,
        lastSyncTime: 0,
        replayLog: 0,
        lastWriteExplain: 0,
        taskTombstones: 0,
        connectionTombstones: 0,
      },
    });
    metadataRestoreMock.restore.mockResolvedValue({
      projectCursors: 0,
      lastSyncTime: 0,
      replayLog: 0,
      lastWriteExplain: 0,
      taskTombstones: 0,
      connectionTombstones: 0,
    });
    queueBackupMock.updateQueue.mockImplementation(async (_ownerUserId, updater) =>
      updater([], { recordFound: false })
    );
    queueBackupMock.restoreQueueSnapshot.mockResolvedValue({
      recordFound: true,
      actions: [],
      savedAt: null,
    });
    queueBackupMock.restoreDeadLetters.mockResolvedValue([]);
    actionQueueMock.reloadFromStorageForCurrentOwner.mockImplementation(async () => {
      ownerStorageLoadState = 'loaded';
    });
    preparedRestoreRun.mockResolvedValue({
      status: 'completed',
      stageResults: { projects: 1 },
    });
    abortPreparedRestore.mockResolvedValue(undefined);
    restoreTransactionMock.prepare.mockResolvedValue({
      verifyOwnership: vi.fn().mockResolvedValue(true),
      run: preparedRestoreRun,
      marker: () => ({
        runId: 'a1221000-0000-4000-8000-000000000001',
        actionQueueRestoreIdentity: { restoreRunId: 'b1221000-0000-4000-8000-000000000002' },
        source: { kind: 'local-file', reference: 'backup.json', checksum: 'sha256:' + 'a'.repeat(64) },
      }),
      abortBeforeMutation: abortPreparedRestore,
    });
    restoreStageMock.createOperations.mockReturnValue({});

    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        LocalBackupUIService,
        { provide: LocalBackupService, useValue: localBackupServiceMock },
        { provide: ImportService, useValue: importServiceMock },
        { provide: AttachmentUploadOutboxService, useValue: attachmentUploadOutboxMock },
        { provide: QueueBackupService, useValue: queueBackupMock },
        { provide: AuthService, useValue: authMock },
        { provide: ActionQueueService, useValue: actionQueueMock },
        { provide: RetryQueueService, useValue: retryQueueMock },
        { provide: ActionQueueStorageService, useValue: actionQueueStorageMock },
        { provide: ConflictStorageService, useValue: conflictStorageMock },
        { provide: BackupDataSafetyMetadataRestoreService, useValue: metadataRestoreMock },
        { provide: DisasterBackupService, useValue: disasterBackupMock },
        { provide: ProjectStateService, useValue: projectStateMock },
        { provide: LocalBackupUiRestoreTransactionService, useValue: restoreTransactionMock },
        { provide: LocalBackupUiRestoreStageService, useValue: restoreStageMock },
        {
          provide: LoggerService,
          useValue: {
            error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(),
            category: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }),
          },
        },
        { provide: SyncRpcClientService, useValue: {} },
        { provide: AttachmentRestoreHoldService, useValue: attachmentRestoreHoldMock },
        { provide: AttachmentRestoreHoldRegistryService, useValue: attachmentRestoreHoldRegistryMock },
      ],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('turns auto backup off even when permission has expired', async () => {
    autoBackupEnabled.set(true);
    isAuthorized.set(false);
    const service = TestBed.inject(LocalBackupUIService);

    await service.toggleAutoBackup(() => []);

    expect(localBackupServiceMock.stopAutoBackup).toHaveBeenCalledTimes(1);
    expect(localBackupServiceMock.resumePermission).not.toHaveBeenCalled();
    expect(localBackupServiceMock.startAutoBackup).not.toHaveBeenCalled();
  });

  it('shows a retry notice when manual backup is postponed', async () => {
    const service = TestBed.inject(LocalBackupUIService);
    localBackupServiceMock.performBackup.mockResolvedValue({
      success: false,
      deferred: true,
      error: '浏览器恢复连接中，自动备份稍后重试',
    });

    await service.handleManualBackup([{
      id: 'p1',
      name: 'Test',
      description: '',
      createdDate: new Date().toISOString(),
      tasks: [],
      connections: [],
    }]);

    expect(alertMock).toHaveBeenCalledWith('备份暂未完成：浏览器恢复连接中，自动备份稍后重试');
  });

  it('downloads a portable data-safety package without directory authorization and marks incomplete cloud coverage', async () => {
    const blob = new Blob(['{"payloadVersion":"2.0.0"}'], { type: 'application/json' });
    const createObjectURL = vi.fn(() => 'blob:data-safety');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    disasterBackupMock.buildLocalBlob.mockResolvedValue({
      payload: {
        coverage: {
          includesProjectData: true,
          includesCloudUserState: false,
          includesLocalState: true,
        },
      },
      blob,
      deferredCloudUserState: true,
    });
    const service = TestBed.inject(LocalBackupUIService);
    const projects = [{
      id: 'project-1',
      name: 'Project 1',
      description: '',
      createdDate: '2026-06-18T00:00:00.000Z',
      tasks: [],
      connections: [],
    }];

    await service.handleDownloadDataSafetyPackage(projects);

    expect(disasterBackupMock.buildLocalBlob).toHaveBeenCalledWith(projects, {
      autoBackupEnabled: false,
      autoBackupIntervalMs: LOCAL_BACKUP_CONFIG.DEFAULT_INTERVAL_MS,
    });
    expect(createObjectURL).toHaveBeenCalledWith(blob);
    expect(click).toHaveBeenCalledTimes(1);
    expect(alertMock).toHaveBeenCalledWith(expect.stringContaining('includesCloudUserState=false'));
    expect(service.isExportingDataSafetyPackage()).toBe(false);
  });

  it('downloads local queues and sync metadata even when there are no projects', async () => {
    const blob = new Blob(['{"payloadVersion":"2.0.0"}'], { type: 'application/json' });
    const createObjectURL = vi.fn(() => 'blob:data-safety-empty-projects');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    disasterBackupMock.buildLocalBlob.mockResolvedValue({
      payload: {
        coverage: {
          includesProjectData: true,
          includesCloudUserState: false,
          includesLocalState: true,
        },
      },
      blob,
      deferredCloudUserState: false,
    });
    const service = TestBed.inject(LocalBackupUIService);

    await service.handleDownloadDataSafetyPackage([]);

    expect(disasterBackupMock.buildLocalBlob).toHaveBeenCalledWith([], {
      autoBackupEnabled: false,
      autoBackupIntervalMs: LOCAL_BACKUP_CONFIG.DEFAULT_INTERVAL_MS,
    });
    expect(createObjectURL).toHaveBeenCalledWith(blob);
    expect(click).toHaveBeenCalledTimes(1);
    expect(alertMock).not.toHaveBeenCalledWith('没有可导出的项目');
  });

  it('loads restore preview directly from a selected data-safety package file', async () => {
    const exportData: ExportData = {
      metadata: {
        exportedAt: '2026-06-18T00:00:00.000Z',
        version: '2.0.0',
        appVersion: 'backup-restore',
        projectCount: 1,
        taskCount: 0,
        connectionCount: 0,
        attachmentCount: 0,
        checksum: '',
        exportType: 'full',
      },
      projects: [{
        id: 'project-1',
        name: 'Recovered',
        description: '',
        tasks: [],
        connections: [],
      }],
    };
    const backupData = {
      payloadVersion: '2.0.0',
      projects: [{ id: 'project-1', userId: 'user-1' }],
      tasks: [],
      connections: [],
      localState: {},
    } as unknown as BackupData;
    const file = new File([JSON.stringify(backupData)], 'portable-backup.json', {
      type: 'application/json',
    });
    importServiceMock.validateFile.mockResolvedValue({ valid: true, data: exportData });
    importServiceMock.generatePreview.mockResolvedValue({
      projects: [{ taskCount: 0, connectionCount: 0 }],
    });
    const service = TestBed.inject(LocalBackupUIService);

    await service.loadRestorePreviewFromFile(file, []);

    expect(importServiceMock.validateFile).toHaveBeenCalledWith(file);
    expect(service.restoreStep()).toBe('preview');
    expect(service.restorePreview()).toEqual(expect.objectContaining({ projects: 1 }));

    service.backFromRestorePreview();

    expect(service.restoreStep()).toBe('idle');
  });

  it('rejects malformed attachment outbox data before creating a pending restore', async () => {
    const backupData = {
      payloadVersion: '2.0.0',
      projects: [],
      tasks: [],
      connections: [],
      localState: {
        dataSafety: { ownerUserId: 'user-1' },
        attachmentUploadOutbox: [{
          operationId: 'attachment:create:attachment-1',
          attachmentId: 'attachment-1',
          blobKey: 'attachment-1',
          fileName: 'offline.txt',
          mimeType: 'text/plain',
          size: 2,
          createdAt: '2026-07-28T00:00:00.000Z',
          encoding: 'base64',
          blobBase64: 'TkY=',
        }],
      },
    } as unknown as BackupData;
    const file = new File([JSON.stringify(backupData)], 'unsafe-backup.json', {
      type: 'application/json',
    });
    importServiceMock.validateFile.mockImplementation(async candidate => {
      const parsed = JSON.parse(await candidate.text()) as BackupData;
      const data = convertBackupDataToExportData(parsed);
      return data
        ? { valid: true, data }
        : { valid: false, error: '本地备份数据转换失败' };
    });
    importServiceMock.generatePreview.mockResolvedValue({ projects: [] });
    const service = TestBed.inject(LocalBackupUIService);

    await service.loadRestorePreviewFromFile(file, []);
    await service.confirmRestore([]);

    expect(service.restoreStep()).toBe('error');
    expect(service.restorePreview()).toBeNull();
    expect(restoreTransactionMock.prepare).not.toHaveBeenCalled();
    expect(preparedRestoreRun).not.toHaveBeenCalled();
    expect(service.restoreResultMsg()).toBe('');
  });

  it('rejects malformed conflicts before preview or transaction preparation', async () => {
    const backupData = {
      payloadVersion: '2.0.0', projects: [], tasks: [], connections: [],
      localState: {
        dataSafety: { ownerUserId: 'user-1' },
        conflicts: [{ projectId: 'broken', ownerUserId: 'user-1' }],
      },
    } as unknown as BackupData;
    importServiceMock.validateFile.mockImplementation(async candidate => {
      const data = convertBackupDataToExportData(JSON.parse(await candidate.text()) as BackupData);
      return data ? { valid: true, data } : { valid: false, error: '本地备份数据转换失败' };
    });
    const service = TestBed.inject(LocalBackupUIService);
    await service.loadRestorePreviewFromFile(
      new File([JSON.stringify(backupData)], 'unsafe-conflicts.json', { type: 'application/json' }), [],
    );
    expect(service.restoreStep()).toBe('error');
    expect(importServiceMock.generatePreview).not.toHaveBeenCalled();
    expect(restoreTransactionMock.prepare).not.toHaveBeenCalled();
  });

  it('preflights malformed embedded command-store records before hold evidence or transaction preparation', async () => {
    const backupData = createCommandStoreBackup({
      schemaVersion: 1,
      ownerUserId: 'user-1',
      projections: [{
        key: 'user-1:projection:task:wrong-task',
        ownerUserId: 'user-1',
        entityType: 'task',
        entityId: 'task-1',
        value: { fields: { id: 'task-1' }, fieldVersions: {} },
        version: 1,
        updatedAt: '2026-12-13T00:00:00.000Z',
        schemaVersion: 1,
      }],
      commands: [],
      audits: [],
      quarantine: [],
      conflictEvidence: [],
    }, true);
    await prepareRestorePreview(backupData, createExportDataForRestore());
    const sentinelKey = getLocalBackupUiRestoreSentinelStorageKey('user-1');
    const originalBytes = '{"preserve":"ui-malformed-command-store-test"}';
    localStorage.setItem(sentinelKey, originalBytes);
    const setItem = vi.spyOn(localStorage, 'setItem');
    const service = TestBed.inject(LocalBackupUIService);

    await service.confirmRestore([]);

    expect(service.restoreStep()).toBe('error');
    expect(restoreTransactionMock.prepare).not.toHaveBeenCalled();
    expect(restoreStageMock.createOperations).not.toHaveBeenCalled();
    expect(attachmentRestoreHoldRegistryMock.importEvidence).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    expect(localStorage.getItem(sentinelKey)).toBe(originalBytes);
  });

  it('keeps preview-owned backup isolated from caller mutations during confirmation', async () => {
    const indexedDb = new IDBFactory();
    vi.stubGlobal('indexedDB', indexedDb);
    const backupData = createCommandStoreBackup({
      schemaVersion: 1, ownerUserId: 'user-1', projections: [], commands: [],
      audits: [], quarantine: [], conflictEvidence: [],
    }, true);
    await prepareRestorePreview(backupData, createExportDataForRestore());
    let release!: (value: IDBDatabaseInfo[]) => void;
    const databases = vi.spyOn(indexedDb, 'databases').mockImplementationOnce(
      () => new Promise(resolve => { release = resolve; }),
    );
    const pending = TestBed.inject(LocalBackupUIService).confirmRestore([]);
    await vi.waitFor(() => expect(databases).toHaveBeenCalled());
    backupData.localState!.attachmentRestoreHoldRegistry = { ownerUserId: 'foreign-owner' };
    release([]);
    await pending;
    expect(attachmentRestoreHoldRegistryMock.importEvidence).toHaveBeenCalledWith(
      expect.objectContaining({ ownerUserId: 'user-1' }), 'user-1',
    );
    expect(restoreTransactionMock.prepare).toHaveBeenCalledWith(expect.objectContaining({
      blackBoxBackup: expect.objectContaining({ localState: expect.objectContaining({
        attachmentRestoreHoldRegistry: expect.objectContaining({ ownerUserId: 'user-1' }),
      }) }),
    }));
  });

  it('rejects a physical cross-owner command-store collision before hold evidence or transaction preparation', async () => {
    const indexedDb = new IDBFactory();
    vi.stubGlobal('indexedDB', indexedDb);
    const collisionKey = 'user-1:command:collision-op';
    const backupData = createCommandStoreBackup({
      schemaVersion: 1,
      ownerUserId: 'user-1',
      projections: [],
      commands: [{
        key: collisionKey,
        ownerUserId: 'user-1',
        operationId: 'collision-op',
        entityType: 'task',
        entityId: 'task-1',
        command: { type: 'task.update' },
        status: 'pending',
        createdAt: '2026-12-13T00:00:00.000Z',
        updatedAt: '2026-12-13T00:00:00.000Z',
        schemaVersion: 1,
      }],
      audits: [],
      quarantine: [],
      conflictEvidence: [],
    }, true);
    await putRawOfflineCommandRecord(indexedDb, {
      key: collisionKey,
      ownerUserId: 'other-owner',
      operationId: 'foreign-operation',
      entityType: 'task',
      entityId: 'foreign-task',
      command: { type: 'task.update' },
      status: 'pending',
      createdAt: '2026-12-13T00:00:00.000Z',
      updatedAt: '2026-12-13T00:00:00.000Z',
      schemaVersion: 1,
    });
    await prepareRestorePreview(backupData, createExportDataForRestore());
    const sentinelKey = getLocalBackupUiRestoreSentinelStorageKey('user-1');
    const originalBytes = '{"preserve":"ui-cross-owner-collision-test"}';
    localStorage.setItem(sentinelKey, originalBytes);
    const setItem = vi.spyOn(localStorage, 'setItem');
    const service = TestBed.inject(LocalBackupUIService);

    await service.confirmRestore([]);

    expect(service.restoreStep()).toBe('error');
    expect(restoreTransactionMock.prepare).not.toHaveBeenCalled();
    expect(restoreStageMock.createOperations).not.toHaveBeenCalled();
    expect(attachmentRestoreHoldRegistryMock.importEvidence).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    expect(localStorage.getItem(sentinelKey)).toBe(originalBytes);
    await deleteRawDatabase(indexedDb, OFFLINE_COMMAND_STORE_DB_NAME);
  });

  it('aborts preparation when post-preview conflict tampering fails stage creation', async () => {
    const backupData = {
      payloadVersion: '2.0.0', projects: [], tasks: [], connections: [],
      localState: { dataSafety: { ownerUserId: 'user-1' }, conflicts: [] },
    } as unknown as BackupData;
    await prepareRestorePreview(backupData, createExportDataForRestore());
    backupData.localState!.conflicts = [{ ownerUserId: 'other-owner' }];
    restoreStageMock.createOperations.mockImplementationOnce(() => {
      throw new Error('conflict restore payload is invalid');
    });
    const service = TestBed.inject(LocalBackupUIService);
    await service.confirmRestore([]);

    expect(restoreTransactionMock.prepare).toHaveBeenCalledTimes(1);
    expect(abortPreparedRestore).toHaveBeenCalledTimes(1);
    expect(preparedRestoreRun).not.toHaveBeenCalled();
  });

  it('imports hold evidence only on confirmation and before preparing any entity mutation', async () => {
    const evidence = { schemaVersion: 1, format: 'ATTACHMENT_RESTORE_HOLD_REGISTRY_V1', ownerUserId: 'user-1',
      exportedAt: '2026-12-13T00:00:00.000Z', records: [], malformed: [] };
    const backupData = { payloadVersion: '2.0.0', projects: [], tasks: [], connections: [],
      localState: { dataSafety: { ownerUserId: 'user-1' }, attachmentRestoreHoldRegistry: evidence },
    } as unknown as BackupData;
    await prepareRestorePreview(backupData, createExportDataForRestore());
    expect(attachmentRestoreHoldRegistryMock.importEvidence).not.toHaveBeenCalled();
    const events: string[] = [];
    attachmentRestoreHoldRegistryMock.importEvidence.mockImplementationOnce(async () => {
      events.push('evidence'); return { imported: 0, rejected: 0, conflicts: 0 };
    });
    restoreTransactionMock.prepare.mockImplementationOnce(async () => {
      events.push('prepare'); throw new Error('stop before entity writes');
    });
    await TestBed.inject(LocalBackupUIService).confirmRestore([]);
    expect(attachmentRestoreHoldRegistryMock.importEvidence).toHaveBeenCalledWith(evidence, 'user-1');
    expect(events).toEqual(['evidence', 'prepare']);
  });

  it.each([{ imported: 0, rejected: 1, conflicts: 0 }, { imported: 0, rejected: 0, conflicts: 1 }])(
    'blocks entity restore when imported hold evidence is rejected or conflicting: %j', async result => {
      const backupData = { payloadVersion: '2.0.0', projects: [], tasks: [], connections: [],
        localState: { dataSafety: { ownerUserId: 'user-1' }, attachmentRestoreHoldRegistry: {
          ownerUserId: 'user-1', schemaVersion: 1, format: 'ATTACHMENT_RESTORE_HOLD_REGISTRY_V1',
          exportedAt: '2026-12-13T00:00:00.000Z', records: [], malformed: [],
        } },
      } as unknown as BackupData;
      await prepareRestorePreview(backupData, createExportDataForRestore());
      attachmentRestoreHoldRegistryMock.importEvidence.mockResolvedValueOnce(result);
      const service = TestBed.inject(LocalBackupUIService);
      await service.confirmRestore([]);
      expect(restoreTransactionMock.prepare).not.toHaveBeenCalled();
      expect(preparedRestoreRun).not.toHaveBeenCalled();
      expect(service.restoreStep()).toBe('error');
    });

  it('does not prepare entity mutations when hold evidence persistence fails', async () => {
    const backupData = { payloadVersion: '2.0.0', projects: [], tasks: [], connections: [],
      localState: { dataSafety: { ownerUserId: 'user-1' }, attachmentRestoreHoldRegistry: {
        ownerUserId: 'user-1', schemaVersion: 1, format: 'ATTACHMENT_RESTORE_HOLD_REGISTRY_V1',
        exportedAt: '2026-12-13T00:00:00.000Z', records: [], malformed: [],
      } },
    } as unknown as BackupData;
    await prepareRestorePreview(backupData, createExportDataForRestore());
    attachmentRestoreHoldRegistryMock.importEvidence.mockRejectedValueOnce(new Error('quota'));
    const service = TestBed.inject(LocalBackupUIService);
    await service.confirmRestore([]);
    expect(restoreTransactionMock.prepare).not.toHaveBeenCalled();
    expect(preparedRestoreRun).not.toHaveBeenCalled();
    expect(service.restoreStep()).toBe('error');
  });

  it('acquires the whole attachment hold run through one batched call', async () => {
    const backupData = {
      payloadVersion: '2.0.0',
      projects: [],
      tasks: [{
        id: 'task-1',
        projectId: 'project-1',
        attachments: [{ id: 'attachment-1', type: 'file', name: 'one.txt', url: 'blob:one', createdAt: '2026-12-12T00:00:00.000Z' }],
      }],
      connections: [],
      localState: { dataSafety: { ownerUserId: 'user-1' } },
    } as unknown as BackupData;
    attachmentRestoreHoldMock.acquireBatchedRun.mockResolvedValueOnce({
      kind: 'held',
      runId: 'a1221000-0000-4000-8000-000000000001',
      payloadDigest: 'a'.repeat(64),
      objectCount: 1,
      missingCount: 0,
      objects: [],
      batchCount: 3,
      readPageCount: 1,
    });
    await prepareRestorePreview(backupData, createExportDataForRestore());
    const service = TestBed.inject(LocalBackupUIService);

    await service.confirmRestore([]);

    expect(attachmentRestoreHoldMock.acquireBatchedRun).toHaveBeenCalledTimes(1);
    expect(attachmentRestoreHoldMock.acquire).not.toHaveBeenCalled();
    expect(attachmentRestoreHoldMock.acquireBatchedRun).toHaveBeenCalledWith(expect.objectContaining({
      ownerUserId: 'user-1',
      runId: 'a1221000-0000-4000-8000-000000000001',
      tasks: [expect.objectContaining({ id: 'task-1', projectId: 'project-1' })],
    }));
    expect(preparedRestoreRun).toHaveBeenCalledOnce();
  });

  it('preserves deletedAt on attachments in restore hold acquisition', async () => {
    const deletedAt = '2026-12-08T00:00:00.000Z';
    const backupData = {
      payloadVersion: '2.0.0',
      projects: [],
      connections: [],
      tasks: [{
        id: 'task-1',
        projectId: 'project-1',
        attachments: [
          {
            id: 'attachment-active', type: 'file', name: 'active.txt', url: 'blob:active',
            createdAt: '2026-12-12T00:00:00.000Z',
          },
          {
            id: 'attachment-deleted', type: 'file', name: 'deleted.txt', url: 'blob:deleted',
            createdAt: '2026-12-12T00:00:00.000Z', deletedAt,
          },
        ],
      }],
      localState: { dataSafety: { ownerUserId: 'user-1' } },
    } as unknown as BackupData;
    attachmentRestoreHoldMock.acquireBatchedRun.mockResolvedValueOnce({
      kind: 'held',
      runId: 'a1221000-0000-4000-8000-000000000001',
      payloadDigest: 'a'.repeat(64),
      objectCount: 1,
      missingCount: 0,
      objects: [],
      batchCount: 1,
      readPageCount: 0,
    });
    await prepareRestorePreview(backupData, createExportDataForRestore());
    const service = TestBed.inject(LocalBackupUIService);

    await service.confirmRestore([]);

    expect(attachmentRestoreHoldMock.acquireBatchedRun).toHaveBeenCalledWith(expect.objectContaining({
      tasks: [expect.objectContaining({
        id: 'task-1',
        projectId: 'project-1',
        attachments: [
          expect.objectContaining({ id: 'attachment-active' }),
          expect.objectContaining({ id: 'attachment-deleted', deletedAt }),
        ],
      })],
    }));
  });

  it('preserves thumbnailUrl on attachments in restore hold acquisition', async () => {
    const thumbnailUrl = 'https://example.supabase.co/storage/v1/object/sign/attachments/thumb.webp?token=redacted';
    const backupData = {
      payloadVersion: '2.0.0',
      projects: [],
      connections: [],
      tasks: [{
        id: 'task-1',
        projectId: 'project-1',
        attachments: [{
          id: 'attachment-with-thumb', type: 'file', name: 'photo.png', url: 'blob:photo',
          createdAt: '2026-12-12T00:00:00.000Z', thumbnailUrl,
        }],
      }],
      localState: { dataSafety: { ownerUserId: 'user-1' } },
    } as unknown as BackupData;
    attachmentRestoreHoldMock.acquireBatchedRun.mockResolvedValueOnce({
      kind: 'held',
      runId: 'a1221000-0000-4000-8000-000000000001',
      payloadDigest: 'a'.repeat(64),
      objectCount: 2,
      missingCount: 0,
      objects: [],
      batchCount: 1,
      readPageCount: 0,
    });
    await prepareRestorePreview(backupData, createExportDataForRestore());
    const service = TestBed.inject(LocalBackupUIService);

    await service.confirmRestore([]);

    expect(attachmentRestoreHoldMock.acquireBatchedRun).toHaveBeenCalledWith(expect.objectContaining({
      tasks: [expect.objectContaining({
        id: 'task-1',
        attachments: [expect.objectContaining({ id: 'attachment-with-thumb', thumbnailUrl })],
      })],
    }));
  });

  it('records partial batch evidence and stops before mutation when hold is unknown', async () => {
    const backupData = {
      payloadVersion: '2.0.0',
      projects: [],
      tasks: [],
      connections: [],
      localState: { dataSafety: { ownerUserId: 'user-1' } },
    } as unknown as BackupData;
    attachmentRestoreHoldMock.acquireBatchedRun.mockResolvedValueOnce({
      kind: 'unknown',
      reason: 'request-timeout',
      runId: 'a1221000-0000-4000-8000-000000000001',
      completedBatches: 1,
      totalBatches: 3,
      failedBatchIndex: 1,
    });
    await prepareRestorePreview(backupData, createExportDataForRestore());
    const service = TestBed.inject(LocalBackupUIService);

    await service.confirmRestore([]);

    expect(service.attachmentRestoreHoldStatus()).toBe('unknown');
    expect(service.restoreStep()).toBe('error');
    expect(preparedRestoreRun).not.toHaveBeenCalled();
    expect(abortPreparedRestore).toHaveBeenCalledOnce();
    expect(JSON.parse(localStorage.getItem('nanoflow:attachment-restore-hold-runs:user-1') ?? '[]')).toEqual([
      expect.objectContaining({
        runId: 'a1221000-0000-4000-8000-000000000001',
        reason: 'request-timeout',
        completedBatches: 1,
        totalBatches: 3,
        failedBatchIndex: 1,
      }),
    ]);
  });

  it('reports pending attachment upload restoration from the prepared stage result', async () => {
    const exportData: ExportData = {
      metadata: {
        exportedAt: '2026-06-18T00:00:00.000Z',
        version: '2.0.0',
        appVersion: 'backup-restore',
        projectCount: 1,
        taskCount: 0,
        connectionCount: 0,
        attachmentCount: 0,
        checksum: '',
        exportType: 'full',
      },
      projects: [{
        id: 'project-1',
        name: 'Recovered',
        description: '',
        tasks: [],
        connections: [],
      }],
    };
    const backupData = {
      payloadVersion: '2.0.0',
      projects: [],
      tasks: [],
      connections: [],
      localState: {
        dataSafety: { ownerUserId: 'user-1' },
        retryQueue: [{
          id: '33333333-3333-4333-8333-333333333333',
          operationId: '44444444-4444-4444-8444-444444444444',
          type: 'task',
          operation: 'upsert',
          data: { id: '55555555-5555-4555-8555-555555555555' },
          retryCount: 0,
          createdAt: Date.parse('2026-07-27T00:00:00.000Z'),
          sourceUserId: 'user-1',
        }],
        retryQueueMemoryEvidence: {
          source: 'memory',
          restorable: false,
          selection: 'none',
          encoding: 'lossless-tagged-json-v1',
          rawJson: '[["object",[["id",["string","memory-only-must-not-execute"]]]]]',
        },
        retryQueueCoverage: {
          schemaVersion: 1,
          ownerUserId: 'user-1',
          retryQueueContainsMemoryRows: false,
          memory: { restorable: false, mergedIntoRestorableQueue: false },
        },
        attachmentUploadOutbox: [{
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
        }],
      },
    } as unknown as BackupData;
    localBackupServiceMock.listBackupFiles.mockResolvedValue([{ name: 'backup.json', timestamp: 1, size: 1024 }]);
    localBackupServiceMock.readBackupFile.mockResolvedValue(new File([JSON.stringify(backupData)], 'backup.json', { type: 'application/json' }));
    importServiceMock.validateFile.mockResolvedValue({ valid: true, data: exportData, rawBackupData: backupData });
    importServiceMock.generatePreview.mockResolvedValue({
      projects: [{ taskCount: 0, connectionCount: 0 }],
    });
    preparedRestoreRun.mockResolvedValueOnce({
      status: 'completed',
      stageResults: { projects: 1, 'attachment-outbox': 1 },
    });
    const service = TestBed.inject(LocalBackupUIService);

    await service.handleRestoreFromLocalBackup();
    service.selectRestoreFile(0);
    await service.loadRestorePreview([]);
    expect(service.restorePreview()?.attachmentUploads).toBe(1);
    await service.confirmRestore([]);

    expect(restoreStageMock.createOperations).toHaveBeenCalledWith(expect.objectContaining({
      ownerUserId: 'user-1',
      backup: backupData,
    }));
    expect(restoreTransactionMock.prepare).toHaveBeenCalledWith(expect.objectContaining({
      retryQueueRestoreItems: backupData.localState?.retryQueue,
    }));
    const prepareInput = restoreTransactionMock.prepare.mock.calls.at(-1)?.[0] as {
      retryQueueRestoreItems?: Array<{ id?: string }>;
    };
    expect(prepareInput.retryQueueRestoreItems?.map(item => item.id)).toEqual([
      '33333333-3333-4333-8333-333333333333',
    ]);
    expect(JSON.stringify(prepareInput.retryQueueRestoreItems)).not.toContain('memory-only-must-not-execute');
    expect(importServiceMock.executeImport).not.toHaveBeenCalled();
    expect(attachmentUploadOutboxMock.savePendingUpload).not.toHaveBeenCalled();
    expect(service.restoreResultMsg()).toBe('恢复成功！已导入 1 个项目，已恢复 1 个待上传附件');
  });

  it('previews pending local queues before confirming local backup restore', async () => {
    const exportData: ExportData = {
      metadata: {
        exportedAt: '2026-06-18T00:00:00.000Z',
        version: '2.0.0',
        appVersion: 'backup-restore',
        projectCount: 1,
        taskCount: 2,
        connectionCount: 1,
        attachmentCount: 0,
        checksum: '',
        exportType: 'full',
      },
      projects: [{
        id: 'project-1',
        name: 'Recovered',
        description: '',
        tasks: [],
        connections: [],
      }],
    };
    const backupData = {
      payloadVersion: '2.0.0',
      projects: [],
      tasks: [],
      connections: [],
      localState: {
        dataSafety: { ownerUserId: 'user-1' },
        actionQueue: {
          actions: [
            {
              id: '88888888-8888-4888-8888-888888888888',
              operationId: '99999999-9999-4999-8999-999999999999',
              type: 'update',
              entityType: 'task',
              entityId: 'task-1',
              payload: { projectId: 'project-1' },
              timestamp: 1,
              retryCount: 0,
            },
          ],
        },
        retryQueue: [{ id: 'retry-1' }, { id: 'retry-2' }],
        deadLetters: [{ action: { id: 'dead-1' }, failedAt: '2026-06-18T00:00:00.000Z', reason: 'failed' }],
        conflicts: [{ id: 'conflict-1' }],
      },
    } as unknown as BackupData;
    localBackupServiceMock.listBackupFiles.mockResolvedValue([{ name: 'backup.json', timestamp: 1, size: 1024 }]);
    localBackupServiceMock.readBackupFile.mockResolvedValue(new File([JSON.stringify(backupData)], 'backup.json', { type: 'application/json' }));
    importServiceMock.validateFile.mockResolvedValue({ valid: true, data: exportData });
    importServiceMock.generatePreview.mockResolvedValue({
      projects: [{ taskCount: 2, connectionCount: 1 }],
    });
    const service = TestBed.inject(LocalBackupUIService);

    await service.handleRestoreFromLocalBackup();
    service.selectRestoreFile(0);
    await service.loadRestorePreview([]);

    expect(service.restorePreview()).toEqual({
      projects: 1,
      tasks: 2,
      connections: 1,
      attachmentUploads: 0,
      actionQueue: 1,
      retryQueue: 2,
      deadLetters: 1,
      conflicts: 1,
      projectCursors: 0,
      lastSyncTime: 0,
      replayLog: 0,
      lastWriteExplain: 0,
      taskTombstones: 0,
      connectionTombstones: 0,
    });
  });

  it('previews and restores validated data-safety metadata after project and queue restore succeeds', async () => {
    const exportData: ExportData = {
      metadata: {
        exportedAt: '2026-06-18T00:00:00.000Z',
        version: '2.0.0',
        appVersion: 'backup-restore',
        projectCount: 1,
        taskCount: 0,
        connectionCount: 0,
        attachmentCount: 0,
        checksum: '',
        exportType: 'full',
      },
      projects: [{
        id: 'project-1',
        name: 'Recovered',
        description: '',
        tasks: [],
        connections: [],
      }],
    };
    const backupData = {
      payloadVersion: '2.0.0',
      projects: [{ id: 'project-1', userId: 'user-1' }],
      tasks: [],
      connections: [],
      localState: {
        dataSafety: {
          schemaVersion: '1.0.0',
          ownerUserId: 'user-1',
        },
      },
    } as unknown as BackupData;
    const metadataCounts = {
      projectCursors: 1,
      lastSyncTime: 1,
      replayLog: 2,
      lastWriteExplain: 1,
      taskTombstones: 1,
      connectionTombstones: 1,
    };
    metadataRestoreMock.preview.mockResolvedValue({
      ownerUserId: 'user-1',
      target: {},
      counts: metadataCounts,
    });
    metadataRestoreMock.restore.mockResolvedValue(metadataCounts);
    localBackupServiceMock.listBackupFiles.mockResolvedValue([
      { name: 'backup.json', timestamp: 1, size: 1024 },
    ]);
    localBackupServiceMock.readBackupFile.mockResolvedValue(
      new File([JSON.stringify(backupData)], 'backup.json', { type: 'application/json' }),
    );
    importServiceMock.validateFile.mockResolvedValue({ valid: true, data: exportData });
    importServiceMock.generatePreview.mockResolvedValue({
      projects: [{ taskCount: 0, connectionCount: 0 }],
    });
    preparedRestoreRun.mockResolvedValueOnce({
      status: 'completed',
      stageResults: { projects: 1, metadata: metadataCounts },
    });
    const service = TestBed.inject(LocalBackupUIService);

    await service.handleRestoreFromLocalBackup();
    service.selectRestoreFile(0);
    await service.loadRestorePreview([]);

    expect(metadataRestoreMock.preview).toHaveBeenCalledWith(backupData, 'user-1');
    expect(service.restorePreview()).toEqual(expect.objectContaining(metadataCounts));

    await service.confirmRestore([]);

    expect(metadataRestoreMock.restore).not.toHaveBeenCalled();
    expect(restoreStageMock.createOperations).toHaveBeenCalledWith(expect.objectContaining({
      ownerUserId: 'user-1',
      backup: backupData,
    }));
    expect(service.restoreResultMsg()).toContain('已恢复 1 个项目同步游标');
    expect(service.restoreResultMsg()).toContain('已恢复 2 条写入审计');
    expect(service.restoreResultMsg()).toContain('已恢复最近写入解释');
  });


  it('reports a rolled-back restore without claiming success', async () => {
    const backupData = {
      payloadVersion: '2.0.0',
      projects: [],
      tasks: [],
      connections: [],
      localState: { dataSafety: { ownerUserId: 'user-1' } },
    } as unknown as BackupData;
    const exportData = createExportDataForRestore();
    await prepareRestorePreview(backupData, exportData);
    preparedRestoreRun.mockResolvedValueOnce({
      status: 'rolled-back',
      error: new Error('stage failed'),
      stageResults: {},
    });
    const service = TestBed.inject(LocalBackupUIService);

    await service.confirmRestore([]);

    expect(service.restoreStep()).toBe('error');
    expect(service.restoreError()).toContain('已恢复到写入前状态');
    expect(service.restoreResultMsg()).toBe('');
  });

  it('keeps a truthful blocked state when restore ownership is lost', async () => {
    const backupData = {
      payloadVersion: '2.0.0',
      projects: [],
      tasks: [],
      connections: [],
      localState: { dataSafety: { ownerUserId: 'user-1' } },
    } as unknown as BackupData;
    const exportData = createExportDataForRestore();
    await prepareRestorePreview(backupData, exportData);
    preparedRestoreRun.mockResolvedValueOnce({
      status: 'blocked',
      error: new Error('ownership lost'),
      ownershipLost: true,
      dataState: 'partial',
      stageResults: {},
    });
    const service = TestBed.inject(LocalBackupUIService);

    await service.confirmRestore([]);

    expect(service.restoreStep()).toBe('error');
    expect(service.restoreError()).toContain('恢复所有权已丢失');
    expect(service.restoreError()).toContain('安全标记和写入冻结已保留');
    expect(service.restoreResultMsg()).toBe('');
  });

  it('blocks restore preview when backup explicitly belongs to a different owner', async () => {
    const exportData: ExportData = {
      metadata: {
        exportedAt: '2026-06-18T00:00:00.000Z',
        version: '2.0.0',
        appVersion: 'backup-restore',
        projectCount: 1,
        taskCount: 0,
        connectionCount: 0,
        attachmentCount: 0,
        checksum: '',
        exportType: 'full',
      },
      projects: [{
        id: 'project-1',
        name: 'Other owner project',
        description: '',
        tasks: [],
        connections: [],
      }],
    };
    const backupData = {
      payloadVersion: '2.0.0',
      projects: [{ id: 'project-1', userId: 'other-user', name: 'Other owner project' }],
      tasks: [],
      connections: [],
      localState: {
        dataSafety: {
          schemaVersion: '1.0.0',
          exportedAt: '2026-06-18T00:00:00.000Z',
          ownerUserId: 'other-user',
          syncSnapshot: {
            syncState: { lastSyncTime: null, pendingCount: 0 },
            projectCursors: [],
            queueCounts: { retryQueue: 0, actionQueue: 0, deadLetters: 0 },
          },
          replayLog: [],
          replayPlan: {
            idempotencyKey: 'restore-plan-1',
            ownerUserId: 'other-user',
            exportedAt: '2026-06-18T00:00:00.000Z',
            steps: [],
            summary: {
              replayable: 0,
              inspectOnly: 0,
              retryQueue: 0,
              actionQueue: 0,
              auditLog: 0,
            },
          },
          lastWriteExplain: null,
        },
      },
    } as unknown as BackupData;
    localBackupServiceMock.listBackupFiles.mockResolvedValue([{ name: 'backup.json', timestamp: 1, size: 1024 }]);
    localBackupServiceMock.readBackupFile.mockResolvedValue(new File([JSON.stringify(backupData)], 'backup.json', { type: 'application/json' }));
    importServiceMock.validateFile.mockResolvedValue({ valid: true, data: exportData });
    importServiceMock.generatePreview.mockResolvedValue({
      projects: [{ taskCount: 0, connectionCount: 0 }],
    });
    const service = TestBed.inject(LocalBackupUIService);

    await service.handleRestoreFromLocalBackup();
    service.selectRestoreFile(0);
    await service.loadRestorePreview([]);

    expect(service.restoreStep()).toBe('error');
    expect(service.restoreError()).toContain('其他账号');
    expect(service.restorePreview()).toBeNull();
    expect(importServiceMock.generatePreview).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'owner evidence is missing',
      projects: [],
      localState: {},
    },
    {
      name: 'project owners disagree with the safety owner',
      projects: [{ id: 'project-1', userId: 'other-user' }],
      localState: { dataSafety: { ownerUserId: 'user-1' } },
    },
    {
      name: 'projects contain multiple owners',
      projects: [
        { id: 'project-1', userId: 'user-1' },
        { id: 'project-2', userId: 'other-user' },
      ],
      localState: { dataSafety: { ownerUserId: 'user-1' } },
    },
  ])('fails closed before preview when $name', async ({ projects, localState }) => {
    const backupData = {
      payloadVersion: '2.0.0',
      projects,
      tasks: [],
      connections: [],
      localState,
    } as unknown as BackupData;
    await prepareRestorePreview(backupData, createExportDataForRestore());
    const service = TestBed.inject(LocalBackupUIService);

    expect(service.restoreStep()).toBe('error');
    expect(service.restoreError()).toContain('无法验证本地备份所属账号');
    expect(service.restorePreview()).toBeNull();
    expect(importServiceMock.generatePreview).not.toHaveBeenCalled();
    expect(metadataRestoreMock.preview).not.toHaveBeenCalled();
    expect(restoreTransactionMock.prepare).not.toHaveBeenCalled();
  });

  function createExportDataForRestore(): ExportData {
    return {
      metadata: {
        exportedAt: '2026-07-27T00:00:00.000Z',
        version: '2.0.0',
        appVersion: 'phase-2c1-test',
        projectCount: 1,
        taskCount: 0,
        connectionCount: 0,
        attachmentCount: 0,
        checksum: '',
        exportType: 'full',
      },
      projects: [{
        id: 'project-1',
        name: 'Recovered',
        description: '',
        tasks: [],
        connections: [],
      }],
    };
  }

  function createCommandStoreBackup(
    offlineCommandStore: unknown,
    includeHoldEvidence: boolean,
  ): BackupData {
    return {
      payloadVersion: '2.0.0',
      projects: [],
      tasks: [],
      connections: [],
      localState: {
        dataSafety: {
          ownerUserId: 'user-1',
          offlineCommandStore,
        },
        ...(includeHoldEvidence
          ? {
              attachmentRestoreHoldRegistry: {
                schemaVersion: 1,
                format: 'ATTACHMENT_RESTORE_HOLD_REGISTRY_V1',
                ownerUserId: 'user-1',
                exportedAt: '2026-12-13T00:00:00.000Z',
                records: [],
                malformed: [],
              },
            }
          : {}),
      },
    } as unknown as BackupData;
  }

  async function prepareRestorePreview(
    backupData: BackupData,
    exportData: ExportData,
  ): Promise<void> {
    localBackupServiceMock.listBackupFiles.mockResolvedValue([
      { name: 'backup.json', timestamp: 1, size: 1024 },
    ]);
    localBackupServiceMock.readBackupFile.mockResolvedValue(
      new File([JSON.stringify(backupData)], 'backup.json', { type: 'application/json' }),
    );
    importServiceMock.validateFile.mockResolvedValue({
      valid: true,
      data: exportData,
      rawBackupData: backupData,
    });
    importServiceMock.generatePreview.mockResolvedValue({
      projects: [{ taskCount: 0, connectionCount: 0 }],
    });
    const service = TestBed.inject(LocalBackupUIService);
    await service.handleRestoreFromLocalBackup();
    service.selectRestoreFile(0);
    await service.loadRestorePreview([]);
  }


  describe('raw evidence fallback', () => {
    const rawEvidence = {
      schemaVersion: '1.0.0' as const,
      exportKind: 'raw-evidence' as const,
      restorable: false as const,
      ownerUserId: 'user-1',
      exportedAt: '2026-12-08T00:00:00.000Z',
      reason: 'Connection conn-1 in project project-1 has invalid identityVersion: bad',
      raw: { projects: [], tasks: [], connections: [], syncCursors: [], meta: null },
      localState: {
        offlineSnapshot: { localStorage: null, indexedDb: null, pendingWrites: [] },
        projectCursors: [],
        storeMeta: null,
        coverage: {
          localStorageSnapshot: false,
          indexedDbSnapshot: false,
          cursorStoreRead: false,
          storeMeta: false,
          pendingWrites: true,
          cursors: { expectedProjectIds: [], foundProjectIds: [], missingProjectIds: [] },
        },
      },
    };

    it('never resolves ProjectStateService during construction, restore, or strict export', async () => {
      const projectStateFactory = vi.fn((): ProjectStateService => {
        throw new TypeError('ProjectStateService must not be constructed');
      });
      TestBed.overrideProvider(ProjectStateService, {
        useFactory: () => projectStateFactory(),
      });
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
      try {
        const service = TestBed.inject(LocalBackupUIService);
        expect(projectStateFactory).not.toHaveBeenCalled();

        const exportData: ExportData = {
          metadata: {
            exportedAt: '2026-06-18T00:00:00.000Z', version: '2.0.0', appVersion: 'backup-restore',
            projectCount: 1, taskCount: 0, connectionCount: 0, attachmentCount: 0, checksum: '', exportType: 'full',
          },
          projects: [{ id: 'project-1', name: 'Recovered', description: '', createdAt: '2026-01-01T00:00:00.000Z', tasks: [], connections: [] }],
        };
        const backupData = {
          payloadVersion: '2.0.0',
          projects: [],
          tasks: [],
          connections: [],
          localState: {
            dataSafety: { ownerUserId: 'user-1' },
            retryQueue: [],
            deadLetters: [],
            conflicts: [],
          },
        } as unknown as BackupData;
        localBackupServiceMock.listBackupFiles.mockResolvedValue([{ name: 'backup.json', timestamp: 1, size: 1024 }]);
        localBackupServiceMock.readBackupFile.mockResolvedValue(new File([JSON.stringify(backupData)], 'backup.json', { type: 'application/json' }));
        importServiceMock.validateFile.mockResolvedValue({ valid: true, data: exportData });
        importServiceMock.generatePreview.mockResolvedValue({ projects: [{ taskCount: 0, connectionCount: 0 }] });

        await service.handleRestoreFromLocalBackup();
        service.selectRestoreFile(0);
        await service.loadRestorePreview([]);
        await service.confirmRestore([]);
        expect(service.restoreStep()).toBe('done');
        expect(projectStateFactory).not.toHaveBeenCalled();

        vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:strict'), revokeObjectURL: vi.fn() });
        disasterBackupMock.buildLocalBlob.mockResolvedValueOnce({ blob: new Blob(['safe']), deferredCloudUserState: false });
        await service.handleDownloadDataSafetyPackage([]);
        expect(click).toHaveBeenCalledOnce();
        expect(projectStateFactory).not.toHaveBeenCalled();
        expect(disasterBackupMock.readRawExportEvidence).not.toHaveBeenCalled();
      } finally {
        click.mockRestore();
      }
    });

    it('resolves ProjectStateService once in raw fallback and reads current authoritative entities each time', async () => {
      const byOwner = new Map<string, Project[]>([
        ['user-1', [{ id: 'project-1', name: 'Owner A', description: '', createdDate: '2026-01-01T00:00:00.000Z', tasks: [], connections: [] } as Project]],
      ]);
      const projectState = { getProjectsWithCurrentData: vi.fn((): Project[] => byOwner.get('user-1')!) };
      const projectStateFactory = vi.fn((): ProjectStateService => projectState as unknown as ProjectStateService);
      TestBed.overrideProvider(ProjectStateService, {
        useFactory: () => projectStateFactory(),
      });
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
      vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:raw'), revokeObjectURL: vi.fn() });

      try {
        const service = TestBed.inject(LocalBackupUIService);
        expect(projectStateFactory).not.toHaveBeenCalled();
        disasterBackupMock.buildLocalBlob.mockRejectedValueOnce(
          new ExportConnectionIdentityVersionError('project-1', 'conn-1', 'bad'),
        );
        let providerReads = 0;
        disasterBackupMock.readRawExportEvidence.mockImplementationOnce(async (projects: () => Project[]) => {
          const first = projects();
          providerReads += 1;
          // Mutate the authoritative store between reads: the callback must not cache a shell.
          byOwner.set('user-1', [{ id: 'project-1', name: 'Owner A (latest)', description: '', createdDate: '2026-01-01T00:00:00.000Z', tasks: [], connections: [] } as Project]);
          const second = projects();
          providerReads += 1;
          expect(first[0]?.name).toBe('Owner A');
          expect(second[0]?.name).toBe('Owner A (latest)');
          return {
            source: { projects: second, tasks: [], connections: [], syncCursors: [], meta: null },
            localState: rawEvidence.localState,
          } as never;
        });

        await service.handleDownloadDataSafetyPackage([]);

        expect(projectStateFactory).toHaveBeenCalledOnce();
        // Calls: adapter fence -> raw readback -> adapter fence (owner fence retained), plus our 2 provider reads.
        expect(projectState.getProjectsWithCurrentData).toHaveBeenCalledTimes(2);
        expect(providerReads).toBe(2);
        expect(click).toHaveBeenCalledOnce();
        expect(alertMock).toHaveBeenCalledWith(expect.stringContaining('不可直接恢复'));

        disasterBackupMock.buildLocalBlob.mockResolvedValueOnce({ blob: new Blob(['safe']), deferredCloudUserState: false });
        await service.handleDownloadDataSafetyPackage([]);
        expect(projectStateFactory).toHaveBeenCalledOnce();
      } finally {
        click.mockRestore();
      }
    });
    it('downloads non-restorable raw evidence only for the typed identity error', async () => {
      const createObjectURL = vi.fn(() => 'blob:raw');
      vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
      const projects = [{ id: 'project-1' }] as never;
      disasterBackupMock.buildLocalBlob.mockRejectedValueOnce(
        new ExportConnectionIdentityVersionError('project-1', 'conn-1', 'bad'),
      );
      disasterBackupMock.readRawExportEvidence.mockResolvedValueOnce({
        source: {
          projects: [{ id: 'project-1', connections: [{ id: 'conn-1', identityVersion: NaN }] }],
          tasks: [],
          connections: [],
          syncCursors: [],
          meta: null,
        },
        localState: rawEvidence.localState,
      });
      const downloaded: Blob[] = [];
      const createObjectURLWithCapture = vi.fn((blob: Blob) => { downloaded.push(blob); return 'blob:raw'; });
      vi.stubGlobal('URL', { createObjectURL: createObjectURLWithCapture, revokeObjectURL: vi.fn() });
      const service = TestBed.inject(LocalBackupUIService);

      await service.handleDownloadDataSafetyPackage(projects);

      expect(disasterBackupMock.readRawExportEvidence).toHaveBeenCalledWith(
        expect.any(Function),
        { ownerUserId: 'user-1', authFence: 'auth-fence-a' },
      );
      expect(click).toHaveBeenCalledOnce();
      expect(downloaded).toHaveLength(1);
      const parsed = JSON.parse(await downloaded[0].text());
      expect(parsed.raw.projects[0].connections[0].identityVersion).toBeNull();
      expect(parsed.encoding.anomalies).toContainEqual({
        path: ['raw', 'projects', 0, 'connections', 0, 'identityVersion'],
        type: 'nan',
        value: 'NaN',
        rawPlaceholder: null,
      });
      expect(alertMock).toHaveBeenCalledWith(expect.stringContaining('不可直接恢复'));
      expect(service.isExportingDataSafetyPackage()).toBe(false);
      click.mockRestore();
    });

    it('does not fall back for non-identity failures or report raw success', async () => {
      disasterBackupMock.buildLocalBlob.mockRejectedValueOnce(new Error('owner changed'));
      const service = TestBed.inject(LocalBackupUIService);
      await service.handleDownloadDataSafetyPackage([]);
      expect(disasterBackupMock.readRawExportEvidence).not.toHaveBeenCalled();

      disasterBackupMock.buildLocalBlob.mockReset();
      disasterBackupMock.buildLocalBlob.mockRejectedValueOnce(
        new ExportConnectionIdentityVersionError('project-1', 'conn-1', 'bad'),
      );
      disasterBackupMock.readRawExportEvidence.mockRejectedValueOnce(new Error('IndexedDB read failed'));
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
      await service.handleDownloadDataSafetyPackage([]);
      expect(click).not.toHaveBeenCalled();
      expect(alertMock).not.toHaveBeenCalledWith(expect.stringContaining('不可直接恢复'));
      click.mockRestore();
    });

    it('does not download or report raw success when structuredClone rejects with DataCloneError', async () => {
      disasterBackupMock.buildLocalBlob.mockRejectedValueOnce(
        new ExportConnectionIdentityVersionError('project-1', 'conn-1', 'bad'),
      );
      disasterBackupMock.readRawExportEvidence.mockRejectedValueOnce(
        Object.assign(new Error('structuredClone rejected function'), { name: 'DataCloneError' }),
      );
      const createObjectURL = vi.fn(() => 'blob:raw');
      vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
      const service = TestBed.inject(LocalBackupUIService);

      await service.handleDownloadDataSafetyPackage([]);

      expect(click).not.toHaveBeenCalled();
      expect(createObjectURL).not.toHaveBeenCalled();
      expect(alertMock).not.toHaveBeenCalledWith(expect.stringContaining('不可直接恢复'));
      expect(alertMock).toHaveBeenCalledWith(expect.stringContaining('安全包导出失败'));
      expect(service.isExportingDataSafetyPackage()).toBe(false);
      click.mockRestore();
    });
  });

  describe('device-local original export', () => {
    it('cancels before any original read or download', async () => {
      confirmMock.mockReturnValue(false);
      const createObjectURL = vi.fn(() => 'blob:device-original');
      vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
      const service = TestBed.inject(LocalBackupUIService);

      await service.handleDownloadDeviceLocalOriginal();

      expect(confirmMock).toHaveBeenCalledWith('设备原件可能含其他账号数据，仅供检查，不能直接恢复。是否导出？');
      expect(disasterBackupMock.buildDeviceLocalOriginalBlob).not.toHaveBeenCalled();
      expect(createObjectURL).not.toHaveBeenCalled();
      expect(click).not.toHaveBeenCalled();
    });

    it('downloads one explicit original and never attributes an owner', async () => {
      const blob = new Blob(['{"exportKind":"raw-local-storage-original"}'], { type: 'application/json' });
      const createObjectURL = vi.fn(() => 'blob:device-original');
      vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
      disasterBackupMock.buildDeviceLocalOriginalBlob.mockResolvedValue({
        blob, filename: 'nanoflow-device-local-original-test.json',
      });
      const service = TestBed.inject(LocalBackupUIService);

      await service.handleDownloadDeviceLocalOriginal();

      expect(disasterBackupMock.buildDeviceLocalOriginalBlob).toHaveBeenCalledWith({ authFence: 'auth-fence-a' });
      expect(disasterBackupMock.buildLocalBlob).not.toHaveBeenCalled();
      expect(disasterBackupMock.readRawExportEvidence).not.toHaveBeenCalled();
      expect(createObjectURL).toHaveBeenCalledWith(blob);
      expect(click).toHaveBeenCalledTimes(1);
      expect(alertMock).not.toHaveBeenCalled();
      expect(service.isExportingDeviceLocalOriginal()).toBe(false);
    });

    it('reports no exception original without a download or fake success', async () => {
      const createObjectURL = vi.fn(() => 'blob:device-original');
      vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
      disasterBackupMock.buildDeviceLocalOriginalBlob.mockResolvedValue(null);
      const service = TestBed.inject(LocalBackupUIService);

      await service.handleDownloadDeviceLocalOriginal();

      expect(createObjectURL).not.toHaveBeenCalled();
      expect(click).not.toHaveBeenCalled();
      expect(alertMock).toHaveBeenCalledWith('没有可导出的异常原件');
      expect(alertMock).not.toHaveBeenCalledWith(expect.stringContaining('已导出'));
    });

    it('rejects a fence change during confirmation before any original read', async () => {
      const createObjectURL = vi.fn(() => 'blob:device-original');
      vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
      authMock.captureAuthIdentityFence.mockReturnValueOnce('auth-fence-a').mockReturnValue('auth-fence-b');
      const service = TestBed.inject(LocalBackupUIService);

      await service.handleDownloadDeviceLocalOriginal();

      expect(confirmMock).toHaveBeenCalledTimes(1);
      expect(disasterBackupMock.buildDeviceLocalOriginalBlob).not.toHaveBeenCalled();
      expect(createObjectURL).not.toHaveBeenCalled();
      expect(click).not.toHaveBeenCalled();
      expect(alertMock).toHaveBeenCalledWith('设备原件导出失败：身份已变化');
    });

    it('rejects a fence change after the read without downloading', async () => {
      const createObjectURL = vi.fn(() => 'blob:device-original');
      vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
      const blob = new Blob(['{}'], { type: 'application/json' });
      disasterBackupMock.buildDeviceLocalOriginalBlob.mockResolvedValue({ blob, filename: 'x.json' });
      authMock.captureAuthIdentityFence
        .mockReturnValueOnce('auth-fence-a')
        .mockReturnValueOnce('auth-fence-a')
        .mockReturnValue('auth-fence-b');
      const service = TestBed.inject(LocalBackupUIService);

      await service.handleDownloadDeviceLocalOriginal();

      expect(disasterBackupMock.buildDeviceLocalOriginalBlob).toHaveBeenCalledTimes(1);
      expect(createObjectURL).not.toHaveBeenCalled();
      expect(click).not.toHaveBeenCalled();
      expect(alertMock).not.toHaveBeenCalledWith(expect.stringContaining('已导出'));
    });

    it('does not re-enter while confirmation is still in progress', async () => {
      let service!: LocalBackupUIService;
      let nested: Promise<void> | undefined;
      confirmMock.mockImplementation(() => {
        nested = service.handleDownloadDeviceLocalOriginal();
        return false;
      });
      service = TestBed.inject(LocalBackupUIService);

      await service.handleDownloadDeviceLocalOriginal();
      await nested;

      expect(confirmMock).toHaveBeenCalledTimes(1);
      expect(disasterBackupMock.buildDeviceLocalOriginalBlob).not.toHaveBeenCalled();
      expect(service.isExportingDeviceLocalOriginal()).toBe(false);
    });

    it('never falls back after original failure', async () => {
      const createObjectURL = vi.fn(() => 'blob:device-original');
      vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
      disasterBackupMock.buildDeviceLocalOriginalBlob.mockRejectedValue(new Error('原件读取失败'));
      const service = TestBed.inject(LocalBackupUIService);

      await service.handleDownloadDeviceLocalOriginal();

      expect(disasterBackupMock.buildLocalBlob).not.toHaveBeenCalled();
      expect(disasterBackupMock.readRawExportEvidence).not.toHaveBeenCalled();
      expect(createObjectURL).not.toHaveBeenCalled();
      expect(click).not.toHaveBeenCalled();
      expect(alertMock).toHaveBeenCalledWith('设备原件导出失败：原件读取失败');
    });
  });

  describe('attachment hold registry integration', () => {
    const RUN_ID = 'a1221000-0000-4000-8000-000000000001';
    const RESTORE_RUN_ID = 'b1221000-0000-4000-8000-000000000002';

    function backupWithAttachment(): BackupData {
      return {
        payloadVersion: '2.0.0',
        projects: [],
        tasks: [{
          id: 'task-1',
          projectId: 'project-1',
          attachments: [{ id: 'attachment-1', type: 'file', name: 'one.txt', url: 'blob:one', createdAt: '2026-12-12T00:00:00.000Z' }],
        }],
        connections: [],
        localState: { dataSafety: { ownerUserId: 'user-1' } },
      } as unknown as BackupData;
    }

    function heldResult() {
      return {
        kind: 'held' as const,
        runId: RUN_ID,
        payloadDigest: 'a'.repeat(64),
        objectCount: 1,
        missingCount: 0,
        objects: [],
        batchCount: 1,
        readPageCount: 0,
      };
    }

    it('persists intent before acquire and records held then restored-local', async () => {
      attachmentRestoreHoldMock.acquireBatchedRun.mockResolvedValueOnce(heldResult());
      await prepareRestorePreview(backupWithAttachment(), createExportDataForRestore());
      const service = TestBed.inject(LocalBackupUIService);

      await service.confirmRestore([]);

      expect(attachmentRestoreHoldRegistryMock.begin).toHaveBeenCalledWith({
        ownerUserId: 'user-1',
        runId: RUN_ID,
        actionQueueRestoreRunId: RESTORE_RUN_ID,
        sourceKind: 'local-file',
        sourceChecksum: 'sha256:' + 'a'.repeat(64),
        authFence: 'auth-fence-a',
      });
      expect(attachmentRestoreHoldRegistryMock.begin.mock.invocationCallOrder[0])
        .toBeLessThan(attachmentRestoreHoldMock.acquireBatchedRun.mock.invocationCallOrder[0]);
      expect(attachmentRestoreHoldRegistryMock.recordAcquire).toHaveBeenCalledWith(expect.objectContaining({
        ownerUserId: 'user-1',
        runId: RUN_ID,
        result: expect.objectContaining({ kind: 'held', payloadDigest: 'a'.repeat(64), objectCount: 1 }),
      }));
      expect(attachmentRestoreHoldRegistryMock.markRestoreRunning).toHaveBeenCalledWith(
        'user-1', RUN_ID, 'auth-fence-a',
      );
      // The prepared transaction durably confirms the outcome before reopening
      // writers. UI must not issue a second late terminal write.
      expect(attachmentRestoreHoldRegistryMock.recordRestoreOutcome).not.toHaveBeenCalled();
      expect(service.restoreStep()).toBe('done');
      expect(service.restoreResultMsg()).toBe('本地已恢复，附件待确认');
    });

    it('does not start a hold lifecycle when attachments require no remote object protection', async () => {
      attachmentRestoreHoldMock.acquireBatchedRun.mockResolvedValueOnce({ kind: 'not-required' });
      await prepareRestorePreview(backupWithAttachment(), createExportDataForRestore());
      const service = TestBed.inject(LocalBackupUIService);
      await service.confirmRestore([]);
      expect(attachmentRestoreHoldRegistryMock.recordAcquire).toHaveBeenCalledWith(expect.objectContaining({
        result: { kind: 'not-required' },
      }));
      expect(attachmentRestoreHoldRegistryMock.markRestoreRunning).not.toHaveBeenCalled();
      expect(attachmentRestoreHoldRegistryMock.recordRestoreOutcome).not.toHaveBeenCalled();
      expect(preparedRestoreRun).toHaveBeenCalledOnce();
      expect(service.restoreStep()).toBe('done');
    });

    it('stops before local mutation when the not-required record cannot be persisted', async () => {
      attachmentRestoreHoldMock.acquireBatchedRun.mockResolvedValueOnce({ kind: 'not-required' });
      attachmentRestoreHoldRegistryMock.recordAcquire.mockRejectedValueOnce(new Error('idb-write-failed'));
      await prepareRestorePreview(backupWithAttachment(), createExportDataForRestore());
      const service = TestBed.inject(LocalBackupUIService);

      await service.confirmRestore([]);

      expect(preparedRestoreRun).not.toHaveBeenCalled();
      expect(abortPreparedRestore).toHaveBeenCalledOnce();
      expect(service.attachmentRestoreHoldStatus()).toBe('unknown');
      expect(service.restoreStep()).toBe('error');
    });

    it('fails closed before acquiring when hold intent cannot be persisted', async () => {
      attachmentRestoreHoldRegistryMock.begin.mockRejectedValueOnce(new Error('idb-unavailable'));
      await prepareRestorePreview(backupWithAttachment(), createExportDataForRestore());
      const service = TestBed.inject(LocalBackupUIService);

      await service.confirmRestore([]);

      expect(attachmentRestoreHoldMock.acquireBatchedRun).not.toHaveBeenCalled();
      expect(preparedRestoreRun).not.toHaveBeenCalled();
      expect(abortPreparedRestore).toHaveBeenCalledOnce();
      expect(service.attachmentRestoreHoldStatus()).toBe('unknown');
      expect(service.restoreStep()).toBe('error');
    });

    it('stops before local mutation when the held record cannot be persisted', async () => {
      attachmentRestoreHoldMock.acquireBatchedRun.mockResolvedValueOnce(heldResult());
      attachmentRestoreHoldRegistryMock.recordAcquire.mockRejectedValueOnce(new Error('idb-write-failed'));
      await prepareRestorePreview(backupWithAttachment(), createExportDataForRestore());
      const service = TestBed.inject(LocalBackupUIService);

      await service.confirmRestore([]);

      expect(preparedRestoreRun).not.toHaveBeenCalled();
      expect(abortPreparedRestore).toHaveBeenCalledOnce();
      expect(service.attachmentRestoreHoldStatus()).toBe('unknown');
      expect(service.restoreStep()).toBe('error');
    });

    it('keeps transaction finalization failure blocked without rewriting its receipt', async () => {
      attachmentRestoreHoldMock.acquireBatchedRun.mockResolvedValueOnce(heldResult());
      preparedRestoreRun.mockResolvedValueOnce({ status: 'blocked', ownershipLost: false,
        dataState: 'completed', error: new Error('idb-write-failed'), stageResults: {} });
      await prepareRestorePreview(backupWithAttachment(), createExportDataForRestore());
      const service = TestBed.inject(LocalBackupUIService);

      await service.confirmRestore([]);

      expect(preparedRestoreRun).toHaveBeenCalledOnce();
      expect(service.attachmentRestoreHoldStatus()).toBe('unknown');
      expect(service.restoreStep()).toBe('error');
      expect(service.restoreResultMsg()).not.toBe('本地已恢复，附件待确认');
      expect(service.restoreError()).toContain('安全标记和写入冻结已保留');
      expect(attachmentRestoreHoldRegistryMock.recordRestoreOutcome).not.toHaveBeenCalled();
    });

    it('records rollback-complete when the restore transaction rolled back', async () => {
      attachmentRestoreHoldMock.acquireBatchedRun.mockResolvedValueOnce(heldResult());
      preparedRestoreRun.mockResolvedValueOnce({
        status: 'rolled-back',
        error: new Error('stage-failed'),
        stageResults: {},
      });
      await prepareRestorePreview(backupWithAttachment(), createExportDataForRestore());
      const service = TestBed.inject(LocalBackupUIService);

      await service.confirmRestore([]);

      expect(attachmentRestoreHoldRegistryMock.recordRestoreOutcome).not.toHaveBeenCalled();
      expect(service.restoreStep()).toBe('error');
    });

    it('records ownership-lost instead of success when the owner changes during the run', async () => {
      attachmentRestoreHoldMock.acquireBatchedRun.mockResolvedValueOnce(heldResult());
      preparedRestoreRun.mockImplementationOnce(async () => {
        authMock.currentUserId.mockReturnValue('user-2');
        return { status: 'completed', stageResults: { projects: 1 } };
      });
      await prepareRestorePreview(backupWithAttachment(), createExportDataForRestore());
      const service = TestBed.inject(LocalBackupUIService);

      await service.confirmRestore([]);

      expect(attachmentRestoreHoldRegistryMock.recordRestoreOutcome).toHaveBeenCalledWith(expect.objectContaining({
        runId: RUN_ID,
        outcome: 'ownership-lost',
      }));
      expect(service.restoreResultMsg()).toBe('');
    });

    it('does not truncate legacy hold markers at twenty entries', async () => {
      const key = 'nanoflow:attachment-restore-hold-runs:user-1';
      const seeded = Array.from({ length: 25 }, (_, index) => ({
        runId: 'seed-' + index,
        reason: 'seed',
        recordedAt: '2026-12-12T00:00:00.000Z',
      }));
      localStorage.setItem(key, JSON.stringify(seeded));
      attachmentRestoreHoldMock.acquireBatchedRun.mockResolvedValueOnce({
        kind: 'unknown',
        reason: 'request-timeout',
        runId: RUN_ID,
        completedBatches: 0,
        totalBatches: 1,
        failedBatchIndex: 0,
      });
      await prepareRestorePreview({
        payloadVersion: '2.0.0', projects: [], tasks: [], connections: [],
        localState: { dataSafety: { ownerUserId: 'user-1' } },
      } as unknown as BackupData, createExportDataForRestore());
      const service = TestBed.inject(LocalBackupUIService);

      await service.confirmRestore([]);

      const stored = JSON.parse(localStorage.getItem(key) ?? '[]') as Array<{ runId: string }>;
      expect(stored).toHaveLength(26);
      expect(stored[0]?.runId).toBe('seed-0');
      expect(stored.at(-1)?.runId).toBe(RUN_ID);
    });

    it('preserves malformed legacy hold marker bytes', async () => {
      const key = 'nanoflow:attachment-restore-hold-runs:user-1';
      localStorage.setItem(key, 'not-json{');
      attachmentRestoreHoldMock.acquireBatchedRun.mockResolvedValueOnce({
        kind: 'unknown',
        reason: 'request-timeout',
        runId: RUN_ID,
        completedBatches: 0,
        totalBatches: 1,
        failedBatchIndex: 0,
      });
      await prepareRestorePreview({
        payloadVersion: '2.0.0', projects: [], tasks: [], connections: [],
        localState: { dataSafety: { ownerUserId: 'user-1' } },
      } as unknown as BackupData, createExportDataForRestore());
      const service = TestBed.inject(LocalBackupUIService);

      await service.confirmRestore([]);

      expect(localStorage.getItem(key)).toBe('not-json{');
      expect(service.restoreStep()).toBe('error');
    });
  });
});

function putRawOfflineCommandRecord(
  indexedDb: IDBFactory,
  record: Record<string, unknown>,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDb.open(OFFLINE_COMMAND_STORE_DB_NAME, 2);
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = () => {
      for (const storeName of Object.values(OFFLINE_COMMAND_STORE_NAMES)) {
        if (!request.result.objectStoreNames.contains(storeName)) {
          request.result.createObjectStore(storeName, { keyPath: 'key' });
        }
      }
    };
    request.onsuccess = () => {
      const rawDb = request.result;
      const tx = rawDb.transaction(OFFLINE_COMMAND_STORE_NAMES.commands, 'readwrite');
      tx.objectStore(OFFLINE_COMMAND_STORE_NAMES.commands).put(record);
      tx.oncomplete = () => { rawDb.close(); resolve(); };
      tx.onerror = () => { rawDb.close(); reject(tx.error); };
      tx.onabort = () => { rawDb.close(); reject(tx.error ?? new Error('raw command-store transaction aborted')); };
    };
  });
}

function deleteRawDatabase(indexedDb: IDBFactory, dbName: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDb.deleteDatabase(dbName);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error('raw test database delete failed'));
    request.onblocked = () => reject(new Error('raw test database delete blocked'));
  });
}
