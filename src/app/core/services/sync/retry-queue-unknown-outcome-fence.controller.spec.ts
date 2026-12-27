import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createRetryQueuePendingUnknownOutcomeFence,
  RETRY_QUEUE_UNKNOWN_OUTCOME_STORAGE_PRESSURE_REASON,
} from './retry-queue-pending-unknown-outcome-fence';
import { RetryQueueUnknownOutcomeFenceController } from './retry-queue-unknown-outcome-fence.controller';
import type { RetryQueueItem } from './retry-queue.types';

const OWNER = 'test-user';
const STORAGE_KEY = 'nanoflow.retry-queue';

afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

describe('RetryQueueUnknownOutcomeFenceController durable readback', () => {
  it('accepts an IDB-backed unknown-outcome marker when the localStorage mirror lags', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, items: [], savedAt: 1 }));
    const item = createUnknownOutcomeItem();
    const fence = createRetryQueuePendingUnknownOutcomeFence(item, OWNER);
    let pressureReason: string | null = null;
    const hasPersistedUnknownOutcomeMarker = vi.fn().mockResolvedValue(true);
    const enterPressureMode = vi.fn((reason: string) => { pressureReason = reason; });
    const clearPressureMode = vi.fn(() => { pressureReason = null; });
    const controller = new RetryQueueUnknownOutcomeFenceController({
      getCurrentOwnerUserId: () => OWNER,
      getQueue: () => [item],
      getOperationHandler: () => null,
      getStorageKey: () => STORAGE_KEY,
      touchQueueState: vi.fn(),
      saveToStorageImmediate: vi.fn().mockResolvedValue(true),
      saveToLocalStorage: vi.fn().mockReturnValue(true),
      isLocalStorageWritable: () => true,
      enterPressureMode,
      clearPressureMode,
      getQueuePressureReason: () => pressureReason,
      tryRecoverStoragePressure: vi.fn(),
      warn: vi.fn(),
      info: vi.fn(),
      hasPersistedUnknownOutcomeMarker,
    });

    await expect(controller.persistStateChange(item, fence)).resolves.toBe(true);

    expect(hasPersistedUnknownOutcomeMarker).toHaveBeenCalledWith(fence);
    expect(enterPressureMode).not.toHaveBeenCalled();
    expect(pressureReason).toBeNull();
  });

  it('keeps fail-closed pressure when neither localStorage nor durable readback contains the marker', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, items: [], savedAt: 1 }));
    const item = createUnknownOutcomeItem();
    const fence = createRetryQueuePendingUnknownOutcomeFence(item, OWNER);
    let pressureReason: string | null = null;
    const enterPressureMode = vi.fn((reason: string) => { pressureReason = reason; });
    const controller = new RetryQueueUnknownOutcomeFenceController({
      getCurrentOwnerUserId: () => OWNER,
      getQueue: () => [item],
      getOperationHandler: () => null,
      getStorageKey: () => STORAGE_KEY,
      touchQueueState: vi.fn(),
      saveToStorageImmediate: vi.fn().mockResolvedValue(true),
      saveToLocalStorage: vi.fn().mockReturnValue(true),
      isLocalStorageWritable: () => true,
      enterPressureMode,
      clearPressureMode: vi.fn(),
      getQueuePressureReason: () => pressureReason,
      tryRecoverStoragePressure: vi.fn(),
      warn: vi.fn(),
      info: vi.fn(),
      hasPersistedUnknownOutcomeMarker: vi.fn().mockResolvedValue(false),
    });

    await expect(controller.persistStateChange(item, fence)).resolves.toBe(false);

    expect(enterPressureMode).toHaveBeenCalledWith(RETRY_QUEUE_UNKNOWN_OUTCOME_STORAGE_PRESSURE_REASON);
    expect(pressureReason).toBe(RETRY_QUEUE_UNKNOWN_OUTCOME_STORAGE_PRESSURE_REASON);
  });
});

function createUnknownOutcomeItem(): RetryQueueItem {
  const entityId = crypto.randomUUID();
  return {
    id: crypto.randomUUID(),
    type: 'task',
    operation: 'upsert',
    data: {
      id: entityId,
      title: 'Unknown outcome',
      content: 'durable marker',
      stage: null,
      parentId: null,
      order: 0,
      rank: 0,
      status: 'active',
      x: 0,
      y: 0,
      createdDate: new Date().toISOString(),
      displayId: 'UO',
    } as RetryQueueItem['data'],
    projectId: crypto.randomUUID(),
    retryCount: 0,
    createdAt: Date.now(),
    sourceUserId: OWNER,
    operationId: crypto.randomUUID(),
    lastFailure: {
      errorType: 'TimeoutError',
      message: 'remote outcome unknown',
      recordedAt: Date.now(),
      remoteOutcome: 'unknown',
    },
  };
}
