import { Injector, runInInjectionContext } from '@angular/core';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ActionQueueSyncWriterLeaseService } from './action-queue-sync-writer-lease.service';
import { LoggerService } from './logger.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import { SyncWriterLeaseService } from './sync-writer-lease.service';
import { environment } from '../environments/environment';

interface MutableEnvironment {
  syncLeaseEnabled?: boolean;
}

const loggerCategory = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
const logger = { category: () => loggerCategory } as unknown as LoggerService;
const sentry = { addBreadcrumb: vi.fn() } as unknown as SentryLazyLoaderService;

describe('ActionQueue sync-writer lease borrow boundary', () => {
  let originalLeaseEnabled: boolean | undefined;
  let originalLocksDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    const env = environment as unknown as MutableEnvironment;
    originalLeaseEnabled = env.syncLeaseEnabled;
    env.syncLeaseEnabled = true;
    originalLocksDescriptor = Object.getOwnPropertyDescriptor(navigator, 'locks');
  });

  afterEach(() => {
    const env = environment as unknown as MutableEnvironment;
    if (originalLeaseEnabled === undefined) delete env.syncLeaseEnabled;
    else env.syncLeaseEnabled = originalLeaseEnabled;
    if (originalLocksDescriptor) {
      Object.defineProperty(navigator, 'locks', originalLocksDescriptor);
    } else {
      Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true, writable: true });
    }
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  function setWebLocks(): ReturnType<typeof vi.fn> {
    const request = vi.fn(async (
      _name: string,
      _options: { signal?: AbortSignal },
      callback: () => Promise<unknown>,
    ) => await callback());
    Object.defineProperty(navigator, 'locks', {
      value: { request },
      configurable: true,
      writable: true,
    });
    return request;
  }

  function createHarness(): {
    lease: SyncWriterLeaseService;
    actionQueueLease: ActionQueueSyncWriterLeaseService;
  } {
    const injector = Injector.create({
      providers: [
        SyncWriterLeaseService,
        ActionQueueSyncWriterLeaseService,
        { provide: LoggerService, useValue: logger },
        { provide: SentryLazyLoaderService, useValue: sentry },
      ],
    });
    return {
      lease: runInInjectionContext(injector, () => injector.get(SyncWriterLeaseService)),
      actionQueueLease: runInInjectionContext(injector, () => injector.get(ActionQueueSyncWriterLeaseService)),
    };
  }

  it('refuses default processing acquisition while an outer lease is held', async () => {
    const request = setWebLocks();
    const { lease, actionQueueLease } = createHarness();
    const outer = await lease.requestLease({ userId: 'owner-a', projectId: '__global__' });

    expect(await actionQueueLease.acquire('owner-a')).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
    await outer.release();
  });

  it('borrows with an issued capability and aborts it on outer Web Locks release', async () => {
    const request = setWebLocks();
    const { lease, actionQueueLease } = createHarness();
    const outer = await lease.requestLease({ userId: 'owner-a', projectId: '__global__' });
    const capability = lease.createNestedLeaseCapability(outer);
    expect(capability).not.toBeNull();

    const borrowed = await actionQueueLease.acquire('owner-a', capability!);

    expect(borrowed?.mode).toBe(outer.mode);
    expect(borrowed?.signal).toBe(outer.signal);
    expect(request).toHaveBeenCalledTimes(1);
    await borrowed?.release();
    expect(lease.isHolder()).toBe(true);
    expect(outer.signal?.aborted).toBe(false);

    await outer.release();
    expect(lease.isHolder()).toBe(false);
    expect(borrowed?.signal?.aborted).toBe(true);
  });

  it('rejects forged, stale, and wrong-owner capabilities without acquiring a new lease', async () => {
    setWebLocks();
    const { lease, actionQueueLease } = createHarness();
    const outer = await lease.requestLease({ userId: 'owner-a', projectId: '__global__' });
    const forged = { lockName: outer.lockName, signal: outer.signal };

    expect(await actionQueueLease.acquire('owner-a', forged)).toBeNull();
    const capability = lease.createNestedLeaseCapability(outer);
    expect(capability).not.toBeNull();
    expect(await actionQueueLease.acquire('owner-b', capability!)).toBeNull();

    await outer.release();
    expect(await actionQueueLease.acquire('owner-a', capability!)).toBeNull();
  });

  it('aborts a capability-backed borrowed handle when the outer IndexedDB lease releases', async () => {
    Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true, writable: true });
    vi.stubGlobal('indexedDB', new IDBFactory());
    const { lease, actionQueueLease } = createHarness();
    const outer = await lease.requestLease({ userId: 'owner-a', projectId: '__global__' });
    expect(outer.mode).toBe('idb-lease');
    const capability = lease.createNestedLeaseCapability(outer);
    expect(capability).not.toBeNull();
    const borrowed = await actionQueueLease.acquire('owner-a', capability!);

    expect(borrowed?.signal).toBe(outer.signal);
    await outer.release();
    expect(borrowed?.signal?.aborted).toBe(true);
  });
});
