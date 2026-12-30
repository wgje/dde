import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { LoggerService } from './logger.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import { StorageQuotaService } from './storage-quota.service';
import { ToastService } from './toast.service';

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, reject, resolve };
}

describe('StorageQuotaService', () => {
  const loggerCategory = {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  };
  const logger = {
    category: vi.fn(() => loggerCategory),
  };
  const toast = {
    warning: vi.fn(),
  };
  const sentryLazyLoader = {
    captureException: vi.fn(),
  };

  let originalStorageDescriptor: PropertyDescriptor | undefined;

  afterEach(() => {
    TestBed.resetTestingModule();
    vi.restoreAllMocks();
    vi.useRealTimers();
    localStorage.clear();
    if (originalStorageDescriptor) {
      Object.defineProperty(navigator, 'storage', originalStorageDescriptor);
    } else {
      Reflect.deleteProperty(navigator, 'storage');
    }
  });

  function createDeniedStorage(mode: 'length' | 'key' | 'getItem'): Storage {
    const key = vi.fn((index: number): string | null => {
      if (mode === 'key') throw new DOMException('storage denied', 'SecurityError');
      return index === 0 ? 'nanoflow.temp-cache' : null;
    });
    const getItem = vi.fn((_key: string): string => {
      if (mode === 'getItem') throw new DOMException('storage denied', 'SecurityError');
      return 'x'.repeat(2048);
    });
    return {
      get length() {
        if (mode === 'length') throw new DOMException('storage denied', 'SecurityError');
        return 1;
      },
      key,
      getItem,
      removeItem: vi.fn(),
      setItem: vi.fn(),
      clear: vi.fn(),
    } as Storage;
  }

  function createService(): StorageQuotaService {
    TestBed.configureTestingModule({
      providers: [
        StorageQuotaService,
        { provide: LoggerService, useValue: logger },
        { provide: ToastService, useValue: toast },
        { provide: SentryLazyLoaderService, useValue: sentryLazyLoader },
      ],
    });
    return TestBed.inject(StorageQuotaService);
  }

  it('does not start periodic quota checks after destroy while startup check is pending', async () => {
    vi.useFakeTimers();
    originalStorageDescriptor = Object.getOwnPropertyDescriptor(navigator, 'storage');
    const estimate = createDeferred<StorageEstimate>();
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        estimate: vi.fn(() => estimate.promise),
      },
    });
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');

    TestBed.configureTestingModule({
      providers: [
        StorageQuotaService,
        { provide: LoggerService, useValue: logger },
        { provide: ToastService, useValue: toast },
        { provide: SentryLazyLoaderService, useValue: sentryLazyLoader },
      ],
    });
    const service = TestBed.inject(StorageQuotaService);

    const initialize = service.initialize();
    service.ngOnDestroy();
    estimate.resolve({ quota: 1024, usage: 128 });
    await initialize;

    expect(setIntervalSpy).not.toHaveBeenCalled();
    expect(service.report()).toBeNull();
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('clears zero-valued periodic quota timer handles on destroy', async () => {
    originalStorageDescriptor = Object.getOwnPropertyDescriptor(navigator, 'storage');
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        estimate: vi.fn().mockResolvedValue({ quota: 1024, usage: 128 }),
      },
    });
    vi.spyOn(globalThis, 'setInterval')
      .mockImplementation(() => 0 as unknown as ReturnType<typeof setInterval>);
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval')
      .mockImplementation(() => undefined);

    TestBed.configureTestingModule({
      providers: [
        StorageQuotaService,
        { provide: LoggerService, useValue: logger },
        { provide: ToastService, useValue: toast },
        { provide: SentryLazyLoaderService, useValue: sentryLazyLoader },
      ],
    });
    const service = TestBed.inject(StorageQuotaService);

    await service.initialize();
    service.ngOnDestroy();

    expect(clearIntervalSpy).toHaveBeenCalledWith(0);
  });

  it('deduplicates concurrent critical quota checks to avoid duplicate cleanup side effects', async () => {
    originalStorageDescriptor = Object.getOwnPropertyDescriptor(navigator, 'storage');
    const estimate = createDeferred<StorageEstimate>();
    const estimateApi = vi.fn(() => estimate.promise);
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        estimate: estimateApi,
      },
    });

    TestBed.configureTestingModule({
      providers: [
        StorageQuotaService,
        { provide: LoggerService, useValue: logger },
        { provide: ToastService, useValue: toast },
        { provide: SentryLazyLoaderService, useValue: sentryLazyLoader },
      ],
    });
    const service = TestBed.inject(StorageQuotaService);
    const cleanupSpy = vi.spyOn(service, 'emergencyCleanup')
      .mockReturnValue({ cleaned: 0, freedBytes: 0, failed: 0 });

    const first = service.checkQuota();
    const second = service.checkQuota();

    expect(estimateApi).toHaveBeenCalledTimes(1);

    estimate.resolve({ quota: 100 * 1024 * 1024, usage: 95 * 1024 * 1024 });
    await Promise.all([first, second]);

    expect(cleanupSpy).toHaveBeenCalledTimes(1);
  });

  it('does not run emergency cleanup side effects after destroy', () => {
    TestBed.configureTestingModule({
      providers: [
        StorageQuotaService,
        { provide: LoggerService, useValue: logger },
        { provide: ToastService, useValue: toast },
        { provide: SentryLazyLoaderService, useValue: sentryLazyLoader },
      ],
    });
    const service = TestBed.inject(StorageQuotaService);
    localStorage.setItem('nanoflow.temp-cache', 'x'.repeat(2048));

    service.ngOnDestroy();
    const result = service.emergencyCleanup();

    expect(result).toEqual({ cleaned: 0, freedBytes: 0, failed: 0 });
    expect(localStorage.getItem('nanoflow.temp-cache')).not.toBeNull();
    expect(sentryLazyLoader.captureException).not.toHaveBeenCalled();
  });

  it('returns no candidates when localStorage is unavailable', () => {
    const originalLocalStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: undefined,
    });
    try {
      TestBed.configureTestingModule({
        providers: [
          StorageQuotaService,
          { provide: LoggerService, useValue: logger },
          { provide: ToastService, useValue: toast },
          { provide: SentryLazyLoaderService, useValue: sentryLazyLoader },
        ],
      });
      const service = TestBed.inject(StorageQuotaService);

      expect(() => service.getCleanableItems()).not.toThrow();
      expect(service.getCleanableItems()).toEqual([]);
    } finally {
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: originalLocalStorage,
      });
    }
  });

  it('returns no candidates when the localStorage getter throws', () => {
    const originalLocalStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw new DOMException('storage denied', 'SecurityError');
      },
    });
    try {
      TestBed.configureTestingModule({
        providers: [
          StorageQuotaService,
          { provide: LoggerService, useValue: logger },
          { provide: ToastService, useValue: toast },
          { provide: SentryLazyLoaderService, useValue: sentryLazyLoader },
        ],
      });
      const service = TestBed.inject(StorageQuotaService);

      expect(() => service.getCleanableItems()).not.toThrow();
      expect(service.getCleanableItems()).toEqual([]);
    } finally {
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: originalLocalStorage,
      });
    }
  });

  it.each(['length', 'key', 'getItem'] as const)(
    'returns no candidates and performs no cleanup when localStorage %s access throws',
    (mode) => {
      const storage = createDeniedStorage(mode);
      const originalLocalStorage = globalThis.localStorage;
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: storage,
      });
      try {
        TestBed.configureTestingModule({
          providers: [
            StorageQuotaService,
            { provide: LoggerService, useValue: logger },
            { provide: ToastService, useValue: toast },
            { provide: SentryLazyLoaderService, useValue: sentryLazyLoader },
          ],
        });
        const service = TestBed.inject(StorageQuotaService);

        expect(() => service.getCleanableItems()).not.toThrow();
        expect(service.getCleanableItems()).toEqual([]);
        expect(service.emergencyCleanup()).toEqual({ cleaned: 0, freedBytes: 0, failed: 0 });
        expect(storage.removeItem).not.toHaveBeenCalled();
      } finally {
        Object.defineProperty(globalThis, 'localStorage', {
          configurable: true,
          value: originalLocalStorage,
        });
      }
    },
  );

  it('discards partially enumerated candidates when a later storage access throws', () => {
    const key = vi.fn((index: number): string | null => {
      if (index === 1) throw new DOMException('storage denied', 'SecurityError');
      return index === 0 ? 'nanoflow.temp-cache' : null;
    });
    const getItem = vi.fn(() => 'x'.repeat(2048));
    const storage = {
      get length() {
        return 2;
      },
      key,
      getItem,
      removeItem: vi.fn(),
      setItem: vi.fn(),
      clear: vi.fn(),
    } as Storage;
    const originalLocalStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: storage,
    });
    try {
      TestBed.configureTestingModule({
        providers: [
          StorageQuotaService,
          { provide: LoggerService, useValue: logger },
          { provide: ToastService, useValue: toast },
          { provide: SentryLazyLoaderService, useValue: sentryLazyLoader },
        ],
      });
      const service = TestBed.inject(StorageQuotaService);

      expect(service.getCleanableItems()).toEqual([]);
      expect(getItem).toHaveBeenCalledTimes(1);
      expect(storage.removeItem).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: originalLocalStorage,
      });
    }
  });

  it('does not report critical from origin usage alone when the origin quota has ample headroom', async () => {
    originalStorageDescriptor = Object.getOwnPropertyDescriptor(navigator, 'storage');
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        estimate: vi.fn().mockResolvedValue({
          usage: 50 * 1024 * 1024,
          quota: 10 * 1024 * 1024 * 1024,
          usageDetails: { indexedDB: 20 * 1024 * 1024 },
        }),
      },
    });
    TestBed.configureTestingModule({
      providers: [
        StorageQuotaService,
        { provide: LoggerService, useValue: logger },
        { provide: ToastService, useValue: toast },
        { provide: SentryLazyLoaderService, useValue: sentryLazyLoader },
      ],
    });
    const service = TestBed.inject(StorageQuotaService);
    const cleanup = vi.spyOn(service, 'emergencyCleanup')
      .mockReturnValue({ cleaned: 0, freedBytes: 0, failed: 0 });

    const report = await service.checkQuota();

    expect(report.originStorageUsed).toBe(50 * 1024 * 1024);
    expect(report.indexedDBUsed).toBe(20 * 1024 * 1024);
    expect(report.originStorageLevel).toBe('normal');
    expect(report.indexedDBLevel).toBe('normal');
    expect(service.overallLevel()).toBe('normal');
    expect(cleanup).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalledWith('存储空间即将耗尽', expect.anything());
  });

  it('warns when the origin quota is nearly exhausted even below the old fixed threshold', async () => {
    originalStorageDescriptor = Object.getOwnPropertyDescriptor(navigator, 'storage');
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        estimate: vi.fn().mockResolvedValue({
          usage: 50 * 1024 * 1024,
          quota: 55 * 1024 * 1024,
          usageDetails: { indexedDB: 20 * 1024 * 1024 },
        }),
      },
    });
    TestBed.configureTestingModule({
      providers: [
        StorageQuotaService,
        { provide: LoggerService, useValue: logger },
        { provide: ToastService, useValue: toast },
        { provide: SentryLazyLoaderService, useValue: sentryLazyLoader },
      ],
    });
    const service = TestBed.inject(StorageQuotaService);

    const report = await service.checkQuota();

    expect(report.originStorageLevel).toBe('warning');
    expect(service.overallLevel()).toBe('warning');
    expect(toast.warning).toHaveBeenCalledWith(
      '存储空间不足',
      expect.any(String),
    );
  });
  it('does not claim the origin total as IndexedDB usage when usageDetails is unavailable', async () => {
    originalStorageDescriptor = Object.getOwnPropertyDescriptor(navigator, 'storage');
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        estimate: vi.fn().mockResolvedValue({
          usage: 50 * 1024 * 1024,
          quota: 10 * 1024 * 1024 * 1024,
        }),
      },
    });
    TestBed.configureTestingModule({
      providers: [
        StorageQuotaService,
        { provide: LoggerService, useValue: logger },
        { provide: ToastService, useValue: toast },
        { provide: SentryLazyLoaderService, useValue: sentryLazyLoader },
      ],
    });
    const service = TestBed.inject(StorageQuotaService);

    const report = await service.checkQuota();

    expect(report.originStorageUsed).toBe(50 * 1024 * 1024);
    expect(report.indexedDBUsed).toBe(0);
    expect(report.indexedDBQuota).toBe(10 * 1024 * 1024 * 1024);
    expect(report.indexedDBLevel).toBe('normal');
    expect(service.overallLevel()).toBe('normal');
  });

  it('keeps the critical escalation when the real origin quota is effectively exhausted', async () => {
    originalStorageDescriptor = Object.getOwnPropertyDescriptor(navigator, 'storage');
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        estimate: vi.fn().mockResolvedValue({
          usage: 55 * 1024 * 1024,
          quota: 55 * 1024 * 1024,
          usageDetails: { indexedDB: 20 * 1024 * 1024 },
        }),
      },
    });
    TestBed.configureTestingModule({
      providers: [
        StorageQuotaService,
        { provide: LoggerService, useValue: logger },
        { provide: ToastService, useValue: toast },
        { provide: SentryLazyLoaderService, useValue: sentryLazyLoader },
      ],
    });
    const service = TestBed.inject(StorageQuotaService);
    const cleanup = vi.spyOn(service, 'emergencyCleanup')
      .mockReturnValue({ cleaned: 0, freedBytes: 0, failed: 0 });

    const report = await service.checkQuota();

    expect(report.originStorageLevel).toBe('critical');
    expect(service.overallLevel()).toBe('critical');
    expect(cleanup).toHaveBeenCalledOnce();
    expect(toast.warning).toHaveBeenCalledWith('存储空间即将耗尽', expect.any(String));
  });
  it('keeps safe and protected localStorage classification unchanged', () => {
    TestBed.configureTestingModule({
      providers: [
        StorageQuotaService,
        { provide: LoggerService, useValue: logger },
        { provide: ToastService, useValue: toast },
        { provide: SentryLazyLoaderService, useValue: sentryLazyLoader },
      ],
    });
    const service = TestBed.inject(StorageQuotaService);
    localStorage.setItem('nanoflow.temp-cache', 'x'.repeat(2048));
    localStorage.setItem('nanoflow.preferences', 'y'.repeat(2048));
    localStorage.setItem('other.temp', 'z'.repeat(2048));

    expect(service.getCleanableItems()).toEqual([
      {
        type: 'localStorage',
        key: 'nanoflow.temp-cache',
        description: '缓存数据 (nanoflow.temp-cache)',
        estimatedSize: 2048,
        safe: true,
      },
    ]);
  });

  it('does not create a Sentry issue when emergency cleanup has no safe candidates', () => {
    sentryLazyLoader.captureException.mockClear();
    const service = createService();
    localStorage.setItem('nanoflow.preferences', 'y'.repeat(2048));

    const result = service.emergencyCleanup();

    expect(result).toEqual({ cleaned: 0, freedBytes: 0, failed: 0 });
    expect(sentryLazyLoader.captureException).not.toHaveBeenCalled();
  });

  it('does not create a Sentry issue when emergency cleanup succeeds', () => {
    sentryLazyLoader.captureException.mockClear();
    const service = createService();
    localStorage.setItem('nanoflow.temp-cache', 'x'.repeat(2048));

    const result = service.emergencyCleanup();

    expect(result).toEqual({ cleaned: 1, freedBytes: 2048, failed: 0 });
    expect(localStorage.getItem('nanoflow.temp-cache')).toBeNull();
    expect(sentryLazyLoader.captureException).not.toHaveBeenCalled();
  });

  it('reports one atomic cleanup failure without claiming the item was removed', () => {
    sentryLazyLoader.captureException.mockClear();
    const failure = new DOMException('persistence denied', 'SecurityError');
    const removeItem = vi.fn(() => {
      throw failure;
    });
    const storage = {
      get length() {
        return 1;
      },
      key: vi.fn(() => 'nanoflow.temp-cache'),
      getItem: vi.fn(() => 'x'.repeat(2048)),
      removeItem,
      setItem: vi.fn(),
      clear: vi.fn(),
    } as Storage;
    const originalLocalStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: storage,
    });
    try {
      const service = createService();

      const result = service.emergencyCleanup();

      expect(result).toEqual({ cleaned: 0, freedBytes: 0, failed: 1 });
      expect(removeItem).toHaveBeenCalledOnce();
      expect(sentryLazyLoader.captureException).toHaveBeenCalledOnce();
      expect(sentryLazyLoader.captureException.mock.calls[0][0]).toBe(failure);
      expect(sentryLazyLoader.captureException.mock.calls[0][1]).toEqual({
        cleanupFailure: true,
        cleaned: 0,
        freedBytes: 0,
        failed: 1,
        tags: {
          operation: 'storage.emergency_cleanup',
          eventType: 'persistence_failure',
        },
        fingerprint: ['storage-quota', 'emergency-cleanup-failure'],
      });
    } finally {
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: originalLocalStorage,
      });
    }
  });

  it('keeps the critical report while creating one issue for a real cleanup failure', async () => {
    originalStorageDescriptor = Object.getOwnPropertyDescriptor(navigator, 'storage');
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        estimate: vi.fn().mockResolvedValue({
          usage: 55 * 1024 * 1024,
          quota: 55 * 1024 * 1024,
          usageDetails: { indexedDB: 20 * 1024 * 1024 },
        }),
      },
    });
    const failure = new DOMException('persistence denied', 'SecurityError');
    const storage = {
      get length() {
        return 1;
      },
      key: vi.fn(() => 'nanoflow.temp-cache'),
      getItem: vi.fn(() => 'x'.repeat(2048)),
      removeItem: vi.fn(() => {
        throw failure;
      }),
      setItem: vi.fn(),
      clear: vi.fn(),
    } as Storage;
    const originalLocalStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: storage,
    });
    try {
      sentryLazyLoader.captureException.mockClear();
      const service = createService();

      const report = await service.checkQuota();

      expect(report.originStorageLevel).toBe('critical');
      expect(service.overallLevel()).toBe('critical');
      expect(toast.warning).toHaveBeenCalledWith('存储空间即将耗尽', expect.any(String));
      expect(sentryLazyLoader.captureException).toHaveBeenCalledOnce();
      expect(sentryLazyLoader.captureException.mock.calls[0][0]).toBe(failure);
      expect(sentryLazyLoader.captureException.mock.calls[0][1]).toEqual({
        cleanupFailure: true,
        cleaned: 0,
        freedBytes: 0,
        failed: 1,
        tags: {
          operation: 'storage.emergency_cleanup',
          eventType: 'persistence_failure',
        },
        fingerprint: ['storage-quota', 'emergency-cleanup-failure'],
      });
    } finally {
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: originalLocalStorage,
      });
    }
  });
  it('keeps the critical report and user warning without creating an issue when cleanup has no failure', async () => {
    originalStorageDescriptor = Object.getOwnPropertyDescriptor(navigator, 'storage');
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        estimate: vi.fn().mockResolvedValue({
          usage: 55 * 1024 * 1024,
          quota: 55 * 1024 * 1024,
          usageDetails: { indexedDB: 20 * 1024 * 1024 },
        }),
      },
    });
    sentryLazyLoader.captureException.mockClear();
    const service = createService();

    const report = await service.checkQuota();

    expect(report.originStorageLevel).toBe('critical');
    expect(service.overallLevel()).toBe('critical');
    expect(toast.warning).toHaveBeenCalledWith('存储空间即将耗尽', expect.any(String));
    expect(sentryLazyLoader.captureException).not.toHaveBeenCalled();
  });
});
