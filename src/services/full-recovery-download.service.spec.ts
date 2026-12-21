import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';

import { Injector, signal } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from './auth.service';
import { DisasterBackupService } from './disaster-backup.service';
import { createBackupPreferenceEvidenceIncompleteError } from './disaster-backup-preference-evidence';
import { FullRecoveryDownloadService } from './full-recovery-download.service';
import { LoggerService } from './logger.service';
import { ProjectStateService } from './project-state.service';
import { ToastService } from './toast.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import { DisasterBackupLocalStateReader } from './disaster-backup-local-state.reader';
import { DataSafetyAuditPersistence } from './data-safety-audit-persistence';
import { RetryQueueService } from '../core-bridge';
import {
  RETRY_QUEUE_EXPORT_DIVERGENCE_CODE,
  RETRY_QUEUE_FENCE_UNREADABLE_CODE,
  RETRY_QUEUE_FENCE_UNRESOLVED_CODE,
  RETRY_QUEUE_ITEM_INVALID_CODE,
  RETRY_QUEUE_MEMORY_EVIDENCE_UNAVAILABLE_CODE,
  RETRY_QUEUE_MEMORY_PROVIDER_NOT_INSTANTIATED_CODE,
  RETRY_QUEUE_MEMORY_OWNER_COVERAGE_INCOMPLETE_CODE,
  RETRY_QUEUE_ROW_FATAL_CODE,
  createRetryQueueRawInspectError,
  readRetryQueueRawEvidence,
  type RetryQueueRawInspectReason,
} from './retry-queue-raw-evidence';

vi.mock('./retry-queue-raw-evidence', async importOriginal => {
  const actual = await importOriginal<typeof import('./retry-queue-raw-evidence')>();
  return {
    ...actual,
    readRetryQueueRawEvidence: vi.fn(),
  };
});

const loggerCategory = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
};
const toast = {
  success: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
};
let sentry = { captureMessage: vi.fn() };
const projects = [{ id: 'project-1' }];
const OBJECT_URL_REVOKE_DELAY_MS = 1_000;
const rawEvidenceRead = vi.mocked(readRetryQueueRawEvidence);
let fence: string;
let projectState: { getProjectsWithCurrentData: ReturnType<typeof vi.fn> };
let backup: {
  buildLocalBlob: ReturnType<typeof vi.fn>;
  readRetryQueueRawEvidenceForFailure: ReturnType<typeof vi.fn>;
  readRawExportEvidence: ReturnType<typeof vi.fn>;
};
let auth: {
  captureAuthIdentityFence: ReturnType<typeof vi.fn>;
  currentUserId: ReturnType<typeof signal<string | null>>;
};
let currentUserId: ReturnType<typeof signal<string | null>>;
let service: FullRecoveryDownloadService;
let clickSpy: ReturnType<typeof vi.spyOn>;
let createObjectUrl: ReturnType<typeof vi.fn>;
let revokeObjectUrl: ReturnType<typeof vi.fn>;
let originalCreateObjectUrl: PropertyDescriptor | undefined;
let originalRevokeObjectUrl: PropertyDescriptor | undefined;

function createService(): FullRecoveryDownloadService {
  sentry = { captureMessage: vi.fn() };
  projectState = { getProjectsWithCurrentData: vi.fn(() => projects) };
  backup = {
    buildLocalBlob: vi.fn(async () => ({
      blob: new Blob(['{}'], { type: 'application/json' }),
      deferredCloudUserState: false,
    })),
    readRetryQueueRawEvidenceForFailure: vi.fn(async (
      expected: { ownerUserId: string; authFence: string | null },
      reason: RetryQueueRawInspectReason,
    ) => rawEvidenceRead({ ownerUserId: expected.ownerUserId, reason })),
    readRawExportEvidence: vi.fn(async () => rawExportReadFixture()),
  };
  currentUserId = signal<string | null>('user-1');
  auth = {
    captureAuthIdentityFence: vi.fn(() => fence),
    currentUserId,
  };
  const injector = Injector.create({
    providers: [
      { provide: FullRecoveryDownloadService, useClass: FullRecoveryDownloadService },
      { provide: AuthService, useValue: auth },
      { provide: DisasterBackupService, useValue: backup },
      { provide: ProjectStateService, useValue: projectState },
      { provide: LoggerService, useValue: { category: () => loggerCategory } },
      { provide: ToastService, useValue: toast },
      { provide: SentryLazyLoaderService, useValue: sentry },
    ],
  });
  return injector.get(FullRecoveryDownloadService);
}

function rawEvidenceFixture() {
  return {
    schemaVersion: 1 as const,
    exportKind: 'retry-queue-raw-evidence' as const,
    restorable: false as const,
    selection: 'none' as const,
    ownerUserId: 'user-1',
    exportedAt: '2026-12-14T00:00:00.000Z',
    reason: 'retry-queue-export-divergence' as const,
    sources: {
      indexedDB: {
        source: 'indexedDB' as const,
        readStatus: 'parsed' as const,
        ownerStatus: 'owner-proven' as const,
        items: [],
        itemCount: 0,
        ownerItemCount: 0,
        foreignItemCount: 0,
        unknownOwnerItemCount: 0,
        unsupportedItemCount: 0,
        rawTextIncluded: false as const,
      },
      localStorage: {
        source: 'localStorage' as const,
        readStatus: 'parsed' as const,
        ownerStatus: 'owner-proven' as const,
        items: [],
        itemCount: 0,
        ownerItemCount: 0,
        foreignItemCount: 0,
        unknownOwnerItemCount: 0,
        unsupportedItemCount: 0,
        rawTextIncluded: false as const,
      },
    },
    coverage: { ownerScoped: true, bothSourcesRead: true },
  };
}

function rawExportReadFixture() {
  const now = '2026-12-16T00:00:00.000Z';
  return {
    source: { projects: [], tasks: [], connections: [], syncCursors: [], meta: null },
    localState: {
      offlineSnapshot: { localStorage: null, indexedDb: null, pendingWrites: [] },
      projectCursors: [],
      storeMeta: null,
      consistency: 'UNVERIFIED' as const,
      readWindow: {
        startedAt: now,
        finishedAt: now,
        snapshotSource: 'none' as const,
        cursorSource: 'none' as const,
        note: 'preview raw export read',
      },
      coverage: {
        localStorageSnapshot: false,
        indexedDbSnapshot: false,
        cursorStoreRead: false,
        storeMeta: false,
        pendingWrites: false,
        cursors: { expectedProjectIds: [], foundProjectIds: [], missingProjectIds: [] },
      },
      userPreferences: {
        schemaVersion: 1 as const,
        source: 'browser-local-preferences' as const,
        ownerUserId: 'user-1',
        capturedAt: now,
        fields: {
          theme: {
            storage: { storageKey: 'nanoflow.theme', readStatus: 'unreadable' as const, raw: null },
            liveDomValue: null,
          },
          colorMode: {
            storage: { storageKey: 'nanoflow.colorMode.local', readStatus: 'present' as const, raw: '  "dark"  ' },
          },
          autoResolveConflicts: {
            storage: { storageKey: 'nanoflow.preference.user-1.autoResolveConflicts', readStatus: 'missing' as const, raw: null },
            fallbackStorage: null,
          },
          focusPreferences: {
            storage: { storageKey: 'focus_preferences', readStatus: 'missing' as const, raw: null },
            liveMemory: null,
          },
        },
      },
    },
  };
}

function expectSafeFailure(stage: string, errorCategory: string): void {
  expect(loggerCategory.warn).toHaveBeenCalledWith(
    '完整恢复包导出失败',
    { stage, errorCategory },
  );
  expect(toast.error).toHaveBeenCalledWith(
    '完整恢复包导出失败',
    '本地材料仍保留，请重试。',
  );
  expect(toast.success).not.toHaveBeenCalled();
  expect(toast.warning).not.toHaveBeenCalled();
  expect(service.exporting()).toBe(false);
}

describe('FullRecoveryDownloadService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    rawEvidenceRead.mockReset();
    fence = 'fence-1';
    createObjectUrl = vi.fn(() => 'blob:recovery');
    revokeObjectUrl = vi.fn();
    originalCreateObjectUrl = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    originalRevokeObjectUrl = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectUrl });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectUrl });
    clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    vi.useFakeTimers();
    document.body.innerHTML = '';
    service = createService();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clickSpy.mockRestore();
    vi.clearAllTimers();
    vi.useRealTimers();
    if (originalCreateObjectUrl) {
      Object.defineProperty(URL, 'createObjectURL', originalCreateObjectUrl);
    } else {
      delete (URL as unknown as Record<string, unknown>)['createObjectURL'];
    }
    if (originalRevokeObjectUrl) {
      Object.defineProperty(URL, 'revokeObjectURL', originalRevokeObjectUrl);
    } else {
      delete (URL as unknown as Record<string, unknown>)['revokeObjectURL'];
    }
    vi.restoreAllMocks();
  });

  it('reports typed recovery coverage failures once without customer material', async () => {
    const error = createRetryQueueRawInspectError(RETRY_QUEUE_MEMORY_EVIDENCE_UNAVAILABLE_CODE);
    backup.buildLocalBlob.mockRejectedValue(error);
    await expect(service.export()).rejects.toBe(error);
    await expect(service.export()).rejects.toBe(error);
    expect(sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(sentry.captureMessage).toHaveBeenCalledWith('Local recovery export failed', expect.objectContaining({
      tags: expect.objectContaining({ eventType: 'recovery_export_failure', stage: 'build-blob',
        reason: 'retry-queue-memory-evidence-unavailable', mode: 'full' }),
    }));
    expect(JSON.stringify(sentry.captureMessage.mock.calls)).not.toContain('user-1');
    expect(service.rawEvidenceAvailable()).toBe(true);
  });

  it('suppresses expected owner cancellation instead of attributing it to the next account', async () => {
    backup.buildLocalBlob.mockImplementation(async () => {
      currentUserId.set('user-2'); fence = 'changed-fence';
      throw new Error('private-business-body');
    });
    await expect(service.export()).rejects.toThrow('private-business-body');
    expect(sentry.captureMessage).not.toHaveBeenCalled();
  });

  it('reports a raw export read failure without changing its rejection', async () => {
    backup.buildLocalBlob.mockRejectedValueOnce(createRetryQueueRawInspectError(RETRY_QUEUE_ITEM_INVALID_CODE));
    await expect(service.export()).rejects.toThrow();
    sentry.captureMessage.mockClear();
    const error = new Error('private-raw-payload');
    backup.readRetryQueueRawEvidenceForFailure.mockRejectedValueOnce(error);
    await expect(service.exportRawEvidence()).rejects.toBe(error);
    expect(sentry.captureMessage).toHaveBeenCalledWith('Local recovery export failed', expect.objectContaining({
      tags: expect.objectContaining({ eventType: 'recovery_export_failure', mode: 'raw', stage: 'raw-evidence', reason: 'export-failed' }),
    }));
    expect(JSON.stringify(sentry.captureMessage.mock.calls)).not.toContain('private-');
    expect(service.rawEvidenceAvailable()).toBe(true);
  });

  it('exposes raw evidence only for a typed divergence and clears it on owner/fence change or success', async () => {
    expect(service.rawEvidenceAvailable()).toBe(false);
    backup.buildLocalBlob.mockRejectedValueOnce(Object.assign(
      new Error('private divergence detail'),
      { code: RETRY_QUEUE_EXPORT_DIVERGENCE_CODE },
    ));

    await expect(service.export()).rejects.toThrow();
    expect(service.rawEvidenceAvailable()).toBe(true);

    currentUserId.set('user-2');
    expect(service.rawEvidenceAvailable()).toBe(false);

    fence = 'fence-2';
    currentUserId.set('user-1');
    expect(service.rawEvidenceAvailable()).toBe(false);

    await service.export();
    expect(service.rawEvidenceAvailable()).toBe(false);
  });

  it('offers the raw inspect exit when the complete package hits a malformed RetryQueue item', async () => {
    backup.buildLocalBlob.mockRejectedValueOnce(
      createRetryQueueRawInspectError(RETRY_QUEUE_ITEM_INVALID_CODE, 'createdAt'),
    );

    await expect(service.export()).rejects.toMatchObject({ code: RETRY_QUEUE_ITEM_INVALID_CODE });
    expect(service.rawEvidenceAvailable()).toBe(true);

    rawEvidenceRead.mockResolvedValueOnce(rawEvidenceFixture());
    await service.exportRawEvidence();

    expect(rawEvidenceRead).toHaveBeenCalledWith({
      ownerUserId: 'user-1',
      reason: 'retry-queue-item-invalid',
    });
  });

  it('fails a required full recovery closed when no memory snapshot exists and still allows raw download', async () => {
    vi.useRealTimers();
    vi.stubGlobal('indexedDB', new IDBFactory());
    localStorage.clear();
    sessionStorage.clear();
    service = createService();
    const reader = createRealReader();
    backup.buildLocalBlob.mockImplementationOnce(async (_projects, options) => {
      expect(options).toMatchObject({ requireRestorableMemoryCoverage: true });
      await reader.readLocalState(
        'user-1',
        new Set(['project-1']),
        'user-1',
        { requireRestorableMemoryCoverage: true },
      );
      return { blob: new Blob(['{}'], { type: 'application/json' }), deferredCloudUserState: false };
    });

    await expect(service.export()).rejects.toMatchObject({
      code: RETRY_QUEUE_MEMORY_EVIDENCE_UNAVAILABLE_CODE,
      reason: 'retry-queue-memory-evidence-unavailable',
    });
    expect(service.rawEvidenceAvailable()).toBe(true);
    expect(toast.success).not.toHaveBeenCalled();

    rawEvidenceRead.mockResolvedValueOnce(rawEvidenceFixture());
    await service.exportRawEvidence();

    expect(rawEvidenceRead).toHaveBeenCalledWith({
      ownerUserId: 'user-1',
      reason: 'retry-queue-memory-evidence-unavailable',
    });
    expect(toast.success).not.toHaveBeenCalled();
  });

  it.each([
    [
      RETRY_QUEUE_MEMORY_PROVIDER_NOT_INSTANTIATED_CODE,
      'retry-queue-memory-provider-not-instantiated',
    ],
    [
      RETRY_QUEUE_MEMORY_OWNER_COVERAGE_INCOMPLETE_CODE,
      'retry-queue-owner-coverage-incomplete',
    ],
  ] as const)('preserves the precise %s reason in the inspect-only fallback', async (code, reason) => {
    backup.buildLocalBlob.mockRejectedValueOnce(createRetryQueueRawInspectError(code));

    await expect(service.export()).rejects.toMatchObject({ code, reason });
    rawEvidenceRead.mockResolvedValueOnce(rawEvidenceFixture());
    await service.exportRawEvidence();

    expect(backup.readRetryQueueRawEvidenceForFailure).toHaveBeenCalledWith(
      { ownerUserId: 'user-1', authFence: fence },
      reason,
    );
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('delegates raw evidence reads to the owner-fenced backup service', async () => {
    backup.buildLocalBlob.mockRejectedValueOnce(createRetryQueueRawInspectError(
      RETRY_QUEUE_MEMORY_EVIDENCE_UNAVAILABLE_CODE,
    ));

    await expect(service.export()).rejects.toMatchObject({
      code: RETRY_QUEUE_MEMORY_EVIDENCE_UNAVAILABLE_CODE,
    });
    rawEvidenceRead.mockResolvedValueOnce(rawEvidenceFixture());
    await service.exportRawEvidence();

    expect(backup.readRetryQueueRawEvidenceForFailure).toHaveBeenCalledWith(
      { ownerUserId: 'user-1', authFence: fence },
      'retry-queue-memory-evidence-unavailable',
    );
  });

  it('offers the raw inspect exit for a non-record RetryQueue row', async () => {
    backup.buildLocalBlob.mockRejectedValueOnce(
      createRetryQueueRawInspectError(RETRY_QUEUE_ITEM_INVALID_CODE, 'item'),
    );

    await expect(service.export()).rejects.toMatchObject({
      code: RETRY_QUEUE_ITEM_INVALID_CODE,
      field: 'item',
    });
    expect(service.rawEvidenceAvailable()).toBe(true);
  });

  it.each([
    { code: RETRY_QUEUE_FENCE_UNRESOLVED_CODE, reason: 'retry-queue-fence-unresolved' },
    { code: RETRY_QUEUE_FENCE_UNREADABLE_CODE, reason: 'retry-queue-fence-unreadable' },
  ] as const)('exposes raw evidence for fence failure $code with its reason', async ({ code, reason }) => {
    backup.buildLocalBlob.mockRejectedValueOnce(Object.assign(
      new Error('private fence detail'),
      { code },
    ));

    await expect(service.export()).rejects.toThrow();
    expect(service.rawEvidenceAvailable()).toBe(true);

    rawEvidenceRead.mockResolvedValue(rawEvidenceFixture());
    await service.exportRawEvidence();

    expect(rawEvidenceRead).toHaveBeenCalledWith({ ownerUserId: 'user-1', reason });
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('exposes complete raw material for typed preference coverage failure without claiming recovery success', async () => {
    backup.buildLocalBlob.mockRejectedValueOnce(createBackupPreferenceEvidenceIncompleteError());

    await expect(service.export()).rejects.toMatchObject({
      code: 'BACKUP_PREFERENCE_EVIDENCE_INCOMPLETE',
      reason: 'preference-evidence-incomplete',
    });
    expect(service.rawEvidenceAvailable()).toBe(true);

    await service.exportRawEvidence();

    expect(backup.readRawExportEvidence).toHaveBeenCalledWith(
      expect.any(Function),
      { ownerUserId: 'user-1', authFence: fence },
    );
    expect(createObjectUrl).toHaveBeenCalledOnce();
    expect(clickSpy).toHaveBeenCalledOnce();
    const downloaded = createObjectUrl.mock.calls[0]?.[0] as Blob;
    const parsed = JSON.parse(await downloaded.text());
    expect(parsed).toMatchObject({
      exportKind: 'raw-evidence',
      restorable: false,
      ownerUserId: 'user-1',
      reason: 'preference-evidence-incomplete',
    });
    expect(parsed.localState.userPreferences.fields.colorMode.storage.raw).toBe('  "dark"  ');
    expect(toast.warning).toHaveBeenCalledWith(
      '原始证据已导出（读取不完整）',
      '仅供检查，不能直接恢复。',
    );
    expect(toast.success).not.toHaveBeenCalled();
    expect(service.rawEvidenceAvailable()).toBe(false);
  });

  it('does not expose raw evidence for a message-only divergence or generic failure', async () => {
    backup.buildLocalBlob.mockRejectedValueOnce(new Error('RetryQueue export divergence'));

    await expect(service.export()).rejects.toThrow();
    expect(service.rawEvidenceAvailable()).toBe(false);
  });

  it('exports raw RetryQueue evidence separately without claiming full-recovery success', async () => {
    backup.buildLocalBlob.mockRejectedValueOnce(Object.assign(
      new Error('typed divergence'),
      { code: RETRY_QUEUE_EXPORT_DIVERGENCE_CODE },
    ));
    await expect(service.export()).rejects.toThrow();
    toast.error.mockClear();
    loggerCategory.warn.mockClear();
    rawEvidenceRead.mockResolvedValue(rawEvidenceFixture());

    await service.exportRawEvidence();

    expect(rawEvidenceRead).toHaveBeenCalledWith({
      ownerUserId: 'user-1',
      reason: 'retry-queue-export-divergence',
    });
    expect(createObjectUrl).toHaveBeenCalledOnce();
    expect(clickSpy).toHaveBeenCalledOnce();
    expect(toast.warning).toHaveBeenCalledWith('原始证据已导出', '仅供检查，不能直接恢复。');
    expect(toast.success).not.toHaveBeenCalled();
    expect(service.exporting()).toBe(false);
    vi.advanceTimersByTime(OBJECT_URL_REVOKE_DELAY_MS);
    expect(revokeObjectUrl).toHaveBeenCalledWith('blob:recovery');
  });

  it('labels an incomplete raw source read instead of claiming a complete export', async () => {
    backup.buildLocalBlob.mockRejectedValueOnce(Object.assign(
      new Error('typed divergence'),
      { code: RETRY_QUEUE_EXPORT_DIVERGENCE_CODE },
    ));
    await expect(service.export()).rejects.toThrow();
    toast.error.mockClear();
    loggerCategory.warn.mockClear();
    const fixture = rawEvidenceFixture();
    rawEvidenceRead.mockResolvedValue({
      ...fixture,
      sources: {
        ...fixture.sources,
        localStorage: {
          ...fixture.sources.localStorage,
          readStatus: 'malformed',
          ownerStatus: 'unverified',
        },
      },
    } as never);

    await service.exportRawEvidence();

    expect(toast.warning).toHaveBeenCalledWith(
      '原始证据已导出（读取不完整）',
      '仅供检查，不能直接恢复。',
    );
  });
  it('labels v2 fence read failures incomplete while divergent fences stay known', async () => {
    backup.buildLocalBlob.mockRejectedValueOnce(Object.assign(
      new Error('typed divergence'),
      { code: RETRY_QUEUE_EXPORT_DIVERGENCE_CODE },
    ));
    await expect(service.export()).rejects.toThrow();
    toast.error.mockClear();
    const fixture = rawEvidenceFixture();
    const fenceSection = {
      localStorage: {
        source: 'localStorage',
        readStatus: 'missing',
        ownerStatus: 'unverified',
        fence: null,
        rawTextIncluded: false,
      },
      sessionStorage: {
        source: 'sessionStorage',
        readStatus: 'read-error',
        ownerStatus: 'unverified',
        fence: null,
        rawTextIncluded: false,
      },
      coverage: {
        bothStoragesRead: false,
        ownerScoped: false,
        present: false,
        orphanStatus: 'unverified',
        divergence: { state: 'none', localRecordedAt: null, sessionRecordedAt: null },
        state: 'unreadable',
        foreignFenceCount: 0,
      },
    };

    rawEvidenceRead.mockResolvedValueOnce({ ...fixture, schemaVersion: 2, fences: fenceSection } as never);
    await service.exportRawEvidence();
    expect(toast.warning).toHaveBeenCalledWith(
      '原始证据已导出（读取不完整）',
      '仅供检查，不能直接恢复。',
    );

    toast.warning.mockClear();
    backup.buildLocalBlob.mockRejectedValueOnce(Object.assign(
      new Error('typed divergence'),
      { code: RETRY_QUEUE_EXPORT_DIVERGENCE_CODE },
    ));
    await expect(service.export()).rejects.toThrow();
    rawEvidenceRead.mockResolvedValueOnce({
      ...fixture,
      schemaVersion: 2,
      fences: {
        ...fenceSection,
        sessionStorage: {
          ...fenceSection.sessionStorage,
          readStatus: 'parsed',
          ownerStatus: 'owner-proven',
        },
        coverage: {
          ...fenceSection.coverage,
          bothStoragesRead: true,
          ownerScoped: true,
          state: 'divergent',
          divergence: { state: 'recordedAt', localRecordedAt: 10, sessionRecordedAt: 20 },
        },
      },
    } as never);
    await service.exportRawEvidence();
    expect(toast.warning).toHaveBeenCalledWith('原始证据已导出', '仅供检查，不能直接恢复。');
  });

  it('rejects raw evidence export without an owner and does not read queue sources', async () => {
    currentUserId.set(null);

    await expect(service.exportRawEvidence()).rejects.toThrow();

    expect(rawEvidenceRead).not.toHaveBeenCalled();
    expect(createObjectUrl).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith('原始证据导出失败', '原始材料仍保留，请重试。');
    expect(service.exporting()).toBe(false);
  });

  it('does not dispatch raw evidence when the owner changes during the read', async () => {
    backup.buildLocalBlob.mockRejectedValueOnce(Object.assign(
      new Error('typed divergence'),
      { code: RETRY_QUEUE_EXPORT_DIVERGENCE_CODE },
    ));
    await expect(service.export()).rejects.toThrow();
    expect(service.rawEvidenceAvailable()).toBe(true);
    rawEvidenceRead.mockImplementationOnce(async () => {
      currentUserId.set('user-2');
      return rawEvidenceFixture();
    });

    await expect(service.exportRawEvidence()).rejects.toThrow();

    expect(rawEvidenceRead).toHaveBeenCalledOnce();
    expect(createObjectUrl).not.toHaveBeenCalled();
    expect(clickSpy).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
    expect(service.exporting()).toBe(false);
  });

  it('does not eagerly construct RetryQueueService during download service creation', () => {
    const retryQueueFactory = vi.fn(() => ({
      getOwnerRawEvidenceSnapshot: vi.fn(() => ({ status: 'unknown' as const })),
    }));
    const injector = Injector.create({
      providers: [
        { provide: FullRecoveryDownloadService, useClass: FullRecoveryDownloadService },
        {
          provide: AuthService,
          useValue: {
            captureAuthIdentityFence: vi.fn(),
            currentUserId: signal<string | null>(null),
          },
        },
        { provide: DisasterBackupService, useValue: { buildLocalBlob: vi.fn() } },
        { provide: ProjectStateService, useValue: { getProjectsWithCurrentData: vi.fn(() => []) } },
        { provide: LoggerService, useValue: { category: () => loggerCategory } },
        { provide: ToastService, useValue: toast },
        { provide: RetryQueueService, useFactory: retryQueueFactory },
      ],
    });

    injector.get(FullRecoveryDownloadService);
    expect(retryQueueFactory).not.toHaveBeenCalled();
  });

  it('does not instantiate an unregistered RetryQueueService during raw evidence export', async () => {
    const retryQueueFactory = vi.fn(() => ({
      getOwnerRawEvidenceSnapshot: vi.fn(() => ({ status: 'unknown' as const })),
    }));
    const rawBackup = {
      buildLocalBlob: vi.fn().mockRejectedValueOnce(createRetryQueueRawInspectError(
        RETRY_QUEUE_MEMORY_EVIDENCE_UNAVAILABLE_CODE,
      )),
      readRetryQueueRawEvidenceForFailure: vi.fn(async (
        expected: { ownerUserId: string; authFence: string | null },
        reason: RetryQueueRawInspectReason,
      ) => rawEvidenceRead({ ownerUserId: expected.ownerUserId, reason })),
    };
    const injector = Injector.create({
      providers: [
        { provide: FullRecoveryDownloadService, useClass: FullRecoveryDownloadService },
        { provide: AuthService, useValue: auth },
        { provide: DisasterBackupService, useValue: rawBackup },
        { provide: ProjectStateService, useValue: projectState },
        { provide: LoggerService, useValue: { category: () => loggerCategory } },
        { provide: ToastService, useValue: toast },
        { provide: RetryQueueService, useFactory: retryQueueFactory },
      ],
    });
    const lazyService = injector.get(FullRecoveryDownloadService);

    await expect(lazyService.export()).rejects.toMatchObject({
      code: RETRY_QUEUE_MEMORY_EVIDENCE_UNAVAILABLE_CODE,
    });
    rawEvidenceRead.mockResolvedValueOnce(rawEvidenceFixture());
    await lazyService.exportRawEvidence();

    expect(rawEvidenceRead).toHaveBeenCalledWith({
      ownerUserId: 'user-1',
      reason: 'retry-queue-memory-evidence-unavailable',
    });
    expect(retryQueueFactory).not.toHaveBeenCalled();
  });

  it('dispatches a successful recovery artifact without reporting false success', async () => {
    await service.export();

    expect(projectState.getProjectsWithCurrentData).toHaveBeenCalledOnce();
    expect(backup.buildLocalBlob).toHaveBeenCalledOnce();
    expect(backup.buildLocalBlob).toHaveBeenCalledWith(projects, {
      autoBackupEnabled: false,
      autoBackupIntervalMs: 0,
      requireRestorableMemoryCoverage: true,
    });
    expect(createObjectUrl).toHaveBeenCalledOnce();
    expect(clickSpy).toHaveBeenCalledOnce();
    expect(revokeObjectUrl).not.toHaveBeenCalled();
    expect(document.body.querySelectorAll('a[download^="nanoflow-full-recovery-"]')).toHaveLength(0);
    vi.advanceTimersByTime(OBJECT_URL_REVOKE_DELAY_MS);
    expect(revokeObjectUrl).toHaveBeenCalledWith('blob:recovery');
    expect(toast.success).toHaveBeenCalledWith(
      '完整恢复包已导出',
      '本地队列、冲突证据与恢复材料已包含。',
    );
    expect(toast.error).not.toHaveBeenCalled();
    expect(service.exporting()).toBe(false);
  });

  it('reports the projects stage without exposing an error message', async () => {
    projectState.getProjectsWithCurrentData.mockImplementation(() => {
      throw new Error('project payload /private?token=secret');
    });

    await expect(service.export()).rejects.toThrow();

    expectSafeFailure('projects', 'project-state');
    expect(backup.buildLocalBlob).not.toHaveBeenCalled();
    expect(createObjectUrl).not.toHaveBeenCalled();
    expect(clickSpy).not.toHaveBeenCalled();
    expect(JSON.stringify(loggerCategory.warn.mock.calls)).not.toContain('secret');
    expect(JSON.stringify(loggerCategory.warn.mock.calls)).not.toContain('private');
  });

  it('reports an initial auth fence failure and always releases the export guard', async () => {
    auth.captureAuthIdentityFence.mockImplementationOnce(() => {
      throw new Error('initial fence /private?token=secret');
    });

    await expect(service.export()).rejects.toThrow();

    expectSafeFailure('projects', 'auth-fence');
    expect(projectState.getProjectsWithCurrentData).not.toHaveBeenCalled();
    expect(backup.buildLocalBlob).not.toHaveBeenCalled();
    expect(createObjectUrl).not.toHaveBeenCalled();
    expect(clickSpy).not.toHaveBeenCalled();
    expect(JSON.stringify(loggerCategory.warn.mock.calls)).not.toContain('secret');
  });

  it('reports the build-blob stage without exposing backup data', async () => {
    backup.buildLocalBlob.mockRejectedValue(new Error('attachment bytes /private?token=secret'));

    await expect(service.export()).rejects.toThrow();

    expectSafeFailure('build-blob', 'backup');
    expect(createObjectUrl).not.toHaveBeenCalled();
    expect(clickSpy).not.toHaveBeenCalled();
    expect(JSON.stringify(loggerCategory.warn.mock.calls)).not.toContain('secret');
  });

  it('reports a fence change as a fixed auth-fence category', async () => {
    auth.captureAuthIdentityFence
      .mockImplementationOnce(() => fence)
      .mockImplementationOnce(() => 'fence-2');

    await expect(service.export()).rejects.toThrow();

    expectSafeFailure('build-blob', 'auth-fence');
    expect(createObjectUrl).not.toHaveBeenCalled();
    expect(clickSpy).not.toHaveBeenCalled();
  });

  it('reports URL creation failure before any dispatch', async () => {
    createObjectUrl.mockImplementation(() => {
      throw new Error('blob URL /private?token=secret');
    });

    await expect(service.export()).rejects.toThrow();

    expectSafeFailure('create-url', 'url');
    expect(clickSpy).not.toHaveBeenCalled();
    expect(JSON.stringify(loggerCategory.warn.mock.calls)).not.toContain('secret');
  });

  it('reports dispatch failure and never claims the file was exported', async () => {
    clickSpy.mockImplementation(() => {
      throw new Error('download click /private?token=secret');
    });

    await expect(service.export()).rejects.toThrow();

    expectSafeFailure('dispatch', 'download');
    expect(document.body.querySelectorAll('a[download^="nanoflow-full-recovery-"]')).toHaveLength(0);
    expect(revokeObjectUrl).not.toHaveBeenCalled();
    vi.advanceTimersByTime(OBJECT_URL_REVOKE_DELAY_MS);
    expect(revokeObjectUrl).toHaveBeenCalledWith('blob:recovery');
    expect(JSON.stringify(loggerCategory.warn.mock.calls)).not.toContain('secret');
  });
const RETRY_QUEUE_DB_NAME = 'nanoflow-retry-queue';
const RETRY_QUEUE_STORE_NAME = 'offline_mutation_queue';

async function seedMalformedRetryQueueRow(): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(RETRY_QUEUE_DB_NAME, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(RETRY_QUEUE_STORE_NAME, { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(RETRY_QUEUE_STORE_NAME, 'readwrite');
      tx.objectStore(RETRY_QUEUE_STORE_NAME).put({
        id: 'retry-bad-created-at',
        operationId: 'operation-bad-created-at',
        sourceUserId: 'user-1',
        type: 'task',
        operation: 'upsert',
        data: { id: 'task-bad-created-at' },
        projectId: 'project-1',
        retryCount: 0,
        createdAt: 'not-a-number',
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

async function readRetryQueueRows(): Promise<unknown[]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(RETRY_QUEUE_DB_NAME, 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise<unknown[]>((resolve, reject) => {
      const tx = db.transaction(RETRY_QUEUE_STORE_NAME, 'readonly');
      const request = tx.objectStore(RETRY_QUEUE_STORE_NAME).getAll();
      request.onsuccess = () => resolve(request.result as unknown[]);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

function createRealReader(): DisasterBackupLocalStateReader {
  return new DisasterBackupLocalStateReader({
    conflictStorage: { getAllConflicts: vi.fn().mockResolvedValue([]) },
    externalSourceCache: { loadPendingLinks: vi.fn().mockResolvedValue([]) },
    attachmentUploadOutbox: {
      snapshotPendingUploadsForExport: vi.fn().mockResolvedValue({ records: [], legacyEvidence: [] }),
    },
    dataSafetyAuditPersistence: new DataSafetyAuditPersistence(),
  });
}

  it('surfaces the raw inspect exit from a real reader rejection over a malformed IDB row', async () => {
    // Real timers: fake-indexeddb schedules through timers, and this spec's beforeEach fakes them.
    vi.useRealTimers();
    // Own a private IDB factory so a shared factory's pending deleteDatabase cannot block open().
    vi.stubGlobal('indexedDB', new IDBFactory());
    localStorage.clear();
    sessionStorage.clear();
    await seedMalformedRetryQueueRow();
    const before = await readRetryQueueRows();

    service = createService();
    const reader = createRealReader();
    backup.buildLocalBlob.mockImplementationOnce(async () => {
      await reader.readLocalState('user-1', new Set(['project-1']));
      return { blob: new Blob(['{}'], { type: 'application/json' }), deferredCloudUserState: false };
    });

    await expect(service.export()).rejects.toMatchObject({
      code: RETRY_QUEUE_ITEM_INVALID_CODE,
      field: 'createdAt',
      reason: 'retry-queue-item-invalid',
    });
    expect(service.rawEvidenceAvailable()).toBe(true);

    rawEvidenceRead.mockResolvedValueOnce(rawEvidenceFixture());
    await service.exportRawEvidence();
    expect(rawEvidenceRead).toHaveBeenCalledWith({
      ownerUserId: 'user-1',
      reason: 'retry-queue-item-invalid',
    });

    expect(await readRetryQueueRows()).toEqual(before);
  }, 15_000);


  it('surfaces the raw inspect exit from a real reader fatal verdict over an IDB row', async () => {
    vi.useRealTimers();
    vi.stubGlobal('indexedDB', new IDBFactory());
    localStorage.clear();
    sessionStorage.clear();

    const row = {
      id: 'retry-fatal-bigint',
      operationId: 'operation-fatal-bigint',
      sourceUserId: 'user-1',
      type: 'task',
      operation: 'upsert',
      data: { id: 'task-fatal-bigint', z: BigInt(1) },
      projectId: 'project-1',
      retryCount: 0,
      createdAt: 1,
    };
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('nanoflow-retry-queue', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('offline_mutation_queue', { keyPath: 'id' });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('offline_mutation_queue', 'readwrite');
      tx.objectStore('offline_mutation_queue').put(row);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    const before = await readRetryQueueRows();

    service = createService();
    const reader = createRealReader();
    backup.buildLocalBlob.mockImplementationOnce(async () => {
      await reader.readLocalState('user-1', new Set(['project-1']));
      return { blob: new Blob(['{}'], { type: 'application/json' }), deferredCloudUserState: false };
    });

    await expect(service.export()).rejects.toMatchObject({
      code: RETRY_QUEUE_ROW_FATAL_CODE,
      reason: 'retry-queue-row-fatal',
      fatal: 'bigint',
    });
    expect(service.rawEvidenceAvailable()).toBe(true);

    rawEvidenceRead.mockResolvedValueOnce(rawEvidenceFixture());
    await service.exportRawEvidence();
    expect(rawEvidenceRead).toHaveBeenCalledWith({
      ownerUserId: 'user-1',
      reason: 'retry-queue-row-fatal',
    });
    expect(await readRetryQueueRows()).toEqual(before);
  }, 15_000);


  it('surfaces the raw inspect exit from a real reader NaN verdict over an IDB row', async () => {
    vi.useRealTimers();
    vi.stubGlobal('indexedDB', new IDBFactory());
    localStorage.clear();
    sessionStorage.clear();

    const row = {
      id: 'retry-fatal-nan',
      operationId: 'operation-fatal-nan',
      sourceUserId: 'user-1',
      type: 'task',
      operation: 'upsert',
      data: { id: 'task-fatal-nan', value: Number.NaN },
      projectId: 'project-1',
      retryCount: 0,
      createdAt: 1,
    };
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('nanoflow-retry-queue', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('offline_mutation_queue', { keyPath: 'id' });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('offline_mutation_queue', 'readwrite');
      tx.objectStore('offline_mutation_queue').put(row);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    const before = await readRetryQueueRows();

    service = createService();
    const reader = createRealReader();
    backup.buildLocalBlob.mockImplementationOnce(async () => {
      await reader.readLocalState('user-1', new Set(['project-1']));
      return { blob: new Blob(['{}'], { type: 'application/json' }), deferredCloudUserState: false };
    });

    await expect(service.export()).rejects.toMatchObject({
      code: RETRY_QUEUE_ROW_FATAL_CODE,
      reason: 'retry-queue-row-fatal',
      fatal: 'nan',
    });
    expect(service.rawEvidenceAvailable()).toBe(true);

    rawEvidenceRead.mockResolvedValueOnce(rawEvidenceFixture());
    await service.exportRawEvidence();
    expect(rawEvidenceRead).toHaveBeenCalledWith({
      ownerUserId: 'user-1',
      reason: 'retry-queue-row-fatal',
    });
    expect(await readRetryQueueRows()).toEqual(before);
  }, 15_000);

});
