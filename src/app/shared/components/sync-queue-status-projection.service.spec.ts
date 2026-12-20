import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from '../../../services/auth.service';
import { RetryQueueService } from '../../core/services/sync/retry-queue.service';
import type { RetryQueueItem } from '../../core/services/sync/retry-queue.types';
import { SyncQueueStatusProjectionService } from './sync-queue-status-projection.service';

const createAuth = () => ({ currentUserId: signal<string | null>('owner-a') });
const createLegacyQueue = (getItems?: () => unknown): Record<string, unknown> => {
  const queue: Record<string, unknown> = {
    subscribeToPendingWriteStateChanges: vi.fn(() => vi.fn()),
  };
  if (getItems !== undefined) queue.getItems = getItems;
  return queue;
};
const injectService = (
  auth: ReturnType<typeof createAuth>, queue: Record<string, unknown>,
): SyncQueueStatusProjectionService => {
  TestBed.configureTestingModule({ providers: [
    { provide: AuthService, useValue: auth },
    { provide: RetryQueueService, useValue: queue },
  ] });
  return TestBed.inject(SyncQueueStatusProjectionService);
};
afterEach(() => TestBed.resetTestingModule());

describe('SyncQueueStatusProjectionService', () => {
  it('keeps an unknown owner read not-ready and recovers on notification', () => {
    let snapshot: { status: 'ready'; items: RetryQueueItem[] } | { status: 'unknown' } = { status: 'unknown' };
    let listener: (() => void) | undefined;
    const unsubscribe = vi.fn();
    const queue = {
      getOwnerItemsSnapshot: vi.fn(() => snapshot),
      subscribeToPendingWriteStateChanges: vi.fn((callback: () => void) => {
        listener = callback; return unsubscribe;
      }),
    };
    const service = injectService(createAuth(), queue);
    const row = {} as unknown as RetryQueueItem;
    expect(service.projection()).toEqual({ ownerScoped: true, ready: false, items: [] });
    snapshot = { status: 'ready', items: [row] };
    expect(listener).toBeTypeOf('function');
    listener!();
    expect(service.projection()).toEqual({ ownerScoped: true, ready: true, items: [row] });
    TestBed.resetTestingModule();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('reads the new owner after switching without leaking the old row', () => {
    const oldRow = {} as unknown as RetryQueueItem;
    const newRow = {} as unknown as RetryQueueItem;
    const auth = createAuth();
    const getOwnerItemsSnapshot = vi.fn((ownerId: string) => ({
      status: 'ready' as const, items: ownerId === 'owner-a' ? [oldRow] : [newRow],
    }));
    const service = injectService(auth, {
      getOwnerItemsSnapshot, subscribeToPendingWriteStateChanges: vi.fn(() => vi.fn()),
    });
    expect(service.projection().items[0]).toBe(oldRow);
    auth.currentUserId.set('owner-b');
    expect(service.projection().items[0]).toBe(newRow);
    expect(service.projection().items).not.toContain(oldRow);
    expect(getOwnerItemsSnapshot).toHaveBeenLastCalledWith('owner-b');
  });

  const invalidLegacyCases: Array<[string, (() => unknown) | undefined]> = [
    ['missing', undefined],
    ['throwing', () => { throw new Error('legacy read failed'); }],
    ['non-array', () => ({ items: [] })],
  ];
  it.each(invalidLegacyCases)('is not ready when legacy getItems is %s', (_name, getItems) => {
    const service = injectService(createAuth(), createLegacyQueue(getItems));
    expect(service.projection()).toEqual({ ownerScoped: false, ready: false, items: [] });
  });
  it('is ready when legacy getItems returns an array', () => {
    const row = {} as unknown as RetryQueueItem;
    const service = injectService(createAuth(), createLegacyQueue(() => [row]));
    expect(service.projection()).toEqual({ ownerScoped: false, ready: true, items: [row] });
  });
});
