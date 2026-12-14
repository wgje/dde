import { Injector, signal } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from './auth.service';
import { DisasterBackupService } from './disaster-backup.service';
import { FullRecoveryDownloadService } from './full-recovery-download.service';
import { LoggerService } from './logger.service';
import { ProjectStateService } from './project-state.service';
import { ToastService } from './toast.service';
import {
  RETRY_QUEUE_EXPORT_DIVERGENCE_CODE,
  RETRY_QUEUE_FENCE_UNREADABLE_CODE,
  RETRY_QUEUE_FENCE_UNRESOLVED_CODE,
  readRetryQueueRawEvidence,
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
const projects = [{ id: 'project-1' }];
const OBJECT_URL_REVOKE_DELAY_MS = 1_000;
const rawEvidenceRead = vi.mocked(readRetryQueueRawEvidence);
let fence: string;
let projectState: { getProjectsWithCurrentData: ReturnType<typeof vi.fn> };
let backup: { buildLocalBlob: ReturnType<typeof vi.fn> };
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
  projectState = { getProjectsWithCurrentData: vi.fn(() => projects) };
  backup = {
    buildLocalBlob: vi.fn(async () => ({
      blob: new Blob(['{}'], { type: 'application/json' }),
      deferredCloudUserState: false,
    })),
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
    expect(toast.error).toHaveBeenCalledWith('原始证据导出失败', '本地队列证据仍保留，请重试。');
    expect(service.exporting()).toBe(false);
  });

  it('dispatches a successful recovery artifact without reporting false success', async () => {
    await service.export();

    expect(projectState.getProjectsWithCurrentData).toHaveBeenCalledOnce();
    expect(backup.buildLocalBlob).toHaveBeenCalledOnce();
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
});
