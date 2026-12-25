import { SwUpdate } from '@angular/service-worker';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_LIFECYCLE_CONFIG } from '../config/app-lifecycle.config';
import { AppLifecycleReloadCoordinator } from './app-lifecycle-reload.coordinator';
import { LoggerService } from './logger.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import { ToastService } from './toast.service';
import { BeforeUnloadManagerService } from './before-unload-manager.service';
import { SyncCoordinatorService } from './sync-coordinator.service';
import { ProjectStateService } from './project-state.service';
import { DisasterBackupService } from './disaster-backup.service';

const reloadViaForceClearCacheMock = vi.hoisted(() => {
  // The shared-worker lane may already have loaded this coordinator through SW
  // lifecycle imports. Re-evaluate it before binding this file's recovery mock.
  vi.resetModules();
  return vi.fn();
});

vi.mock('../utils/force-clear-cache', () => ({
  reloadViaForceClearCache: reloadViaForceClearCacheMock,
}));

describe('AppLifecycleReloadCoordinator', () => {
  let coordinator: AppLifecycleReloadCoordinator;
  let autoReloadPage: ReturnType<typeof vi.fn>;
  let reloadBarrierRelease: ReturnType<typeof vi.fn>;
  let loggerCategory: {
    info: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
    error: ReturnType<typeof vi.fn>;
    debug: ReturnType<typeof vi.fn>;
  };
  let sentry: {
    captureMessage: ReturnType<typeof vi.fn>;
  };
  let toast: {
    warning: ReturnType<typeof vi.fn>;
  };
  let beforeUnload: {
    suppressNextConfirmation: ReturnType<typeof vi.fn>;
    clearSuppressedConfirmation: ReturnType<typeof vi.fn>;
  };
  let online: boolean;
  let swUpdate: {
    isEnabled: boolean;
    activateUpdate: ReturnType<typeof vi.fn>;
  };
  let syncCoordinator: {
    beginReloadCheckpointBarrier: ReturnType<typeof vi.fn>;
    hasPendingLocalChanges: ReturnType<typeof vi.fn>;
    captureReloadWitness: ReturnType<typeof vi.fn>;
    persistRetryQueueForReload: ReturnType<typeof vi.fn>;
    persistLocalSnapshotForReload: ReturnType<typeof vi.fn>;
    readDurableQueueWitness: ReturnType<typeof vi.fn>;
    isReloadWitnessStillCurrent: ReturnType<typeof vi.fn>;
    isReloadWitnessStillCurrentAfterBarrierRelease: ReturnType<typeof vi.fn>;
    flushPendingPersistToCloud: ReturnType<typeof vi.fn>;
  };
  let projectState: {
    getProjectsWithCurrentData: ReturnType<typeof vi.fn>;
  };
  let disasterBackup: {
    buildLocalReloadCheckpoint: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-02-14T00:00:00.000Z'));
    localStorage.removeItem('nanoflow.lifecycle.auto-reload');
    reloadViaForceClearCacheMock.mockReset();
    online = true;
    vi.spyOn(window.navigator, 'onLine', 'get').mockImplementation(() => online);

    loggerCategory = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    };
    sentry = {
      captureMessage: vi.fn(),
    };
    toast = {
      warning: vi.fn(),
    };
    beforeUnload = {
      suppressNextConfirmation: vi.fn(),
      clearSuppressedConfirmation: vi.fn(),
    };
    swUpdate = { isEnabled: false, activateUpdate: vi.fn().mockResolvedValue(undefined) };
    const witness = () => ({
      ownerUserId: 'user-1', ownerFence: '1:user-1:', localChangeVersion: 1, inputEpoch: 0,
      projects: '[]', actionQueue: [], retryQueue: [], deadLetters: [], cursors: {},
    });
    reloadBarrierRelease = vi.fn(async () => undefined);
    syncCoordinator = {
      beginReloadCheckpointBarrier: vi.fn(async () => ({
        ownerUserId: 'user-1',
        ownerFence: '1:user-1:',
        release: reloadBarrierRelease,
      })),
      hasPendingLocalChanges: vi.fn().mockReturnValue(false),
      captureReloadWitness: vi.fn(async () => witness()),
      persistRetryQueueForReload: vi.fn().mockResolvedValue(undefined),
      persistLocalSnapshotForReload: vi.fn().mockResolvedValue(undefined),
      readDurableQueueWitness: vi.fn(async () => ({ actionQueue: [], deadLetters: [] })),
      isReloadWitnessStillCurrent: vi.fn(() => true),
      isReloadWitnessStillCurrentAfterBarrierRelease: vi.fn(() => true),
      flushPendingPersistToCloud: vi.fn().mockResolvedValue(true),
    };
    projectState = { getProjectsWithCurrentData: vi.fn(() => [{ id: 'project-1' }]) };
    disasterBackup = {
      buildLocalReloadCheckpoint: vi.fn(async () => ({
        projects: '[]', retryQueue: [], cursors: {}, metadata: true,
      })),
    };

    TestBed.configureTestingModule({
      providers: [
        AppLifecycleReloadCoordinator,
        { provide: SwUpdate, useValue: swUpdate },
        {
          provide: LoggerService,
          useValue: {
            category: vi.fn().mockReturnValue(loggerCategory),
          },
        },
        { provide: SentryLazyLoaderService, useValue: sentry },
        { provide: ToastService, useValue: toast },
        { provide: BeforeUnloadManagerService, useValue: beforeUnload },
        { provide: SyncCoordinatorService, useValue: syncCoordinator },
        { provide: ProjectStateService, useValue: projectState },
        { provide: DisasterBackupService, useValue: disasterBackup },
      ],
    });

    coordinator = TestBed.inject(AppLifecycleReloadCoordinator);
    autoReloadPage = vi.fn();
    Object.assign(coordinator, { reloadVersionPage: autoReloadPage });
  });

  afterEach(() => {
    localStorage.removeItem('nanoflow.lifecycle.auto-reload');
    TestBed.resetTestingModule();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const scheduleAutoReload = (
    reason: 'visibility-quick' | 'pageshow' = 'visibility-quick',
    errorMessage = 'resume pipeline failed',
  ): void => coordinator.maybeScheduleAutoReload(
    reason,
    new Error(errorMessage),
    APP_LIFECYCLE_CONFIG.AUTO_RELOAD_FAILURE_THRESHOLD,
  );

  it('resets the manual prompt without activating or clearing while offline', async () => {
    online = false;
    swUpdate.isEnabled = true;
    const resetVersionPrompt = vi.fn();
    localStorage.setItem('pwa-update-synthetic-pending', 'preserved');
    try {
      await coordinator.triggerVersionReload(vi.fn(), resetVersionPrompt);

      expect(swUpdate.activateUpdate).not.toHaveBeenCalled();
      expect(reloadViaForceClearCacheMock).not.toHaveBeenCalled();
      expect(resetVersionPrompt).toHaveBeenCalledOnce();
      expect(toast.warning).toHaveBeenCalledWith(
        '更新已暂缓',
        '当前处于离线状态，本地改动与待同步队列已保留',
        { duration: 3000 },
      );
      expect(loggerCategory.warn).toHaveBeenCalledWith(
        'triggerVersionReload offline-before-barrier',
        { reason: 'offline-before-barrier', errorType: 'non-error' },
      );
      expect(localStorage.getItem('pwa-update-synthetic-pending')).toBe('preserved');
    } finally {
      localStorage.removeItem('pwa-update-synthetic-pending');
    }
  });


  it('holds one writer barrier from capture through checkpoint and releases before reload', async () => {
    swUpdate.isEnabled = true;
    const reload = vi.fn();
    Object.assign(coordinator, { reloadVersionPage: reload });

    await coordinator.triggerVersionReload(vi.fn(), vi.fn());

    expect(syncCoordinator.beginReloadCheckpointBarrier.mock.invocationCallOrder[0])
      .toBeLessThan(syncCoordinator.captureReloadWitness.mock.invocationCallOrder[0]);
    expect(swUpdate.activateUpdate).not.toHaveBeenCalled();
    expect(reloadBarrierRelease.mock.invocationCallOrder[0])
      .toBeLessThan(reload.mock.invocationCallOrder[0]);
  });

  it('rechecks the final witness after an awaited barrier release before navigation', async () => {
    swUpdate.isEnabled = true;
    let releaseEntered!: () => void;
    let releaseGate!: () => void;
    const entered = new Promise<void>(resolve => { releaseEntered = resolve; });
    const gate = new Promise<void>(resolve => { releaseGate = resolve; });
    syncCoordinator.beginReloadCheckpointBarrier.mockResolvedValueOnce({
      ownerUserId: 'user-1',
      ownerFence: '1:user-1:',
      release: vi.fn(async () => { releaseEntered(); await gate; }),
    });
    syncCoordinator.isReloadWitnessStillCurrentAfterBarrierRelease.mockReturnValueOnce(false);
    const reload = vi.fn();
    const resetVersionPrompt = vi.fn();
    Object.assign(coordinator, { reloadVersionPage: reload });

    const pending = coordinator.triggerVersionReload(vi.fn(), resetVersionPrompt);
    await entered;
    releaseGate();
    await pending;

    expect(syncCoordinator.isReloadWitnessStillCurrentAfterBarrierRelease).toHaveBeenCalledOnce();
    expect(reload).not.toHaveBeenCalled();
    expect(resetVersionPrompt).toHaveBeenCalledOnce();
  });

  it('checks the durable snapshot and queue before recovering a failed deferred view', async () => {
    const navigate = vi.fn();
    Object.assign(coordinator, { reloadAssetRecoveryPage: navigate });

    await coordinator.triggerAssetRecovery();

    expect(disasterBackup.buildLocalReloadCheckpoint).toHaveBeenCalledOnce();
    expect(reloadBarrierRelease.mock.invocationCallOrder[0])
      .toBeLessThan(navigate.mock.invocationCallOrder[0]);
    expect(beforeUnload.suppressNextConfirmation).toHaveBeenCalledOnce();
    expect(reloadViaForceClearCacheMock).not.toHaveBeenCalled();
  });

  it('keeps the deferred view on its page when the witness changes during barrier release', async () => {
    const navigate = vi.fn();
    Object.assign(coordinator, { reloadAssetRecoveryPage: navigate });
    syncCoordinator.isReloadWitnessStillCurrentAfterBarrierRelease.mockReturnValue(false);

    await coordinator.triggerAssetRecovery();

    expect(navigate).not.toHaveBeenCalled();
    expect(beforeUnload.suppressNextConfirmation).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalled();
  });

  it('applies a ready version by reloading without deleting application caches', async () => {
    swUpdate.isEnabled = true;
    const reload = vi.fn();
    Object.assign(coordinator, { reloadVersionPage: reload });
    localStorage.setItem('pwa-update-synthetic-pending', 'preserved');
    try {
      await coordinator.triggerVersionReload(vi.fn(), vi.fn());
      expect(syncCoordinator.persistRetryQueueForReload).not.toHaveBeenCalled();
      expect(syncCoordinator.persistLocalSnapshotForReload).toHaveBeenCalledWith('pwa-version-reload');
      expect(disasterBackup.buildLocalReloadCheckpoint).toHaveBeenCalledOnce();
      expect(reload).toHaveBeenCalledOnce();
      expect(reloadViaForceClearCacheMock).not.toHaveBeenCalled();
      expect(localStorage.getItem('pwa-update-synthetic-pending')).toBe('preserved');
    } finally { localStorage.removeItem('pwa-update-synthetic-pending'); }
  });

  it('arms exactly one unload-confirmation skip after the verified witness passes', async () => {
    const reload = vi.fn();
    Object.assign(coordinator, { reloadVersionPage: reload });

    await coordinator.triggerVersionReload(vi.fn(), vi.fn());

    expect(beforeUnload.suppressNextConfirmation).toHaveBeenCalledOnce();
    expect(beforeUnload.clearSuppressedConfirmation).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledOnce();
    expect(beforeUnload.suppressNextConfirmation.mock.invocationCallOrder[0])
      .toBeLessThan(reload.mock.invocationCallOrder[0]);
  });

  it('never arms the unload-confirmation skip when the witness is not current', async () => {
    syncCoordinator.isReloadWitnessStillCurrentAfterBarrierRelease.mockReturnValueOnce(false);
    const reload = vi.fn();
    const resetVersionPrompt = vi.fn();
    Object.assign(coordinator, { reloadVersionPage: reload });

    await coordinator.triggerVersionReload(vi.fn(), resetVersionPrompt);

    expect(beforeUnload.suppressNextConfirmation).not.toHaveBeenCalled();
    expect(beforeUnload.clearSuppressedConfirmation).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    expect(resetVersionPrompt).toHaveBeenCalledOnce();
  });

  it('clears the armed unload skip when navigation throws', async () => {
    const navigationError = new Error('navigation blocked');
    const reload = vi.fn(() => {
      throw navigationError;
    });
    const resetVersionPrompt = vi.fn();
    Object.assign(coordinator, { reloadVersionPage: reload });

    await coordinator.triggerVersionReload(vi.fn(), resetVersionPrompt);

    expect(beforeUnload.suppressNextConfirmation).toHaveBeenCalledOnce();
    expect(beforeUnload.clearSuppressedConfirmation).toHaveBeenCalledOnce();
    expect(resetVersionPrompt).toHaveBeenCalledOnce();
    expect(toast.warning).toHaveBeenCalledWith(
      '更新已暂缓',
      '页面更新失败，本地数据已保留，请重试',
      { duration: 3000 },
    );
  });

  it('applies the same one-shot unload skip to the automatic reload', async () => {
    scheduleAutoReload();
    await vi.advanceTimersByTimeAsync(1500);

    expect(beforeUnload.suppressNextConfirmation).toHaveBeenCalledOnce();
    expect(beforeUnload.clearSuppressedConfirmation).not.toHaveBeenCalled();
    expect(autoReloadPage).toHaveBeenCalledOnce();
  });

  it('keeps the update reachable when the cloud is paused at upgrade-required but the exact local witness matches', async () => {
    swUpdate.isEnabled = true;
    syncCoordinator.hasPendingLocalChanges.mockReturnValue(true);
    syncCoordinator.flushPendingPersistToCloud.mockRejectedValueOnce(Object.assign(new Error('UPGRADE_REQUIRED'), { code: 'UPGRADE_REQUIRED' }));
    const resetVersionPrompt = vi.fn();
    const reload = vi.fn();
    Object.assign(coordinator, { reloadVersionPage: reload });

    await coordinator.triggerVersionReload(vi.fn(), resetVersionPrompt);

    expect(syncCoordinator.persistRetryQueueForReload).toHaveBeenCalledOnce();
    expect(syncCoordinator.persistRetryQueueForReload.mock.invocationCallOrder[0])
      .toBeLessThan(syncCoordinator.captureReloadWitness.mock.invocationCallOrder[0]);
    expect(syncCoordinator.persistLocalSnapshotForReload).toHaveBeenCalledWith('pwa-version-reload');
    expect(syncCoordinator.flushPendingPersistToCloud).not.toHaveBeenCalled();
    expect(disasterBackup.buildLocalReloadCheckpoint).toHaveBeenCalledWith([{ id: 'project-1' }], 'user-1');
    expect(swUpdate.activateUpdate).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledOnce();
    expect(resetVersionPrompt).not.toHaveBeenCalled();
  });

  it('requires exact durable proof when dirty is false but the captured action queue is nonempty', async () => {
    swUpdate.isEnabled = true;
    syncCoordinator.captureReloadWitness.mockResolvedValueOnce({
      ownerUserId: 'user-1', ownerFence: '1:user-1:', localChangeVersion: 1, inputEpoch: 0,
      projects: '[]', actionQueue: ['action-1'], retryQueue: [], deadLetters: [], cursors: {},
    });
    syncCoordinator.readDurableQueueWitness.mockResolvedValueOnce({
      actionQueue: ['action-1'], deadLetters: [],
    });
    const reload = vi.fn();
    Object.assign(coordinator, { reloadVersionPage: reload });

    await coordinator.triggerVersionReload(vi.fn(), vi.fn());

    expect(syncCoordinator.persistLocalSnapshotForReload).toHaveBeenCalledWith('pwa-version-reload');
    expect(disasterBackup.buildLocalReloadCheckpoint).toHaveBeenCalledOnce();
    expect(swUpdate.activateUpdate).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledOnce();
  });

  it('proves nonempty projects even when dirty and all queues are empty', async () => {
    swUpdate.isEnabled = true;
    const projects = JSON.stringify([{ id: 'project-1' }]);
    syncCoordinator.captureReloadWitness.mockResolvedValueOnce({
      ownerUserId: 'user-1', ownerFence: '1:user-1:', localChangeVersion: 1, inputEpoch: 0,
      projects, actionQueue: [], retryQueue: [], deadLetters: [], cursors: {},
    });
    disasterBackup.buildLocalReloadCheckpoint.mockResolvedValueOnce({
      projects, retryQueue: [], cursors: {}, metadata: true,
    });
    const reload = vi.fn();
    Object.assign(coordinator, { reloadVersionPage: reload });

    await coordinator.triggerVersionReload(vi.fn(), vi.fn());

    expect(syncCoordinator.persistLocalSnapshotForReload).toHaveBeenCalledOnce();
    expect(disasterBackup.buildLocalReloadCheckpoint).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();
  });

  it('persists a non-durable retry item before recapturing a no-dirty witness', async () => {
    swUpdate.isEnabled = true;
    const witness = (retryQueue: string[]) => ({
      ownerUserId: 'user-1', ownerFence: '1:user-1:', localChangeVersion: 1, inputEpoch: 0,
      projects: '[]', actionQueue: [], retryQueue, deadLetters: [], cursors: {},
    });
    syncCoordinator.captureReloadWitness
      .mockResolvedValueOnce(witness(['retry-1']))
      .mockResolvedValueOnce(witness(['retry-1']));
    disasterBackup.buildLocalReloadCheckpoint.mockResolvedValueOnce({
      projects: '[]', retryQueue: ['retry-1'], cursors: {}, metadata: true,
    });
    const reload = vi.fn();
    Object.assign(coordinator, { reloadVersionPage: reload });

    await coordinator.triggerVersionReload(vi.fn(), vi.fn());

    expect(syncCoordinator.persistRetryQueueForReload).toHaveBeenCalledOnce();
    expect(syncCoordinator.captureReloadWitness).toHaveBeenCalledTimes(2);
    expect(syncCoordinator.persistLocalSnapshotForReload).toHaveBeenCalledWith('pwa-version-reload');
    expect(reload).toHaveBeenCalledOnce();
  });

  it('holds when the same project id carries older durable content', async () => {
    swUpdate.isEnabled = true;
    syncCoordinator.hasPendingLocalChanges.mockReturnValue(true);
    syncCoordinator.captureReloadWitness.mockResolvedValueOnce({
      ownerUserId: 'user-1', ownerFence: '1:user-1:', localChangeVersion: 1, inputEpoch: 0,
      projects: JSON.stringify([{ id: 'project-1', content: 'new' }]),
      actionQueue: [], retryQueue: [], deadLetters: [], cursors: {},
    });
    disasterBackup.buildLocalReloadCheckpoint.mockResolvedValueOnce({
      projects: JSON.stringify([{ id: 'project-1', content: 'old' }]),
      retryQueue: [], cursors: {}, metadata: true,
    });
    const resetVersionPrompt = vi.fn();
    const reload = vi.fn();
    Object.assign(coordinator, { reloadVersionPage: reload });

    await coordinator.triggerVersionReload(vi.fn(), resetVersionPrompt);

    expect(swUpdate.activateUpdate).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    expect(resetVersionPrompt).toHaveBeenCalledOnce();
    expect(toast.warning).toHaveBeenCalledOnce();
  });

  it('holds when a pending queue action was not durable at capture', async () => {
    swUpdate.isEnabled = true;
    syncCoordinator.hasPendingLocalChanges.mockReturnValue(true);
    syncCoordinator.readDurableQueueWitness.mockResolvedValueOnce({ actionQueue: ['extra-action'], deadLetters: [] });
    const resetVersionPrompt = vi.fn();
    const reload = vi.fn();
    Object.assign(coordinator, { reloadVersionPage: reload });

    await coordinator.triggerVersionReload(vi.fn(), resetVersionPrompt);

    expect(swUpdate.activateUpdate).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    expect(resetVersionPrompt).toHaveBeenCalledOnce();
  });

  it('blocks the reload when a new edit arrives before the writer barrier is released', async () => {
    swUpdate.isEnabled = true;
    syncCoordinator.isReloadWitnessStillCurrent.mockReturnValueOnce(false);
    const resetVersionPrompt = vi.fn();
    const reload = vi.fn();
    Object.assign(coordinator, { reloadVersionPage: reload });

    await coordinator.triggerVersionReload(vi.fn(), resetVersionPrompt);

    expect(swUpdate.activateUpdate).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    expect(resetVersionPrompt).toHaveBeenCalledOnce();
    expect(toast.warning).toHaveBeenCalledOnce();
  });

  it('fails closed with feedback when the witness capture throws', async () => {
    swUpdate.isEnabled = true;
    syncCoordinator.captureReloadWitness.mockRejectedValueOnce(new Error('witness unavailable'));
    const resetVersionPrompt = vi.fn();
    const reload = vi.fn();
    Object.assign(coordinator, { reloadVersionPage: reload });
    localStorage.setItem('pwa-update-synthetic-pending', 'preserved');
    try {
      await coordinator.triggerVersionReload(vi.fn(), resetVersionPrompt);

      expect(swUpdate.activateUpdate).not.toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
      expect(resetVersionPrompt).toHaveBeenCalledOnce();
      expect(toast.warning).toHaveBeenCalledWith(
        '更新已暂缓',
        '本地改动尚未完成安全验证，请保存后再更新',
        { duration: 3000 },
      );
      expect(loggerCategory.warn).toHaveBeenCalledWith(
        'triggerVersionReload checkpoint-failed',
        { reason: 'checkpoint-failed', errorType: 'Error' },
      );
      expect(localStorage.getItem('pwa-update-synthetic-pending')).toBe('preserved');
    } finally {
      localStorage.removeItem('pwa-update-synthetic-pending');
    }
  });

  it('defers with feedback when the second offline check trips after witness capture', async () => {
    swUpdate.isEnabled = true;
    syncCoordinator.beginReloadCheckpointBarrier.mockImplementationOnce(async () => {
      online = false;
      return { ownerUserId: 'user-1', ownerFence: '1:user-1:', release: reloadBarrierRelease };
    });
    const resetVersionPrompt = vi.fn();
    const reload = vi.fn();
    Object.assign(coordinator, { reloadVersionPage: reload });
    localStorage.setItem('pwa-update-synthetic-pending', 'preserved');
    try {
      await coordinator.triggerVersionReload(vi.fn(), resetVersionPrompt);

      expect(reload).not.toHaveBeenCalled();
      expect(resetVersionPrompt).toHaveBeenCalledOnce();
      expect(toast.warning).toHaveBeenCalledWith(
        '更新已暂缓',
        '当前处于离线状态，本地改动与待同步队列已保留',
        { duration: 3000 },
      );
      expect(loggerCategory.warn).toHaveBeenCalledWith(
        'triggerVersionReload offline-after-witness',
        { reason: 'offline-after-witness', errorType: 'non-error' },
      );
      expect(localStorage.getItem('pwa-update-synthetic-pending')).toBe('preserved');
    } finally {
      localStorage.removeItem('pwa-update-synthetic-pending');
    }
  });

  it('defers with feedback when barrier release fails', async () => {
    swUpdate.isEnabled = true;
    reloadBarrierRelease.mockRejectedValueOnce(new Error('release failed'));
    const resetVersionPrompt = vi.fn();
    const reload = vi.fn();
    Object.assign(coordinator, { reloadVersionPage: reload });
    localStorage.setItem('pwa-update-synthetic-pending', 'preserved');
    try {
      await coordinator.triggerVersionReload(vi.fn(), resetVersionPrompt);

      expect(reload).not.toHaveBeenCalled();
      expect(resetVersionPrompt).toHaveBeenCalledOnce();
      expect(toast.warning).toHaveBeenCalledWith(
        '更新已暂缓',
        '本地改动尚未完成安全验证，请保存后再更新',
        { duration: 3000 },
      );
      expect(loggerCategory.warn).toHaveBeenCalledWith(
        'triggerVersionReload barrier-release-failed',
        { reason: 'barrier-release-failed', errorType: 'Error' },
      );
      expect(localStorage.getItem('pwa-update-synthetic-pending')).toBe('preserved');
    } finally {
      localStorage.removeItem('pwa-update-synthetic-pending');
    }
  });

  it('defers with feedback when navigation fails', async () => {
    swUpdate.isEnabled = true;
    const resetVersionPrompt = vi.fn();
    const reload = vi.fn(() => { throw new Error('navigation blocked'); });
    Object.assign(coordinator, { reloadVersionPage: reload });
    localStorage.setItem('pwa-update-synthetic-pending', 'preserved');
    try {
      await coordinator.triggerVersionReload(vi.fn(), resetVersionPrompt);

      expect(reload).toHaveBeenCalledOnce();
      expect(resetVersionPrompt).toHaveBeenCalledOnce();
      expect(toast.warning).toHaveBeenCalledWith(
        '更新已暂缓',
        '页面更新失败，本地数据已保留，请重试',
        { duration: 3000 },
      );
      expect(loggerCategory.warn).toHaveBeenCalledWith(
        'triggerVersionReload navigation-failed',
        { reason: 'navigation-failed', errorType: 'Error' },
      );
      expect(localStorage.getItem('pwa-update-synthetic-pending')).toBe('preserved');
    } finally {
      localStorage.removeItem('pwa-update-synthetic-pending');
    }
  });
  it('reports one deferral when checkpoint and barrier release both fail without leaking payload', async () => {
    const sensitive = Object.assign(new Error('private queue payload sentinel'), { name: 'private-name-sentinel' });
    syncCoordinator.captureReloadWitness.mockRejectedValueOnce(sensitive);
    reloadBarrierRelease.mockRejectedValueOnce(sensitive);
    const reload = vi.fn();
    Object.assign(coordinator, { reloadVersionPage: reload });
    await coordinator.triggerVersionReload(vi.fn(), vi.fn());
    expect(reload).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledOnce();
    expect(JSON.stringify(loggerCategory.warn.mock.calls)).not.toContain('sentinel');
    expect(loggerCategory.warn).toHaveBeenCalledWith('triggerVersionReload checkpoint-failed', {
      reason: 'checkpoint-failed', errorType: 'Error',
    });
  });

  it('does not let diagnostic failures block the version reload or retry callback', async () => {
    swUpdate.isEnabled = true;
    const reload = vi.fn();
    Object.assign(coordinator, { reloadVersionPage: reload });
    const breadcrumb = vi.fn(() => { throw new Error('diagnostics unavailable'); });
    await coordinator.triggerVersionReload(breadcrumb, vi.fn());
    expect(reload).toHaveBeenCalledOnce();
    reload.mockImplementationOnce(() => { throw new Error('navigation blocked'); });
    loggerCategory.warn.mockImplementationOnce(() => { throw new Error('logger unavailable'); });
    const retry = vi.fn();
    await expect(coordinator.triggerVersionReload(vi.fn(), retry)).resolves.toBeUndefined();
    expect(retry).toHaveBeenCalledOnce();
  });

  it('does not consume quota or schedule an automatic reload while offline', () => {
    online = false;

    scheduleAutoReload();

    expect(localStorage.getItem('nanoflow.lifecycle.auto-reload')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    expect(toast.warning).not.toHaveBeenCalled();
    expect(sentry.captureMessage).not.toHaveBeenCalled();
  });

  it('restores quota once after timer-time offline and permits an online reschedule', async () => {
    const removeQuota = vi.spyOn(localStorage, 'removeItem');
    scheduleAutoReload();
    expect(JSON.parse(localStorage.getItem('nanoflow.lifecycle.auto-reload') ?? '{}').count).toBe(1);
    online = false;
    await vi.advanceTimersByTimeAsync(1500);

    expect(localStorage.getItem('nanoflow.lifecycle.auto-reload')).toBeNull();
    expect(removeQuota).toHaveBeenCalledOnce();
    expect(autoReloadPage).not.toHaveBeenCalled();
    coordinator.resetSessionRuntime();
    expect(removeQuota).toHaveBeenCalledOnce();

    online = true;
    scheduleAutoReload();
    expect(JSON.parse(localStorage.getItem('nanoflow.lifecycle.auto-reload') ?? '{}').count).toBe(1);
    await vi.advanceTimersByTimeAsync(1500);
    expect(autoReloadPage).toHaveBeenCalledOnce();
  });

  it('keeps consumed quota after a successful online automatic reload', async () => {
    scheduleAutoReload();
    await vi.advanceTimersByTimeAsync(1500);

    expect(JSON.parse(localStorage.getItem('nanoflow.lifecycle.auto-reload') ?? '{}').count).toBe(1);
  });

  it('does not restore committed quota after a successful online automatic reload', async () => {
    scheduleAutoReload();
    await vi.advanceTimersByTimeAsync(1500);
    expect(autoReloadPage).toHaveBeenCalledOnce();
    coordinator.resetSessionRuntime();
    expect(JSON.parse(localStorage.getItem('nanoflow.lifecycle.auto-reload') ?? '{}').count).toBe(1);
  });

  it('navigates normally without activating the ready service worker', async () => {
    swUpdate.isEnabled = true;
    const addBreadcrumb = vi.fn();
    const reload = vi.fn();
    Object.assign(coordinator, { reloadVersionPage: reload });

    await coordinator.triggerVersionReload(addBreadcrumb, vi.fn());

    expect(swUpdate.activateUpdate).not.toHaveBeenCalled();
    expect(addBreadcrumb).not.toHaveBeenCalled();
    expect(reloadViaForceClearCacheMock).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledOnce();
  });

  it('cancels a pending timer and restores quota when session runtime resets', async () => {
    scheduleAutoReload();

    coordinator.resetSessionRuntime();
    await vi.advanceTimersByTimeAsync(1500);

    expect(autoReloadPage).not.toHaveBeenCalled();
    expect(localStorage.getItem('nanoflow.lifecycle.auto-reload')).toBeNull();
  });

  it('does not auto reload when the checkpoint witness changes, and restores quota', async () => {
    syncCoordinator.isReloadWitnessStillCurrent.mockReturnValueOnce(false);

    scheduleAutoReload();
    await vi.advanceTimersByTimeAsync(1500);

    expect(autoReloadPage).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledTimes(2);
    expect(localStorage.getItem('nanoflow.lifecycle.auto-reload')).toBeNull();
  });

  it('does not auto reload when the post-release witness changes', async () => {
    let releaseEntered!: () => void;
    let releaseGate!: () => void;
    const entered = new Promise<void>(resolve => { releaseEntered = resolve; });
    const gate = new Promise<void>(resolve => { releaseGate = resolve; });
    syncCoordinator.beginReloadCheckpointBarrier.mockResolvedValueOnce({
      ownerUserId: 'user-1',
      ownerFence: '1:user-1:',
      release: vi.fn(async () => { releaseEntered(); await gate; }),
    });
    syncCoordinator.isReloadWitnessStillCurrentAfterBarrierRelease.mockReturnValueOnce(false);

    scheduleAutoReload();
    const advance = vi.advanceTimersByTimeAsync(1500);
    await entered;
    releaseGate();
    await advance;

    expect(autoReloadPage).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledWith(
      '自动恢复已暂缓',
      '释放更新屏障期间本地状态发生变化',
      { duration: 3000 },
    );
    expect(localStorage.getItem('nanoflow.lifecycle.auto-reload')).toBeNull();
  });
  it('coalesces duplicate automatic reload scheduling', async () => {
    scheduleAutoReload();
    scheduleAutoReload();
    await vi.advanceTimersByTimeAsync(1500);

    expect(autoReloadPage).toHaveBeenCalledOnce();
    expect(toast.warning).toHaveBeenCalledOnce();
    expect(sentry.captureMessage).toHaveBeenCalledOnce();
  });

  it('reports the scheduled auto reload with a stable error category only', () => {
    scheduleAutoReload('visibility-quick', 'private resume payload sentinel');

    expect(sentry.captureMessage).toHaveBeenCalledOnce();
    expect(sentry.captureMessage).toHaveBeenCalledWith(
      'Lifecycle auto reload scheduled',
      expect.objectContaining({
        extra: {
          errorType: 'Error',
          consecutiveFailures: APP_LIFECYCLE_CONFIG.AUTO_RELOAD_FAILURE_THRESHOLD,
        },
      }),
    );
    expect(JSON.stringify(sentry.captureMessage.mock.calls)).not.toContain('sentinel');
    coordinator.resetSessionRuntime();
  });

  it('contains failures thrown by the scheduled auto reload callback without logging the raw error', async () => {
    autoReloadPage.mockImplementationOnce(() => {
      throw new Error('private auto reload payload sentinel');
    });

    scheduleAutoReload();

    await vi.advanceTimersByTimeAsync(1500);

    expect(autoReloadPage).toHaveBeenCalledOnce();
    expect(loggerCategory.warn).toHaveBeenCalledWith(
      'Lifecycle auto reload failed',
      { errorType: 'Error' },
    );
    expect(JSON.stringify(loggerCategory.warn.mock.calls)).not.toContain('sentinel');
  });

  it('allows auto reload to be rescheduled when the scheduled reload callback fails', async () => {
    autoReloadPage
      .mockImplementationOnce(() => {
        throw new Error('first reload failed');
      })
      .mockImplementationOnce(() => undefined);

    scheduleAutoReload('visibility-quick', 'first resume pipeline failed');
    await vi.advanceTimersByTimeAsync(1500);

    scheduleAutoReload('pageshow', 'second resume pipeline failed');
    await vi.advanceTimersByTimeAsync(1500);

    expect(autoReloadPage).toHaveBeenCalledTimes(2);
    expect(toast.warning).toHaveBeenCalledTimes(2);
    expect(sentry.captureMessage).toHaveBeenCalledTimes(2);
  });

  it('keeps failed auto reload retryable when the warning sink also fails', async () => {
    autoReloadPage
      .mockImplementationOnce(() => {
        throw new Error('reload failed');
      })
      .mockImplementationOnce(() => undefined);
    loggerCategory.warn.mockImplementationOnce(() => {
      throw new Error('logger sink failed');
    });

    scheduleAutoReload();
    await vi.advanceTimersByTimeAsync(1500);

    scheduleAutoReload('pageshow', 'resume pipeline failed again');
    await vi.advanceTimersByTimeAsync(1500);

    expect(autoReloadPage).toHaveBeenCalledTimes(2);
  });

  it('fails closed when the strict durable queue witness is unavailable', async () => {
    syncCoordinator.readDurableQueueWitness.mockResolvedValueOnce({
      actionQueue: null,
      deadLetters: null,
    });
    const resetVersionPrompt = vi.fn();
    const reload = vi.fn();
    Object.assign(coordinator, { reloadVersionPage: reload });

    await coordinator.triggerVersionReload(vi.fn(), resetVersionPrompt);

    expect(reload).not.toHaveBeenCalled();
    expect(resetVersionPrompt).toHaveBeenCalledOnce();
    expect(toast.warning).toHaveBeenCalledOnce();
  });
});
