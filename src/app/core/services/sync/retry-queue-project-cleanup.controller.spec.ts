import { describe, expect, it, vi } from 'vitest';

import type { PersistedRetryQueueItem, RetryQueueItem } from './retry-queue.types';
import {
  RetryQueueProjectCleanupController,
  type RetryQueueProjectCleanupOptions,
} from './retry-queue-project-cleanup.controller';

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';

function makeTaskRow(label: string, sourceUserId?: string): RetryQueueItem {
  const row: RetryQueueItem = {
    id: crypto.randomUUID(),
    operationId: crypto.randomUUID(),
    type: 'task',
    operation: 'upsert',
    data: {
      id: crypto.randomUUID(),
      projectId: PROJECT_ID,
      title: label,
      content: label,
      updatedAt: '2026-12-15T00:00:00.000Z',
    } as unknown as RetryQueueItem['data'],
    projectId: PROJECT_ID,
    retryCount: 0,
    createdAt: 1,
  };
  return sourceUserId === undefined ? row : { ...row, sourceUserId };
}

function makeOptions(
  overrides: Partial<RetryQueueProjectCleanupOptions> = {},
): {
  options: RetryQueueProjectCleanupOptions;
  persistNow: ReturnType<typeof vi.fn>;
  removeRetryItemsDurably: ReturnType<typeof vi.fn>;
  saveToStorage: ReturnType<typeof vi.fn>;
} {
  const ownerToken = {
    ownerUserId: 'test-user',
    queueStateGeneration: 1,
    lifecycleClosed: false,
  };
  const persistNow = vi.fn(async () => true);
  const removeRetryItemsDurably = vi.fn(async (
    _itemIds: Set<string>,
    persist?: () => Promise<boolean>,
  ) => persist ? await persist() : true);
  const saveToStorage = vi.fn();
  const options: RetryQueueProjectCleanupOptions = {
    storeName: 'offline_mutation_queue',
    captureStorageLoadToken: () => ownerToken,
    isStorageLoadTokenCurrent: () => true,
    isOwnerStorageLoadConfirmed: () => true,
    resolveItemOwnerUserId: row => row.sourceUserId ?? 'local-user',
    initDb: async () => ({}) as IDBDatabase,
    getVisibleQueue: () => [],
    getHiddenQueue: () => [],
    isRetryQueueItemBlocked: () => false,
    readPersistedItems: async () => [],
    persistNow,
    removeRetryItemsDurably,
    saveToStorage,
    ...overrides,
  };
  return { options, persistNow, removeRetryItemsDurably, saveToStorage };
}

describe('RetryQueueProjectCleanupController', () => {
  it('cleans only the target owner rows and never sends a blocked row id to durable removal', async () => {
    const ownerRow = makeTaskRow('owner', 'test-user');
    const foreignRow = makeTaskRow('foreign', 'other-user');
    const blockedRow = makeTaskRow('blocked', 'test-user');
    const blocked = new Set<RetryQueueItem>([blockedRow]);
    const {
      options,
      persistNow,
      removeRetryItemsDurably,
      saveToStorage,
    } = makeOptions({
      getVisibleQueue: () => [ownerRow],
      getHiddenQueue: () => [foreignRow, blockedRow],
      isRetryQueueItemBlocked: row => blocked.has(row),
    });
    const controller = new RetryQueueProjectCleanupController(options);

    await expect(controller.removeByProjectIdDurablyForOwner(
      PROJECT_ID,
      'test-user',
    )).resolves.toBe(true);

    expect(removeRetryItemsDurably).toHaveBeenCalledOnce();
    const [itemIds] = removeRetryItemsDurably.mock.calls[0] as [Set<string>];
    expect([...itemIds]).toEqual([ownerRow.id]);
    expect(persistNow).toHaveBeenCalledOnce();
    expect(saveToStorage).not.toHaveBeenCalled();
  });

  it('treats a legacy unowned row as local-user during local-mode cleanup', async () => {
    const legacyRow = makeTaskRow('legacy');
    const foreignRow = makeTaskRow('foreign', 'other-user');
    const { options, removeRetryItemsDurably } = makeOptions({
      captureStorageLoadToken: () => ({
        ownerUserId: 'local-user',
        queueStateGeneration: 1,
        lifecycleClosed: false,
      }),
      getVisibleQueue: () => [legacyRow],
      getHiddenQueue: () => [foreignRow],
    });
    const controller = new RetryQueueProjectCleanupController(options);

    await expect(controller.removeByProjectIdDurablyForOwner(
      PROJECT_ID,
      'local-user',
    )).resolves.toBe(true);

    expect(removeRetryItemsDurably).toHaveBeenCalledOnce();
    const [itemIds] = removeRetryItemsDurably.mock.calls[0] as [Set<string>];
    expect([...itemIds]).toEqual([legacyRow.id]);
  });

  it('defers when a persisted-only normalized target has an unprovable reservation', async () => {
    const unprovable = {
      ...makeTaskRow('unprovable', 'test-user'),
      actionQueueSupersessions: [{ token: 'not-canonical' }],
    } as unknown as PersistedRetryQueueItem;
    const {
      options,
      removeRetryItemsDurably,
      persistNow,
    } = makeOptions({
      readPersistedItems: async () => [unprovable],
    });
    const controller = new RetryQueueProjectCleanupController(options);

    await expect(controller.removeByProjectIdDurablyForOwner(
      PROJECT_ID,
      'test-user',
    )).resolves.toBe(false);

    expect(removeRetryItemsDurably).not.toHaveBeenCalled();
    expect(persistNow).not.toHaveBeenCalled();
  });

  it('does not delete a blocked row that reuses the same queue id as a normal target', async () => {
    const normal = makeTaskRow('normal', 'test-user');
    const blocked = { ...normal, data: makeTaskRow('blocked', 'test-user').data };
    const blockedRows = new Set<RetryQueueItem>([blocked]);
    const {
      options,
      removeRetryItemsDurably,
      persistNow,
    } = makeOptions({
      getVisibleQueue: () => [normal],
      getHiddenQueue: () => [blocked],
      isRetryQueueItemBlocked: row => blockedRows.has(row),
    });
    const controller = new RetryQueueProjectCleanupController(options);

    await expect(controller.removeByProjectIdDurablyForOwner(
      PROJECT_ID,
      'test-user',
    )).resolves.toBe(true);

    expect(removeRetryItemsDurably).not.toHaveBeenCalled();
    expect(persistNow).not.toHaveBeenCalled();
  });
});
