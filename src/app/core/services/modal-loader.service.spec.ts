/**
 * ModalLoaderService 单元测试
 *
 * 重点覆盖 2026-05-15 新增的 stale-chunk 识别：当 import() 因为部署窗口拿到
 * MIME=text/html 的 chunk 时，跳过重试并给出"刷新"CTA toast。
 */
import { Injector, runInInjectionContext } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModalLoaderService } from './modal-loader.service';
import { AppLifecycleReloadCoordinator } from '../../../services/app-lifecycle-reload.coordinator';
import { UI_CONFIG } from '../../../config';
import { LoggerService } from '../../../services/logger.service';
import { ToastService } from '../../../services/toast.service';
import { DynamicModalService } from '../../../services/dynamic-modal.service';
import { SentryLazyLoaderService } from '../../../services/sentry-lazy-loader.service';

describe('ModalLoaderService stale-chunk handling', () => {
  let service: ModalLoaderService;
  const toastWarn = vi.fn();
  const toastError = vi.fn();
  const captureException = vi.fn();
  const captureMessage = vi.fn();
  const triggerAssetRecovery = vi.fn().mockResolvedValue(undefined);
  const dynamicModalOpen = vi.fn();
  const loggerStub = {
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();

    const injector = Injector.create({
      providers: [
        { provide: ModalLoaderService, useClass: ModalLoaderService },
        { provide: LoggerService, useValue: { category: () => loggerStub } },
        { provide: ToastService, useValue: { warning: toastWarn, error: toastError, success: vi.fn(), info: vi.fn() } },
        { provide: DynamicModalService, useValue: { open: dynamicModalOpen, close: vi.fn() } },
        { provide: SentryLazyLoaderService, useValue: { captureException, captureMessage } },
        { provide: AppLifecycleReloadCoordinator, useValue: { triggerAssetRecovery } },
      ],
    });

    service = runInInjectionContext(injector, () => injector.get(ModalLoaderService));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('"Failed to fetch dynamically imported module" 命中后仅上报一次且刷新须通过数据保护', async () => {
    const loader = vi.fn().mockRejectedValue(
      new TypeError('Failed to fetch dynamically imported module: https://x.dev/chunk-AAA.js')
    );

    // 调用私有 loadModal 方法
    const loadModal = (service as unknown as { loadModal: <T>(type: string, l: () => Promise<T>) => Promise<T> }).loadModal.bind(service);
    await expect(loadModal('trash', loader)).rejects.toBeInstanceOf(TypeError);

    // 关键断言：只调用一次（不再重试 MAX_RETRIES 次）
    expect(loader).toHaveBeenCalledTimes(1);
    await expect(loadModal('dashboard', loader)).rejects.toBeInstanceOf(TypeError);
    expect(captureMessage).toHaveBeenCalledExactlyOnceWith('Modal component assets unavailable', {
      level: 'warning',
      tags: { operation: 'loadModal', modalType: 'trash', reason: 'asset-chunk-load' },
    });
    const action = toastWarn.mock.calls.at(-1)?.[2].action;
    expect(action.pendingLabel).toBe('正在刷新…');
    await action.onClick();
    expect(triggerAssetRecovery).toHaveBeenCalledOnce();
    expect(captureException).not.toHaveBeenCalled();
    // 提示用户刷新页面
    expect(toastWarn).toHaveBeenCalledWith(
      '版本已更新',
      '请刷新页面以加载最新组件',
      expect.objectContaining({
        duration: 0,
        action: expect.objectContaining({ label: '立即刷新' }),
      }),
    );
  });

  it('MIME text/html 错误也应被识别为 stale-chunk', async () => {
    const loader = vi.fn().mockRejectedValue(
      new TypeError('Expected a JavaScript module but the server responded with a MIME type of "text/html"')
    );
    const loadModal = (service as unknown as { loadModal: <T>(type: string, l: () => Promise<T>) => Promise<T> }).loadModal.bind(service);

    await expect(loadModal('trash', loader)).rejects.toBeInstanceOf(TypeError);

    expect(loader).toHaveBeenCalledTimes(1);
    expect(captureException).not.toHaveBeenCalled();
    expect(toastWarn).toHaveBeenCalled();
  });

  it('真正的网络抖动（不命中 stale-chunk 规则）仍走原有重试逻辑', async () => {
    vi.useFakeTimers();
    const loader = vi.fn().mockRejectedValue(new TypeError('NetworkError when attempting to fetch resource.'));
    const loadModal = (service as unknown as { loadModal: <T>(type: string, l: () => Promise<T>) => Promise<T> }).loadModal.bind(service);

    const assertion = expect(loadModal('trash', loader)).rejects.toBeInstanceOf(TypeError);
    await vi.advanceTimersByTimeAsync(3000);
    await assertion;

    // MAX_RETRIES=2 → 总共调用 3 次
    expect(loader).toHaveBeenCalledTimes(3);
    // 上报 Sentry
    expect(captureException).toHaveBeenCalled();
    // 不应给出 stale-chunk 刷新 CTA toast
    expect(toastWarn).not.toHaveBeenCalledWith('版本已更新', expect.anything(), expect.anything());
  });

  it('同类型模态框并发加载时应复用同一个进行中的加载', async () => {
    class TrashModalStub {}
    let resolveLoader!: (component: typeof TrashModalStub) => void;
    const deferredLoader = new Promise<typeof TrashModalStub>((resolve) => {
      resolveLoader = resolve;
    });
    const loader = vi.fn(() => deferredLoader);
    const loadModal = (service as unknown as { loadModal: <T>(type: string, l: () => Promise<T>) => Promise<T> }).loadModal.bind(service);

    const first = loadModal('trash', loader);
    const second = loadModal('trash', loader);

    resolveLoader(TrashModalStub);
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(firstResult).toBe(TrashModalStub);
    expect(secondResult).toBe(TrashModalStub);
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it('同类型进行中加载失败后应释放占用以允许后续重试', async () => {
    class TrashModalStub {}
    const staleChunkError = new TypeError('Failed to fetch dynamically imported module: https://x.dev/chunk-AAA.js');
    const loader = vi.fn()
      .mockRejectedValueOnce(staleChunkError)
      .mockResolvedValueOnce(TrashModalStub);
    const loadModal = (service as unknown as { loadModal: <T>(type: string, l: () => Promise<T>) => Promise<T> }).loadModal.bind(service);

    const first = loadModal('trash', loader);
    const second = loadModal('trash', loader);

    expect(await Promise.allSettled([first, second])).toEqual([
      { status: 'rejected', reason: staleChunkError },
      { status: 'rejected', reason: staleChunkError },
    ]);
    expect(loader).toHaveBeenCalledTimes(1);

    await expect(loadModal('trash', loader)).resolves.toBe(TrashModalStub);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('delete modal rechecks ownership after loading and before creating DOM', async () => {
    class DeleteModalStub {}
    let resolveLoader!: (component: typeof DeleteModalStub) => void;
    const loading = new Promise<typeof DeleteModalStub>(resolve => {
      resolveLoader = resolve;
    });
    vi.spyOn(service, 'loadDeleteConfirmModal').mockReturnValue(loading);
    let current = true;

    const staleOpen = service.openDeleteConfirmModal({ itemName: 'Project A' }, () => current);
    current = false;
    resolveLoader(DeleteModalStub);

    await expect(staleOpen).resolves.toBeNull();
    expect(dynamicModalOpen).not.toHaveBeenCalled();

    current = true;
    await expect(service.openDeleteConfirmModal({ itemName: 'Project A' }, () => current))
      .resolves.not.toBeNull();
    expect(dynamicModalOpen).toHaveBeenCalledTimes(1);
  });

  it('opens the login modal above the Gate layer', async () => {
    vi.spyOn(service, 'loadLoginModal').mockResolvedValue(class {} as never);
    await service.openLoginModal();

    const config = dynamicModalOpen.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(config['zIndex']).toBe(UI_CONFIG.AUTH_MODAL_Z_INDEX);
  });

});
