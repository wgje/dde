import {
  filterDeadLettersByRemovals,
  getDeadLetterRecoveryDigest,
  planDeadLetterRecoveryAppend,
  planDeadLetterSnapshot,
} from './queue-backup-deadletter-write.helpers';
import { signal } from '@angular/core';
import { vi } from 'vitest';

import type { ActionQueueContext } from './action-queue-storage.service';
import type { DeadLetterItem, QueuedAction } from './action-queue.types';

export const mockLoggerCategory = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
};

export const mockLoggerService = {
  category: vi.fn(() => mockLoggerCategory),
};

export const mockToastService = {
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
};

export const mockNetworkAwarenessService = {
  setStoragePressure: vi.fn(),
};

const mockQueueBackupState = {
  queues: new Map<string, QueuedAction[]>(),
  deadLetters: new Map<string, DeadLetterItem[]>(),
  removedDeadLetters: new Map<string, Set<string>>(),
  recordFoundOwners: new Set<string>(),
  deadLetterRecordFoundOwners: new Set<string>(),
};

function mockDeadLetterRecord(ownerUserId: string): unknown {
  return mockQueueBackupState.deadLetterRecordFoundOwners.has(ownerUserId)
    ? { id: `dead-letter-backup:${ownerUserId}`, ownerUserId,
      deadLetters: mockQueueBackupState.deadLetters.get(ownerUserId) ?? [], savedAt: 'mock' }
    : undefined;
}

function mockRemoveDeadLettersExactly(observed: DeadLetterItem[], ownerUserId: string): DeadLetterItem[] | null {
  const current = mockQueueBackupState.deadLetterRecordFoundOwners.has(ownerUserId)
    ? (mockQueueBackupState.deadLetters.get(ownerUserId) ?? []) : null;
  if (current === null) return observed.length === 0 ? [] : null;
  const removed = mockQueueBackupState.removedDeadLetters.get(ownerUserId) ?? new Set<string>();
  const observedDigests = new Set(observed.map(item => getDeadLetterRecoveryDigest(ownerUserId, item)));
  for (const digest of observedDigests) removed.add(digest);
  const committed = current.filter(item => !observedDigests.has(getDeadLetterRecoveryDigest(ownerUserId, item)));
  mockQueueBackupState.removedDeadLetters.set(ownerUserId, removed);
  mockQueueBackupState.deadLetters.set(ownerUserId, committed);
  mockQueueBackupState.deadLetterRecordFoundOwners.add(ownerUserId);
  return committed;
}

export const mockQueueBackupService = {
  readFocusConflictArchiveRecordForOwner: vi.fn(async () => null),
  appendDeadLettersStrictly: vi.fn(async (incoming: DeadLetterItem[], ownerUserId: string, seed: DeadLetterItem[] = []) => {
    const id = `dead-letter-backup:${ownerUserId}`;
    const next = planDeadLetterRecoveryAppend(mockQueueBackupState.deadLetterRecordFoundOwners.has(ownerUserId)
      ? { id, ownerUserId, deadLetters: mockQueueBackupState.deadLetters.get(ownerUserId) ?? [] } : undefined, id, ownerUserId, incoming, seed);
    if (next !== null) { mockQueueBackupState.deadLetters.set(ownerUserId, next); mockQueueBackupState.deadLetterRecordFoundOwners.add(ownerUserId); }
    return next;
  }),
  backupQueue: vi.fn(async (queue: QueuedAction[], ownerUserId: string) => {
    mockQueueBackupState.queues.set(ownerUserId, queue);
    mockQueueBackupState.recordFoundOwners.add(ownerUserId);
    return true;
  }),
  restoreQueue: vi.fn(async (ownerUserId: string) => (
    mockQueueBackupState.recordFoundOwners.has(ownerUserId)
      ? (mockQueueBackupState.queues.get(ownerUserId) ?? [])
      : null
  )),
  removeDeadLettersExactly: vi.fn(async (observed: DeadLetterItem[], ownerUserId: string) =>
    mockRemoveDeadLettersExactly(observed, ownerUserId)),
  backupDeadLetters: vi.fn(async (deadLetters: DeadLetterItem[], ownerUserId: string) => {
    const recordId = `dead-letter-backup:${ownerUserId}`;
    const removalRecordId = `dead-letter-removal:${ownerUserId}`;
    const removedSet = mockQueueBackupState.removedDeadLetters.get(ownerUserId) ?? new Set<string>();
    const next = planDeadLetterSnapshot(mockDeadLetterRecord(ownerUserId), removedSet.size > 0
      ? { id: removalRecordId, ownerUserId, removed: [...removedSet], savedAt: 'mock' } : undefined,
    recordId, removalRecordId, ownerUserId, deadLetters);
    if (next === null) return false;
    mockQueueBackupState.deadLetters.set(ownerUserId, next);
    mockQueueBackupState.deadLetterRecordFoundOwners.add(ownerUserId);
    return true;
  }),
  restoreDeadLetters: vi.fn(async (ownerUserId: string) => {
    if (!mockQueueBackupState.deadLetterRecordFoundOwners.has(ownerUserId)) return null;
    const removed = mockQueueBackupState.removedDeadLetters.get(ownerUserId);
    const items = mockQueueBackupState.deadLetters.get(ownerUserId) ?? [];
    return removed && removed.size > 0 ? filterDeadLettersByRemovals(ownerUserId, items, removed) : items;
  }),
  updateQueue: vi.fn(async (
    ownerUserId: string,
    updater: (
      queue: QueuedAction[],
      context: { recordFound: boolean },
    ) => QueuedAction[],
  ) => {
    const recordFound = mockQueueBackupState.recordFoundOwners.has(ownerUserId);
    const currentQueue = recordFound ? (mockQueueBackupState.queues.get(ownerUserId) ?? []) : [];
    const updatedQueue = updater(currentQueue, { recordFound });
    mockQueueBackupState.queues.set(ownerUserId, updatedQueue);
    mockQueueBackupState.recordFoundOwners.add(ownerUserId);
    return updatedQueue;
  }),
  getQueueBackupRecordId: vi.fn((userId: string) => `queue-backup:${userId}`),
};

export function resetQueueBackupMocks(): void {
  mockQueueBackupService.readFocusConflictArchiveRecordForOwner.mockReset();
  mockQueueBackupService.readFocusConflictArchiveRecordForOwner.mockResolvedValue(null);
  mockQueueBackupState.queues.clear();
  mockQueueBackupState.deadLetters.clear();
  mockQueueBackupState.removedDeadLetters.clear();
  mockQueueBackupState.recordFoundOwners.clear();
  mockQueueBackupState.deadLetterRecordFoundOwners.clear();
  mockQueueBackupService.backupQueue.mockReset();
  mockQueueBackupService.backupQueue.mockImplementation(async (queue: QueuedAction[], ownerUserId: string) => {
    mockQueueBackupState.queues.set(ownerUserId, queue);
    mockQueueBackupState.recordFoundOwners.add(ownerUserId);
    return true;
  });
  mockQueueBackupService.restoreQueue.mockReset();
  mockQueueBackupService.restoreQueue.mockImplementation(async (ownerUserId: string) => (
    mockQueueBackupState.recordFoundOwners.has(ownerUserId)
      ? (mockQueueBackupState.queues.get(ownerUserId) ?? [])
      : null
  ));
  mockQueueBackupService.backupDeadLetters.mockReset();
  mockQueueBackupService.backupDeadLetters.mockImplementation(async (deadLetters: DeadLetterItem[], ownerUserId: string) => {
    const recordId = `dead-letter-backup:${ownerUserId}`;
    const removalRecordId = `dead-letter-removal:${ownerUserId}`;
    const removedSet = mockQueueBackupState.removedDeadLetters.get(ownerUserId) ?? new Set<string>();
    const next = planDeadLetterSnapshot(mockDeadLetterRecord(ownerUserId), removedSet.size > 0
      ? { id: removalRecordId, ownerUserId, removed: [...removedSet], savedAt: 'mock' } : undefined,
    recordId, removalRecordId, ownerUserId, deadLetters);
    if (next === null) return false;
    mockQueueBackupState.deadLetters.set(ownerUserId, next);
    mockQueueBackupState.deadLetterRecordFoundOwners.add(ownerUserId);
    return true;
  });
  mockQueueBackupService.removeDeadLettersExactly.mockReset();
  mockQueueBackupService.removeDeadLettersExactly.mockImplementation(
    async (observed: DeadLetterItem[], ownerUserId: string) => mockRemoveDeadLettersExactly(observed, ownerUserId));
  mockQueueBackupService.restoreDeadLetters.mockReset();
  mockQueueBackupService.restoreDeadLetters.mockImplementation(async (ownerUserId: string) => {
    if (!mockQueueBackupState.deadLetterRecordFoundOwners.has(ownerUserId)) return null;
    const removed = mockQueueBackupState.removedDeadLetters.get(ownerUserId);
    const items = mockQueueBackupState.deadLetters.get(ownerUserId) ?? [];
    return removed && removed.size > 0 ? filterDeadLettersByRemovals(ownerUserId, items, removed) : items;
  });
  mockQueueBackupService.updateQueue.mockReset();
  mockQueueBackupService.updateQueue.mockImplementation(async (
    ownerUserId: string,
    updater: (
      queue: QueuedAction[],
      context: { recordFound: boolean },
    ) => QueuedAction[],
  ) => {
    const recordFound = mockQueueBackupState.recordFoundOwners.has(ownerUserId);
    const currentQueue = recordFound ? (mockQueueBackupState.queues.get(ownerUserId) ?? []) : [];
    const updatedQueue = updater(currentQueue, { recordFound });
    mockQueueBackupState.queues.set(ownerUserId, updatedQueue);
    mockQueueBackupState.recordFoundOwners.add(ownerUserId);
    return updatedQueue;
  });
  mockQueueBackupService.getQueueBackupRecordId.mockReset();
  mockQueueBackupService.getQueueBackupRecordId.mockImplementation(
    (userId: string) => `queue-backup:${userId}`,
  );
}

export async function flushQueueBackupRestore(): Promise<void> {
  await new Promise<void>(resolve => setTimeout(resolve, 0));
}

export function createMockAction(overrides: Partial<QueuedAction> = {}): QueuedAction {
  const timestamp = typeof overrides.timestamp === 'number' ? overrides.timestamp : Date.now();

  return {
    id: crypto.randomUUID(),
    type: 'update',
    entityType: 'task',
    entityId: 'task-1',
    payload: { task: { id: 'task-1', title: 'Test' } as any, projectId: 'proj-1' },
    timestamp,
    localCommittedAt: typeof overrides.localCommittedAt === 'number' ? overrides.localCommittedAt : timestamp,
    syncState: overrides.syncState ?? 'pending_sync',
    retryCount: 0,
    priority: 'normal',
    ...overrides,
    operationId: overrides.operationId ?? crypto.randomUUID(),
  };
}

export function createMockContext(overrides: Partial<ActionQueueContext> = {}): ActionQueueContext {
  return {
    dequeue: vi.fn(),
    syncSentryContext: vi.fn(),
    processQueue: vi.fn().mockResolvedValue(undefined),
    pendingActions: signal<QueuedAction[]>([]),
    queueSize: signal(0),
    ...overrides,
  };
}
