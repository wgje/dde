import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';
import type { RetryQueueItem } from './retry-queue.service';
import { createRetryQueueServiceSpecHarness, resetRetryQueueServiceSpecEnvironment, type RetryQueueServiceSpecHarness } from './retry-queue-service.spec-fixture';
import { createTask } from './retry-queue-test-data.spec-helpers';

function readRetryQueueRunnerSource(): string {
  return readFileSync(
    join(process.cwd(), 'src/app/core/services/sync/retry-queue-runner.service.ts'),
    'utf8',
  );
}

function readMethod(source: string, name: string): string {
  const methodStart = [
    `protected async ${name}(`,
    `protected ${name}(`,
    `private async ${name}(`,
    `private ${name}(`,
  ]
    .map(signature => source.indexOf(signature))
    .filter(index => index >= 0)
    .sort((a, b) => a - b)[0] ?? -1;
  expect(methodStart).toBeGreaterThanOrEqual(0);

  const bodyStart = source.indexOf('{', methodStart);
  expect(bodyStart).toBeGreaterThanOrEqual(0);

  let depth = 0;
  for (let index = bodyStart; index < source.length; index += 1) {
    const char = source[index];
    if (char === '{') depth += 1;
    if (char === '}') depth -= 1;
    if (depth === 0) {
      return source.slice(methodStart, index + 1);
    }
  }

  throw new Error(`Unable to read method ${name}`);
}

describe('RetryQueueRunnerLayer source boundaries', () => {
  it('keeps retry queue runner under the file-size ratchet ceiling', () => {
    const source = readRetryQueueRunnerSource();
    const lineCount = source.split(/\r?\n/).length;

    expect(lineCount).toBeLessThanOrEqual(800);
  });

  it('keeps prepareQueueSlice below the max-lines-per-function lint budget', () => {
    const source = readRetryQueueRunnerSource();
    const method = readMethod(source, 'prepareQueueSlice');
    const lineCount = method.split(/\r?\n/).length;

    expect(lineCount).toBeLessThanOrEqual(50);
    expect(method).toContain('createPreparedQueueSliceRuntime(');
  });

  it('routes processing-state callback failures through a logger-safe warn boundary', () => {
    const source = readRetryQueueRunnerSource();
    const syncStartMethod = readMethod(source, 'notifyQueueSliceSyncStart');
    const warnMethod = readMethod(source, 'warn');

    expect(syncStartMethod).toContain(
      "this.warn('onProcessingStateChange(true) 回调失败', error);",
    );
    expect(warnMethod).toContain('this.logger.warn(message, data);');
    expect(warnMethod).toContain('catch {');
  });
});

async function withRunnerHarness(run: (harness: RetryQueueServiceSpecHarness) => Promise<void>): Promise<void> {
  const harness = createRetryQueueServiceSpecHarness();
  try {
    await run(harness);
  } finally {
    await harness.teardown();
    resetRetryQueueServiceSpecEnvironment();
  }
}

function reloadAfterOwnerAba(
  harness: RetryQueueServiceSpecHarness,
  rows: readonly RetryQueueItem[],
): void {
  const internals = harness.service as unknown as {
    queue: RetryQueueItem[];
    queueViewGeneration: number;
    advanceOwnerSessionEpoch(): void;
  };
  harness.authServiceMock.currentUserId.mockReturnValue('owner-b');
  internals.advanceOwnerSessionEpoch();
  internals.queueViewGeneration += 1;
  harness.authServiceMock.currentUserId.mockReturnValue('test-user');
  internals.advanceOwnerSessionEpoch();
  internals.queueViewGeneration += 1;
  internals.queue = rows.map(row => structuredClone(row));
}

describe('RetryQueueRunnerLayer owner-session ABA fencing', () => {
  it('does not settle or count a remote success when owner A->B->A reloads the same row during push', async () => {
    await withRunnerHarness(async harness => {
      const { service, handler } = harness;
      service.add('task', 'upsert', createTask('aba-success-single'), 'project-aba', 'test-user', undefined, 'task_full_upsert');
      harness.setOnline(true);
      const initial = service.getItems();
      expect(initial).toHaveLength(1);
      vi.spyOn(handler, 'pushTask').mockImplementation(async () => {
        reloadAfterOwnerAba(harness, initial);
        return true;
      });

      const result = await service.processQueueSlice({ maxItems: 1, maxDurationMs: 1000 });

      expect(result.remoteSuccessCount).toBe(0);
      expect(result.remaining).toBe(1);
      expect(result.completed).toBe(false);
      expect(service.getItems().map(item => item.operationId)).toEqual([initial[0]!.operationId]);
    });
  });

  it('keeps every reloaded row when owner A->B->A occurs during the second item of a multi-item slice', async () => {
    await withRunnerHarness(async harness => {
      const { service, handler } = harness;
      for (const label of ['aba-success-first', 'aba-success-second']) {
        service.add('task', 'upsert', createTask(label), 'project-aba-multi', 'test-user', undefined, 'task_full_upsert');
      }
      harness.setOnline(true);
      const initial = service.getItems();
      expect(initial).toHaveLength(2);
      let pushCount = 0;
      vi.spyOn(handler, 'pushTask').mockImplementation(async () => {
        pushCount += 1;
        if (pushCount === 2) reloadAfterOwnerAba(harness, initial);
        return true;
      });

      const result = await service.processQueueSlice({ maxItems: 2, maxDurationMs: 1000 });

      expect(pushCount).toBe(2);
      expect(result.remoteSuccessCount).toBe(0);
      expect(result.remaining).toBe(2);
      expect(result.completed).toBe(false);
      expect(service.getItems().map(item => item.operationId).sort()).toEqual(
        initial.map(item => item.operationId).sort(),
      );
    });
  });

  it('preserves stale failure evidence on the old owner hidden row without changing a new owner row', async () => {
    await withRunnerHarness(async harness => {
      const { service, handler, authServiceMock, initDbSpy, saveToStorageSpy } = harness;
      initDbSpy.mockResolvedValue(null);
      saveToStorageSpy.mockImplementation(() => {
        (service as unknown as { saveToLocalStorage(): void }).saveToLocalStorage();
        return undefined as unknown as Promise<void>;
      });
      service.add('task', 'upsert', createTask('stale-owner-failure'), 'project-stale-owner', 'test-user', undefined, 'task_full_upsert');
      harness.setOnline(true);
      const staleItemId = service.getItems()[0]!.id;
      let rejectPush!: (reason?: unknown) => void;
      vi.spyOn(handler, 'pushTask').mockImplementationOnce(() => new Promise<boolean>((_resolve, reject) => {
        rejectPush = reject;
      }));
      const processing = service.processQueueSlice({ maxItems: 1, maxDurationMs: 1000 });
      await vi.waitFor(() => expect(handler.pushTask).toHaveBeenCalledOnce());

      authServiceMock.currentUserId.mockReturnValue('other-user');
      service.clearCurrentView();
      service.add('task', 'upsert', createTask('new-owner-visible'), 'project-new-owner', 'other-user', undefined, 'task_full_upsert');
      const newOwnerItem = service.getItems()[0]!;
      rejectPush(new Error('network down'));
      const result = await processing;

      const hidden = (service as unknown as { hiddenQueueItems: RetryQueueItem[] }).hiddenQueueItems;
      const persisted = JSON.parse(localStorage.getItem('nanoflow.retry-queue') ?? '{}') as { items?: RetryQueueItem[] };
      expect(result.remoteSuccessCount).toBe(0);
      expect(result.completed).toBe(false);
      expect(hidden).toEqual([expect.objectContaining({ id: staleItemId, retryCount: 1 })]);
      expect(persisted.items?.find(item => item.id === staleItemId)?.retryCount).toBe(1);
      expect(service.getItems()).toEqual([expect.objectContaining({ id: newOwnerItem.id, retryCount: 0 })]);
      expect(persisted.items?.find(item => item.id === newOwnerItem.id)?.retryCount).toBe(0);
    });
  });

  it('exposes the real worker processing lock while a retry slice is in flight', async () => {
    await withRunnerHarness(async harness => {
      const { service, handler } = harness;
      service.add('task', 'upsert', createTask('processing-state-read'), 'project-processing-state', 'test-user', undefined, 'task_full_upsert');
      harness.setOnline(true);
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      vi.spyOn(handler, 'pushTask').mockImplementation(async () => {
        await gate;
        return true;
      });

      expect(service.isProcessing()).toBe(false);
      const processing = service.processQueueSlice({ maxItems: 1, maxDurationMs: 1000 });
      await vi.waitFor(() => expect(service.isProcessing()).toBe(true));
      release();
      await processing;
      expect(service.isProcessing()).toBe(false);
    });
  });
});
